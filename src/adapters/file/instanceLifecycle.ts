import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../../errors.js";
import { getIniValue, parseIni, removeIniKeys, serializeIni, setIniValue } from "../../parsers/ini.js";
import { MmcComponent, serializeMmcPack } from "../../parsers/mmcPack.js";
import { DiscoveredInstance, FileAdapterGuardContext, InstanceDirEntry } from "./types.js";

export interface InstanceLifecycleContext
  extends Pick<FileAdapterGuardContext, "dataDir" | "assertReadPath" | "assertWritePath" | "writeFileAtomic"> {
  getInstanceDirs: () => InstanceDirEntry[];
  getPrimaryInstanceDir: () => string;
  resolveInstance: (instanceId: string) => DiscoveredInstance;
  assertInstanceWritable: (inst: DiscoveredInstance) => void;
  deriveSafeInstanceId: (displayName: string) => string;
  checkInstanceIdCollision: (folderId: string) => void;
  movePathSafely: (sourcePath: string, destPath: string, actionLabel: string) => void;
  replaceInstanceIdInGroups: (oldId: string, newId: string) => boolean;
}

function copyDirFiltered(
    ctx: InstanceLifecycleContext,
    srcDir: string,
    destDir: string,
    excludedRelPrefixes: ReadonlySet<string>,
    relPrefix = ""
  ): { filesCopied: number; skippedSymlinks: number } {
    fs.mkdirSync(destDir, { recursive: true });
    let filesCopied = 0;
    let skippedSymlinks = 0;

    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const relLower = rel.toLowerCase();
      if (excludedRelPrefixes.has(relLower)) continue;

      if (entry.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }

      const srcChild = path.join(srcDir, entry.name);
      const destChild = ctx.assertWritePath(path.join(destDir, entry.name));

      if (entry.isDirectory()) {
        const sub = copyDirFiltered(ctx, srcChild, destChild, excludedRelPrefixes, rel);
        filesCopied += sub.filesCopied;
        skippedSymlinks += sub.skippedSymlinks;
      } else if (entry.isFile()) {
        fs.copyFileSync(srcChild, destChild);
        filesCopied++;
      }
    }

    return { filesCopied, skippedSymlinks };
  }

