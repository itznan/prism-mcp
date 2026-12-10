import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import yauzl from "yauzl";
import { parse as parseToml } from "smol-toml";
import { assertSafeZipEntryPath, assertWithinRoots, DEFAULT_ZIP_LIMITS, ZipEntryLimits } from "../safety/pathGuard.js";
import { PrismMcpError } from "../errors.js";

export interface EmbeddedModDetails {
  modId?: string;
  name?: string;
  version?: string;
  loader?: string;
}

const MAX_MANIFEST_BYTES = 1024 * 1024; // 1 MiB cap per manifest file inside a jar
// Large real-world mods (e.g. PolyPlus ~9.1k entries) can surpass 10k zip entries;
// manifest reading skips all non-manifest files without extracting them.
const MAX_MOD_SCAN_ENTRIES = 100_000;

const TARGET_FILES = new Set([
  "META-INF/neoforge.mods.toml",
  "META-INF/mods.toml",
  "META-INF/MANIFEST.MF",
  "fabric.mod.json",
  "quilt.mod.json",
  "mcmod.info",
  "litemod.json",
]);

function readStreamLimited(stream: NodeJS.ReadableStream, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Archive manifest entry exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

async function readManifestEntries(
  archivePath: string,
  targetFiles: ReadonlySet<string> = TARGET_FILES
): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.open(archivePath, { lazyEntries: true, autoClose: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(openErr ?? new Error("Failed to open archive"));
        return;
      }

      const found = new Map<string, Buffer>();
      let entryCount = 0;
      let finished = false;

      const fail = (err: unknown) => {
        if (finished) return;
        finished = true;
        try {
          zipfile.close();
        } catch {
          // ignore close errors
        }
        if (
          err instanceof Error &&
          !(err instanceof PrismMcpError) &&
          /^(?:invalid relative path|absolute path|invalid characters in fileName):/.test(err.message)
        ) {
          reject(new PrismMcpError("UNSAFE_ARCHIVE_ENTRY", `Unsafe archive entry rejected: ${err.message}`));
          return;
        }
        reject(err);
      };

      zipfile.on("error", fail);
      zipfile.on("end", () => {
        if (!finished) {
          finished = true;
          resolve(found);
        }
      });

      zipfile.on("entry", (entry) => {
        if (finished) return;
        entryCount++;
        if (entryCount > MAX_MOD_SCAN_ENTRIES) {
          fail(new PrismMcpError("ZIP_LIMIT_EXCEEDED", `Archive exceeded ${MAX_MOD_SCAN_ENTRIES} entries.`));
          return;
        }

        let safePath: string;
        try {
          safePath = assertSafeZipEntryPath(entry.fileName);
        } catch (err) {
          fail(err);
          return;
        }

        if (!targetFiles.has(safePath)) {
          zipfile.readEntry();
          return;
        }

        if (entry.uncompressedSize > MAX_MANIFEST_BYTES) {
          zipfile.readEntry();
          return;
        }

        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) {
            zipfile.readEntry();
            return;
          }
          readStreamLimited(stream, MAX_MANIFEST_BYTES)
            .then((buf) => {
              found.set(safePath, buf);
              zipfile.readEntry();
            })
            .catch(() => zipfile.readEntry());
        });
      });

      zipfile.readEntry();
    });
  });
}

function parseForgeToml(tomlText: string, loader: "forge" | "neoforge", manifestVersion?: string): EmbeddedModDetails | null {
  try {
    const parsed = parseToml(tomlText) as Record<string, unknown>;
    if (!Array.isArray(parsed.mods) || parsed.mods.length === 0) return null;
    const first = parsed.mods[0] as Record<string, unknown>;
    let version = typeof first.version === "string" ? first.version : undefined;
    if (version === "${file.jarVersion}" && manifestVersion) {
      version = manifestVersion;
    }
    return {
      modId: typeof first.modId === "string" ? first.modId : undefined,
      name: typeof first.displayName === "string" ? first.displayName : undefined,
      version,
      loader,
    };
  } catch {
    return null;
  }
}

function parseManifestVersion(manifestText: string): string | undefined {
  for (const line of manifestText.split(/\r?\n/)) {
    if (line.toLowerCase().startsWith("implementation-version:")) {
      const val = line.slice("implementation-version:".length).trim();
      if (val && !val.includes("task ':jar' property 'archiveVersion'")) {
        return val;
      }
      return "NONE";
    }
  }
  return undefined;
}

