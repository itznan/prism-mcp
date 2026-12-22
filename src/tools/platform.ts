import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { DownloadableFolderKind, FileAdapter, ModFolderKind } from "../adapters/FileAdapter.js";
import {
  MetaLoaderType,
  MODRINTH_CDN_HOSTS,
  ModrinthVersionRecord,
  MRPACK_ALLOWED_HOSTS,
  WebAdapter,
} from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import { getIniMap, IniDocument, parseIni, removeIniKeys, serializeIni, setIniValue } from "../parsers/ini.js";
import { redactLogText } from "../safety/secretGuard.js";
import { extractInstanceVersions, MmcComponent, parseMmcPack, serializeMmcPack } from "../parsers/mmcPack.js";
import { extractZipEntries, inspectZipArchive } from "../parsers/modArchive.js";
import {
  derivePackwizSlug,
  mapModrinthSide,
  ModrinthSide,
  normalizePackwizReleaseType,
  PackwizIndexMeta,
  parseModrinthCdnUrl,
} from "../parsers/packwiz.js";
import { assertSafeZipEntryPath, assertWithinRoots } from "../safety/pathGuard.js";
import { buildRunningWarnings, paginate, runTool } from "./helpers.js";

const DEFAULT_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB

const UNSAFE_IMPORT_CFG_KEYS = [
  "PreLaunchCommand",
  "WrapperCommand",
  "PostExitCommand",
  "JavaPath",
  "JvmArgs",
  "Env",
] as const;

const UNSAFE_IMPORT_CFG_LOWER = new Set(UNSAFE_IMPORT_CFG_KEYS.map((k) => k.toLowerCase()));

const UNSAFE_PAIRED_OVERRIDES: Record<string, string> = {
  prelaunchcommand: "OverrideCommands",
  wrappercommand: "OverrideCommands",
  postexitcommand: "OverrideCommands",
  javapath: "OverrideJavaLocation",
  jvmargs: "OverrideJavaArgs",
  env: "OverrideEnv",
};

function collectUnsafeImportConfig(doc: IniDocument): {
  entries: Record<string, string>;
  keys: string[];
  pairedOverrides: string[];
} {
  const entries: Record<string, string> = {};
  const keys: string[] = [];
  const paired = new Set<string>();
  for (const line of doc.lines) {
    if (line.kind !== "entry") continue;
    const lower = line.key.toLowerCase();
    if (!UNSAFE_IMPORT_CFG_LOWER.has(lower)) continue;
    entries[line.key] = redactLogText(line.value).text;
    if (!keys.includes(line.key)) keys.push(line.key);
    const pairedKey = UNSAFE_PAIRED_OVERRIDES[lower];
    if (pairedKey) paired.add(pairedKey);
  }
  return { entries, keys, pairedOverrides: Array.from(paired) };
}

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
  disk_filename: string;
  target_path: string;
  metadata_path: string;
  size_bytes: number;
  sha512?: string;
  sha1?: string;
  download_url: string;
  is_dependency: boolean;
  already_exists: boolean;
  existing_files: string[];
  lock_update?: boolean;
  previous_version_id?: string;
  previous_version_number?: string;
}

function hashFileStream(filePath: string): Promise<{ sha512: string; sha1: string }> {
  return new Promise((resolve, reject) => {
    const s512 = crypto.createHash("sha512");
    const s1 = crypto.createHash("sha1");
    const rs = fs.createReadStream(filePath);
    rs.on("data", (chunk) => {
      s512.update(chunk);
      s1.update(chunk);
    });
    rs.on("error", reject);
    rs.on("end", () => resolve({ sha512: s512.digest("hex"), sha1: s1.digest("hex") }));
  });
}

function isSameModrinthVersion(
  meta: PackwizIndexMeta,
  version: ModrinthVersionRecord,
  primaryFile: { hashes: { sha512?: string; sha1?: string } }
): boolean {
  if (meta.versionId && meta.versionId === version.id) {
    return true;
  }
  const metaHash = meta.hash?.toLowerCase();
  if (!metaHash) return false;
  if (meta.hashFormat === "sha512" && primaryFile.hashes.sha512) {
    return metaHash === primaryFile.hashes.sha512.toLowerCase();
  }
  if (meta.hashFormat === "sha1" && primaryFile.hashes.sha1) {
    return metaHash === primaryFile.hashes.sha1.toLowerCase();
  }
  return false;
}