export function copyInstance(
    ctx: InstanceLifecycleContext,
    sourceInstanceId: string,
    options: {
      newName: string;
      includeSaves?: boolean;
      includeScreenshots?: boolean;
      includeLogs?: boolean;
      keepPlaytime?: boolean;
      dryRun?: boolean;
    }
  ): {
    dry_run: boolean;
    copied: boolean;
    source_instance_id: string;
    target_instance_id: string;
    target_name: string;
    target_instance_root: string;
    uuid?: string;
    options: {
      include_saves: boolean;
      include_screenshots: boolean;
      include_logs: boolean;
      keep_playtime: boolean;
    };
    excluded_paths: string[];
    files_copied?: number;
    skipped_symlinks?: number;
  } {
    const inst = ctx.resolveInstance(sourceInstanceId);
    ctx.assertReadPath(inst.instanceRoot);

    const displayName = options.newName.replace(/[\r\n\0]+/g, " ").trim().slice(0, 128);
    if (!displayName) {
      throw new PrismMcpError("INVALID_INSTANCE_NAME", "new_name must not be empty.");
    }

    const targetId = ctx.deriveSafeInstanceId(displayName);
    ctx.checkInstanceIdCollision(targetId);

    const primaryDir = ctx.getPrimaryInstanceDir();
    ctx.assertWritePath(primaryDir);
    const targetRoot = ctx.assertWritePath(path.join(primaryDir, targetId));

    const includeSaves = options.includeSaves ?? true;
    const includeScreenshots = options.includeScreenshots ?? true;
    const includeLogs = options.includeLogs ?? true;
    const keepPlaytime = options.keepPlaytime ?? true;
    const dryRun = options.dryRun ?? true;

    const gameFolderName = path.basename(inst.gameRoot);
    const excluded = new Set<string>([".tmp"]);
    const excludedDisplay: string[] = [];
    if (!includeSaves) {
      excluded.add(`${gameFolderName}/saves`.toLowerCase());
      excludedDisplay.push(`${gameFolderName}/saves`);
    }
    if (!includeScreenshots) {
      excluded.add(`${gameFolderName}/screenshots`.toLowerCase());
      excludedDisplay.push(`${gameFolderName}/screenshots`);
    }
    if (!includeLogs) {
      excluded.add(`${gameFolderName}/logs`.toLowerCase());
      excluded.add(`${gameFolderName}/crash-reports`.toLowerCase());
      excludedDisplay.push(`${gameFolderName}/logs`, `${gameFolderName}/crash-reports`);
    }

    if (dryRun) {
      return {
        dry_run: true,
        copied: false,
        source_instance_id: inst.summary.id,
        target_instance_id: targetId,
        target_name: displayName,
        target_instance_root: targetRoot,
        options: {
          include_saves: includeSaves,
          include_screenshots: includeScreenshots,
          include_logs: includeLogs,
          keep_playtime: keepPlaytime,
        },
        excluded_paths: excludedDisplay,
      };
    }

    const tmpBase = ctx.assertWritePath(path.join(primaryDir, ".tmp"));
    const stagingDir = ctx.assertWritePath(path.join(tmpBase, `prism-mcp-copy-${crypto.randomUUID()}`));
    const newUuid = crypto.randomUUID().replace(/-/g, "");

    try {
      const { filesCopied, skippedSymlinks } = copyDirFiltered(ctx, inst.instanceRoot, stagingDir, excluded);
      const stagedCfgPath = path.join(stagingDir, "instance.cfg");
      const doc = fs.existsSync(stagedCfgPath)
        ? parseIni(fs.readFileSync(stagedCfgPath, "utf8"))
        : parseIni("[General]\n");
      setIniValue(doc, "name", displayName, "General");
      setIniValue(doc, "uuid", newUuid, "General");
      removeIniKeys(doc, new Set(["shortcuts"]));
      if (!keepPlaytime) {
        setIniValue(doc, "lastLaunchTime", "0", "General");
        setIniValue(doc, "totalTimePlayed", "0", "General");
        setIniValue(doc, "lastTimePlayed", "0", "General");
      }
      fs.writeFileSync(stagedCfgPath, serializeIni(doc, true), "utf8");

      ctx.checkInstanceIdCollision(targetId);
      fs.renameSync(stagingDir, targetRoot);

      return {
        dry_run: false,
        copied: true,
        source_instance_id: inst.summary.id,
        target_instance_id: targetId,
        target_name: displayName,
        target_instance_root: targetRoot,
        uuid: newUuid,
        options: {
          include_saves: includeSaves,
          include_screenshots: includeScreenshots,
          include_logs: includeLogs,
          keep_playtime: keepPlaytime,
        },
        excluded_paths: excludedDisplay,
        files_copied: filesCopied,
        skipped_symlinks: skippedSymlinks,
      };
    } catch (err) {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

export function renameInstance(
    ctx: InstanceLifecycleContext,
    instanceId: string,
    options: {
      newName: string;
      renameFolder?: boolean;
      dryRun?: boolean;
    }
  ): {
    dry_run: boolean;
    renamed: boolean;
    changed: boolean;
    old_instance_id: string;
    new_instance_id: string;
    old_name: string;
    new_name: string;
    old_instance_root: string;
    new_instance_root: string;
    folder_renamed: boolean;
    groups_updated: boolean;
  } {
    const inst = ctx.resolveInstance(instanceId);
    ctx.assertInstanceWritable(inst);

    const displayName = options.newName.replace(/[\r\n\0]+/g, " ").trim().slice(0, 128);
    if (!displayName) {
      throw new PrismMcpError("INVALID_INSTANCE_NAME", "new_name must not be empty.");
    }

    const renameFolder = options.renameFolder ?? true;
    const dryRun = options.dryRun ?? true;
    const oldId = inst.summary.id;
    const oldRoot = inst.instanceRoot;
    const parentDir = path.dirname(oldRoot);

    let newId = oldId;
    let newRoot = oldRoot;
    if (renameFolder) {
      newId = ctx.deriveSafeInstanceId(displayName);
      newRoot = ctx.assertWritePath(path.join(parentDir, newId));
      if (newId !== oldId) {
        const isCaseOnlyRename =
          newId.toLowerCase() === oldId.toLowerCase() &&
          path.dirname(newRoot) === parentDir;
        if (!isCaseOnlyRename) {
          ctx.checkInstanceIdCollision(newId);
        } else {
          // Check collision in other instance dirs (excluding this instance's own directory)
          for (const d of ctx.getInstanceDirs()) {
            const candidate = path.join(d.dir, newId);
            if (path.normalize(d.dir) !== path.normalize(parentDir) && fs.existsSync(candidate)) {
              throw new PrismMcpError(
                "INSTANCE_EXISTS",
                `Instance folder '${newId}' already exists at '${candidate}'.`
              );
            }
          }
        }
      }
    }

    const nameChanged = inst.summary.name !== displayName;
    const folderChanged = oldRoot !== newRoot;
    const changed = nameChanged || folderChanged;

    if (dryRun || !changed) {
      return {
        dry_run: dryRun,
        renamed: !dryRun && changed,
        changed,
        old_instance_id: oldId,
        new_instance_id: newId,
        old_name: inst.summary.name,
        new_name: displayName,
        old_instance_root: oldRoot,
        new_instance_root: newRoot,
        folder_renamed: folderChanged,
        groups_updated: false,
      };
    }

    if (nameChanged) {
      const cfgPath = ctx.assertWritePath(path.join(oldRoot, "instance.cfg"));
      const doc = fs.existsSync(cfgPath) ? parseIni(fs.readFileSync(cfgPath, "utf8")) : parseIni("[General]\n");
      setIniValue(doc, "name", displayName, "General");
      ctx.writeFileAtomic(cfgPath, serializeIni(doc, true));
    }

    if (folderChanged) {
      if (newId.toLowerCase() === oldId.toLowerCase()) {
        const hopRoot = ctx.assertWritePath(path.join(parentDir, `.rename-hop-${crypto.randomUUID()}`));
        fs.renameSync(oldRoot, hopRoot);
        try {
          fs.renameSync(hopRoot, newRoot);
        } catch (err) {
          fs.renameSync(hopRoot, oldRoot);
          throw err;
        }
      } else {
        fs.renameSync(oldRoot, newRoot);
      }
    }

    const groupsUpdated = folderChanged ? ctx.replaceInstanceIdInGroups(oldId, newId) : false;

    return {
      dry_run: false,
      renamed: true,
      changed: true,
      old_instance_id: oldId,
      new_instance_id: newId,
      old_name: inst.summary.name,
      new_name: displayName,
      old_instance_root: oldRoot,
      new_instance_root: newRoot,
      folder_renamed: folderChanged,
      groups_updated: groupsUpdated,
    };
  }

export function getInstanceNotes(
    ctx: InstanceLifecycleContext,instanceId: string): {
    instance_id: string;
    notes: string;
    instance_cfg_notes: string;
    notes_txt_exists: boolean;
    notes_txt: string | null;
  } {
    const inst = ctx.resolveInstance(instanceId);
    const cfgNotes = inst.configMap.notes ?? "";
    const notesTxtPath = ctx.assertReadPath(path.join(inst.instanceRoot, "notes.txt"));
    let notesTxt: string | null = null;
    let notesTxtExists = false;
    if (fs.existsSync(notesTxtPath) && fs.statSync(notesTxtPath).isFile()) {
      notesTxtExists = true;
      notesTxt = fs.readFileSync(notesTxtPath, "utf8");
    }
    return {
      instance_id: inst.summary.id,
      notes: cfgNotes || notesTxt || "",
      instance_cfg_notes: cfgNotes,
      notes_txt_exists: notesTxtExists,
      notes_txt: notesTxt,
    };
  }

export function updateInstanceNotes(
    ctx: InstanceLifecycleContext,
    instanceId: string,
    options: {
      notes: string;
      storage?: "both" | "instance_cfg" | "notes_txt";
      dryRun?: boolean;
    }
  ): {
    dry_run: boolean;
    updated: boolean;
    instance_id: string;
    storage: "both" | "instance_cfg" | "notes_txt";
    notes_length: number;
    updated_files: string[];
  } {
    const inst = ctx.resolveInstance(instanceId);
    ctx.assertInstanceWritable(inst);
    const storage = options.storage ?? "both";
    const dryRun = options.dryRun ?? true;

    const cfgPath = ctx.assertWritePath(path.join(inst.instanceRoot, "instance.cfg"));
    const notesTxtPath = ctx.assertWritePath(path.join(inst.instanceRoot, "notes.txt"));
    const targets: string[] = [];
    if (storage === "both" || storage === "instance_cfg") targets.push(cfgPath);
    if (storage === "both" || storage === "notes_txt") targets.push(notesTxtPath);

    if (!dryRun) {
      if (storage === "both" || storage === "instance_cfg") {
        const doc = fs.existsSync(cfgPath) ? parseIni(fs.readFileSync(cfgPath, "utf8")) : parseIni("[General]\n");
        setIniValue(doc, "notes", options.notes, "General");
        ctx.writeFileAtomic(cfgPath, serializeIni(doc, true));
      }
      if (storage === "both" || storage === "notes_txt") {
        ctx.writeFileAtomic(notesTxtPath, options.notes);
      }
    }

    return {
      dry_run: dryRun,
      updated: !dryRun,
      instance_id: inst.summary.id,
      storage,
      notes_length: options.notes.length,
      updated_files: targets,
    };
  }


export function createInstanceAtomic(
    ctx: InstanceLifecycleContext,params: {
    displayName: string;
    folderId: string;
    components: MmcComponent[];
    extraCfg?: Record<string, string>;
  }): {
    instance_id: string;
    instance_root: string;
    uuid: string;
    changed_paths: string[];
  } {
    const primaryDir = ctx.getPrimaryInstanceDir();
    ctx.assertWritePath(primaryDir);
    ctx.checkInstanceIdCollision(params.folderId);

    const targetRoot = ctx.assertWritePath(path.join(primaryDir, params.folderId));
    const tmpBase = ctx.assertWritePath(path.join(primaryDir, ".tmp"));
    const stagingDir = ctx.assertWritePath(path.join(tmpBase, `prism-mcp-${crypto.randomUUID()}`));
    const uuid = crypto.randomUUID().replace(/-/g, "");

    fs.mkdirSync(stagingDir, { recursive: true });
    try {
      const cfgLines: Record<string, string> = {
        ConfigVersion: "1.3",
        InstanceType: "OneSix",
        name: params.displayName,
        uuid,
        ...(params.extraCfg ?? {}),
      };
      const doc = parseIni("[General]\n");
      for (const [k, v] of Object.entries(cfgLines)) {
        setIniValue(doc, k, v, "General");
      }

      const cfgPath = path.join(stagingDir, "instance.cfg");
      const packPath = path.join(stagingDir, "mmc-pack.json");
      const mcDir = path.join(stagingDir, "minecraft");

      fs.writeFileSync(cfgPath, serializeIni(doc, true), "utf8");
      fs.writeFileSync(
        packPath,
        serializeMmcPack({ formatVersion: 1, components: params.components }),
        "utf8"
      );
      fs.mkdirSync(mcDir, { recursive: true });

      ctx.checkInstanceIdCollision(params.folderId);
      fs.renameSync(stagingDir, targetRoot);

      return {
        instance_id: params.folderId,
        instance_root: targetRoot,
        uuid,
        changed_paths: [
          targetRoot,
          path.join(targetRoot, "instance.cfg"),
          path.join(targetRoot, "mmc-pack.json"),
          path.join(targetRoot, "minecraft"),
        ],
      };
    } catch (err) {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }
