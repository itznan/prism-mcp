import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import {
  MetaLoaderType,
  MODRINTH_CDN_HOSTS,
  ModrinthVersionRecord,
  MRPACK_ALLOWED_HOSTS,
  WebAdapter,
} from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import { getIniMap, parseIni, serializeIni, setIniValue } from "../parsers/ini.js";
import { extractInstanceVersions, MmcComponent, parseMmcPack, serializeMmcPack } from "../parsers/mmcPack.js";
import { extractZipEntries, inspectZipArchive } from "../parsers/modArchive.js";
import {
  derivePackwizSlug,
  mapModrinthSide,
  ModrinthSide,
  normalizePackwizReleaseType,
  parseModrinthCdnUrl,
} from "../parsers/packwiz.js";
import { assertSafeZipEntryPath, assertWithinRoots } from "../safety/pathGuard.js";
import { buildRunningWarnings, paginate, runTool } from "./helpers.js";

const DEFAULT_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB

export async function resolveMetaComponents(
  webAdapter: WebAdapter,
  mcVersion: string,
  loader: "none" | MetaLoaderType,
  requestedLoaderVersion?: string
): Promise<{ loaderVersion: string | null; components: MmcComponent[] }> {
  const mcList = await webAdapter.getMetaVersions("minecraft");
  const mcMatch = mcList.versions.find((v) => v.version === mcVersion);
  if (!mcMatch) {
    const sample = mcList.versions.filter((v) => v.type === "release").slice(0, 5).map((v) => v.version);
    throw new PrismMcpError(
      "INVALID_MC_VERSION",
      `Minecraft version '${mcVersion}' was not found on Prism Meta.`,
      `Call list_game_versions for valid versions (recent releases: ${sample.join(", ")}).`
    );
  }

  const components: MmcComponent[] = [{ uid: "net.minecraft", version: mcVersion, important: true }];
  if (loader === "none") {
    return { loaderVersion: null, components };
  }

  const loaderMeta = await webAdapter.getMetaVersions(loader, mcVersion);
  if (loaderMeta.versions.length === 0) {
    throw new PrismMcpError(
      "INCOMPATIBLE_LOADER",
      `Loader '${loader}' has no compatible builds for Minecraft '${mcVersion}' on Prism Meta.`,
      `Call list_game_versions with loader='${loader}' and mc_version='${mcVersion}' to check compatibility.`
    );
  }

  let picked = requestedLoaderVersion
    ? loaderMeta.versions.find((v) => v.version === requestedLoaderVersion)
    : loaderMeta.versions.find((v) => v.recommended) ??
      loaderMeta.versions.find((v) => v.type === "release") ??
      loaderMeta.versions[0];

  if (!picked) {
    const sample = loaderMeta.versions.slice(0, 6).map((v) => v.version);
    throw new PrismMcpError(
      "INVALID_LOADER_VERSION",
      `Loader version '${requestedLoaderVersion}' for '${loader}' on Minecraft '${mcVersion}' was not found.`,
      `Available compatible versions include: ${sample.join(", ")}.`
    );
  }

  if (loader === "fabric" || loader === "quilt") {
    components.push({ uid: "net.fabricmc.intermediary", version: mcVersion });
    components.push({
      uid: loader === "fabric" ? "net.fabricmc.fabric-loader" : "org.quiltmc.quilt-loader",
      version: picked.version,
    });
  } else if (loader === "forge") {
    components.push({ uid: "net.minecraftforge", version: picked.version });
  } else if (loader === "neoforge") {
    components.push({ uid: "net.neoforged", version: picked.version });
  }

  return { loaderVersion: picked.version, components };
}

interface PlannedInstallFile {
  project_id: string;
  slug: string;
  title: string;
  side: ModrinthSide;
  version_id: string;
  version_number: string;
  release_type: "release" | "beta" | "alpha";
  loaders: string[];
  mc_versions: string[];
  dependencies: Array<{ addonId: string; type: string; version?: string }>;
  filename: string;
  target_path: string;
  metadata_path: string;
  size_bytes: number;
  sha512?: string;
  sha1?: string;
  download_url: string;
  is_dependency: boolean;
  already_exists: boolean;
}

