import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { MODRINTH_CDN_HOSTS, ModrinthVersionRecord, WebAdapter } from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import {
  derivePackwizSlug,
  mapModrinthSide,
  normalizePackwizReleaseType,
} from "../parsers/packwiz.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import {
  buildPlannedModrinthItem,
  checkModUpdatesForInstance,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  executePlannedModrinthInstalls,
  hashFileStream,
  isSameModrinthVersion,
  PlannedInstallFile,
  planModrinthInstall,
  resolveModrinthFilterLoader,
  resolvePlatformTargetDir,
  resolveRequiredModrinthDependencies,
  selectCompatibleVersion,
} from "../services/platform.js";
import { assertInstanceNotRunning, buildRunningWarnings, runTool } from "./helpers.js";

export function registerPlatformInstallTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  cliAdapter: CliAdapter
): void {
  server.registerTool(
    "install_mod",
    {
      description:
        "Resolve and install a Modrinth project (mod/resourcepack/shaderpack) into a Prism instance after verifying MC version + loader compatibility, SHA-512/SHA-1 hashes, and writing Packwiz .pw.toml metadata. Defaults to dry_run=true showing files, sizes, hashes, and required dependencies (set dependencies=true to install them).",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        project_id: z.string().min(1).describe("Modrinth project ID or slug (e.g. 'sodium' or 'AANobbMI')"),
        version_id: z.string().min(1).optional().describe("Optional exact Modrinth version ID"),
        folder: z.enum(["mods", "resourcepacks", "shaderpacks"]).default("mods").describe("Target subfolder"),
        dependencies: z.boolean().default(false).describe("Install required Modrinth dependencies (default false)"),
        replace: z.boolean().default(false).describe("Overwrite destination file if it already exists"),
        force_incompatible: z
          .boolean()
          .default(false)
          .describe("Install even if MC version or loader does not match instance"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow installing even if the target instance's Minecraft JVM is confirmed running"),
        max_download_bytes: z
          .number()
          .int()
          .min(1024)
          .max(DEFAULT_MAX_DOWNLOAD_BYTES)
          .default(DEFAULT_MAX_DOWNLOAD_BYTES)
          .describe("Max download size per file in bytes (default/max 100 MiB)"),
        dry_run: z.boolean().default(true).describe("Preview install plan without writing files (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        fileAdapter.assertInstanceWritable(inst);

        const destDir = path.join(inst.gameRoot, a.folder);
        fileAdapter.assertWritePath(destDir);

        const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(inst.summary.id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        assertInstanceNotRunning(
          `install '${a.project_id}'`,
          inst.summary.id,
          runningStatus,
          launchStatus.jvm_pid,
          a.dry_run,
          a.force
        );

        const { plannedFiles, resolvedDeps } = await planModrinthInstall(fileAdapter, webAdapter, {
          projectId: a.project_id,
          versionId: a.version_id,
          mcVersion: inst.summary.mc_version,
          loader: inst.summary.loader,
          destDir,
          folder: a.folder,
          dependencies: a.dependencies,
          replace: a.replace,
          forceIncompatible: a.force_incompatible,
          maxDownloadBytes: a.max_download_bytes,
          dryRun: a.dry_run,
          warnings,
        });

        if (a.dry_run) {
          return {
            dry_run: true,
            installed: false,
            instance_id: inst.summary.id,
            mc_version: inst.summary.mc_version,
            loader: inst.summary.loader,
            folder: a.folder,
            dependencies_included: a.dependencies,
            total_bytes: plannedFiles.reduce((sum, f) => sum + f.size_bytes, 0),
            files: plannedFiles,
            required_dependencies: resolvedDeps,
            warnings,
          };
        }

        const installedFiles = await executePlannedModrinthInstalls(fileAdapter, webAdapter, {
          instanceId: inst.summary.id,
          destDir,
          folder: a.folder,
          plannedFiles,
          replaceExisting: a.replace,
          maxDownloadBytes: a.max_download_bytes,
        });

        return {
          dry_run: false,
          installed: true,
          instance_id: inst.summary.id,
          folder: a.folder,
          dependencies_included: a.dependencies,
          installed_files: installedFiles,
          warnings,
        };
      })
  );

  server.registerTool(
    "install_datapack",
    {
      description:
        "Install a datapack into an instance's global datapacks/ or a specific world's saves/<world>/datapacks/ from either Modrinth (verified SHA-512/SHA-1 + Packwiz .pw.toml metadata) or a validated local .zip file inside Prism dataDir. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("Optional world folder name inside saves/ (omit for instance-level global datapacks/)"),
        project_id: z
          .string()
          .min(1)
          .optional()
          .describe("Modrinth datapack project ID or slug (mutually exclusive with local_path)"),
        version_id: z.string().min(1).optional().describe("Optional exact Modrinth version ID (with project_id)"),
        local_path: z
          .string()
          .min(1)
          .optional()
          .describe("Local .zip datapack path inside Prism dataDir (mutually exclusive with project_id)"),
        dependencies: z.boolean().default(false).describe("Install required Modrinth dependencies (default false)"),
        replace: z.boolean().default(false).describe("Move conflicting existing datapack to .prism-mcp-trash/ and replace"),
        force_incompatible: z
          .boolean()
          .default(false)
          .describe("Install Modrinth datapack even if MC version/datapack loader differs"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow replacing existing datapack even if Prism Launcher running status is unknown"),
        max_download_bytes: z
          .number()
          .int()
          .min(1024)
          .max(DEFAULT_MAX_DOWNLOAD_BYTES)
          .default(DEFAULT_MAX_DOWNLOAD_BYTES)
          .describe("Max download size per file in bytes (default/max 100 MiB)"),
        dry_run: z.boolean().default(true).describe("Preview install plan without writing files (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const hasProject = Boolean(a.project_id?.trim());
        const hasLocal = Boolean(a.local_path?.trim());
        if (hasProject === hasLocal) {
          throw new PrismMcpError(
            "INVALID_ARGS",
            "Specify exactly one of 'project_id' (Modrinth) or 'local_path' (local .zip file)."
          );
        }
        if (hasLocal && a.version_id) {
          throw new PrismMcpError("INVALID_ARGS", "'version_id' can only be used with 'project_id', not 'local_path'.");
        }

        const target = fileAdapter.resolveDatapackTarget(a.instance_id, a.world);
        fileAdapter.assertInstanceWritable(target.inst);
        fileAdapter.assertWritePath(target.targetDir);

        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(target.inst.summary.id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        if (
          !a.dry_run &&
          a.replace &&
          !a.force &&
          (runningStatus.running === "unknown" || runningStatus.confidence === "unknown")
        ) {
          throw new PrismMcpError(
            "RUNNING_STATUS_UNKNOWN",
            `Refusing to replace datapack because Prism Launcher running status is unknown (${runningStatus.note}).`,
            "Ensure Prism Launcher and Minecraft are closed and pass force=true to override."
          );
        }
        if (target.scope === "global" && !target.globalEnabled) {
          warnings.push(
            "GlobalDataPacksEnabled is false in instance.cfg; enable global datapacks in instance settings if Prism should apply them."
          );
        }

        if (a.local_path) {
          const res = await fileAdapter.installLocalDatapack({
            instanceId: target.inst.summary.id,
            world: target.worldFolder,
            localPath: a.local_path,
            replace: a.replace,
            dryRun: a.dry_run,
          });
          if (a.dry_run && res.existing_files.length > 0 && !a.replace) {
            warnings.push(
              `Existing datapack (${res.existing_files.join(", ")}) already exists; pass replace=true when executing to move it to trash and replace.`
            );
          }
          return {
            ...res,
            warnings,
          };
        }

        const { plannedFiles, resolvedDeps } = await planModrinthInstall(fileAdapter, webAdapter, {
          projectId: a.project_id!,
          versionId: a.version_id,
          mcVersion: target.inst.summary.mc_version,
          loader: target.inst.summary.loader,
          destDir: target.targetDir,
          folder: "datapacks",
          dependencies: a.dependencies,
          replace: a.replace,
          forceIncompatible: a.force_incompatible,
          maxDownloadBytes: a.max_download_bytes,
          dryRun: a.dry_run,
          warnings,
        });

        if (a.dry_run) {
          return {
            dry_run: true,
            installed: false,
            source_type: "modrinth",
            instance_id: target.inst.summary.id,
            scope: target.scope,
            world: target.worldFolder ?? null,
            global_datapacks_enabled: target.globalEnabled ?? null,
            mc_version: target.inst.summary.mc_version,
            folder: target.folderLabel,
            dependencies_included: a.dependencies,
            total_bytes: plannedFiles.reduce((sum, f) => sum + f.size_bytes, 0),
            files: plannedFiles,
            required_dependencies: resolvedDeps,
            warnings,
          };
        }

        const installedFiles = await executePlannedModrinthInstalls(fileAdapter, webAdapter, {
          instanceId: target.inst.summary.id,
          destDir: target.targetDir,
          folder: "datapacks",
          world: target.worldFolder,
          plannedFiles,
          replaceExisting: a.replace,
          maxDownloadBytes: a.max_download_bytes,
        });

        return {
          dry_run: false,
          installed: true,
          source_type: "modrinth",
          instance_id: target.inst.summary.id,
          scope: target.scope,
          world: target.worldFolder ?? null,
          global_datapacks_enabled: target.globalEnabled ?? null,
          folder: target.folderLabel,
          dependencies_included: a.dependencies,
          installed_files: installedFiles,
          warnings,
        };
      })
  );

  server.registerTool(
    "check_mod_updates",
    {
      description:
        "Check installed Modrinth mods, resource packs, shader packs, or datapacks (via .pw.toml metadata) for newer versions matching the instance's Minecraft version and loader. Respects x-prismlauncher-lock-update unless include_locked=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        folder: z
          .enum(["mods", "resourcepacks", "shaderpacks", "datapacks"])
          .default("mods")
          .describe("Target subfolder"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("Optional world folder name inside saves/ when folder='datapacks'"),
        filename: z.string().min(1).optional().describe("Optional filename or slug to check a single item"),
        include_locked: z
          .boolean()
          .default(false)
          .describe("Query Modrinth even for items with x-prismlauncher-lock-update=true (default false)"),
        release_types: z
          .array(z.enum(["release", "beta", "alpha"]))
          .optional()
          .describe("Optional release channels to consider (defaults to all)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const res = await checkModUpdatesForInstance(fileAdapter, webAdapter, {
          instanceId: a.instance_id,
          folder: a.folder,
          world: a.world,
          filename: a.filename,
          includeLocked: a.include_locked,
          releaseTypes: a.release_types,
        });
        const { skipped_cap_count: _ignored, ...toolPayload } = res;
        return toolPayload;
      })
  );

  server.registerTool(
    "update_mod",
    {
      description:
        "Update one or all unlocked Modrinth mods/packs/datapacks in an instance, or change a specific item to an explicit Modrinth version_id. Downloads & verifies SHA-512/SHA-1 first, moves old files/metadata to .prism-mcp-trash/, and updates .pw.toml atomically. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        folder: z
          .enum(["mods", "resourcepacks", "shaderpacks", "datapacks"])
          .default("mods")
          .describe("Target subfolder"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("Optional world folder name inside saves/ when folder='datapacks'"),
        filename: z.string().min(1).optional().describe("Installed filename (or .pw.toml slug) of a specific mod to update/change"),
        project_id: z.string().min(1).optional().describe("Modrinth project ID of an installed mod to update/change"),
        version_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional explicit Modrinth version ID (requires filename or project_id)"),
        dependencies: z.boolean().default(false).describe("Also install/update required dependencies (default false)"),
        force_incompatible: z
          .boolean()
          .default(false)
          .describe("Allow updating/changing even if MC version or loader differs"),
        force_locked: z
          .boolean()
          .default(false)
          .describe("Allow updating a mod that has x-prismlauncher-lock-update=true"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow updating even if the target instance's Minecraft JVM is confirmed running"),
        preserve_disabled: z
          .boolean()
          .default(true)
          .describe("Keep .disabled suffix if the currently installed file is disabled (default true)"),
        release_types: z
          .array(z.enum(["release", "beta", "alpha"]))
          .optional()
          .describe("Optional release channels to consider when auto-selecting latest version"),
        max_download_bytes: z
          .number()
          .int()
          .min(1024)
          .max(DEFAULT_MAX_DOWNLOAD_BYTES)
          .default(DEFAULT_MAX_DOWNLOAD_BYTES)
          .describe("Max download size per file in bytes (default/max 100 MiB)"),
        dry_run: z.boolean().default(true).describe("Preview update plan without modifying disk (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        if (a.version_id && !a.filename && !a.project_id) {
          throw new PrismMcpError(
            "INVALID_ARGS",
            "Passing version_id requires filename or project_id to identify which mod to change."
          );
        }

        const inst = fileAdapter.resolveInstance(a.instance_id);
        fileAdapter.assertInstanceWritable(inst);

        const { destDir, folderLabel, worldFolder } = resolvePlatformTargetDir(
          fileAdapter,
          inst.summary.id,
          a.folder,
          a.world
        );
        fileAdapter.assertWritePath(destDir);
        const indexDir = fileAdapter.getPackwizIndexDir(destDir, a.folder);

        const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(inst.summary.id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        assertInstanceNotRunning("update mods", inst.summary.id, runningStatus, launchStatus.jvm_pid, a.dry_run, a.force);

        const allEntries = fileAdapter.listPackwizEntries(destDir, a.folder);
        let targets = allEntries;

        if (a.filename || a.project_id) {
          const fnNeedle = a.filename?.trim();
          const pidNeedle = a.project_id?.trim();
          targets = allEntries.filter(
            (e) =>
              (fnNeedle !== undefined &&
                (e.installedFilename === fnNeedle || e.meta.filename === fnNeedle || e.slug === fnNeedle)) ||
              (pidNeedle !== undefined && (e.meta.projectId === pidNeedle || e.slug === pidNeedle))
          );
          if (targets.length === 0) {
            throw new PrismMcpError(
              "MOD_METADATA_NOT_FOUND",
              `No Packwiz metadata matching '${a.filename ?? a.project_id}' found in '${a.folder}'.`,
              "Use install_mod for mods without .pw.toml metadata, or call list_mods to inspect tracked items."
            );
          }
          for (const t of targets) {
            if (t.meta.provider !== "modrinth" || !t.meta.projectId) {
              throw new PrismMcpError(
                "UNSUPPORTED_PLATFORM",
                `Mod '${t.meta.name ?? t.slug}' uses provider '${t.meta.provider ?? "unknown"}'; only Modrinth updates are supported.`
              );
            }
            if (t.meta.lockUpdate === true && !a.force_locked) {
              throw new PrismMcpError(
                "MOD_UPDATE_LOCKED",
                `Mod '${t.meta.name ?? t.slug}' has updates locked (x-prismlauncher-lock-update=true).`,
                "Pass force_locked=true or unlock updates first."
              );
            }
          }
        }

        const skippedLocked: Array<{ slug: string; name: string; project_id: string }> = [];
        const skippedNonModrinth: Array<{ slug: string; provider: string }> = [];
        const upToDate: Array<{ slug: string; name: string; version_id: string; version_number: string }> = [];
        const plannedPrimary: PlannedInstallFile[] = [];
        const pickedRoots: ModrinthVersionRecord[] = [];
        const visitedProjects = new Set<string>();

        for (const entry of targets) {
          if (entry.meta.provider !== "modrinth" || !entry.meta.projectId) {
            skippedNonModrinth.push({ slug: entry.slug, provider: entry.meta.provider ?? "unknown" });
            continue;
          }
          if (entry.meta.lockUpdate === true && !a.force_locked) {
            skippedLocked.push({
              slug: entry.slug,
              name: entry.meta.name ?? entry.slug,
              project_id: entry.meta.projectId,
            });
            continue;
          }

          const picked = await selectCompatibleVersion(webAdapter, entry.meta.projectId, {
            mcVersion: inst.summary.mc_version,
            loader: inst.summary.loader,
            versionId: a.version_id,
            folder: a.folder,
            forceIncompatible: a.force_incompatible,
            releaseTypes: a.release_types,
          });
          if (picked.incompatWarning) warnings.push(picked.incompatWarning);

          const primaryFile = webAdapter.pickPrimaryVersionFile(picked.version);
          if (!a.version_id && entry.installedFilename !== null && isSameModrinthVersion(entry.meta, picked.version, primaryFile)) {
            upToDate.push({
              slug: entry.slug,
              name: entry.meta.name ?? picked.projectTitle,
              version_id: picked.version.id,
              version_number: picked.version.version_number,
            });
            continue;
          }

          visitedProjects.add(picked.projectId);
          pickedRoots.push(picked.version);
          plannedPrimary.push(
            buildPlannedModrinthItem(fileAdapter, webAdapter, destDir, indexDir, a.folder, a.max_download_bytes, {
              projId: picked.projectId,
              projSlug: picked.projectSlug,
              title: picked.projectTitle,
              side: picked.side,
              ver: picked.version,
              isDep: false,
              disabledOnDisk: a.preserve_disabled && entry.installedFilename !== null && !entry.enabled,
              lockUpdate: entry.meta.lockUpdate ?? false,
              previousVersionId: entry.meta.versionId,
              previousVersionNumber: entry.meta.versionNumber,
            })
          );
        }

        const resolvedDeps =
          a.dependencies && pickedRoots.length > 0
            ? await resolveRequiredModrinthDependencies(fileAdapter, webAdapter, {
                roots: pickedRoots,
                visitedProjects,
                mcVersion: inst.summary.mc_version,
                loader: inst.summary.loader,
                folder: a.folder,
                forceIncompatible: a.force_incompatible,
                destDir,
                indexDir,
                maxDownloadBytes: a.max_download_bytes,
              })
            : [];
        const plannedFiles = [...plannedPrimary, ...resolvedDeps];

        if (a.dry_run) {
          return {
            dry_run: true,
            updated: false,
            instance_id: inst.summary.id,
            mc_version: inst.summary.mc_version,
            loader: inst.summary.loader,
            folder: folderLabel,
            total_bytes: plannedFiles.reduce((sum, f) => sum + f.size_bytes, 0),
            planned_updates: plannedFiles,
            up_to_date: upToDate,
            skipped_locked: skippedLocked,
            skipped_non_modrinth: skippedNonModrinth,
            warnings,
          };
        }

        const updatedFiles = await executePlannedModrinthInstalls(fileAdapter, webAdapter, {
          instanceId: inst.summary.id,
          destDir,
          folder: a.folder,
          world: worldFolder,
          plannedFiles,
          replaceExisting: true,
          maxDownloadBytes: a.max_download_bytes,
        });

        return {
          dry_run: false,
          updated: true,
          instance_id: inst.summary.id,
          folder: folderLabel,
          updated_files: updatedFiles,
          up_to_date: upToDate,
          skipped_locked: skippedLocked,
          skipped_non_modrinth: skippedNonModrinth,
          warnings,
        };
      })
  );

  server.registerTool(
    "set_mod_update_lock",
    {
      description:
        "Lock, unlock, or toggle x-prismlauncher-lock-update in a mod, pack, or datapack's Packwiz .pw.toml metadata file (respected by check_mod_updates and update_mod). Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        filename: z.string().min(1).describe("Installed filename or .pw.toml slug"),
        folder: z
          .enum(["mods", "coremods", "nilmods", "resourcepacks", "shaderpacks", "datapacks"])
          .default("mods")
          .describe("Target subfolder"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("Optional world folder name inside saves/ when folder='datapacks'"),
        action: z.enum(["lock", "unlock", "toggle"]).default("toggle").describe("Update lock action"),
        dry_run: z.boolean().default(true).describe("Preview metadata change without writing (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(a.instance_id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        const res = fileAdapter.setPackwizLockUpdate({
          instanceId: a.instance_id,
          folder: a.folder,
          world: a.world,
          filename: a.filename,
          action: a.action,
          dryRun: a.dry_run,
        });
        return {
          ...res,
          warnings,
        };
      })
  );

  server.registerTool(
    "manage_mod_metadata",
    {
      description:
        "Reset (move .pw.toml metadata to .prism-mcp-trash/) or relink (match installed jar/pack against a Modrinth project by SHA-512/SHA-1 or explicit version_id and write .pw.toml atomically). Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        action: z.enum(["reset", "relink"]).describe("Metadata operation: reset (trash .pw.toml) or relink (create/update .pw.toml)"),
        filename: z.string().min(1).describe("Target filename in folder (or .pw.toml slug for reset)"),
        folder: z
          .enum(["mods", "coremods", "nilmods", "resourcepacks", "shaderpacks", "datapacks"])
          .default("mods")
          .describe("Target subfolder"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("Optional world folder name inside saves/ when folder='datapacks'"),
        project_id: z
          .string()
          .min(1)
          .optional()
          .describe("Modrinth project ID or slug (required when action='relink')"),
        version_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional explicit Modrinth version ID for relink (otherwise matched by file hash)"),
        force_hash_mismatch: z
          .boolean()
          .default(false)
          .describe("Allow relink with explicit version_id even if local file hash differs"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow reset even if Prism Launcher running status is unknown"),
        dry_run: z.boolean().default(true).describe("Preview metadata change without modifying disk (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        fileAdapter.assertInstanceWritable(inst);

        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(inst.summary.id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);

        if (a.action === "reset") {
          if (
            !a.dry_run &&
            !a.force &&
            (runningStatus.running === "unknown" || runningStatus.confidence === "unknown")
          ) {
            throw new PrismMcpError(
              "RUNNING_STATUS_UNKNOWN",
              `Refusing to reset metadata for '${a.filename}' because Prism Launcher running status is unknown (${runningStatus.note}).`,
              "Ensure Prism Launcher is closed and pass force=true to override."
            );
          }
          const res = fileAdapter.resetPackwizMetadata({
            instanceId: inst.summary.id,
            folder: a.folder,
            world: a.world,
            filename: a.filename,
            dryRun: a.dry_run,
          });
          return {
            ...res,
            action: "reset",
            warnings,
          };
        }

        // action === "relink"
        if (!a.project_id) {
          throw new PrismMcpError("INVALID_ARGS", "project_id is required when action='relink'.");
        }
        const safeFilename = fileAdapter.assertSafeSingleSegment(a.filename.trim(), "filename");
        const { destDir: targetDir, folderLabel } = resolvePlatformTargetDir(
          fileAdapter,
          inst.summary.id,
          a.folder,
          a.world
        );
        fileAdapter.assertWritePath(targetDir);
        const diskPath = fileAdapter.assertWritePath(path.join(targetDir, safeFilename));
        if (!fs.existsSync(diskPath) || !fs.statSync(diskPath).isFile()) {
          throw new PrismMcpError(
            "FILE_NOT_FOUND",
            `File '${safeFilename}' not found in '${targetDir}'.`,
            "Call list_mods / list_resourcepacks / list_shaderpacks / list_datapacks to see exact filenames."
          );
        }

        const localHashes = await hashFileStream(diskPath);
        const project = await webAdapter.getModrinthProject(a.project_id);
        let matchedVer: ModrinthVersionRecord | null = null;
        let matchedFile: { url: string; filename: string; hashes: { sha512?: string; sha1?: string } } | null = null;
        let hashVerified = false;

        if (a.version_id) {
          const ver = await webAdapter.getModrinthVersion(a.version_id);
          if (ver.project_id !== project.id) {
            throw new PrismMcpError(
              "INVALID_ARGS",
              `Version '${a.version_id}' belongs to project '${ver.project_id}', not '${project.id}'.`
            );
          }
          const matchingFile = ver.files.find(
            (f) =>
              (f.hashes.sha512 && f.hashes.sha512.toLowerCase() === localHashes.sha512) ||
              (f.hashes.sha1 && f.hashes.sha1.toLowerCase() === localHashes.sha1)
          );
          if (!matchingFile && !a.force_hash_mismatch) {
            throw new PrismMcpError(
              "HASH_MISMATCH",
              `Local file '${safeFilename}' (sha512=${localHashes.sha512.slice(0, 12)}...) does not match Modrinth version '${a.version_id}'.`,
              "Pass force_hash_mismatch=true to relink anyway, or omit version_id to search all versions by hash."
            );
          }
          matchedVer = ver;
          matchedFile = matchingFile ?? webAdapter.pickPrimaryVersionFile(ver);
          hashVerified = Boolean(matchingFile);
          if (!matchingFile) {
            warnings.push(`Relinked '${safeFilename}' to version '${ver.id}' despite SHA mismatch via force_hash_mismatch=true.`);
          }
        } else {
          const versions = await webAdapter.getModrinthProjectVersions(project.id);
          for (const ver of versions) {
            const found = ver.files.find(
              (f) =>
                (f.hashes.sha512 && f.hashes.sha512.toLowerCase() === localHashes.sha512) ||
                (f.hashes.sha1 && f.hashes.sha1.toLowerCase() === localHashes.sha1)
            );
            if (found) {
              matchedVer = ver;
              matchedFile = found;
              hashVerified = true;
              break;
            }
          }
          if (!matchedVer || !matchedFile) {
            throw new PrismMcpError(
              "MOD_VERSION_NOT_MATCHED",
              `No version of Modrinth project '${project.slug}' matched SHA-512/SHA-1 of '${safeFilename}'.`,
              "Verify project_id or pass an explicit version_id with force_hash_mismatch=true."
            );
          }
        }

        const enabledFilename = safeFilename.endsWith(".disabled") ? safeFilename.slice(0, -9) : safeFilename;
        const safeSlug = derivePackwizSlug(project.slug);
        const indexDir = fileAdapter.getPackwizIndexDir(targetDir, a.folder);
        const plannedMetadataPath = fileAdapter.assertWritePath(path.join(indexDir, `${safeSlug}.pw.toml`));
        const existingEntries = fileAdapter.listPackwizEntries(targetDir, a.folder);
        const existingEntry = existingEntries.find(
          (e) =>
            e.installedFilename === safeFilename ||
            e.meta.filename === enabledFilename ||
            (e.meta.provider === "modrinth" && e.meta.projectId === project.id)
        );
        const preserveLocked = existingEntry?.meta.lockUpdate ?? false;

        if (a.dry_run) {
          return {
            dry_run: true,
            action: "relink",
            relinked: false,
            instance_id: inst.summary.id,
            folder: folderLabel,
            filename: safeFilename,
            project_id: project.id,
            project_slug: project.slug,
            version_id: matchedVer.id,
            version_number: matchedVer.version_number,
            hash_verified: hashVerified,
            sha512: localHashes.sha512,
            metadata_path: plannedMetadataPath,
            lock_update: preserveLocked,
            warnings,
          };
        }

        const metadataPath = fileAdapter.writePackwizModrinthMetadata({
          targetDir,
          folder: a.folder,
          slug: safeSlug,
          entry: {
            name: project.title,
            filename: enabledFilename,
            side: mapModrinthSide(project.client_side, project.server_side),
            loaders: matchedVer.loaders,
            mcVersions: matchedVer.game_versions,
            releaseType: normalizePackwizReleaseType(matchedVer.version_type),
            versionNumber: matchedVer.version_number,
            dependencies: matchedVer.dependencies
              .filter((d): d is typeof d & { project_id: string } => Boolean(d.project_id))
              .map((d) => ({
                addonId: d.project_id,
                type: d.dependency_type.toUpperCase(),
                ...(d.version_id ? { version: d.version_id } : {}),
              })),
            lockUpdate: preserveLocked,
            downloadUrl: matchedFile.url,
            hashFormat: "sha512",
            hash: localHashes.sha512,
            projectId: project.id,
            versionId: matchedVer.id,
          },
        });

        return {
          dry_run: false,
          action: "relink",
          relinked: true,
          instance_id: inst.summary.id,
          folder: folderLabel,
          filename: safeFilename,
          project_id: project.id,
          project_slug: project.slug,
          version_id: matchedVer.id,
          version_number: matchedVer.version_number,
          hash_verified: hashVerified,
          sha512: localHashes.sha512,
          metadata_path: metadataPath,
          lock_update: preserveLocked,
          warnings,
        };
      })
  );

}
