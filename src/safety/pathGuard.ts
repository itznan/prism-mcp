import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../errors.js";

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isChildOrSame(candidateReal: string, rootReal: string): boolean {
  const cand = normalizeForCompare(candidateReal);
  const root = normalizeForCompare(rootReal);
  if (cand === root) return true;
  const rel = path.relative(root, cand);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveWithExistingAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let current = resolved;

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    trailing.unshift(path.basename(current));
    current = parent;
  }

  const realBase = fs.realpathSync(current);
  return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
}

export function assertWithinRoots(targetPath: string, allowedRoots: readonly string[]): string {
  if (targetPath.includes("\0")) {
    throw new PrismMcpError("PATH_TRAVERSAL", "Path contains invalid null byte.");
  }

  const resolvedTarget = resolveWithExistingAncestor(targetPath);
  for (const root of allowedRoots) {
    if (!root) continue;
    const resolvedRoot = resolveWithExistingAncestor(root);
    if (isChildOrSame(resolvedTarget, resolvedRoot)) {
      return resolvedTarget;
    }
  }

  throw new PrismMcpError(
    "PATH_TRAVERSAL",
    `Access denied: '${targetPath}' resolves outside allowed Prism directories.`
  );
}

export interface ZipEntryLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxEntryBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipEntryLimits = {
  maxEntries: 10_000,
  maxTotalBytes: 1024 * 1024 * 1024, // 1 GiB uncompressed cap
  maxEntryBytes: 256 * 1024 * 1024, // 256 MiB per file cap
};

export function assertSafeZipEntryPath(entryName: string): string {
  if (!entryName || entryName.includes("\0")) {
    throw new PrismMcpError("UNSAFE_ARCHIVE_ENTRY", `Unsafe archive entry '${entryName}' rejected.`);
  }
  const normalizedSlashes = entryName.replace(/\\/g, "/");
  if (
    normalizedSlashes.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalizedSlashes) ||
    normalizedSlashes.split("/").some((seg) => seg === "..")
  ) {
    throw new PrismMcpError(
      "UNSAFE_ARCHIVE_ENTRY",
      `Unsafe archive entry '${entryName}' rejected (path traversal).`
    );
  }
  const clean = path.posix.normalize(normalizedSlashes).replace(/^\/+/, "");
  if (clean === ".." || clean.startsWith("../")) {
    throw new PrismMcpError(
      "UNSAFE_ARCHIVE_ENTRY",
      `Unsafe archive entry '${entryName}' rejected (path traversal).`
    );
  }
  return clean;
}
