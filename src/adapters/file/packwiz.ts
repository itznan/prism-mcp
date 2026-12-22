import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../../errors.js";
import {
  derivePackwizSlug,
  ModrinthPackwizWriteInput,
  PackwizIndexMeta,
  parsePackwizToml,
  serializeModrinthPackwizToml,
  setPackwizTomlLockUpdate,
} from "../../parsers/packwiz.js";
import {
  DiscoveredInstance,
  FileAdapterGuardContext,
  ModFolderKind,
  PackwizEntryRecord,
} from "./types.js";

export interface PackwizContext
  extends Pick<FileAdapterGuardContext, "dataDir" | "assertReadPath" | "assertWritePath" | "assertSafeSingleSegment"> {
  resolveInstance: (instanceId: string) => DiscoveredInstance;
  assertInstanceWritable: (inst: DiscoveredInstance) => void;
  resolveFolderTarget: (
    inst: DiscoveredInstance,
    folder: ModFolderKind,
    world?: string
  ) => {
    targetDir: string;
    folderLabel: string;
    scope?: "global" | "world";
    worldFolder?: string;
  };
  listHintForFolder: (folder: ModFolderKind) => string;
  allocateTrashDir: (labelName: string) => string;
  renameIntoTrash: (sourcePath: string, trashDestPath: string) => void;
}

export function loadPackwizIndexMap(
    ctx: PackwizContext,indexDir: string): Map<string, PackwizIndexMeta> {
    const byFilename = new Map<string, PackwizIndexMeta>();
    if (!fs.existsSync(indexDir)) return byFilename;

    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(indexDir, { withFileTypes: true });
    } catch {
      return byFilename;
    }

    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".pw.toml")) continue;
      try {
        const meta = parsePackwizToml(fs.readFileSync(path.join(indexDir, f.name), "utf8"));
        if (meta?.filename) {
          byFilename.set(meta.filename, meta);
        }
      } catch {
        // Ignore invalid metadata
      }
    }
    return byFilename;
  }


export function getPackwizIndexDir(
    targetDir: string,
    folder: ModFolderKind
  ): string {
    return folder === "shaderpacks" ? targetDir : path.join(targetDir, ".index");
  }

