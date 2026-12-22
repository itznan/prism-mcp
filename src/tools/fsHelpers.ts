import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../errors.js";
import { assertWithinRoots } from "../safety/pathGuard.js";

export function writeFileAtomic(filePath: string, content: string | Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
  );
  try {
    fs.writeFileSync(tmpPath, content);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // best effort cleanup
    }
    throw err;
  }
}

export function allocateTrashPath(dataDir: string, labelName: string): string {
  const trashRoot = path.join(dataDir, ".prism-mcp-trash");
  fs.mkdirSync(trashRoot, { recursive: true });
  const safeLabel = labelName.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64) || "item";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let candidate = path.join(trashRoot, `${stamp}-${safeLabel}`);
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(trashRoot, `${stamp}-${safeLabel}-${n}`);
    n += 1;
  }
  assertWithinRoots(candidate, [trashRoot]);
  return candidate;
}

export function moveToTrash(dataDir: string, sourcePath: string, labelName: string): string {
  const dest = allocateTrashPath(dataDir, labelName);
  try {
    fs.renameSync(sourcePath, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EXDEV") {
      fs.cpSync(sourcePath, dest, { recursive: true, preserveTimestamps: true });
      fs.rmSync(sourcePath, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
  return dest;
}

export function assertNoSymlinkEscape(rootDir: string, targetPath: string): void {
  const rel = path.relative(rootDir, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PrismMcpError("PATH_ESCAPE", `Path escapes allowed root: ${targetPath}`);
  }
  const parts = rel ? rel.split(path.sep) : [];
  let current = rootDir;
  for (const part of parts) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) continue;
    const st = fs.lstatSync(current);
    if (st.isSymbolicLink()) {
      const real = fs.realpathSync(current);
      assertWithinRoots(real, [fs.realpathSync(rootDir)]);
    }
  }
}

export function collectFilesForZip(
  rootDir: string,
  prefix = "",
  excludeDirs: Set<string> = new Set()
): Array<{ name: string; content: Buffer }> {
  const entries: Array<{ name: string; content: Buffer }> = [];
  const MAX_ENTRIES = 5000;
  const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
  let totalBytes = 0;

  function walk(dir: string, relDir: string): void {
    if (!fs.existsSync(dir)) return;
    const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      const full = path.join(dir, item.name);
      const rel = relDir ? `${relDir}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (excludeDirs.has(rel) || excludeDirs.has(item.name)) continue;
        walk(full, rel);
      } else if (item.isFile()) {
        if (entries.length >= MAX_ENTRIES) {
          throw new PrismMcpError("ARCHIVE_LIMIT", `Archive exceeds ${MAX_ENTRIES} entries.`);
        }
        const st = fs.statSync(full);
        totalBytes += st.size;
        if (totalBytes > MAX_TOTAL_BYTES) {
          throw new PrismMcpError("ARCHIVE_LIMIT", `Archive exceeds ${MAX_TOTAL_BYTES} bytes.`);
        }
        const entryName = prefix ? `${prefix}/${rel}` : rel;
        entries.push({ name: entryName.replace(/\\/g, "/"), content: fs.readFileSync(full) });
      }
    }
  }

  walk(rootDir, "");
  return entries;
}