async function selectCompatibleVersion(
  webAdapter: WebAdapter,
  projectIdOrSlug: string,
  opts: {
    mcVersion: string | null;
    loader: string | null;
    versionId?: string;
    folder: "mods" | "resourcepacks" | "shaderpacks";
    forceIncompatible: boolean;
  }
): Promise<{
  projectTitle: string;
  projectId: string;
  projectSlug: string;
  side: ModrinthSide;
  version: ModrinthVersionRecord;
  incompatWarning?: string;
}> {
  const project = await webAdapter.getModrinthProject(projectIdOrSlug);
  const side = mapModrinthSide(project.client_side, project.server_side);

  if (opts.versionId) {
    const ver = await webAdapter.getModrinthVersion(opts.versionId);
    const mcOk = !opts.mcVersion || ver.game_versions.includes(opts.mcVersion);
    const needLoader = opts.folder === "mods" && opts.loader && opts.loader !== "none";
    const loaderOk = !needLoader || ver.loaders.includes(opts.loader!);
    if ((!mcOk || !loaderOk) && !opts.forceIncompatible) {
      throw new PrismMcpError(
        "INCOMPATIBLE_MOD_VERSION",
        `Version '${opts.versionId}' of '${project.title}' targets [${ver.game_versions.slice(-5).join(", ")}] (${ver.loaders.join(", ")}), which does not match instance MC '${opts.mcVersion ?? "unknown"}' (${opts.loader ?? "none"}).`,
        "Omit version_id to auto-select a compatible version, or pass force_incompatible=true to override."
      );
    }
    return {
      projectTitle: project.title,
      projectId: project.id,
      projectSlug: project.slug,
      side,
      version: ver,
      incompatWarning:
        !mcOk || !loaderOk
          ? `Installed '${project.title}' (${ver.version_number}) despite compatibility mismatch via force_incompatible=true.`
          : undefined,
    };
  }

  const filterLoader =
    opts.folder === "mods" && opts.loader && opts.loader !== "none" ? opts.loader : undefined;
  const filtered = await webAdapter.getModrinthProjectVersions(project.id, {
    mcVersion: opts.mcVersion ?? undefined,
    loader: filterLoader,
  });

  if (filtered.length > 0) {
    return {
      projectTitle: project.title,
      projectId: project.id,
      projectSlug: project.slug,
      side,
      version: filtered[0],
    };
  }

  const allVersions = await webAdapter.getModrinthProjectVersions(project.id);
  if (!opts.forceIncompatible || allVersions.length === 0) {
    const availLoaders = Array.from(new Set(allVersions.flatMap((v) => v.loaders))).slice(0, 6);
    const availMc = Array.from(new Set(allVersions.flatMap((v) => v.game_versions))).slice(-8);
    throw new PrismMcpError(
      "INCOMPATIBLE_MOD_VERSION",
      `No compatible Modrinth version found for '${project.title}' targeting Minecraft '${opts.mcVersion ?? "unknown"}' (${filterLoader ?? "any"}).`,
      `Available loaders: [${availLoaders.join(", ")}]; recent MC versions: [${availMc.join(", ")}]. Pass force_incompatible=true or specify version_id to override.`
    );
  }

  return {
    projectTitle: project.title,
    projectId: project.id,
    projectSlug: project.slug,
    side,
    version: allVersions[0],
    incompatWarning: `No exact match found for MC '${opts.mcVersion}' (${filterLoader ?? "any"}); selected '${allVersions[0].version_number}' via force_incompatible=true.`,
  };
}

interface ParsedMrpackPlan {
  packName: string;
  versionId: string;
  mcVersion: string;
  loader: "none" | MetaLoaderType;
  loaderVersion?: string;
  files: Array<{
    path: string;
    downloads: string[];
    fileSize: number;
    sha512?: string;
    sha1?: string;
    env?: { client?: string; server?: string };
  }>;
  totalDownloadBytes: number;
}