export async function readEmbeddedModMetadata(archivePath: string): Promise<EmbeddedModDetails | null> {
  let entries: Map<string, Buffer>;
  try {
    entries = await readManifestEntries(archivePath);
  } catch (err) {
    if (err instanceof PrismMcpError) throw err;
    return null;
  }

  const manifestBuf = entries.get("META-INF/MANIFEST.MF");
  const manifestVersion = manifestBuf ? parseManifestVersion(manifestBuf.toString("utf8")) : undefined;

  const neoToml = entries.get("META-INF/neoforge.mods.toml");
  if (neoToml) {
    return parseForgeToml(neoToml.toString("utf8"), "neoforge", manifestVersion);
  }

  const forgeToml = entries.get("META-INF/mods.toml");
  if (forgeToml) {
    return parseForgeToml(forgeToml.toString("utf8"), "forge", manifestVersion);
  }

  const fabricBuf = entries.get("fabric.mod.json");
  if (fabricBuf) {
    try {
      const obj = JSON.parse(fabricBuf.toString("utf8")) as Record<string, unknown>;
      const modId = typeof obj.id === "string" ? obj.id : undefined;
      return {
        modId,
        name: typeof obj.name === "string" ? obj.name : modId,
        version: typeof obj.version === "string" ? obj.version : undefined,
        loader: "fabric",
      };
    } catch {
      return null;
    }
  }

  const quiltBuf = entries.get("quilt.mod.json");
  if (quiltBuf) {
    try {
      const obj = JSON.parse(quiltBuf.toString("utf8")) as Record<string, unknown>;
      const ql = obj.quilt_loader as Record<string, unknown> | undefined;
      const meta = ql?.metadata as Record<string, unknown> | undefined;
      const modId = typeof ql?.id === "string" ? ql.id : undefined;
      return {
        modId,
        name: typeof meta?.name === "string" ? meta.name : modId,
        version: typeof ql?.version === "string" ? ql.version : undefined,
        loader: "quilt",
      };
    } catch {
      return null;
    }
  }

  const mcmodBuf = entries.get("mcmod.info");
  if (mcmodBuf) {
    try {
      const parsed = JSON.parse(mcmodBuf.toString("utf8")) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).modList)
          ? ((parsed as Record<string, unknown>).modList as unknown[])
          : Array.isArray((parsed as Record<string, unknown>)?.modlist)
            ? ((parsed as Record<string, unknown>).modlist as unknown[])
            : null;
      if (arr && arr.length > 0 && arr[0] && typeof arr[0] === "object") {
        const first = arr[0] as Record<string, unknown>;
        return {
          modId: typeof first.modid === "string" ? first.modid : undefined,
          name: typeof first.name === "string" && first.name !== "Example Mod" ? first.name : undefined,
          version: typeof first.version === "string" ? first.version : undefined,
          loader: "forge",
        };
      }
    } catch {
      return null;
    }
  }

  const litemodBuf = entries.get("litemod.json");
  if (litemodBuf) {
    try {
      const obj = JSON.parse(litemodBuf.toString("utf8")) as Record<string, unknown>;
      return {
        modId: typeof obj.name === "string" ? obj.name : undefined,
        name: typeof obj.name === "string" ? obj.name : undefined,
        version:
          typeof obj.version === "string"
            ? obj.version
            : typeof obj.revision === "string"
              ? obj.revision
              : undefined,
        loader: "liteloader",
      };
    } catch {
      return null;
    }
  }

  return null;
}

export interface PackMcmetaInfo {
  pack_format?: number;
  description?: string;
}

const PACK_MCMETA_TARGET = new Set(["pack.mcmeta"]);

function flattenTextComponent(val: unknown): string {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val.map(flattenTextComponent).join("");
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const base = typeof obj.text === "string" ? obj.text : "";
    const extra = Array.isArray(obj.extra) ? flattenTextComponent(obj.extra) : "";
    return `${base}${extra}`;
  }
  return "";
}

function parsePackMcmetaBuffer(buf: Buffer): PackMcmetaInfo | null {
  try {
    const doc = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
    const pack = doc?.pack as Record<string, unknown> | undefined;
    if (!pack || typeof pack !== "object") return null;

    let packFormat: number | undefined;
    if (typeof pack.pack_format === "number") {
      packFormat = pack.pack_format;
    } else if (typeof pack.min_format === "number") {
      packFormat = pack.min_format;
    } else if (Array.isArray(pack.min_format) && typeof pack.min_format[0] === "number") {
      packFormat = pack.min_format[0];
    }

    const descRaw = flattenTextComponent(pack.description).replace(/\u00a7./g, "").trim();
    const res: PackMcmetaInfo = {};
    if (packFormat !== undefined) res.pack_format = packFormat;
    if (descRaw) res.description = descRaw;
    return res;
  } catch {
    return null;
  }
}

