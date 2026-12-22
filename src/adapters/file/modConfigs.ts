import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { PrismMcpError } from "../../errors.js";
import { assertWithinRoots } from "../../safety/pathGuard.js";
import { redactLogText } from "../../safety/secretGuard.js";
import {
  DiscoveredInstance,
  FileAdapterGuardContext,
  ModConfigFileEntry,
} from "./types.js";

const MAX_CONFIG_READ_BYTES = 1024 * 1024;
const ALLOWED_MOD_CONFIG_EXTENSIONS = new Set([
  ".toml",
  ".json",
  ".json5",
  ".cfg",
  ".properties",
  ".yaml",
  ".yml",
]);

export interface ModConfigsContext
  extends Pick<FileAdapterGuardContext, "assertReadPath" | "assertWritePath" | "writeFileAtomic"> {
  resolveInstance: (instanceId: string) => DiscoveredInstance;
  assertInstanceWritable: (inst: DiscoveredInstance) => void;
  assertNoSymlinkInside: (rootDir: string, targetPath: string) => void;
  allocateTrashDir: (labelName: string) => string;
  renameIntoTrash: (sourcePath: string, trashDestPath: string) => void;
}

function resolveModConfigPath(
    ctx: ModConfigsContext,
    inst: DiscoveredInstance,
    relativePath: string,
    forWrite: boolean
  ): { configDir: string; fullPath: string; normalizedRel: string; ext: string } {
    const clean = relativePath.trim();
    if (!clean || clean.includes("\0") || path.isAbsolute(clean) || /^[a-zA-Z]:/.test(clean)) {
      throw new PrismMcpError("PATH_TRAVERSAL", `Config file path '${relativePath}' must be relative to minecraft/config/.`);
    }
    const segments = clean.split(/[\\/]+/);
    if (segments.some((s) => s === "" || s === "." || s === "..")) {
      throw new PrismMcpError("PATH_TRAVERSAL", `Invalid relative config path '${relativePath}'.`);
    }
    const normalizedRel = segments.join("/");
    const ext = path.extname(normalizedRel).toLowerCase();
    if (!ALLOWED_MOD_CONFIG_EXTENSIONS.has(ext)) {
      throw new PrismMcpError(
        "UNSUPPORTED_CONFIG_TYPE",
        `Unsupported config file extension '${ext || "(none)"}'. Allowed: ${Array.from(ALLOWED_MOD_CONFIG_EXTENSIONS).join(", ")}.`
      );
    }

    const configDir = path.join(inst.gameRoot, "config");
    const candidate = path.resolve(configDir, ...segments);
    const guarded = forWrite
      ? ctx.assertWritePath(assertWithinRoots(candidate, [configDir]))
      : ctx.assertReadPath(assertWithinRoots(candidate, [configDir]));
    ctx.assertNoSymlinkInside(configDir, guarded);
    return { configDir, fullPath: guarded, normalizedRel, ext };
  }

export function listModConfigs(
    ctx: ModConfigsContext,
    instanceId: string,
    options: { search?: string } = {}
  ): ModConfigFileEntry[] {
    const inst = ctx.resolveInstance(instanceId);
    const configDir = path.join(inst.gameRoot, "config");
    ctx.assertReadPath(configDir);
    if (!fs.existsSync(configDir)) return [];

    const searchLower = options.search?.trim().toLowerCase();
    const out: ModConfigFileEntry[] = [];

    const walk = (dir: string, relPrefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full, rel);
          continue;
        }
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (!ALLOWED_MOD_CONFIG_EXTENSIONS.has(ext)) continue;
        if (searchLower && !rel.toLowerCase().includes(searchLower)) continue;
        const st = fs.statSync(full);
        out.push({
          relative_path: rel,
          extension: ext,
          size_bytes: st.size,
          modified_ms: Math.floor(st.mtimeMs),
        });
      }
    };

    walk(configDir, "");
    out.sort((a, b) => a.relative_path.localeCompare(b.relative_path));
    return out;
  }