export function setPackwizLockUpdate(
    ctx: PackwizContext,options: {
    instanceId: string;
    folder: ModFolderKind;
    world?: string;
    filename: string;
    action: "lock" | "unlock" | "toggle";
    dryRun?: boolean;
  }): {
    dry_run: boolean;
    changed: boolean;
    instance_id: string;
    folder: string;
    metadata_path: string;
    filename: string | null;
    previous_locked: boolean;
    locked: boolean;
  } {
    const inst = ctx.resolveInstance(options.instanceId);
    ctx.assertInstanceWritable(inst);
    const resolved = ctx.resolveFolderTarget(inst, options.folder, options.world);
    const targetDir = resolved.targetDir;
    ctx.assertWritePath(targetDir);

    const needle = options.filename.trim();
    const entries = listPackwizEntries(ctx, targetDir, options.folder);
    const matched = entries.find(
      (e) => e.installedFilename === needle || e.meta.filename === needle || e.slug === needle
    );
    if (!matched) {
      throw new PrismMcpError(
        "MOD_METADATA_NOT_FOUND",
        `No Packwiz .pw.toml metadata matching '${options.filename}' found in '${resolved.folderLabel}'.`,
        ctx.listHintForFolder(options.folder)
      );
    }

    ctx.assertWritePath(matched.metadataPath);
    const prevLocked = matched.meta.lockUpdate === true;
    const nextLocked = options.action === "lock" ? true : options.action === "unlock" ? false : !prevLocked;
    const changed = prevLocked !== nextLocked;

    if (!(options.dryRun ?? true) && changed) {
      const updatedToml = setPackwizTomlLockUpdate(fs.readFileSync(matched.metadataPath, "utf8"), nextLocked);
      const tmpPath = ctx.assertWritePath(
        path.join(path.dirname(matched.metadataPath), `.${matched.metadataFilename}.${crypto.randomUUID()}.tmp`)
      );
      try {
        fs.writeFileSync(tmpPath, updatedToml, "utf8");
        fs.renameSync(tmpPath, matched.metadataPath);
      } catch (err) {
        try {
          if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }
    }

    return {
      dry_run: options.dryRun ?? true,
      changed,
      instance_id: inst.summary.id,
      folder: resolved.folderLabel,
      metadata_path: matched.metadataPath,
      filename: matched.installedFilename ?? matched.meta.filename ?? null,
      previous_locked: prevLocked,
      locked: nextLocked,
    };
  }

export function resetPackwizMetadata(
    ctx: PackwizContext,options: {
    instanceId: string;
    folder: ModFolderKind;
    world?: string;
    filename: string;
    dryRun?: boolean;
  }): {
    dry_run: boolean;
    reset: boolean;
    instance_id: string;
    folder: string;
    original_metadata_paths: string[];
    trash_paths: string[];
  } {
    const inst = ctx.resolveInstance(options.instanceId);
    ctx.assertInstanceWritable(inst);
    const resolved = ctx.resolveFolderTarget(inst, options.folder, options.world);
    const targetDir = resolved.targetDir;
    ctx.assertWritePath(targetDir);

    const needle = options.filename.trim();
    const entries = listPackwizEntries(ctx, targetDir, options.folder);
    const matched = entries.filter(
      (e) => e.installedFilename === needle || e.meta.filename === needle || e.slug === needle
    );
    if (matched.length === 0) {
      throw new PrismMcpError(
        "MOD_METADATA_NOT_FOUND",
        `No Packwiz .pw.toml metadata matching '${options.filename}' found in '${resolved.folderLabel}'.`
      );
    }

    const dryRun = options.dryRun ?? true;
    const origPaths = matched.map((m) => ctx.assertWritePath(m.metadataPath));

    if (dryRun) {
      const plannedDir = path.join(ctx.dataDir, ".prism-mcp-trash", `<ISO-timestamp>-${derivePackwizSlug(needle)}-meta`);
      return {
        dry_run: true,
        reset: false,
        instance_id: inst.summary.id,
        folder: resolved.folderLabel,
        original_metadata_paths: origPaths,
        trash_paths: matched.map((m) => path.join(plannedDir, m.metadataFilename)),
      };
    }

    const trashDir = ctx.allocateTrashDir(`${derivePackwizSlug(needle)}-meta`);
    const trashPaths: string[] = [];
    for (const m of matched) {
      const dest = ctx.assertWritePath(path.join(trashDir, m.metadataFilename));
      ctx.renameIntoTrash(m.metadataPath, dest);
      trashPaths.push(dest);
    }

    return {
      dry_run: false,
      reset: true,
      instance_id: inst.summary.id,
      folder: resolved.folderLabel,
      original_metadata_paths: origPaths,
      trash_paths: trashPaths,
    };
  }

export function writePackwizModrinthMetadata(
    ctx: PackwizContext,options: {
    targetDir: string;
    folder: ModFolderKind;
    slug: string;
    entry: ModrinthPackwizWriteInput;
  }): string {
    const indexDir = ctx.assertWritePath(getPackwizIndexDir(options.targetDir, options.folder));
    fs.mkdirSync(indexDir, { recursive: true });

    const safeSlug = derivePackwizSlug(options.slug);
    const metaFilename = `${safeSlug}.pw.toml`;
    const finalPath = ctx.assertWritePath(path.join(indexDir, metaFilename));

    // Remove older Packwiz files in indexDir tracking the same Modrinth project or target filename
    for (const dirent of fs.readdirSync(indexDir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.endsWith(".pw.toml") || dirent.name === metaFilename) continue;
      const candidate = path.join(indexDir, dirent.name);
      try {
        const parsed = parsePackwizToml(fs.readFileSync(candidate, "utf8"));
        const sameModrinthProject =
          parsed?.provider === "modrinth" && parsed.projectId === options.entry.projectId;
        const sameTargetFile = parsed?.filename === options.entry.filename;
        if (sameModrinthProject || sameTargetFile) {
          ctx.assertWritePath(candidate);
          fs.rmSync(candidate, { force: true });
        }
      } catch {
        // Ignore unreadable unrelated toml
      }
    }

    const tmpPath = ctx.assertWritePath(path.join(indexDir, `.${metaFilename}.${crypto.randomUUID()}.tmp`));
    const content = serializeModrinthPackwizToml(options.entry);
    try {
      fs.writeFileSync(tmpPath, content, "utf8");
      fs.renameSync(tmpPath, finalPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
    return finalPath;
  }

export function listPackwizEntries(
    ctx: PackwizContext,
    targetDir: string,
    folder: ModFolderKind
  ): PackwizEntryRecord[] {
    ctx.assertReadPath(targetDir);
    const indexDir = getPackwizIndexDir(targetDir, folder);
    if (!fs.existsSync(indexDir)) return [];

    const out: PackwizEntryRecord[] = [];
    for (const f of fs.readdirSync(indexDir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".pw.toml")) continue;
      const full = path.join(indexDir, f.name);
      try {
        const meta = parsePackwizToml(fs.readFileSync(full, "utf8"));
        if (!meta) continue;
        let installedFilename: string | null = null;
        let enabled = true;
        if (meta.filename) {
          const safeBase = ctx.assertSafeSingleSegment(meta.filename, "packwiz filename");
          if (fs.existsSync(path.join(targetDir, safeBase))) {
            installedFilename = safeBase;
            enabled = true;
          } else if (fs.existsSync(path.join(targetDir, `${safeBase}.disabled`))) {
            installedFilename = `${safeBase}.disabled`;
            enabled = false;
          }
        }
        out.push({
          metadataPath: full,
          metadataFilename: f.name,
          slug: f.name.replace(/\.pw\.toml$/i, ""),
          meta,
          installedFilename,
          enabled,
        });
      } catch {
        // Ignore unreadable or invalid .pw.toml files
      }
    }
    out.sort((a, b) => a.slug.localeCompare(b.slug));
    return out;
  }

export function findInstalledFilesForProject(
    ctx: PackwizContext,
    targetDir: string,
    folder: ModFolderKind,
    projectId: string,
    targetFilename?: string
  ): string[] {
    ctx.assertWritePath(targetDir);
    if (!fs.existsSync(targetDir)) return [];

    const matched = new Set<string>();
    const indexDir = getPackwizIndexDir(targetDir, folder);
    if (fs.existsSync(indexDir)) {
      for (const f of fs.readdirSync(indexDir, { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith(".pw.toml")) continue;
        const full = path.join(indexDir, f.name);
        try {
          const meta = parsePackwizToml(fs.readFileSync(full, "utf8"));
          if (meta?.provider === "modrinth" && meta.projectId === projectId && meta.filename) {
            const baseFile = ctx.assertSafeSingleSegment(meta.filename, "packwiz filename");
            for (const candidate of [baseFile, `${baseFile}.disabled`]) {
              const candidatePath = ctx.assertWritePath(path.join(targetDir, candidate));
              if (fs.existsSync(candidatePath)) {
                matched.add(candidate);
              }
            }
          }
        } catch {
          // Ignore invalid or unsafe .pw.toml entries
        }
      }
    }

    if (targetFilename) {
      const safeTarget = ctx.assertSafeSingleSegment(targetFilename, "target filename");
      if (fs.existsSync(ctx.assertWritePath(path.join(targetDir, safeTarget)))) {
        matched.add(safeTarget);
      }
    }

    return Array.from(matched).sort();
  }

export function findAssociatedPackwizFiles(
    ctx: PackwizContext,
    targetDir: string,
    folder: ModFolderKind,
    filename: string
  ): string[] {
    const enabledName = filename.endsWith(".disabled") ? filename.slice(0, -9) : filename;
    const indexDir = getPackwizIndexDir(targetDir, folder);
    if (!fs.existsSync(indexDir)) return [];

    const matched: string[] = [];
    for (const f of fs.readdirSync(indexDir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".pw.toml")) continue;
      const full = path.join(indexDir, f.name);
      try {
        const meta = parsePackwizToml(fs.readFileSync(full, "utf8"));
        if (meta?.filename === enabledName || meta?.filename === filename) {
          matched.push(full);
        }
      } catch {
        // Ignore corrupt toml
      }
    }
    return matched;
  }

