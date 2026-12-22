import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../../errors.js";
import { inspectZipArchive, readEmbeddedModMetadata, readPackMcmeta } from "../../parsers/modArchive.js";
import { PackwizIndexMeta } from "../../parsers/packwiz.js";
import { assertWithinRoots } from "../../safety/pathGuard.js";
import {
  DiscoveredInstance,
  FileAdapterGuardContext,
  ModEntry,
  ModFolderKind,
  ResourcePackEntry,
  ShaderPackEntry,
} from "./types.js";

export interface ModsContext
  extends Pick<FileAdapterGuardContext, "dataDir" | "assertReadPath" | "assertWritePath" | "assertSafeSingleSegment"> {
  resolveInstance: (instanceId: string) => DiscoveredInstance;
  assertInstanceWritable: (inst: DiscoveredInstance) => void;
  getPackwizIndexDir: (targetDir: string, folder: ModFolderKind) => string;
  loadPackwizIndexMap: (indexDir: string) => Map<string, PackwizIndexMeta>;
  findAssociatedPackwizFiles: (
    targetDir: string,
    folder: ModFolderKind,
    targetFilename: string
  ) => string[];
  isCountableEntry: (entry: fs.Dirent, kind: "mods" | "packs") => boolean;
  allocateTrashDir: (labelName: string) => string;
  renameIntoTrash: (sourcePath: string, trashDestPath: string) => void;
  movePathSafely: (sourcePath: string, destPath: string, actionLabel: string) => void;
}

function classifyModFile(filename: string): {
  enabled: boolean;
  baseName: string;
  type: "zip" | "litemod" | "singlefile";
} {
  let enabled = true;
  let name = filename;
  if (name.endsWith(".disabled")) {
    enabled = false;
    name = name.slice(0, -9);
  }

  let type: "zip" | "litemod" | "singlefile" = "singlefile";
  let baseName = name;
  if (name.endsWith(".jar") || name.endsWith(".zip")) {
    type = "zip";
    baseName = name.slice(0, -4);
  } else if (name.endsWith(".nilmod")) {
    type = "zip";
    baseName = name.slice(0, -7);
  } else if (name.endsWith(".litemod")) {
    type = "litemod";
    baseName = name.slice(0, -8);
  }

  return { enabled, baseName, type };
}

export async function listMods(
    ctx: ModsContext,
    instanceId: string,
    folder: "mods" | "coremods" | "nilmods" = "mods",
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ModEntry[]> {
    const inst = ctx.resolveInstance(instanceId);
    const modsDir = path.join(inst.gameRoot, folder);
    ctx.assertReadPath(modsDir);

    if (!fs.existsSync(modsDir)) {
      return [];
    }

    const indexByFile = ctx.loadPackwizIndexMap(path.join(modsDir, ".index"));
    const entries = fs.readdirSync(modsDir, { withFileTypes: true });
    const searchLower = options.search?.trim().toLowerCase();

    const fileEntries = entries.filter((entry) => entry.isFile());
    const mods: ModEntry[] = [];
    const BATCH_SIZE = 8;

    for (let i = 0; i < fileEntries.length; i += BATCH_SIZE) {
      const batch = fileEntries.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (entry): Promise<ModEntry | null> => {
          const { enabled, baseName, type } = classifyModFile(entry.name);
          if (options.enabledOnly && !enabled) return null;

          const fullPath = path.join(modsDir, entry.name);
          const stat = fs.statSync(fullPath);

          const enabledFilename = enabled ? entry.name : entry.name.slice(0, -9);
          const pw = indexByFile.get(enabledFilename) ?? indexByFile.get(entry.name);

          const embedded =
            type === "zip" || type === "litemod" ? await readEmbeddedModMetadata(fullPath) : null;

          const displayName = pw?.name ?? embedded?.name ?? baseName;
          if (searchLower) {
            const hay = `${entry.name} ${displayName} ${embedded?.modId ?? ""}`.toLowerCase();
            if (!hay.includes(searchLower)) return null;
          }

          const modItem: ModEntry = {
            filename: entry.name,
            base_name: baseName,
            enabled,
            type,
            size_bytes: stat.size,
          };
          if (embedded?.modId) modItem.mod_id = embedded.modId;
          if (displayName) modItem.name = displayName;
          if (pw?.versionNumber ?? embedded?.version) modItem.version = pw?.versionNumber ?? embedded?.version;
          if (pw?.loaders?.[0] ?? embedded?.loader) modItem.loader = pw?.loaders?.[0] ?? embedded?.loader;
          if (pw?.provider) modItem.platform = pw.provider;
          if (pw?.projectId) modItem.project_id = pw.projectId;
          if (pw?.versionId) modItem.version_id = pw.versionId;
          if (pw) modItem.lock_update = pw.lockUpdate === true;
          return modItem;
        })
      );
      for (const item of batchResults) {
        if (item) mods.push(item);
      }
    }

    mods.sort((a, b) => (a.name ?? a.base_name).localeCompare(b.name ?? b.base_name));
    return mods;
  }