export async function readPackMcmeta(targetPath: string, isDir: boolean): Promise<PackMcmetaInfo | null> {
  try {
    if (isDir) {
      const mcmeta = path.join(targetPath, "pack.mcmeta");
      if (!fs.existsSync(mcmeta) || !fs.statSync(mcmeta).isFile()) return null;
      const st = fs.statSync(mcmeta);
      if (st.size > MAX_MANIFEST_BYTES) return null;
      return parsePackMcmetaBuffer(fs.readFileSync(mcmeta));
    }

    const entries = await readManifestEntries(targetPath, PACK_MCMETA_TARGET);
    const buf = entries.get("pack.mcmeta");
    return buf ? parsePackMcmetaBuffer(buf) : null;
  } catch (err) {
    if (err instanceof PrismMcpError) throw err;
    return null;
  }
}

export interface ZipInspectionResult {
  entryNames: string[];
  totalUncompressedBytes: number;
  matchedFiles: Map<string, Buffer>;
}

function isUnixSymlinkEntry(entry: yauzl.Entry): boolean {
  const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
  return mode === 0o120000;
}

function wrapYauzlFailure(err: unknown): PrismMcpError | unknown {
  if (
    err instanceof Error &&
    !(err instanceof PrismMcpError) &&
    /^(?:invalid relative path|absolute path|invalid characters in fileName):/.test(err.message)
  ) {
    return new PrismMcpError("UNSAFE_ARCHIVE_ENTRY", `Unsafe archive entry rejected: ${err.message}`);
  }
  return err;
}

export function inspectZipArchive(
  archivePath: string,
  capturePredicate: (safePath: string) => boolean,
  limits: ZipEntryLimits = DEFAULT_ZIP_LIMITS
): Promise<ZipInspectionResult> {
  return new Promise((resolve, reject) => {
    yauzl.open(archivePath, { lazyEntries: true, autoClose: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(openErr ?? new PrismMcpError("ARCHIVE_OPEN_ERROR", `Failed to open archive '${archivePath}'.`));
        return;
      }

      const entryNames: string[] = [];
      const matchedFiles = new Map<string, Buffer>();
      let totalUncompressedBytes = 0;
      let finished = false;

      const fail = (err: unknown) => {
        if (finished) return;
        finished = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(wrapYauzlFailure(err));
      };

      zipfile.on("error", fail);
      zipfile.on("end", () => {
        if (!finished) {
          finished = true;
          resolve({ entryNames, totalUncompressedBytes, matchedFiles });
        }
      });

      zipfile.on("entry", (entry) => {
        if (finished) return;
        if (entryNames.length >= limits.maxEntries) {
          fail(new PrismMcpError("ZIP_LIMIT_EXCEEDED", `Archive exceeds max entries limit (${limits.maxEntries}).`));
          return;
        }

        let safePath: string;
        try {
          safePath = assertSafeZipEntryPath(entry.fileName);
        } catch (err) {
          fail(err);
          return;
        }

        if (isUnixSymlinkEntry(entry)) {
          fail(new PrismMcpError("UNSAFE_ARCHIVE_ENTRY", `Symlink entry '${entry.fileName}' rejected.`));
          return;
        }

        if (entry.uncompressedSize > limits.maxEntryBytes) {
          fail(
            new PrismMcpError(
              "ZIP_LIMIT_EXCEEDED",
              `Archive entry '${safePath}' (${entry.uncompressedSize} bytes) exceeds per-entry cap (${limits.maxEntryBytes}).`
            )
          );
          return;
        }
        totalUncompressedBytes += entry.uncompressedSize;
        if (totalUncompressedBytes > limits.maxTotalBytes) {
          fail(
            new PrismMcpError(
              "ZIP_LIMIT_EXCEEDED",
              `Archive total uncompressed size exceeds cap (${limits.maxTotalBytes} bytes).`
            )
          );
          return;
        }

        entryNames.push(safePath);

        if (safePath.endsWith("/") || !capturePredicate(safePath)) {
          zipfile.readEntry();
          return;
        }

        const capBytes = Math.min(limits.maxEntryBytes, 8 * 1024 * 1024);
        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) {
            fail(streamErr ?? new Error(`Failed reading '${safePath}' from archive.`));
            return;
          }
          readStreamLimited(stream, capBytes)
            .then((buf) => {
              matchedFiles.set(safePath, buf);
              zipfile.readEntry();
            })
            .catch(fail);
        });
      });

      zipfile.readEntry();
    });
  });
}