function resolveModrinthFilterLoader(
  folder: DownloadableFolderKind,
  loader?: string | null
): string | undefined {
  if (folder === "datapacks") return "datapack";
  if (folder === "mods" && loader && loader !== "none") return loader;
  return undefined;
}

export async function checkModUpdatesForInstance(
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  opts: {
    instanceId: string;
    folder: DownloadableFolderKind;
    world?: string;
    filename?: string;
    includeLocked?: boolean;
    releaseTypes?: ReadonlyArray<"release" | "beta" | "alpha">;
    maxChecked?: number;
  }
) {
  const inst = fileAdapter.resolveInstance(opts.instanceId);
  const { destDir, folderLabel } = resolvePlatformTargetDir(fileAdapter, inst.summary.id, opts.folder, opts.world);
  let entries = fileAdapter.listPackwizEntries(destDir, opts.folder);

  if (opts.filename) {
    const needle = opts.filename.trim();
    entries = entries.filter(
      (e) => e.installedFilename === needle || e.meta.filename === needle || e.slug === needle
    );
    if (entries.length === 0) {
      throw new PrismMcpError(
        "MOD_METADATA_NOT_FOUND",
        `No Packwiz .pw.toml metadata matching '${opts.filename}' found in '${folderLabel}'.`,
        "Call list_mods / list_resourcepacks / list_shaderpacks / list_datapacks to see tracked filenames."
      );
    }
  }

  const filterLoader = resolveModrinthFilterLoader(opts.folder, inst.summary.loader);
  const releaseSet = opts.releaseTypes && opts.releaseTypes.length > 0 ? new Set(opts.releaseTypes) : null;
  const includeLocked = opts.includeLocked === true;
  const maxChecked = opts.maxChecked ?? Infinity;

  const items: Array<Record<string, unknown>> = [];
  let updatesAvailableCount = 0;
  let lockedCount = 0;
  let checkedCount = 0;
  let skippedCapCount = 0;

  const BATCH_SIZE = 4;
  const toProcess = entries;
  const pendingCheck: Array<typeof entries[number]> = [];

  for (const entry of toProcess) {
    const locked = entry.meta.lockUpdate === true;
    if (locked) lockedCount++;

    if (entry.meta.provider !== "modrinth" || !entry.meta.projectId) {
      items.push({
        slug: entry.slug,
        name: entry.meta.name ?? entry.slug,
        filename: entry.installedFilename ?? entry.meta.filename ?? null,
        provider: entry.meta.provider ?? "unknown",
        locked,
        status: "skipped_non_modrinth",
        update_available: false,
      });
      continue;
    }

    if (locked && !includeLocked) {
      items.push({
        slug: entry.slug,
        name: entry.meta.name ?? entry.slug,
        project_id: entry.meta.projectId,
        filename: entry.installedFilename ?? entry.meta.filename ?? null,
        current_version_id: entry.meta.versionId ?? null,
        current_version_number: entry.meta.versionNumber ?? null,
        provider: "modrinth",
        locked: true,
        status: "locked",
        update_available: false,
      });
      continue;
    }

    if (pendingCheck.length >= maxChecked) {
      skippedCapCount++;
      continue;
    }

    pendingCheck.push(entry);
  }

  for (let i = 0; i < pendingCheck.length; i += BATCH_SIZE) {
    const batch = pendingCheck.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (entry): Promise<Record<string, unknown>> => {
        const locked = entry.meta.lockUpdate === true;
        checkedCount++;
        try {
          const versions = await webAdapter.getModrinthProjectVersions(entry.meta.projectId!, {
            mcVersion: inst.summary.mc_version ?? undefined,
            loader: filterLoader,
          });
          const filtered = releaseSet
            ? versions.filter((v) => releaseSet.has(normalizePackwizReleaseType(v.version_type)))
            : versions;

          if (filtered.length === 0) {
            return {
              slug: entry.slug,
              name: entry.meta.name ?? entry.slug,
              project_id: entry.meta.projectId,
              filename: entry.installedFilename ?? entry.meta.filename ?? null,
              current_version_id: entry.meta.versionId ?? null,
              current_version_number: entry.meta.versionNumber ?? null,
              provider: "modrinth",
              locked,
              status: "no_compatible_version",
              update_available: false,
            };
          }

          const latest = filtered[0];
          const primaryFile = webAdapter.pickPrimaryVersionFile(latest);
          const missingOnDisk = entry.installedFilename === null;
          const upToDate = !missingOnDisk && isSameModrinthVersion(entry.meta, latest, primaryFile);
          const updateAvailable = !upToDate;
          if (updateAvailable) updatesAvailableCount++;

          return {
            slug: entry.slug,
            name: entry.meta.name ?? entry.slug,
            project_id: entry.meta.projectId,
            filename: entry.installedFilename ?? entry.meta.filename ?? null,
            enabled: entry.enabled,
            installed_on_disk: !missingOnDisk,
            current_version_id: entry.meta.versionId ?? null,
            current_version_number: entry.meta.versionNumber ?? null,
            latest_version_id: latest.id,
            latest_version_number: latest.version_number,
            latest_release_type: normalizePackwizReleaseType(latest.version_type),
            latest_filename: primaryFile.filename,
            provider: "modrinth",
            locked,
            status: missingOnDisk
              ? "not_installed"
              : updateAvailable
                ? "update_available"
                : "up_to_date",
            update_available: updateAvailable,
          };
        } catch (err) {
          return {
            slug: entry.slug,
            name: entry.meta.name ?? entry.slug,
            project_id: entry.meta.projectId,
            filename: entry.installedFilename ?? entry.meta.filename ?? null,
            provider: "modrinth",
            locked,
            status: "check_failed",
            error: err instanceof Error ? err.message : String(err),
            update_available: false,
          };
        }
      })
    );
    items.push(...batchResults);
  }

  return {
    instance_id: inst.summary.id,
    folder: folderLabel,
    mc_version: inst.summary.mc_version,
    loader: inst.summary.loader,
    total_indexed: entries.length,
    total_checked: checkedCount,
    updates_available_count: updatesAvailableCount,
    locked_count: lockedCount,
    skipped_cap_count: skippedCapCount,
    items,
  };
}