export function listHintForFolder(folder: ModFolderKind): string {
    if (folder === "resourcepacks") return "Call list_resourcepacks to inspect filenames.";
    if (folder === "shaderpacks") return "Call list_shaderpacks to inspect filenames.";
    if (folder === "datapacks") return "Call list_datapacks to inspect filenames.";
    if (folder === "texturepacks") return "Call list_texturepacks to inspect filenames.";
    return "Call list_mods to inspect filenames.";
  }

export function resolveFolderTarget(
    ctx: ModsContext,
    inst: DiscoveredInstance,
    folder: ModFolderKind,
    world?: string
  ): {
    targetDir: string;
    folderLabel: string;
    scope?: "global" | "world";
    worldFolder?: string;
    globalEnabled?: boolean;
  } {
    const trimmedWorld = world?.trim();
    if (trimmedWorld) {
      if (folder !== "datapacks") {
        throw new PrismMcpError("INVALID_ARGS", "The 'world' parameter is only valid for datapacks.");
      }
      const cleanWorld = ctx.assertSafeSingleSegment(trimmedWorld, "world");
      const savesDir = path.join(inst.gameRoot, "saves");
      const worldDir = ctx.assertReadPath(assertWithinRoots(path.join(savesDir, cleanWorld), [savesDir]));
      if (!fs.existsSync(worldDir) || !fs.statSync(worldDir).isDirectory()) {
        throw new PrismMcpError(
          "WORLD_NOT_FOUND",
          `World '${cleanWorld}' not found in instance '${inst.summary.id}'.`,
          "Call list_worlds to see available world folder names."
        );
      }
      const targetDir = path.join(worldDir, "datapacks");
      ctx.assertReadPath(targetDir);
      return {
        targetDir,
        folderLabel: `saves/${cleanWorld}/datapacks`,
        scope: "world",
        worldFolder: cleanWorld,
      };
    }

    if (folder === "datapacks") {
      const rawRel = inst.configMap.GlobalDataPacksPath?.trim() || "";
      const targetDir = rawRel
        ? assertWithinRoots(path.resolve(inst.gameRoot, rawRel), [inst.gameRoot])
        : path.join(inst.gameRoot, "datapacks");
      ctx.assertReadPath(targetDir);
      const rel = path.relative(inst.gameRoot, targetDir).replace(/\\/g, "/");
      return {
        targetDir,
        folderLabel: rel || "datapacks",
        scope: "global",
        globalEnabled: inst.configMap.GlobalDataPacksEnabled?.toLowerCase() === "true",
      };
    }

    const targetDir = path.join(inst.gameRoot, folder);
    ctx.assertReadPath(targetDir);
    return { targetDir, folderLabel: folder };
  }

export function resolveDatapackTarget(
    ctx: ModsContext,
    instanceId: string,
    world?: string
  ): {
    inst: DiscoveredInstance;
    targetDir: string;
    folderLabel: string;
    scope: "global" | "world";
    worldFolder?: string;
    globalEnabled?: boolean;
  } {
    const inst = ctx.resolveInstance(instanceId);
    const resolved = resolveFolderTarget(ctx, inst, "datapacks", world);
    return {
      inst,
      targetDir: resolved.targetDir,
      folderLabel: resolved.folderLabel,
      scope: resolved.scope ?? "global",
      worldFolder: resolved.worldFolder,
      globalEnabled: resolved.globalEnabled,
    };
  }

