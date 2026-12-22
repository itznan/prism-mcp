import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../../errors.js";
import { parseIni, serializeIni, setIniValue } from "../../parsers/ini.js";
import { KnownModLoader, MmcComponent } from "../../parsers/mmcPack.js";
import { assertWithinRoots } from "../../safety/pathGuard.js";
import {
  DiscoveredInstance,
  FileAdapterGuardContext,
  InstanceDetail,
  TrashedInstanceEntry,
} from "./types.js";

export interface TrashContext extends FileAdapterGuardContext {
  resolveInstance: (instanceId: string) => DiscoveredInstance;
  assertInstanceWritable: (inst: DiscoveredInstance) => void;
  getInstanceDetail: (instanceId: string) => InstanceDetail;
  readInstanceMetadataDir: (dirPath: string) => {
    configMap: Record<string, string>;
    components: MmcComponent[];
    versions: { mcVersion: string | null; loader: KnownModLoader; loaderVersion: string | null };
  } | null;
  deriveSafeInstanceId: (displayName: string) => string;
  checkInstanceIdCollision: (folderId: string) => void;
  getPrimaryInstanceDir: () => string;
}

export function movePathSafely(
  ctx: Pick<FileAdapterGuardContext, "assertWritePath">,
  sourcePath: string,
  destPath: string,
  actionLabel: string
): void {
  ctx.assertWritePath(sourcePath);
  ctx.assertWritePath(destPath);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    fs.renameSync(sourcePath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EXDEV") {
      throw new PrismMcpError(
        "CROSS_FILESYSTEM_TRASH",
        `Cannot ${actionLabel} '${sourcePath}' -> '${destPath}' across filesystems (EXDEV).`,
        "Keep InstanceDir on the same filesystem as PRISM_DATA_DIR."
      );
    }
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
      throw new PrismMcpError(
        "FILE_LOCKED",
        `Failed to ${actionLabel} '${sourcePath}' (${code}): file or folder may be locked by a running game or Prism process.`,
        "Close Minecraft / Prism Launcher and retry."
      );
    }
    throw new PrismMcpError(
      "FILESYSTEM_ERROR",
      `Failed to ${actionLabel} '${sourcePath}' -> '${destPath}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function renameIntoTrash(
  ctx: Pick<FileAdapterGuardContext, "assertWritePath">,
  sourcePath: string,
  trashDestPath: string
): void {
  movePathSafely(ctx, sourcePath, trashDestPath, "move to trash");
}

export function allocateTrashDir(
  ctx: Pick<FileAdapterGuardContext, "dataDir" | "assertWritePath">,
  labelName: string
): string {
  const safeLabel = labelName.replace(/[<>:"/\\|?*\r\n\0]/g, "_").slice(0, 64) || "item";
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const trashRoot = path.join(ctx.dataDir, ".prism-mcp-trash");
  ctx.assertWritePath(trashRoot);

  let candidate = path.join(trashRoot, `${ts}-${safeLabel}`);
  let idx = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(trashRoot, `${ts}-${safeLabel}-${idx++}`);
  }
  return ctx.assertWritePath(candidate);
}

export function deleteInstance(
  ctx: TrashContext,
  instanceId: string,
  options: {
    dryRun?: boolean;
    permanent?: boolean;
    confirmName?: string;
  } = {}
): {
  dry_run: boolean;
  deleted: boolean;
  permanent: boolean;
  instance_id: string;
  instance_root: string;
  trash_path?: string;
  mod_count: number;
  world_count: number;
} {
  const dryRun = options.dryRun ?? true;
  const permanent = options.permanent ?? false;

  const inst = ctx.resolveInstance(instanceId);
  ctx.assertInstanceWritable(inst);
  const detail = ctx.getInstanceDetail(inst.summary.id);

  if (permanent) {
    if (dryRun !== false) {
      throw new PrismMcpError(
        "CONFIRMATION_REQUIRED",
        "permanent=true requires dry_run=false and confirm_name matching the instance id or name."
      );
    }
    if (options.confirmName !== inst.summary.id && options.confirmName !== inst.summary.name) {
      throw new PrismMcpError(
        "CONFIRMATION_MISMATCH",
        `Permanent delete aborted: confirm_name must match instance id '${inst.summary.id}' or name '${inst.summary.name}'.`
      );
    }
  }

  if (dryRun) {
    const plannedTrashPath = path.join(
      ctx.dataDir,
      ".prism-mcp-trash",
      `<ISO-timestamp>-${inst.summary.id}`
    );
    return {
      dry_run: true,
      deleted: false,
      permanent: false,
      instance_id: inst.summary.id,
      instance_root: inst.instanceRoot,
      trash_path: plannedTrashPath,
      mod_count: detail.counts.mods,
      world_count: detail.counts.worlds,
    };
  }

  if (permanent) {
    ctx.assertWritePath(inst.instanceRoot);
    fs.rmSync(inst.instanceRoot, { recursive: true, force: false });
    return {
      dry_run: false,
      deleted: true,
      permanent: true,
      instance_id: inst.summary.id,
      instance_root: inst.instanceRoot,
      mod_count: detail.counts.mods,
      world_count: detail.counts.worlds,
    };
  }

  const trashTarget = allocateTrashDir(ctx, inst.summary.id);
  renameIntoTrash(ctx, inst.instanceRoot, trashTarget);
  return {
    dry_run: false,
    deleted: true,
    permanent: false,
    instance_id: inst.summary.id,
    instance_root: inst.instanceRoot,
    trash_path: trashTarget,
    mod_count: detail.counts.mods,
    world_count: detail.counts.worlds,
  };
}

export function listTrashedInstances(ctx: TrashContext): TrashedInstanceEntry[] {
  const trashRoot = path.join(ctx.dataDir, ".prism-mcp-trash");
  ctx.assertReadPath(trashRoot);
  if (!fs.existsSync(trashRoot)) return [];

  const dirEntries = fs.readdirSync(trashRoot, { withFileTypes: true });
  const dirNameSet = new Set(dirEntries.map((d) => d.name));
  const results: Array<TrashedInstanceEntry & { sortIdx: number }> = [];

  for (const entry of dirEntries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const trashPath = ctx.assertReadPath(assertWithinRoots(path.join(trashRoot, entry.name), [trashRoot]));
    const parsed = ctx.readInstanceMetadataDir(trashPath);
    if (!parsed) continue;

    const stat = fs.statSync(trashPath);
    let deletedMs = Math.floor(stat.mtimeMs);
    let deletedAt = new Date(deletedMs).toISOString();
    let originalId = parsed.configMap.name || entry.name;
    let sortIdx = 0;

    const match = entry.name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-(.+)$/);
    if (match) {
      const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
      const ms = Date.parse(iso);
      if (Number.isFinite(ms)) {
        deletedMs = ms;
        deletedAt = iso;
      }
      let labelPart = match[6];
      const tsPrefix = entry.name.slice(0, entry.name.length - labelPart.length);
      const dupMatch = labelPart.match(/^(.*)-(\d+)$/);
      if (dupMatch && dirNameSet.has(`${tsPrefix}${dupMatch[1]}`)) {
        labelPart = dupMatch[1];
        sortIdx = Number(dupMatch[2]) || 0;
      }
      originalId = labelPart || originalId;
    }

    results.push({
      trash_id: entry.name,
      trash_path: trashPath,
      original_id: originalId,
      name: parsed.configMap.name || originalId,
      uuid: parsed.configMap.uuid || null,
      mc_version: parsed.versions.mcVersion,
      loader: parsed.versions.loader,
      loader_version: parsed.versions.loaderVersion,
      deleted_at: deletedAt,
      deleted_ms: deletedMs,
      sortIdx,
    });
  }

  results.sort((a, b) => {
    if (b.deleted_ms !== a.deleted_ms) return b.deleted_ms - a.deleted_ms;
    if (b.sortIdx !== a.sortIdx) return b.sortIdx - a.sortIdx;
    return b.trash_id.localeCompare(a.trash_id);
  });

  return results.map(({ sortIdx: _idx, ...rest }) => rest);
}

export function restoreInstance(
  ctx: TrashContext,
  options: {
    trashId?: string;
    newName?: string;
    dryRun?: boolean;
  } = {}
): {
  dry_run: boolean;
  restored: boolean;
  trash_id: string;
  trash_path: string;
  target_instance_id: string;
  target_instance_root: string;
  name: string;
  mc_version: string | null;
  loader: KnownModLoader;
} {
  const entries = listTrashedInstances(ctx);
  if (entries.length === 0) {
    throw new PrismMcpError(
      "TRASH_EMPTY",
      "No trashed instances found in '.prism-mcp-trash/'.",
      "Use delete_instance with permanent=false first, or verify PRISM_DATA_DIR."
    );
  }

  let chosen: TrashedInstanceEntry;
  if (options.trashId !== undefined && options.trashId.trim() !== "") {
    const cleanTrashId = ctx.assertSafeSingleSegment(options.trashId.trim(), "trash_id");
    const found = entries.find((e) => e.trash_id === cleanTrashId);
    if (!found) {
      throw new PrismMcpError(
        "TRASH_ITEM_NOT_FOUND",
        `Trashed instance '${cleanTrashId}' not found in '.prism-mcp-trash/'.`,
        "Call list_trashed_instances to inspect available trash_id entries."
      );
    }
    chosen = found;
  } else {
    chosen = entries[0];
  }

  const customName = options.newName?.replace(/[\r\n\0]+/g, " ").trim().slice(0, 128);
  if (options.newName !== undefined && !customName) {
    throw new PrismMcpError("INVALID_INSTANCE_NAME", "new_name must not be empty.");
  }
  const finalName = customName || chosen.name;
  const targetId = customName
    ? ctx.deriveSafeInstanceId(customName)
    : ctx.deriveSafeInstanceId(chosen.original_id);
  ctx.checkInstanceIdCollision(targetId);

  const primaryDir = ctx.getPrimaryInstanceDir();
  ctx.assertWritePath(primaryDir);
  const destRoot = ctx.assertWritePath(path.join(primaryDir, targetId));
  const dryRun = options.dryRun ?? true;

  if (dryRun) {
    return {
      dry_run: true,
      restored: false,
      trash_id: chosen.trash_id,
      trash_path: chosen.trash_path,
      target_instance_id: targetId,
      target_instance_root: destRoot,
      name: finalName,
      mc_version: chosen.mc_version,
      loader: chosen.loader,
    };
  }

  ctx.checkInstanceIdCollision(targetId);
  movePathSafely(ctx, chosen.trash_path, destRoot, "restore");

  if (customName) {
    const cfgPath = ctx.assertWritePath(path.join(destRoot, "instance.cfg"));
    if (fs.existsSync(cfgPath)) {
      const doc = parseIni(fs.readFileSync(cfgPath, "utf8"));
      setIniValue(doc, "name", finalName, "General");
      ctx.writeFileAtomic(cfgPath, serializeIni(doc, true));
    }
  }

  return {
    dry_run: false,
    restored: true,
    trash_id: chosen.trash_id,
    trash_path: chosen.trash_path,
    target_instance_id: targetId,
    target_instance_root: destRoot,
    name: finalName,
    mc_version: chosen.mc_version,
    loader: chosen.loader,
  };
}