function resolvePlatformTargetDir(
  fileAdapter: FileAdapter,
  instanceId: string,
  folder: ModFolderKind,
  world?: string
): { destDir: string; folderLabel: string; worldFolder?: string } {
  if (world !== undefined && world.trim() !== "") {
    if (folder !== "datapacks") {
      throw new PrismMcpError("INVALID_ARGS", "The 'world' parameter is only valid when folder='datapacks'.");
    }
    const target = fileAdapter.resolveDatapackTarget(instanceId, world);
    return { destDir: target.targetDir, folderLabel: target.folderLabel, worldFolder: target.worldFolder };
  }
  if (folder === "datapacks") {
    const target = fileAdapter.resolveDatapackTarget(instanceId);
    return { destDir: target.targetDir, folderLabel: target.folderLabel };
  }
  const inst = fileAdapter.resolveInstance(instanceId);
  return { destDir: path.join(inst.gameRoot, folder), folderLabel: folder };
}

async function selectCompatibleVersion(
  webAdapter: WebAdapter,
  projectIdOrSlug: string,
  opts: {
    mcVersion: string | null;
    loader: string | null;
    versionId?: string;
    folder: DownloadableFolderKind;
    forceIncompatible: boolean;
    releaseTypes?: readonly ("release" | "beta" | "alpha")[];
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
  const filterLoader = resolveModrinthFilterLoader(opts.folder, opts.loader);

  if (opts.versionId) {
    const ver = await webAdapter.getModrinthVersion(opts.versionId);
    const mcOk = !opts.mcVersion || ver.game_versions.includes(opts.mcVersion);
    const loaderOk = !filterLoader || ver.loaders.includes(filterLoader);
    if ((!mcOk || !loaderOk) && !opts.forceIncompatible) {
      throw new PrismMcpError(
        "INCOMPATIBLE_MOD_VERSION",
        `Version '${opts.versionId}' of '${project.title}' targets [${ver.game_versions.slice(-5).join(", ")}] (${ver.loaders.join(", ")}), which does not match instance MC '${opts.mcVersion ?? "unknown"}' (${filterLoader ?? opts.loader ?? "none"}).`,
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

  const releaseSet = opts.releaseTypes && opts.releaseTypes.length > 0 ? new Set(opts.releaseTypes) : null;
  const filteredRaw = await webAdapter.getModrinthProjectVersions(project.id, {
    mcVersion: opts.mcVersion ?? undefined,
    loader: filterLoader,
  });
  const filtered = releaseSet
    ? filteredRaw.filter((v) => releaseSet.has(normalizePackwizReleaseType(v.version_type)))
    : filteredRaw;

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

function buildPlannedModrinthItem(
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  destDir: string,
  indexDir: string,
  folder: DownloadableFolderKind,
  maxDownloadBytes: number,
  params: {
    projId: string;
    projSlug: string;
    title: string;
    side: ModrinthSide;
    ver: ModrinthVersionRecord;
    isDep: boolean;
    disabledOnDisk?: boolean;
    lockUpdate?: boolean;
    previousVersionId?: string;
    previousVersionNumber?: string;
  }
): PlannedInstallFile {
  const primaryFile = webAdapter.pickPrimaryVersionFile(params.ver);
  const safeFilename = fileAdapter.assertSafeSingleSegment(primaryFile.filename, "download filename");
  const diskFilename = params.disabledOnDisk ? `${safeFilename}.disabled` : safeFilename;
  webAdapter.validateDownloadUrl(primaryFile.url, MODRINTH_CDN_HOSTS);
  if (primaryFile.size > maxDownloadBytes) {
    throw new PrismMcpError(
      "DOWNLOAD_TOO_LARGE",
      `File '${safeFilename}' (${primaryFile.size} bytes) exceeds max_download_bytes (${maxDownloadBytes}).`
    );
  }
  const targetPath = fileAdapter.assertWritePath(path.join(destDir, diskFilename));
  const safeSlug = derivePackwizSlug(params.projSlug);
  const metadataPath = fileAdapter.assertWritePath(path.join(indexDir, `${safeSlug}.pw.toml`));
  const existingFiles = fileAdapter.findInstalledFilesForProject(destDir, folder, params.projId, diskFilename);
  return {
    project_id: params.projId,
    slug: safeSlug,
    title: params.title,
    side: params.side,
    version_id: params.ver.id,
    version_number: params.ver.version_number,
    release_type: normalizePackwizReleaseType(params.ver.version_type),
    loaders: params.ver.loaders,
    mc_versions: params.ver.game_versions,
    dependencies: params.ver.dependencies
      .filter((d): d is typeof d & { project_id: string } => Boolean(d.project_id))
      .map((d) => ({
        addonId: d.project_id,
        type: d.dependency_type.toUpperCase(),
        ...(d.version_id ? { version: d.version_id } : {}),
      })),
    filename: safeFilename,
    disk_filename: diskFilename,
    target_path: targetPath,
    metadata_path: metadataPath,
    size_bytes: primaryFile.size,
    sha512: primaryFile.hashes.sha512,
    sha1: primaryFile.hashes.sha1,
    download_url: primaryFile.url,
    is_dependency: params.isDep,
    already_exists: existingFiles.length > 0,
    existing_files: existingFiles,
    lock_update: params.lockUpdate,
    previous_version_id: params.previousVersionId,
    previous_version_number: params.previousVersionNumber,
  };
}

async function resolveRequiredModrinthDependencies(
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  opts: {
    roots: ModrinthVersionRecord[];
    visitedProjects: Set<string>;
    mcVersion: string | null;
    loader: string | null;
    folder: DownloadableFolderKind;
    forceIncompatible: boolean;
    destDir: string;
    indexDir: string;
    maxDownloadBytes: number;
  }
): Promise<PlannedInstallFile[]> {
  const depQueue = opts.roots.flatMap((v) => v.dependencies.filter((d) => d.dependency_type === "required"));
  const resolvedDeps: PlannedInstallFile[] = [];

  while (depQueue.length > 0 && resolvedDeps.length < 20) {
    const dep = depQueue.shift()!;
    let depProjId = dep.project_id;
    let depVer: ModrinthVersionRecord | null = null;

    if (dep.version_id && !depProjId) {
      depVer = await webAdapter.getModrinthVersion(dep.version_id);
      depProjId = depVer.project_id;
    }
    if (!depProjId || opts.visitedProjects.has(depProjId)) continue;
    opts.visitedProjects.add(depProjId);

    if (depVer) {
      const proj = await webAdapter.getModrinthProject(depProjId);
      resolvedDeps.push(
        buildPlannedModrinthItem(fileAdapter, webAdapter, opts.destDir, opts.indexDir, opts.folder, opts.maxDownloadBytes, {
          projId: depProjId,
          projSlug: proj.slug,
          title: proj.title,
          side: mapModrinthSide(proj.client_side, proj.server_side),
          ver: depVer,
          isDep: true,
        })
      );
    } else {
      const pickedDep = await selectCompatibleVersion(webAdapter, depProjId, {
        mcVersion: opts.mcVersion,
        loader: opts.loader,
        folder: opts.folder,
        forceIncompatible: opts.forceIncompatible,
      });
      resolvedDeps.push(
        buildPlannedModrinthItem(fileAdapter, webAdapter, opts.destDir, opts.indexDir, opts.folder, opts.maxDownloadBytes, {
          projId: pickedDep.projectId,
          projSlug: pickedDep.projectSlug,
          title: pickedDep.projectTitle,
          side: pickedDep.side,
          ver: pickedDep.version,
          isDep: true,
        })
      );
      for (const sub of pickedDep.version.dependencies) {
        if (sub.dependency_type === "required") depQueue.push(sub);
      }
    }
  }

  return resolvedDeps;
}

async function executePlannedModrinthInstalls(
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  opts: {
    instanceId: string;
    destDir: string;
    folder: DownloadableFolderKind;
    world?: string;
    plannedFiles: readonly PlannedInstallFile[];
    replaceExisting: boolean;
    maxDownloadBytes: number;
  }
): Promise<Array<Record<string, unknown>>> {
  fs.mkdirSync(opts.destDir, { recursive: true });
  const installedFiles: Array<Record<string, unknown>> = [];

  for (const item of opts.plannedFiles) {
    const tmpPath = fileAdapter.assertWritePath(
      path.join(opts.destDir, `.prism-mcp-dl-${crypto.randomUUID()}.tmp`)
    );
    const dl = await webAdapter.downloadFileVerified(item.download_url, tmpPath, {
      expectedSha512: item.sha512,
      expectedSha1: item.sha1,
      maxBytes: opts.maxDownloadBytes,
      allowedHosts: MODRINTH_CDN_HOSTS,
    });

    const trashedFiles: Array<{ original_path: string; trash_path?: string; trashed_metadata: string[] }> = [];
    try {
      if (opts.replaceExisting) {
        const oldFiles = fileAdapter.findInstalledFilesForProject(
          opts.destDir,
          opts.folder,
          item.project_id,
          item.disk_filename
        );
        for (const oldFilename of oldFiles) {
          const trashed = fileAdapter.deleteMod(opts.instanceId, oldFilename, {
            folder: opts.folder,
            world: opts.world,
            dryRun: false,
            permanent: false,
          });
          trashedFiles.push({
            original_path: trashed.original_path,
            trash_path: trashed.trash_path,
            trashed_metadata: trashed.deleted_metadata,
          });
        }
      }

      if (!fs.existsSync(item.target_path)) {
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
      targetDir: opts.destDir,
      folder: opts.folder,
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
        lockUpdate: item.lock_update ?? false,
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
      ...(item.previous_version_id ? { previous_version_id: item.previous_version_id } : {}),
      ...(item.previous_version_number ? { previous_version_number: item.previous_version_number } : {}),
      filename: item.disk_filename,
      path: item.target_path,
      metadata_path: metadataPath,
      size_bytes: dl.bytesWritten,
      sha512: dl.sha512,
      sha1: dl.sha1,
      sha512_verified: Boolean(item.sha512),
      is_dependency: item.is_dependency,
      replaced_files: trashedFiles,
    });
  }

  return installedFiles;
}

async function planModrinthInstall(
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  opts: {
    projectId: string;
    versionId?: string;
    mcVersion: string | null;
    loader: string | null;
    destDir: string;
    folder: DownloadableFolderKind;
    dependencies: boolean;
    replace: boolean;
    forceIncompatible: boolean;
    maxDownloadBytes: number;
    dryRun: boolean;
    warnings: string[];
  }
): Promise<{
  plannedFiles: PlannedInstallFile[];
  resolvedDeps: PlannedInstallFile[];
}> {
  const primaryPicked = await selectCompatibleVersion(webAdapter, opts.projectId, {
    mcVersion: opts.mcVersion,
    loader: opts.loader,
    versionId: opts.versionId,
    folder: opts.folder,
    forceIncompatible: opts.forceIncompatible,
  });
  if (primaryPicked.incompatWarning) opts.warnings.push(primaryPicked.incompatWarning);

  const indexDir = fileAdapter.getPackwizIndexDir(opts.destDir, opts.folder);
  const primaryItem = buildPlannedModrinthItem(
    fileAdapter,
    webAdapter,
    opts.destDir,
    indexDir,
    opts.folder,
    opts.maxDownloadBytes,
    {
      projId: primaryPicked.projectId,
      projSlug: primaryPicked.projectSlug,
      title: primaryPicked.projectTitle,
      side: primaryPicked.side,
      ver: primaryPicked.version,
      isDep: false,
    }
  );

  const resolvedDeps = await resolveRequiredModrinthDependencies(fileAdapter, webAdapter, {
    roots: [primaryPicked.version],
    visitedProjects: new Set([primaryPicked.projectId]),
    mcVersion: opts.mcVersion,
    loader: opts.loader,
    folder: opts.folder,
    forceIncompatible: opts.forceIncompatible,
    destDir: opts.destDir,
    indexDir,
    maxDownloadBytes: opts.maxDownloadBytes,
  });

  const plannedFiles = opts.dependencies ? [primaryItem, ...resolvedDeps] : [primaryItem];
  for (const item of plannedFiles) {
    if (item.existing_files.length > 0) {
      if (!opts.dryRun && !opts.replace) {
        throw new PrismMcpError(
          "FILE_EXISTS",
          `Existing file(s) for project '${item.title}' (${item.existing_files.join(", ")}) already exist in '${opts.destDir}'.`,
          "Pass replace=true to move old file(s) to trash and install the replacement."
        );
      }
      if (opts.dryRun && !opts.replace) {
        opts.warnings.push(
          `Existing file(s) for '${item.title}' (${item.existing_files.join(", ")}) already exist; pass replace=true when executing to move them to trash and replace.`
        );
      }
    }
  }

  return { plannedFiles, resolvedDeps };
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

        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(inst.summary.id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);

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
        keep_unsafe_config: z
          .boolean()
          .default(false)
          .describe(
            "Explicit opt-in to keep PreLaunchCommand, WrapperCommand, PostExitCommand, JavaPath, JvmArgs, and Env from an imported instance.cfg (stripped by default)"
          ),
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
            const unsafeCfg = collectUnsafeImportConfig(parsedIni);
            if (unsafeCfg.keys.length > 0) {
              if (a.keep_unsafe_config) {
                warnings.push(
                  `Keeping unsafe imported instance.cfg settings (${unsafeCfg.keys.join(", ")}) via keep_unsafe_config=true.`
                );
              } else {
                warnings.push(
                  `Imported instance.cfg contains unsafe settings (${unsafeCfg.keys.join(", ")}). ${
                    a.dry_run ? "They will be stripped by default" : "Stripped by default"
                  }; pass keep_unsafe_config=true to keep them.`
                );
              }
            }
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
                unsafe_config_entries: unsafeCfg.entries,
                stripped_config_keys: a.keep_unsafe_config ? [] : unsafeCfg.keys,
                kept_unsafe_config: a.keep_unsafe_config,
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
              const stagedUnsafe = collectUnsafeImportConfig(finalDoc);
              let strippedKeys: string[] = [];
              if (!a.keep_unsafe_config && stagedUnsafe.keys.length > 0) {
                removeIniKeys(finalDoc, new Set([...stagedUnsafe.keys, ...stagedUnsafe.pairedOverrides]));
                strippedKeys = stagedUnsafe.keys;
              }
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
                unsafe_config_entries: stagedUnsafe.entries,
                stripped_config_keys: strippedKeys,
                kept_unsafe_config: a.keep_unsafe_config,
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

  server.registerTool(
    "export_mod_list",
    {
      description:
        "Export an instance's installed mods list formatted as Markdown, JSON, CSV, or Plaintext (using embedded JAR/TOML metadata and Packwiz .pw.toml Modrinth URLs).",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        format: z
          .enum(["markdown", "json", "csv", "plaintext"])
          .default("markdown")
          .describe("Export output format"),
        folder: z.enum(["mods", "coremods", "nilmods"]).default("mods").describe("Target mod folder"),
        enabled_only: z.boolean().default(false).describe("Include only enabled mods (default false)"),
        include_url: z.boolean().default(true).describe("Include Modrinth project URL when known"),
        include_version: z.boolean().default(true).describe("Include mod version when known"),
        include_filename: z.boolean().default(true).describe("Include JAR/zip filename"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        return fileAdapter.exportModList(a.instance_id, {
          format: a.format,
          folder: a.folder,
          enabledOnly: a.enabled_only,
          includeUrl: a.include_url,
          includeVersion: a.include_version,
          includeFilename: a.include_filename,
        });
      })
  );

  server.registerTool(
    "export_modpack",
    {
      description:
        "Export an instance as a Modrinth modpack (.mrpack), building modrinth.index.json from Packwiz .pw.toml CDN metadata/hashes and packaging remaining game files under overrides/ (excluding logs, caches, saves by default, .index/, and symlinks). Defaults to dry_run=true; writes into <dataDir>/exports/ or a validated output_path inside dataDir.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        output_path: z
          .string()
          .min(1)
          .optional()
          .describe("Optional .mrpack path inside Prism dataDir (defaults to <dataDir>/exports/<id>-<version>.mrpack)"),
        name: z.string().min(1).optional().describe("Modpack display name override (defaults to instance name)"),
        version: z.string().min(1).default("1.0.0").describe("Modpack versionId (default '1.0.0')"),
        summary: z.string().optional().describe("Optional modpack summary string"),
        optional_files: z
          .boolean()
          .default(true)
          .describe("Include disabled indexed mods/packs as env=optional (default true)"),
        include_saves: z.boolean().default(false).describe("Include minecraft/saves/ in overrides/ (default false)"),
        overwrite: z
          .boolean()
          .default(false)
          .describe("Move existing destination .mrpack to .prism-mcp-trash/ and replace it (default false)"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow overwriting existing archive even if Prism Launcher running status is unknown"),
        dry_run: z.boolean().default(true).describe("Preview export plan without creating archive (default true)"),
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
        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(inst.summary.id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);

        if (
          !a.dry_run &&
          a.overwrite &&
          !a.force &&
          (runningStatus.running === "unknown" || runningStatus.confidence === "unknown")
        ) {
          throw new PrismMcpError(
            "RUNNING_STATUS_UNKNOWN",
            `Refusing to overwrite export archive while Prism Launcher running status is unknown (${runningStatus.note}).`,
            "Ensure Prism Launcher is closed and pass force=true to override."
          );
        }

        const res = fileAdapter.exportModpack({
          instanceId: inst.summary.id,
          outputPath: a.output_path,
          name: a.name,
          version: a.version,
          summary: a.summary,
          optionalFiles: a.optional_files,
          includeSaves: a.include_saves,
          overwrite: a.overwrite,
          allowedDownloadHosts: MRPACK_ALLOWED_HOSTS,
          dryRun: a.dry_run,
        });
        if (a.dry_run && res.existing_output_exists && !a.overwrite) {
          warnings.push(
            `Export path '${res.output_path}' already exists; pass overwrite=true when executing to trash and replace it.`
          );
        }
        return {
          ...res,
          warnings,
        };
      })
  );
}