async function listPackFolder(
    ctx: ModsContext,
    instanceId: string,
    folder: "resourcepacks" | "shaderpacks" | "datapacks",
    options: { enabledOnly?: boolean; search?: string; world?: string } = {}
  ): Promise<ResourcePackEntry[]> {
    const inst = ctx.resolveInstance(instanceId);
    const resolved = resolveFolderTarget(ctx, inst, folder, options.world);
    const packDir = resolved.targetDir;
    ctx.assertReadPath(packDir);
    if (!fs.existsSync(packDir)) return [];

    // Shaderpacks store *.pw.toml directly in shaderpacks/; resourcepacks & datapacks use .index/
    const indexDir = ctx.getPackwizIndexDir(packDir, folder);
    const indexByFile = ctx.loadPackwizIndexMap(indexDir);
    const entries = fs
      .readdirSync(packDir, { withFileTypes: true })
      .filter((e) => ctx.isCountableEntry(e, "packs"));
    const searchLower = options.search?.trim().toLowerCase();

    const results: ResourcePackEntry[] = [];
    const BATCH_SIZE = 8;

    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const batch = entries.slice(i, i + BATCH_SIZE);
      const batchOut = await Promise.all(
        batch.map(async (entry): Promise<ResourcePackEntry | null> => {
          const enabled = !entry.name.endsWith(".disabled");
          if (options.enabledOnly && !enabled) return null;

          const isDir = entry.isDirectory();
          const enabledFilename = enabled ? entry.name : entry.name.slice(0, -9);
          const pw = indexByFile.get(enabledFilename) ?? indexByFile.get(entry.name);
          const strippedExt = enabledFilename.replace(/\.(zip|jar)$/i, "");
          const fullPath = path.join(packDir, entry.name);
          const stat = fs.statSync(fullPath);

          const mcmeta = folder === "resourcepacks" || folder === "datapacks" ? await readPackMcmeta(fullPath, isDir) : null;
          const displayName = pw?.name ?? strippedExt;

          if (searchLower) {
            const hay = `${entry.name} ${displayName} ${mcmeta?.description ?? ""}`.toLowerCase();
            if (!hay.includes(searchLower)) return null;
          }

          const item: ResourcePackEntry = {
            filename: entry.name,
            name: displayName,
            enabled,
            is_dir: isDir,
            size_bytes: isDir ? 0 : stat.size,
          };
          if (mcmeta?.pack_format !== undefined) item.pack_format = mcmeta.pack_format;
          if (mcmeta?.description) item.description = mcmeta.description;
          if (pw?.provider) item.platform = pw.provider;
          if (pw?.projectId) item.project_id = pw.projectId;
          if (pw?.versionId) item.version_id = pw.versionId;
          if (pw) item.lock_update = pw.lockUpdate === true;
          return item;
        })
      );
      for (const r of batchOut) {
        if (r) results.push(r);
      }
    }

    results.sort((a, b) => a.name.localeCompare(b.name));
    return results;
  }