export function readModConfig(
    ctx: ModConfigsContext,
    instanceId: string,
    relativePath: string,
    maxBytes = 262144
  ): {
    instance_id: string;
    file: string;
    extension: string;
    size_bytes: number;
    truncated: boolean;
    redactions_applied: number;
    content: string;
  } {
    const inst = ctx.resolveInstance(instanceId);
    const { fullPath, normalizedRel, ext } = resolveModConfigPath(ctx, inst, relativePath, false);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new PrismMcpError(
        "FILE_NOT_FOUND",
        `Config file '${normalizedRel}' not found in '${inst.summary.id}'.`,
        "Call list_mod_configs to see available config files."
      );
    }
    const stat = fs.statSync(fullPath);
    const cap = Math.min(Math.max(maxBytes, 256), MAX_CONFIG_READ_BYTES);
    let rawText: string;
    let truncated = false;
    if (stat.size > cap) {
      const buf = Buffer.allocUnsafe(cap);
      const fd = fs.openSync(fullPath, "r");
      try {
        fs.readSync(fd, buf, 0, cap, 0);
      } finally {
        fs.closeSync(fd);
      }
      rawText = buf.toString("utf8");
      truncated = true;
    } else {
      rawText = fs.readFileSync(fullPath, "utf8");
    }
    const redacted = redactLogText(rawText);
    return {
      instance_id: inst.summary.id,
      file: normalizedRel,
      extension: ext,
      size_bytes: stat.size,
      truncated,
      redactions_applied: redacted.redactionsApplied,
      content: redacted.text,
    };
  }

export function writeModConfig(
    ctx: ModConfigsContext,
    instanceId: string,
    relativePath: string,
    options: {
      content: string;
      createIfMissing?: boolean;
      validateSyntax?: boolean;
      dryRun?: boolean;
    }
  ): {
    dry_run: boolean;
    written: boolean;
    created: boolean;
    instance_id: string;
    file: string;
    path: string;
    bytes: number;
    backup_trash_path?: string;
  } {
    const inst = ctx.resolveInstance(instanceId);
    ctx.assertInstanceWritable(inst);
    const { fullPath, normalizedRel, ext } = resolveModConfigPath(ctx, inst, relativePath, true);
    const exists = fs.existsSync(fullPath);
    if (exists && !fs.statSync(fullPath).isFile()) {
      throw new PrismMcpError("INVALID_TARGET", `'${fullPath}' exists and is not a regular file.`);
    }
    if (!exists && options.createIfMissing === false) {
      throw new PrismMcpError("FILE_NOT_FOUND", `Config file '${normalizedRel}' does not exist and create_if_missing=false.`);
    }
    const byteLen = Buffer.byteLength(options.content, "utf8");
    if (byteLen > MAX_CONFIG_READ_BYTES) {
      throw new PrismMcpError("CONFIG_TOO_LARGE", `Config content (${byteLen} bytes) exceeds 1 MiB safety limit.`);
    }

    if (options.validateSyntax ?? true) {
      if (ext === ".json") {
        try {
          JSON.parse(options.content);
        } catch (err) {
          throw new PrismMcpError(
            "INVALID_CONFIG_SYNTAX",
            `Invalid JSON in '${normalizedRel}': ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else if (ext === ".toml") {
        try {
          parseToml(options.content);
        } catch (err) {
          throw new PrismMcpError(
            "INVALID_CONFIG_SYNTAX",
            `Invalid TOML in '${normalizedRel}': ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    const dryRun = options.dryRun ?? true;
    if (dryRun) {
      return {
        dry_run: true,
        written: false,
        created: !exists,
        instance_id: inst.summary.id,
        file: normalizedRel,
        path: fullPath,
        bytes: byteLen,
      };
    }

    let backupTrashPath: string | undefined;
    if (exists) {
      const trashDir = ctx.allocateTrashDir(`cfg-${path.basename(fullPath)}`);
      backupTrashPath = ctx.assertWritePath(path.join(trashDir, path.basename(fullPath)));
      fs.mkdirSync(trashDir, { recursive: true });
      fs.copyFileSync(fullPath, backupTrashPath);
    }

    ctx.writeFileAtomic(fullPath, options.content);
    return {
      dry_run: false,
      written: true,
      created: !exists,
      instance_id: inst.summary.id,
      file: normalizedRel,
      path: fullPath,
      bytes: byteLen,
      ...(backupTrashPath ? { backup_trash_path: backupTrashPath } : {}),
    };
  }

