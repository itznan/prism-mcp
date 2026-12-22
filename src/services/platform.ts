import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DownloadableFolderKind, FileAdapter, ModFolderKind } from "../adapters/FileAdapter.js";
import {
  MetaLoaderType,
  MODRINTH_CDN_HOSTS,
  ModrinthVersionRecord,
  WebAdapter,
} from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import { MmcComponent } from "../parsers/mmcPack.js";
import {
  derivePackwizSlug,
  mapModrinthSide,
  ModrinthSide,
  normalizePackwizReleaseType,
  PackwizIndexMeta,
  parseModrinthCdnUrl,
} from "../parsers/packwiz.js";
import { assertWithinRoots } from "../safety/pathGuard.js";

export const DEFAULT_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB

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

export interface PlannedInstallFile {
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

export function hashFileStream(filePath: string): Promise<{ sha512: string; sha1: string }> {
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

export function isSameModrinthVersion(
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

export function resolveModrinthFilterLoader(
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

export function resolvePlatformTargetDir(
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

export async function selectCompatibleVersion(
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

export function buildPlannedModrinthItem(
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

export async function resolveRequiredModrinthDependencies(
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

export async function executePlannedModrinthInstalls(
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

export async function planModrinthInstall(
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

export interface ParsedMrpackPlan {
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