function parseMrpackManifest(rawBuf: Buffer, gameRootForCheck: string): ParsedMrpackPlan {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
  } catch (err) {
    throw new PrismMcpError(
      "INVALID_MODPACK",
      `Failed to parse modrinth.index.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (obj.formatVersion !== 1 || obj.game !== "minecraft") {
    throw new PrismMcpError(
      "INVALID_MODPACK",
      `Unsupported modrinth.index.json formatVersion (${String(obj.formatVersion)}) or game (${String(obj.game)}).`
    );
  }

  const deps = (obj.dependencies && typeof obj.dependencies === "object"
    ? obj.dependencies
    : {}) as Record<string, unknown>;
  const mcVersion = typeof deps.minecraft === "string" ? deps.minecraft : "";
  if (!mcVersion) {
    throw new PrismMcpError("INVALID_MODPACK", "modrinth.index.json missing dependencies.minecraft.");
  }

  let loader: "none" | MetaLoaderType = "none";
  let loaderVersion: string | undefined;
  const loaderKeyMap: Array<[string, MetaLoaderType]> = [
    ["fabric-loader", "fabric"],
    ["fabric", "fabric"],
    ["quilt-loader", "quilt"],
    ["quilt", "quilt"],
    ["neoforge", "neoforge"],
    ["forge", "forge"],
  ];
  for (const [k, l] of loaderKeyMap) {
    if (typeof deps[k] === "string" && deps[k]) {
      loader = l;
      loaderVersion = String(deps[k]);
      break;
    }
  }

  const rawFiles = Array.isArray(obj.files) ? obj.files : [];
  const files: ParsedMrpackPlan["files"] = [];
  let totalDownloadBytes = 0;

  for (const item of rawFiles) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const env = (rec.env && typeof rec.env === "object" ? rec.env : null) as Record<string, unknown> | null;
    if (env && env.client === "unsupported") continue;

    const rawPath = typeof rec.path === "string" ? rec.path : "";
    const safeRel = assertSafeZipEntryPath(rawPath);
    assertWithinRoots(path.resolve(gameRootForCheck, safeRel), [gameRootForCheck]);

    const downloads = Array.isArray(rec.downloads)
      ? rec.downloads.filter((u): u is string => typeof u === "string" && u.length > 0)
      : [];
    const allowedUrls = downloads.filter((u) => {
      try {
        const parsed = new URL(u);
        return parsed.protocol === "https:" && MRPACK_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
      } catch {
        return false;
      }
    });
    if (downloads.length === 0 || allowedUrls.length === 0) {
      throw new PrismMcpError(
        "UNSAFE_DOWNLOAD_HOST",
        `Modpack entry '${safeRel}' has no HTTPS URL on allowed .mrpack hosts (${Array.from(MRPACK_ALLOWED_HOSTS).join(", ")}).`
      );
    }

    const hashes = (rec.hashes && typeof rec.hashes === "object" ? rec.hashes : {}) as Record<string, unknown>;
    const sha512 = typeof hashes.sha512 === "string" ? hashes.sha512.toLowerCase() : undefined;
    const sha1 = typeof hashes.sha1 === "string" ? hashes.sha1.toLowerCase() : undefined;
    if (!sha512 && !sha1) {
      throw new PrismMcpError("INVALID_MODPACK", `Modpack entry '${safeRel}' is missing sha512/sha1 hashes.`);
    }

    const fileSize = typeof rec.fileSize === "number" && rec.fileSize >= 0 ? rec.fileSize : 0;
    totalDownloadBytes += fileSize;
    files.push({
      path: safeRel,
      downloads: allowedUrls,
      fileSize,
      sha512,
      sha1,
      env: env
        ? {
            client: typeof env.client === "string" ? env.client : undefined,
            server: typeof env.server === "string" ? env.server : undefined,
          }
        : undefined,
    });
  }

  return {
    packName: typeof obj.name === "string" && obj.name ? obj.name : "Modrinth Modpack",
    versionId: typeof obj.versionId === "string" ? obj.versionId : "",
    mcVersion,
    loader,
    loaderVersion,
    files,
    totalDownloadBytes,
  };
}

export function registerPlatformTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  cliAdapter: CliAdapter
): void {
  server.registerTool(
    "search_mods",
    {
      description:
        "Search Modrinth v2 projects (mods, resourcepacks, shaders, datapacks, modpacks) with optional Minecraft version and loader filters. Pass instance_id to infer mc_version and loader from the instance's mmc-pack.json. Returns paginated hits with project_id, slug, title, description, downloads, supported versions/loaders, and project_type.",
      inputSchema: {
        query: z.string().default("").describe("Search keywords (empty browses top projects matching filters)"),
        project_type: z
          .enum(["mod", "resourcepack", "shader", "datapack", "modpack"])
          .default("mod")
          .describe("Modrinth project type"),
        mc_version: z.string().min(1).optional().describe("Filter by Minecraft version (e.g. '1.21.4')"),
        loader: z
          .string()
          .min(1)
          .optional()
          .describe("Filter by mod loader/category (e.g. 'fabric', 'neoforge', 'forge', 'quilt')"),
        instance_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional instance ID/UUID to infer mc_version and loader from mmc-pack.json"),
        sort: z
          .enum(["relevance", "downloads", "follows", "newest", "updated"])
          .default("relevance")
          .describe("Sort order"),
        limit: z.number().int().min(1).max(25).default(10).describe("Max results to return (1-25, default 10)"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        let effectiveMc = a.mc_version?.trim() || undefined;
        let effectiveLoader = a.loader?.trim().toLowerCase() || undefined;
        let inferredFromInstance: string | null = null;

        if (a.instance_id !== undefined) {
          const inst = fileAdapter.resolveInstance(a.instance_id);
          inferredFromInstance = inst.summary.id;
          if (!effectiveMc && inst.summary.mc_version) {
            effectiveMc = inst.summary.mc_version;
          }
          if (!effectiveLoader && inst.summary.loader !== "none") {
            effectiveLoader = inst.summary.loader;
          }
        }

        const res = await webAdapter.searchModrinth({
          query: a.query,
          projectType: a.project_type,
          mcVersion: effectiveMc,
          loader: effectiveLoader,
          sort: a.sort,
          limit: a.limit,
          offset: a.offset,
        });

        return {
          total_hits: res.total_hits,
          offset: res.offset,
          limit: res.limit,
          filters: {
            query: a.query,
            project_type: a.project_type,
            mc_version: effectiveMc ?? null,
            loader: effectiveLoader ?? null,
            inferred_from_instance: inferredFromInstance,
          },
          hits: res.hits,
        };
      })
  );

  server.registerTool(
    "list_game_versions",
    {
      description:
        "List Minecraft game versions or compatible mod loader versions (fabric, quilt, forge, neoforge) from Prism Launcher's metadata server (meta.prismlauncher.org/v1/). Filter by release/snapshot type and optional mc_version for loader compatibility.",
      inputSchema: {
        loader: z
          .enum(["fabric", "quilt", "forge", "neoforge"])
          .optional()
          .describe("Optional mod loader; omit for Minecraft game versions"),
        mc_version: z
          .string()
          .min(1)
          .optional()
          .describe("Optional Minecraft version filter for compatible loader versions (e.g. '1.21.4')"),
        type: z
          .enum(["release", "snapshot", "all"])
          .default("release")
          .describe("Version type filter (default 'release')"),
        limit: z.number().int().min(1).max(100).default(25).describe("Max versions to return (1-100, default 25)"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const component = a.loader ?? "minecraft";
        const meta = await webAdapter.getMetaVersions(component, a.mc_version?.trim() || undefined);

        const filtered =
          a.type === "all"
            ? meta.versions
            : a.type === "snapshot" && a.loader !== undefined
              ? meta.versions.filter((v) => v.type === "snapshot" || v.type === "beta")
              : meta.versions.filter((v) => v.type === a.type);

        const page = paginate(filtered, a.limit, a.offset);
        const out: Record<string, unknown> = {
          component: meta.component,
          uid: meta.uid,
          mc_version_filter: a.mc_version ?? null,
          type_filter: a.type,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          versions: page.items,
        };

        if ((a.loader === "fabric" || a.loader === "quilt") && a.mc_version && page.total === 0) {
          out.note = `Minecraft '${a.mc_version}' was not found in Prism Meta intermediary mappings.`;
        }

        return out;
      })
  );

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

        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(inst.summary.id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);

        const primaryPicked = await selectCompatibleVersion(webAdapter, a.project_id, {
          mcVersion: inst.summary.mc_version,
          loader: inst.summary.loader,
          versionId: a.version_id,
          folder: a.folder,
          forceIncompatible: a.force_incompatible,
        });
        if (primaryPicked.incompatWarning) warnings.push(primaryPicked.incompatWarning);

        const indexDir = fileAdapter.getPackwizIndexDir(destDir, a.folder);
        const toPlanItem = (
          projId: string,
          projSlug: string,
          title: string,
          side: ModrinthSide,
          ver: ModrinthVersionRecord,
          isDep: boolean
        ): PlannedInstallFile => {
          const primaryFile = webAdapter.pickPrimaryVersionFile(ver);
          const safeFilename = fileAdapter.assertSafeSingleSegment(primaryFile.filename, "download filename");
          webAdapter.validateDownloadUrl(primaryFile.url, MODRINTH_CDN_HOSTS);
          if (primaryFile.size > a.max_download_bytes) {
            throw new PrismMcpError(
              "DOWNLOAD_TOO_LARGE",
              `File '${safeFilename}' (${primaryFile.size} bytes) exceeds max_download_bytes (${a.max_download_bytes}).`
            );
          }
          const targetPath = fileAdapter.assertWritePath(path.join(destDir, safeFilename));
          const safeSlug = derivePackwizSlug(projSlug);
          const metadataPath = fileAdapter.assertWritePath(path.join(indexDir, `${safeSlug}.pw.toml`));
          return {
            project_id: projId,
            slug: safeSlug,
            title,
            side,
            version_id: ver.id,
            version_number: ver.version_number,
            release_type: normalizePackwizReleaseType(ver.version_type),
            loaders: ver.loaders,
            mc_versions: ver.game_versions,
            dependencies: ver.dependencies
              .filter((d): d is typeof d & { project_id: string } => Boolean(d.project_id))
              .map((d) => ({
                addonId: d.project_id,
                type: d.dependency_type.toUpperCase(),
                ...(d.version_id ? { version: d.version_id } : {}),
              })),
            filename: safeFilename,
            target_path: targetPath,
            metadata_path: metadataPath,
            size_bytes: primaryFile.size,
            sha512: primaryFile.hashes.sha512,
            sha1: primaryFile.hashes.sha1,
            download_url: primaryFile.url,
            is_dependency: isDep,
            already_exists: fs.existsSync(targetPath),
          };
        };

        const primaryItem = toPlanItem(
          primaryPicked.projectId,
          primaryPicked.projectSlug,
          primaryPicked.projectTitle,
          primaryPicked.side,
          primaryPicked.version,
          false
        );

        // Resolve required dependencies recursively (bounded, cycle-safe)
        const depQueue = [...primaryPicked.version.dependencies.filter((d) => d.dependency_type === "required")];
        const visitedProjects = new Set<string>([primaryPicked.projectId]);
        const resolvedDeps: PlannedInstallFile[] = [];

        while (depQueue.length > 0 && resolvedDeps.length < 20) {
          const dep = depQueue.shift()!;
          let depProjId = dep.project_id;
          let depVer: ModrinthVersionRecord | null = null;

          if (dep.version_id && !depProjId) {
            depVer = await webAdapter.getModrinthVersion(dep.version_id);
            depProjId = depVer.project_id;
          }
          if (!depProjId || visitedProjects.has(depProjId)) continue;
          visitedProjects.add(depProjId);

          if (depVer) {
            const proj = await webAdapter.getModrinthProject(depProjId);
            resolvedDeps.push(
              toPlanItem(
                depProjId,
                proj.slug,
                proj.title,
                mapModrinthSide(proj.client_side, proj.server_side),
                depVer,
                true
              )
            );
          } else {
            const pickedDep = await selectCompatibleVersion(webAdapter, depProjId, {
              mcVersion: inst.summary.mc_version,
              loader: inst.summary.loader,
              folder: a.folder,
              forceIncompatible: a.force_incompatible,
            });
            resolvedDeps.push(
              toPlanItem(
                pickedDep.projectId,
                pickedDep.projectSlug,
                pickedDep.projectTitle,
                pickedDep.side,
                pickedDep.version,
                true
              )
            );
            for (const sub of pickedDep.version.dependencies) {
              if (sub.dependency_type === "required") depQueue.push(sub);
            }
          }
        }

        const plannedFiles = a.dependencies ? [primaryItem, ...resolvedDeps] : [primaryItem];
        for (const item of plannedFiles) {
          if (item.already_exists) {
            if (!a.dry_run && !a.replace) {
              throw new PrismMcpError(
                "FILE_EXISTS",
                `Target file '${item.target_path}' already exists.`,
                "Pass replace=true to overwrite."
              );
            }
            if (a.dry_run && !a.replace) {
              warnings.push(`Target '${item.filename}' already exists; pass replace=true when executing to overwrite.`);
            }
          }
        }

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

        fs.mkdirSync(destDir, { recursive: true });
        const installedFiles: Array<Record<string, unknown>> = [];

        for (const item of plannedFiles) {
          const tmpPath = fileAdapter.assertWritePath(
            path.join(destDir, `.prism-mcp-dl-${crypto.randomUUID()}.tmp`)
          );
          const dl = await webAdapter.downloadFileVerified(item.download_url, tmpPath, {
            expectedSha512: item.sha512,
            expectedSha1: item.sha1,
            maxBytes: a.max_download_bytes,
            allowedHosts: MODRINTH_CDN_HOSTS,
          });
          try {
            if (item.already_exists && a.replace) {
              fs.renameSync(tmpPath, item.target_path);
            } else if (!fs.existsSync(item.target_path)) {
              fs.renameSync(tmpPath, item.target_path);
            } else {
              throw new PrismMcpError("FILE_EXISTS", `Target file '${item.target_path}' appeared concurrently.`);
            }
          } catch (err) {
            try {
              if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
            } catch {
              // ignore
            }
            throw err;
          }

          const metadataPath = fileAdapter.writePackwizModrinthMetadata({
            targetDir: destDir,
            folder: a.folder,
            slug: item.slug,
            entry: {
              name: item.title,
              filename: item.filename,
              side: item.side,
              loaders: item.loaders,
              mcVersions: item.mc_versions,
              releaseType: item.release_type,
              versionNumber: item.version_number,
              dependencies: item.dependencies,
              lockUpdate: false,
              downloadUrl: item.download_url,
              hashFormat: "sha512",
              hash: dl.sha512,
              projectId: item.project_id,
              versionId: item.version_id,
            },
          });

          installedFiles.push({
            project_id: item.project_id,
            title: item.title,
            version_id: item.version_id,
            version_number: item.version_number,
            filename: item.filename,
            path: item.target_path,
            metadata_path: metadataPath,
            size_bytes: dl.bytesWritten,
            sha512: dl.sha512,
            sha1: dl.sha1,
            sha512_verified: Boolean(item.sha512),
            is_dependency: item.is_dependency,
          });
        }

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
    "import_modpack",
    {
      description:
        "Import a modpack natively (.mrpack Modrinth pack / Modrinth project ID, or MultiMC .zip via streaming yauzl with zip-slip/zip-bomb & hash checks), or fall back to 'prismlauncher --import' for CurseForge/other formats. WARNING: CLI fallback opens a GUI modal dialog requiring user interaction and only runs when dry_run=false AND allow_gui_import=true.",
      inputSchema: {
        source: z
          .string()
          .min(1)
          .describe("Local .mrpack/.zip path inside Prism dataDir, or Modrinth project ID/slug or modrinth://modpack/<id>"),
        name: z.string().min(1).optional().describe("Optional display name override for the created instance"),
        dry_run: z.boolean().default(true).describe("Preview import plan without modifying disk (default true)"),
        allow_gui_import: z
          .boolean()
          .default(false)
          .describe("Required (along with dry_run=false) to spawn interactive GUI 'prismlauncher --import' fallback"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const dataDir = fileAdapter.getDataDir();
        const primaryDir = fileAdapter.getPrimaryInstanceDir();
        fileAdapter.assertWritePath(primaryDir);

        const runningStatus = await cliAdapter.checkRunningStatus();
        const warnings = buildRunningWarnings(runningStatus, null);

        const srcTrimmed = a.source.trim();
        let archivePath: string | null = null;
        let downloadedTempArchive: string | null = null;
        let managedUrl: string | undefined;
        let managedProjectId: string | undefined;
        let managedVersionId: string | undefined;

        const modrinthUrlMatch = srcTrimmed.match(/^(?:modrinth:\/\/modpack\/|https:\/\/modrinth\.com\/modpack\/)([^/?#]+)/i);
        const isDirectRemoteArchive = /^https?:\/\//i.test(srcTrimmed) && !modrinthUrlMatch;
        const looksLikeLocalPath =
          /[\\/]/.test(srcTrimmed) || /\.(?:mrpack|zip)$/i.test(srcTrimmed) || srcTrimmed.startsWith(".");

        try {
          if (modrinthUrlMatch || (!isDirectRemoteArchive && !/^[a-z]+:\/\//i.test(srcTrimmed) && !looksLikeLocalPath)) {
            const slugOrId = modrinthUrlMatch ? modrinthUrlMatch[1] : srcTrimmed;
            const proj = await webAdapter.getModrinthProject(slugOrId);
            const versions = await webAdapter.getModrinthProjectVersions(proj.id);
            if (versions.length === 0) {
              throw new PrismMcpError("WEB_NOT_FOUND", `No versions found on Modrinth for modpack '${slugOrId}'.`);
            }
            const ver = versions[0];
            const mrFile = webAdapter.pickPrimaryVersionFile(ver);
            const tmpBase = fileAdapter.assertWritePath(path.join(primaryDir, ".tmp"));
            downloadedTempArchive = fileAdapter.assertWritePath(
              path.join(tmpBase, `prism-mcp-import-${crypto.randomUUID()}.mrpack`)
            );
            await webAdapter.downloadFileVerified(mrFile.url, downloadedTempArchive, {
              expectedSha512: mrFile.hashes.sha512,
              expectedSha1: mrFile.hashes.sha1,
              maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
              allowedHosts: MODRINTH_CDN_HOSTS,
            });
            archivePath = downloadedTempArchive;
            managedProjectId = proj.id;
            managedVersionId = ver.id;
            managedUrl = `https://modrinth.com/modpack/${proj.slug}`;
          } else if (isDirectRemoteArchive) {
            webAdapter.validateDownloadUrl(srcTrimmed, MRPACK_ALLOWED_HOSTS);
            const tmpBase = fileAdapter.assertWritePath(path.join(primaryDir, ".tmp"));
            downloadedTempArchive = fileAdapter.assertWritePath(
              path.join(tmpBase, `prism-mcp-remote-${crypto.randomUUID()}.mrpack`)
            );
            await webAdapter.downloadFileVerified(srcTrimmed, downloadedTempArchive, {
              maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
              allowedHosts: MRPACK_ALLOWED_HOSTS,
            });
            archivePath = downloadedTempArchive;
          } else if (/^[a-z]+:\/\//i.test(srcTrimmed)) {
            // Non-Modrinth URI schemes (e.g. curseforge://install?...) require Prism GUI --import
            archivePath = null;
          } else {
            const resolvedLocal = path.isAbsolute(srcTrimmed)
              ? path.resolve(srcTrimmed)
              : path.resolve(dataDir, srcTrimmed);
            archivePath = fileAdapter.assertReadPath(resolvedLocal);
            if (!fs.existsSync(archivePath) || !fs.statSync(archivePath).isFile()) {
              throw new PrismMcpError("FILE_NOT_FOUND", `Modpack archive '${archivePath}' not found.`);
            }
          }

          if (!archivePath) {
            warnings.push(
              "GUI DIALOG WARNING: CurseForge and external URI schemes use 'prismlauncher --import', which opens a GUI modal requiring user interaction."
            );
            if (a.dry_run) {
              return {
                dry_run: true,
                mode: "cli_gui_fallback",
                requires_user_interaction: true,
                source: srcTrimmed,
                warnings,
              };
            }
            if (!a.allow_gui_import) {
              throw new PrismMcpError(
                "GUI_IMPORT_REQUIRES_OPT_IN",
                "CLI '--import' opens a GUI modal window requiring user interaction. Pass allow_gui_import=true alongside dry_run=false to spawn it.",
                "Use dry_run=true to preview, or confirm with allow_gui_import=true."
              );
            }
            const spawned = await cliAdapter.spawnGuiImport(srcTrimmed);
            return {
              dry_run: false,
              mode: "cli_gui_fallback",
              requires_user_interaction: true,
              cli_pid: spawned.cli_pid,
              forwarded_to_running_instance: spawned.forwarded_to_running_instance,
              warnings,
            };
          }

          // Inspect archive via streaming yauzl (enforces zip-slip, symlinks, and zip-bomb caps)
          const inspection = await inspectZipArchive(archivePath, (safePath) => {
            return (
              safePath === "modrinth.index.json" ||
              safePath === "manifest.json" ||
              safePath === "instance.cfg" ||
              safePath === "mmc-pack.json" ||
              /^[^/]+\/(?:instance\.cfg|mmc-pack\.json)$/.test(safePath)
            );
          });

          const mrIndexBuf = inspection.matchedFiles.get("modrinth.index.json");
          if (mrIndexBuf) {
            const dummyGameRoot = path.join(primaryDir, "__plan_check__", "minecraft");
            const mrPlan = parseMrpackManifest(mrIndexBuf, dummyGameRoot);
            const displayName = (a.name ?? mrPlan.packName).trim();
            const targetId = fileAdapter.deriveSafeInstanceId(displayName);
            const targetRoot = fileAdapter.assertWritePath(path.join(primaryDir, targetId));
            fileAdapter.checkInstanceIdCollision(targetId);

            const metaResolved = await resolveMetaComponents(
              webAdapter,
              mrPlan.mcVersion,
              mrPlan.loader,
              mrPlan.loaderVersion
            );

            if (a.dry_run) {
              return {
                dry_run: true,
                mode: "headless_mrpack",
                requires_user_interaction: false,
                pack_name: mrPlan.packName,
                mc_version: mrPlan.mcVersion,
                loader: mrPlan.loader,
                loader_version: metaResolved.loaderVersion,
                file_count: mrPlan.files.length,
                total_download_bytes: mrPlan.totalDownloadBytes,
                target_instance_id: targetId,
                target_instance_root: targetRoot,
                components: metaResolved.components,
                warnings,
              };
            }

            const tmpBase = fileAdapter.assertWritePath(path.join(primaryDir, ".tmp"));
            const stagingDir = fileAdapter.assertWritePath(path.join(tmpBase, `prism-mcp-${crypto.randomUUID()}`));
            const uuid = crypto.randomUUID().replace(/-/g, "");
            const stagingGameRoot = path.join(stagingDir, "minecraft");
            fs.mkdirSync(stagingGameRoot, { recursive: true });

            try {
              // Extract overrides/ then client-overrides/
              for (const overridePrefix of ["overrides/", "client-overrides/"]) {
                await extractZipEntries(
                  archivePath,
                  (safeEntry) =>
                    safeEntry.startsWith(overridePrefix) ? safeEntry.slice(overridePrefix.length) : null,
                  stagingGameRoot
                );
              }

              // Download every manifest file safely with hash verification & write Packwiz metadata when applicable
              for (const f of mrPlan.files) {
                const finalFilePath = assertWithinRoots(path.resolve(stagingGameRoot, f.path), [stagingGameRoot]);
                const tmpDlPath = assertWithinRoots(
                  path.resolve(stagingDir, `.dl-${crypto.randomUUID()}.tmp`),
                  [stagingDir]
                );
                let succeededUrl: string | null = null;
                let dlResult: { bytesWritten: number; sha512: string; sha1: string } | null = null;
                let lastErr: unknown;
                for (const url of f.downloads) {
                  try {
                    dlResult = await webAdapter.downloadFileVerified(url, tmpDlPath, {
                      expectedSha512: f.sha512,
                      expectedSha1: f.sha1,
                      maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
                      allowedHosts: MRPACK_ALLOWED_HOSTS,
                    });
                    fs.mkdirSync(path.dirname(finalFilePath), { recursive: true });
                    fs.renameSync(tmpDlPath, finalFilePath);
                    succeededUrl = url;
                    break;
                  } catch (e) {
                    lastErr = e;
                  }
                }
                if (!succeededUrl || !dlResult) throw lastErr;

                const pathParts = f.path.split("/");
                const folderName = pathParts[0];
                const baseFilename = pathParts[1];
                if (
                  pathParts.length === 2 &&
                  baseFilename &&
                  (folderName === "mods" || folderName === "resourcepacks" || folderName === "shaderpacks")
                ) {
                  const cdnIds = parseModrinthCdnUrl(succeededUrl);
                  if (cdnIds) {
                    const slug = derivePackwizSlug(baseFilename);
                    fileAdapter.writePackwizModrinthMetadata({
                      targetDir: path.join(stagingGameRoot, folderName),
                      folder: folderName,
                      slug,
                      entry: {
                        name: slug,
                        filename: baseFilename,
                        side: mapModrinthSide(f.env?.client, f.env?.server),
                        loaders: folderName === "mods" && mrPlan.loader !== "none" ? [mrPlan.loader] : [],
                        mcVersions: [mrPlan.mcVersion],
                        releaseType: "release",
                        versionNumber: cdnIds.versionId,
                        dependencies: [],
                        lockUpdate: true,
                        downloadUrl: succeededUrl,
                        hashFormat: f.sha512 ? "sha512" : "sha1",
                        hash: f.sha512 ?? dlResult.sha1,
                        projectId: cdnIds.projectId,
                        versionId: cdnIds.versionId,
                      },
                    });
                  }
                }
              }

              const doc = parseIni("[General]\n");
              setIniValue(doc, "ConfigVersion", "1.3", "General");
              setIniValue(doc, "InstanceType", "OneSix", "General");
              setIniValue(doc, "name", displayName, "General");
              setIniValue(doc, "uuid", uuid, "General");
              setIniValue(doc, "ManagedPack", "true", "General");
              setIniValue(doc, "ManagedPackType", "modrinth", "General");
              setIniValue(doc, "ManagedPackName", mrPlan.packName, "General");
              if (managedProjectId) setIniValue(doc, "ManagedPackID", managedProjectId, "General");
              if (managedVersionId ?? mrPlan.versionId) {
                setIniValue(doc, "ManagedPackVersionID", managedVersionId ?? mrPlan.versionId, "General");
              }
              if (managedUrl) setIniValue(doc, "ManagedPackURL", managedUrl, "General");

              fs.writeFileSync(path.join(stagingDir, "instance.cfg"), serializeIni(doc, true), "utf8");
              fs.writeFileSync(
                path.join(stagingDir, "mmc-pack.json"),
                serializeMmcPack({ formatVersion: 1, components: metaResolved.components }),
                "utf8"
              );
              const mrDir = path.join(stagingDir, "mrpack");
              fs.mkdirSync(mrDir, { recursive: true });
              fs.writeFileSync(path.join(mrDir, "modrinth.index.json"), mrIndexBuf);

              fileAdapter.checkInstanceIdCollision(targetId);
              fs.renameSync(stagingDir, targetRoot);

              return {
                dry_run: false,
                mode: "headless_mrpack",
                requires_user_interaction: false,
                pack_name: mrPlan.packName,
                mc_version: mrPlan.mcVersion,
                loader: mrPlan.loader,
                loader_version: metaResolved.loaderVersion,
                file_count: mrPlan.files.length,
                total_download_bytes: mrPlan.totalDownloadBytes,
                target_instance_id: targetId,
                target_instance_root: targetRoot,
                uuid,
                warnings,
              };
            } catch (err) {
              try {
                if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
              } catch {
                // ignore
              }
              throw err;
            }
          }

          // MultiMC/Prism instance zip check (root instance.cfg or single <dir>/instance.cfg)
          let mmcPrefix = "";
          let cfgBuf = inspection.matchedFiles.get("instance.cfg");
          let packBuf = inspection.matchedFiles.get("mmc-pack.json");
          if (!cfgBuf) {
            const nestedCfgKey = Array.from(inspection.matchedFiles.keys()).find((k) =>
              /^[^/]+\/instance\.cfg$/.test(k)
            );
            if (nestedCfgKey) {
              mmcPrefix = nestedCfgKey.slice(0, nestedCfgKey.indexOf("/") + 1);
              cfgBuf = inspection.matchedFiles.get(nestedCfgKey);
              packBuf = inspection.matchedFiles.get(`${mmcPrefix}mmc-pack.json`);
            }
          }

          if (cfgBuf) {
            const parsedIni = parseIni(cfgBuf.toString("utf8"));
            const iniMap = getIniMap(parsedIni, "General");
            let mcVersion: string | null = null;
            let loader: string = "none";
            let loaderVersion: string | null = null;
            if (packBuf) {
              try {
                const extracted = extractInstanceVersions(parseMmcPack(packBuf.toString("utf8")));
                mcVersion = extracted.mcVersion;
                loader = extracted.loader;
                loaderVersion = extracted.loaderVersion;
              } catch {
                // ignore optional pack info errors
              }
            }

            const defaultPackName =
              iniMap.name ||
              (mmcPrefix ? mmcPrefix.slice(0, -1) : path.basename(archivePath, path.extname(archivePath)));
            const displayName = (a.name ?? defaultPackName).trim();
            const targetId = fileAdapter.deriveSafeInstanceId(displayName);
            const targetRoot = fileAdapter.assertWritePath(path.join(primaryDir, targetId));
            fileAdapter.checkInstanceIdCollision(targetId);

            if (a.dry_run) {
              return {
                dry_run: true,
                mode: "headless_multimc",
                requires_user_interaction: false,
                pack_name: defaultPackName,
                mc_version: mcVersion,
                loader,
                loader_version: loaderVersion,
                file_count: inspection.entryNames.filter((e) => !e.endsWith("/")).length,
                total_download_bytes: 0,
                target_instance_id: targetId,
                target_instance_root: targetRoot,
                warnings,
              };
            }

            const tmpBase = fileAdapter.assertWritePath(path.join(primaryDir, ".tmp"));
            const stagingDir = fileAdapter.assertWritePath(path.join(tmpBase, `prism-mcp-${crypto.randomUUID()}`));
            const uuid = crypto.randomUUID().replace(/-/g, "");
            fs.mkdirSync(stagingDir, { recursive: true });

            try {
              const extracted = await extractZipEntries(
                archivePath,
                (safeEntry) => {
                  if (mmcPrefix) {
                    return safeEntry.startsWith(mmcPrefix) ? safeEntry.slice(mmcPrefix.length) : null;
                  }
                  return safeEntry;
                },
                stagingDir
              );

              const stagedCfgPath = path.join(stagingDir, "instance.cfg");
              const finalDoc = parseIni(fs.readFileSync(stagedCfgPath, "utf8"));
              setIniValue(finalDoc, "name", displayName, "General");
              setIniValue(finalDoc, "uuid", uuid, "General");
              setIniValue(finalDoc, "lastLaunchTime", "0", "General");
              setIniValue(finalDoc, "totalTimePlayed", "0", "General");
              setIniValue(finalDoc, "lastTimePlayed", "0", "General");
              fs.writeFileSync(stagedCfgPath, serializeIni(finalDoc, true), "utf8");

              fileAdapter.checkInstanceIdCollision(targetId);
              fs.renameSync(stagingDir, targetRoot);

              return {
                dry_run: false,
                mode: "headless_multimc",
                requires_user_interaction: false,
                pack_name: defaultPackName,
                mc_version: mcVersion,
                loader,
                loader_version: loaderVersion,
                file_count: extracted.extractedFiles.length,
                total_download_bytes: 0,
                target_instance_id: targetId,
                target_instance_root: targetRoot,
                uuid,
                warnings,
              };
            } catch (err) {
              try {
                if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
              } catch {
                // ignore
              }
              throw err;
            }
          }

          // CurseForge manifest.json or unrecognized archive -> CLI GUI fallback
          const isCurseForge = inspection.matchedFiles.has("manifest.json");
          warnings.push(
            `GUI DIALOG WARNING: ${isCurseForge ? "CurseForge modpack (manifest.json)" : "Unrecognized archive format"} falls back to 'prismlauncher --import', which opens a GUI modal requiring user interaction.`
          );
          if (a.dry_run) {
            return {
              dry_run: true,
              mode: "cli_gui_fallback",
              requires_user_interaction: true,
              source: archivePath,
              file_count: inspection.entryNames.filter((e) => !e.endsWith("/")).length,
              total_download_bytes: 0,
              warnings,
            };
          }
          if (!a.allow_gui_import) {
            throw new PrismMcpError(
              "GUI_IMPORT_REQUIRES_OPT_IN",
              "CurseForge/fallback import via 'prismlauncher --import' opens a GUI modal requiring user interaction. Pass allow_gui_import=true with dry_run=false to spawn it.",
              "Use dry_run=true to inspect or convert to .mrpack for headless import."
            );
          }

          const spawned = await cliAdapter.spawnGuiImport(archivePath);
          return {
            dry_run: false,
            mode: "cli_gui_fallback",
            requires_user_interaction: true,
            cli_pid: spawned.cli_pid,
            forwarded_to_running_instance: spawned.forwarded_to_running_instance,
            source: archivePath,
            warnings,
          };
        } finally {
          if (downloadedTempArchive) {
            try {
              if (fs.existsSync(downloadedTempArchive)) fs.rmSync(downloadedTempArchive, { force: true });
            } catch {
              // ignore cleanup failure
            }
          }
        }
      })
  );
}