export function extractZipEntries(
  archivePath: string,
  mapDestinationRelativePath: (safeEntryPath: string) => string | null,
  destRoot: string,
  limits: ZipEntryLimits = DEFAULT_ZIP_LIMITS
): Promise<{ extractedFiles: string[]; totalBytes: number }> {
  return new Promise((resolve, reject) => {
    yauzl.open(archivePath, { lazyEntries: true, autoClose: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(openErr ?? new PrismMcpError("ARCHIVE_OPEN_ERROR", `Failed to open archive '${archivePath}'.`));
        return;
      }

      const extractedFiles: string[] = [];
      let entryCount = 0;
      let totalBytes = 0;
      let finished = false;

      const fail = (err: unknown) => {
        if (finished) return;
        finished = true;
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(wrapYauzlFailure(err));
      };

      zipfile.on("error", fail);
      zipfile.on("end", () => {
        if (!finished) {
          finished = true;
          resolve({ extractedFiles, totalBytes });
        }
      });

      zipfile.on("entry", (entry) => {
        if (finished) return;
        entryCount++;
        if (entryCount > limits.maxEntries) {
          fail(new PrismMcpError("ZIP_LIMIT_EXCEEDED", `Archive exceeds max entries limit (${limits.maxEntries}).`));
          return;
        }

        let safePath: string;
        try {
          safePath = assertSafeZipEntryPath(entry.fileName);
        } catch (err) {
          fail(err);
          return;
        }

        if (isUnixSymlinkEntry(entry)) {
          fail(new PrismMcpError("UNSAFE_ARCHIVE_ENTRY", `Symlink entry '${entry.fileName}' rejected.`));
          return;
        }

        if (safePath.endsWith("/")) {
          zipfile.readEntry();
          return;
        }

        const mappedRel = mapDestinationRelativePath(safePath);
        if (!mappedRel) {
          zipfile.readEntry();
          return;
        }

        let targetPath: string;
        try {
          const cleanRel = assertSafeZipEntryPath(mappedRel);
          targetPath = assertWithinRoots(path.resolve(destRoot, cleanRel), [destRoot]);
        } catch (err) {
          fail(err);
          return;
        }

        if (entry.uncompressedSize > limits.maxEntryBytes) {
          fail(
            new PrismMcpError(
              "ZIP_LIMIT_EXCEEDED",
              `Archive entry '${safePath}' exceeds per-entry cap (${limits.maxEntryBytes} bytes).`
            )
          );
          return;
        }

        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            fail(streamErr ?? new Error(`Failed reading '${safePath}' from archive.`));
            return;
          }

          let entryBytes = 0;
          const outStream = fs.createWriteStream(targetPath);
          let aborted = false;

          const abortEntry = (err: unknown) => {
            if (aborted) return;
            aborted = true;
            try {
              readStream.destroy();
              outStream.destroy();
            } catch {
              // ignore
            }
            fail(err);
          };

          readStream.on("data", (chunk: Buffer) => {
            entryBytes += chunk.length;
            totalBytes += chunk.length;
            if (entryBytes > limits.maxEntryBytes || totalBytes > limits.maxTotalBytes) {
              abortEntry(new PrismMcpError("ZIP_LIMIT_EXCEEDED", `Uncompressed data exceeded archive safety limits.`));
            }
          });
          readStream.on("error", abortEntry);
          outStream.on("error", abortEntry);
          outStream.on("finish", () => {
            if (!aborted && !finished) {
              extractedFiles.push(targetPath);
              zipfile.readEntry();
            }
          });

          readStream.pipe(outStream);
        });
      });

      zipfile.readEntry();
    });
  });
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildZipBuffer(entries: ReadonlyArray<{ name: string; content: string | Buffer }>): Buffer {
  if (entries.length > 0xffff) {
    throw new PrismMcpError("ZIP_LIMIT_EXCEEDED", `Archive entry count (${entries.length}) exceeds 65,535 limit.`);
  }

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safeName = assertSafeZipEntryPath(entry.name);
    if (!safeName || safeName.endsWith("/")) {
      throw new PrismMcpError("UNSAFE_ARCHIVE_ENTRY", `Invalid ZIP file entry name '${entry.name}'.`);
    }
    const nameBuf = Buffer.from(safeName, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    if (rawBuf.length > 0xffffffff) {
      throw new PrismMcpError("ZIP_LIMIT_EXCEEDED", `Archive entry '${safeName}' exceeds 4 GiB limit.`);
    }

    const deflated = zlib.deflateRawSync(rawBuf);
    const useDeflate = deflated.length < rawBuf.length;
    const payload = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    if (offset + 30 + nameBuf.length + payload.length > 0xffffffff) {
      throw new PrismMcpError("ZIP_LIMIT_EXCEEDED", "Archive exceeds 4 GiB standard ZIP limit.");
    }

    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // version needed: 2.0 (deflate)
    lh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lh, 30);
    locals.push(lh, payload);

    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(payload.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    nameBuf.copy(ch, 46);
    centrals.push(ch);

    offset += lh.length + payload.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralDir, eocd]);
}