export async function listResourcePacks(
    ctx: ModsContext,
    instanceId: string,
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ResourcePackEntry[]> {
    return listPackFolder(ctx, instanceId, "resourcepacks", options);
  }

export async function listShaderPacks(
    ctx: ModsContext,
    instanceId: string,
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ShaderPackEntry[]> {
    const items = await listPackFolder(ctx, instanceId, "shaderpacks", options);
    return items.map(({ pack_format: _pf, description: _d, ...rest }) => rest);
  }

export async function listDataPacks(
    ctx: ModsContext,
    instanceId: string,
    options: { world?: string; enabledOnly?: boolean; search?: string } = {}
  ): Promise<{
    instance_id: string;
    scope: "global" | "world";
    world: string | null;
    global_datapacks_enabled: boolean | null;
    datapacks_dir: string;
    folder_label: string;
    datapacks: ResourcePackEntry[];
  }> {
    const target = resolveDatapackTarget(ctx, instanceId, options.world);
    const items = await listPackFolder(ctx, target.inst.summary.id, "datapacks", options);
    return {
      instance_id: target.inst.summary.id,
      scope: target.scope,
      world: target.worldFolder ?? null,
      global_datapacks_enabled: target.globalEnabled ?? null,
      datapacks_dir: target.targetDir,
      folder_label: target.folderLabel,
      datapacks: items,
    };
  }


export function toggleMod(
    ctx: ModsContext,
    instanceId: string,
    filename: string,
    action: "enable" | "disable" | "toggle" = "toggle",
    folder: ModFolderKind = "mods",
    world?: string
  ): {
    instance_id: string;
    folder: string;
    old_filename: string;
    new_filename: string;
    old_path: string;
    new_path: string;
    enabled: boolean;
    changed: boolean;
  } {
    const inst = ctx.resolveInstance(instanceId);
    ctx.assertInstanceWritable(inst);
    const cleanName = ctx.assertSafeSingleSegment(filename, "filename");
    const resolved = resolveFolderTarget(ctx, inst, folder, world);
    const targetDir = resolved.targetDir;
    ctx.assertWritePath(targetDir);

    const oldPath = ctx.assertWritePath(path.join(targetDir, cleanName));
    if (!fs.existsSync(oldPath)) {
      const altName = cleanName.endsWith(".disabled") ? cleanName.slice(0, -9) : `${cleanName}.disabled`;
      const altExists = fs.existsSync(path.join(targetDir, altName));
      throw new PrismMcpError(
        "FILE_NOT_FOUND",
        `File '${cleanName}' not found in '${targetDir}'.`,
        altExists ? `Did you mean '${altName}'?` : listHintForFolder(folder)
      );
    }

    const currentlyDisabled = cleanName.endsWith(".disabled");
    const wantEnabled =
      action === "enable" ? true : action === "disable" ? false : currentlyDisabled;

    if ((wantEnabled && !currentlyDisabled) || (!wantEnabled && currentlyDisabled)) {
      return {
        instance_id: inst.summary.id,
        folder: resolved.folderLabel,
        old_filename: cleanName,
        new_filename: cleanName,
        old_path: oldPath,
        new_path: oldPath,
        enabled: wantEnabled,
        changed: false,
      };
    }

    const newFilename = wantEnabled ? cleanName.slice(0, -9) : `${cleanName}.disabled`;
    const newPath = ctx.assertWritePath(path.join(targetDir, newFilename));
    if (fs.existsSync(newPath)) {
      throw new PrismMcpError(
        "TARGET_EXISTS",
        `Cannot rename '${cleanName}' to '${newFilename}': destination '${newPath}' already exists.`,
        "Remove or rename the conflicting file first."
      );
    }

    try {
      fs.renameSync(oldPath, newPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      throw new PrismMcpError(
        code === "EBUSY" || code === "EPERM" || code === "EACCES" ? "FILE_LOCKED" : "FILESYSTEM_ERROR",
        `Failed renaming '${oldPath}' -> '${newPath}' (${code ?? "error"}): ${err instanceof Error ? err.message : String(err)}`,
        code === "EBUSY" || code === "EPERM"
          ? "The file may be locked by a running Minecraft JVM on Windows."
          : undefined
      );
    }

    return {
      instance_id: inst.summary.id,
      folder: resolved.folderLabel,
      old_filename: cleanName,
      new_filename: newFilename,
      old_path: oldPath,
      new_path: newPath,
      enabled: wantEnabled,
      changed: true,
    };
  }


export function deleteMod(
    ctx: ModsContext,
    instanceId: string,
    filename: string,
    options: {
      folder?: ModFolderKind;
      world?: string;
      dryRun?: boolean;
      permanent?: boolean;
      confirmName?: string;
    } = {}
  ): {
    dry_run: boolean;
    deleted: boolean;
    permanent: boolean;
    instance_id: string;
    folder: string;
    original_path: string;
    trash_path?: string;
    deleted_metadata: string[];
  } {
    const folder = options.folder ?? "mods";
    const dryRun = options.dryRun ?? true;
    const permanent = options.permanent ?? false;

    const inst = ctx.resolveInstance(instanceId);
    ctx.assertInstanceWritable(inst);
    const cleanName = ctx.assertSafeSingleSegment(filename, "filename");
    const resolved = resolveFolderTarget(ctx, inst, folder, options.world);
    const targetDir = resolved.targetDir;
    ctx.assertWritePath(targetDir);

    const sourcePath = ctx.assertWritePath(path.join(targetDir, cleanName));
    if (!fs.existsSync(sourcePath)) {
      throw new PrismMcpError(
        "FILE_NOT_FOUND",
        `File '${cleanName}' not found in '${targetDir}'.`,
        listHintForFolder(folder)
      );
    }
    const stat = fs.statSync(sourcePath);
    if (folder !== "resourcepacks" && folder !== "shaderpacks" && folder !== "datapacks" && !stat.isFile()) {
      throw new PrismMcpError("INVALID_TARGET", `'${sourcePath}' is not a mod file.`);
    }

    if (permanent) {
      if (dryRun !== false) {
        throw new PrismMcpError(
          "CONFIRMATION_REQUIRED",
          "permanent=true requires dry_run=false and confirm_name matching the filename exactly."
        );
      }
      if (options.confirmName !== cleanName) {
        throw new PrismMcpError(
          "CONFIRMATION_MISMATCH",
          `Permanent delete aborted: confirm_name must match '${cleanName}' exactly.`
        );
      }
    }

    const metaFiles = ctx.findAssociatedPackwizFiles(targetDir, folder, cleanName);

    if (dryRun) {
      const plannedTrashDir = path.join(
        ctx.dataDir,
        ".prism-mcp-trash",
        `<ISO-timestamp>-${cleanName}`
      );
      return {
        dry_run: true,
        deleted: false,
        permanent: false,
        instance_id: inst.summary.id,
        folder: resolved.folderLabel,
        original_path: sourcePath,
        trash_path: path.join(plannedTrashDir, cleanName),
        deleted_metadata: metaFiles,
      };
    }

    if (permanent) {
      fs.rmSync(sourcePath, { recursive: stat.isDirectory(), force: false });
      for (const mf of metaFiles) {
        ctx.assertWritePath(mf);
        if (fs.existsSync(mf)) fs.rmSync(mf, { force: true });
      }
      return {
        dry_run: false,
        deleted: true,
        permanent: true,
        instance_id: inst.summary.id,
        folder: resolved.folderLabel,
        original_path: sourcePath,
        deleted_metadata: metaFiles,
      };
    }

    const trashDir = ctx.allocateTrashDir(cleanName);
    const trashTarget = ctx.assertWritePath(path.join(trashDir, cleanName));
    ctx.renameIntoTrash(sourcePath, trashTarget);

    const movedMeta: string[] = [];
    for (const mf of metaFiles) {
      if (!fs.existsSync(mf)) continue;
      const destMeta = ctx.assertWritePath(path.join(trashDir, path.basename(mf)));
      ctx.renameIntoTrash(mf, destMeta);
      movedMeta.push(destMeta);
    }

    return {
      dry_run: false,
      deleted: true,
      permanent: false,
      instance_id: inst.summary.id,
      folder: resolved.folderLabel,
      original_path: sourcePath,
      trash_path: trashTarget,
      deleted_metadata: movedMeta,
    };
  }

export async function installLocalDatapack(
    ctx: ModsContext,options: {
    instanceId: string;
    world?: string;
    localPath: string;
    replace?: boolean;
    dryRun?: boolean;
  }): Promise<{
    dry_run: boolean;
    installed: boolean;
    source_type: "local";
    instance_id: string;
    scope: "global" | "world";
    world: string | null;
    global_datapacks_enabled: boolean | null;
    folder: string;
    source_path: string;
    target_path: string;
    filename: string;
    size_bytes: number;
    sha512: string;
    pack_format?: number;
    description?: string;
    existing_files: string[];
    trashed_files?: Array<{ original_path: string; trash_path?: string; trashed_metadata: string[] }>;
  }> {
    const target = resolveDatapackTarget(ctx, options.instanceId, options.world);
    ctx.assertInstanceWritable(target.inst);
    ctx.assertWritePath(target.targetDir);

    const srcTrimmed = options.localPath.trim();
    const resolvedLocal = path.isAbsolute(srcTrimmed)
      ? path.resolve(srcTrimmed)
      : path.resolve(ctx.dataDir, srcTrimmed);
    const safeSourcePath = ctx.assertReadPath(resolvedLocal);
    if (!fs.existsSync(safeSourcePath) || !fs.statSync(safeSourcePath).isFile()) {
      throw new PrismMcpError("FILE_NOT_FOUND", `Local datapack archive '${safeSourcePath}' not found.`);
    }

    const safeFilename = ctx.assertSafeSingleSegment(path.basename(safeSourcePath), "datapack filename");
    if (!safeFilename.toLowerCase().endsWith(".zip")) {
      throw new PrismMcpError(
        "INVALID_DATAPACK",
        `Local datapack '${safeFilename}' must be a .zip archive.`
      );
    }

    // Validate zip structure and path traversal / symlinks, then verify pack.mcmeta
    await inspectZipArchive(safeSourcePath, (entryPath) => entryPath === "pack.mcmeta");
    const mcmeta = await readPackMcmeta(safeSourcePath, false);
    if (!mcmeta) {
      throw new PrismMcpError(
        "INVALID_DATAPACK",
        `Local archive '${safeFilename}' does not contain a valid pack.mcmeta.`
      );
    }

    const buf = fs.readFileSync(safeSourcePath);
    const sha512 = crypto.createHash("sha512").update(buf).digest("hex");
    const targetPath = ctx.assertWritePath(path.join(target.targetDir, safeFilename));
    const existingFiles: string[] = [];
    for (const candidate of [safeFilename, `${safeFilename}.disabled`]) {
      const p = ctx.assertWritePath(path.join(target.targetDir, candidate));
      if (fs.existsSync(p)) existingFiles.push(candidate);
    }

    const dryRun = options.dryRun ?? true;
    const replace = options.replace ?? false;
    if (!dryRun && existingFiles.length > 0 && !replace) {
      throw new PrismMcpError(
        "FILE_EXISTS",
        `Datapack '${existingFiles.join(", ")}' already exists in '${target.targetDir}'.`,
        "Pass replace=true to move old file(s) to trash and install the replacement."
      );
    }

    if (dryRun) {
      return {
        dry_run: true,
        installed: false,
        source_type: "local",
        instance_id: target.inst.summary.id,
        scope: target.scope,
        world: target.worldFolder ?? null,
        global_datapacks_enabled: target.globalEnabled ?? null,
        folder: target.folderLabel,
        source_path: safeSourcePath,
        target_path: targetPath,
        filename: safeFilename,
        size_bytes: buf.length,
        sha512,
        pack_format: mcmeta.pack_format,
        description: mcmeta.description,
        existing_files: existingFiles,
      };
    }

    fs.mkdirSync(target.targetDir, { recursive: true });
    const tmpPath = ctx.assertWritePath(
      path.join(target.targetDir, `.prism-mcp-local-${crypto.randomUUID()}.tmp`)
    );
    const trashedFiles: Array<{ original_path: string; trash_path?: string; trashed_metadata: string[] }> = [];
    try {
      fs.copyFileSync(safeSourcePath, tmpPath);
      if (replace) {
        for (const existing of existingFiles) {
          const trashed = deleteMod(ctx, target.inst.summary.id, existing, {
            folder: "datapacks",
            world: target.worldFolder,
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
      if (fs.existsSync(targetPath)) {
        throw new PrismMcpError("FILE_EXISTS", `Target file '${targetPath}' appeared concurrently.`);
      }
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }

    return {
      dry_run: false,
      installed: true,
      source_type: "local",
      instance_id: target.inst.summary.id,
      scope: target.scope,
      world: target.worldFolder ?? null,
      global_datapacks_enabled: target.globalEnabled ?? null,
      folder: target.folderLabel,
      source_path: safeSourcePath,
      target_path: targetPath,
      filename: safeFilename,
      size_bytes: buf.length,
      sha512,
      pack_format: mcmeta.pack_format,
      description: mcmeta.description,
      existing_files: existingFiles,
      trashed_files: trashedFiles,
    };
  }

