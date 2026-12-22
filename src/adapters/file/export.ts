import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../../errors.js";
import { buildZipBuffer } from "../../parsers/modArchive.js";
import { derivePackwizSlug } from "../../parsers/packwiz.js";
import { assertWithinRoots } from "../../safety/pathGuard.js";
import {
  DiscoveredInstance,
  FileAdapterGuardContext,
  ModEntry,
  ModFolderKind,
  PackwizEntryRecord,
} from "./types.js";

export interface ExportContext
  extends Pick<
    FileAdapterGuardContext,
    "dataDir" | "assertReadPath" | "assertWritePath" | "assertSafeSingleSegment" | "writeFileAtomic"
  > {
  resolveInstance: (instanceId: string) => DiscoveredInstance;
  listMods: (
    instanceId: string,
    folder?: "mods" | "coremods" | "nilmods",
    options?: { enabledOnly?: boolean; search?: string }
  ) => Promise<ModEntry[]>;
  listPackwizEntries: (targetDir: string, folder: ModFolderKind) => PackwizEntryRecord[];
  deriveSafeInstanceId: (displayName: string) => string;
  allocateTrashDir: (labelName: string) => string;
  renameIntoTrash: (sourcePath: string, trashDestPath: string) => void;
}

export async function exportModList(
    ctx: ExportContext,
    instanceId: string,
    options: {
      format?: "markdown" | "json" | "csv" | "plaintext";
      folder?: "mods" | "coremods" | "nilmods";
      enabledOnly?: boolean;
      includeUrl?: boolean;
      includeVersion?: boolean;
      includeFilename?: boolean;
    } = {}
  ): Promise<{
    instance_id: string;
    instance_name: string;
    folder: string;
    format: "markdown" | "json" | "csv" | "plaintext";
    enabled_only: boolean;
    mod_count: number;
    content: string;
  }> {
    const inst = ctx.resolveInstance(instanceId);
    const folder = options.folder ?? "mods";
    const format = options.format ?? "markdown";
    const enabledOnly = options.enabledOnly ?? false;
    const includeUrl = options.includeUrl ?? true;
    const includeVersion = options.includeVersion ?? true;
    const includeFilename = options.includeFilename ?? true;

    const mods = await ctx.listMods(inst.summary.id, folder, { enabledOnly });
    const pwEntries = ctx.listPackwizEntries(path.join(inst.gameRoot, folder), folder);
    const slugByFile = new Map<string, string>();
    for (const pw of pwEntries) {
      if (pw.meta.provider === "modrinth") {
        if (pw.installedFilename) slugByFile.set(pw.installedFilename, pw.slug);
        if (pw.meta.filename) slugByFile.set(pw.meta.filename, pw.slug);
      }
    }

    const rows = mods.map((m) => {
      const displayName = m.name ?? m.base_name;
      const slug = slugByFile.get(m.filename) ?? (m.project_id && m.platform === "modrinth" ? m.project_id : undefined);
      const url = slug && m.platform === "modrinth" ? `https://modrinth.com/mod/${slug}` : "";
      const version = m.version ?? "";
      return {
        name: displayName,
        url,
        version,
        filename: m.filename,
        mod_id: m.mod_id,
        enabled: m.enabled,
        platform: m.platform,
        project_id: m.project_id,
      };
    });

    let content = "";
    if (format === "markdown") {
      const escMd = (s: string) => s.replace(/([\\`*_{}[\]()#+!|.-])/g, "\\$1");
      content = rows
        .map((r) => {
          let namePart = escMd(r.name);
          if (includeUrl && r.url) namePart = `[${namePart}](${r.url})`;
          let line = `- ${namePart}`;
          if (includeVersion && r.version) line += ` [${escMd(r.version)}]`;
          if (includeFilename) line += ` (${escMd(r.filename)})`;
          return line;
        })
        .join("\n");
    } else if (format === "plaintext") {
      content = rows
        .map((r) => {
          let line = r.name;
          if (includeUrl && r.url) line += ` (${r.url})`;
          if (includeVersion && r.version) line += ` [${r.version}]`;
          if (includeFilename) line += ` (${r.filename})`;
          return line;
        })
        .join("\n");
    } else if (format === "json") {
      const jsonItems = rows.map((r) => {
        const obj: Record<string, unknown> = { name: r.name, enabled: r.enabled };
        if (includeUrl && r.url) obj.url = r.url;
        if (includeVersion && r.version) obj.version = r.version;
        if (includeFilename) obj.filename = r.filename;
        if (r.mod_id) obj.mod_id = r.mod_id;
        if (r.platform) obj.platform = r.platform;
        if (r.project_id) obj.project_id = r.project_id;
        return obj;
      });
      content = JSON.stringify(jsonItems, null, 2);
    } else {
      const csvCell = (val: string) => (/[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val);
      const headers = ["Name"];
      if (includeVersion) headers.push("Version");
      if (includeUrl) headers.push("URL");
      if (includeFilename) headers.push("Filename");
      const lines = [headers.join(",")];
      for (const r of rows) {
        const cols = [csvCell(r.name)];
        if (includeVersion) cols.push(csvCell(r.version));
        if (includeUrl) cols.push(csvCell(r.url));
        if (includeFilename) cols.push(csvCell(r.filename));
        lines.push(cols.join(","));
      }
      content = lines.join("\n");
    }

    return {
      instance_id: inst.summary.id,
      instance_name: inst.summary.name,
      folder,
      format,
      enabled_only: enabledOnly,
      mod_count: rows.length,
      content,
    };
  }

export function exportModpack(
    ctx: ExportContext,options: {
    instanceId: string;
    outputPath?: string;
    name?: string;
    version?: string;
    summary?: string;
    optionalFiles?: boolean;
    includeSaves?: boolean;
    overwrite?: boolean;
    allowedDownloadHosts: ReadonlySet<string>;
    maxArchiveBytes?: number;
    dryRun?: boolean;
  }): {
    dry_run: boolean;
    exported: boolean;
    instance_id: string;
    output_path: string;
    existing_output_exists: boolean;
    pack_name: string;
    version_id: string;
    summary: string;
    dependencies: Record<string, string>;
    indexed_file_count: number;
    override_file_count: number;
    total_override_bytes: number;
    size_bytes?: number;
    sha512?: string;
    replaced_trash_path?: string;
    indexed_files: Array<{ path: string; size_bytes: number; env: { client: string; server: string } }>;
  } {
    const inst = ctx.resolveInstance(options.instanceId);
    ctx.assertReadPath(inst.gameRoot);

    const packName = options.name?.trim() || inst.summary.name;
    const versionId = options.version?.trim() || "1.0.0";
    const summary = options.summary?.trim() || "";
    const optionalFiles = options.optionalFiles ?? true;
    const includeSaves = options.includeSaves ?? false;
    const overwrite = options.overwrite ?? false;
    const maxArchiveBytes = options.maxArchiveBytes ?? 256 * 1024 * 1024;
    const dryRun = options.dryRun ?? true;

    let destPath: string;
    if (options.outputPath?.trim()) {
      const rawOut = options.outputPath.trim();
      const resolvedOut = path.isAbsolute(rawOut)
        ? path.resolve(rawOut)
        : path.resolve(ctx.dataDir, rawOut);
      destPath = ctx.assertWritePath(resolvedOut);
    } else {
      const defaultName = `${derivePackwizSlug(inst.summary.id)}-${derivePackwizSlug(versionId)}.mrpack`;
      destPath = ctx.assertWritePath(path.join(ctx.dataDir, "exports", defaultName));
    }

    if (!destPath.toLowerCase().endsWith(".mrpack")) {
      throw new PrismMcpError("INVALID_ARGS", `Modpack export output_path must end with '.mrpack' (got '${destPath}').`);
    }
    const existingOutput = fs.existsSync(destPath);
    if (existingOutput && !fs.statSync(destPath).isFile()) {
      throw new PrismMcpError("INVALID_TARGET", `Export path '${destPath}' exists and is not a regular file.`);
    }
    if (!dryRun && existingOutput && !overwrite) {
      throw new PrismMcpError(
        "FILE_EXISTS",
        `Export archive '${destPath}' already exists.`,
        "Pass overwrite=true to trash the existing archive and write the replacement."
      );
    }

    const dependencies: Record<string, string> = {};
    if (inst.summary.mc_version) dependencies.minecraft = inst.summary.mc_version;
    const loaderIdMap: Record<string, string> = {
      fabric: "fabric-loader",
      quilt: "quilt-loader",
      forge: "forge",
      neoforge: "neoforge",
    };
    const depLoaderKey = loaderIdMap[inst.summary.loader];
    if (depLoaderKey && inst.summary.loader_version) {
      dependencies[depLoaderKey] = inst.summary.loader_version;
    }

    const indexedFolders: ModFolderKind[] = ["mods", "coremods", "resourcepacks", "shaderpacks", "datapacks"];
    const indexedRelSet = new Set<string>();
    const mrpackFiles: Array<{
      path: string;
      hashes: { sha1: string; sha512: string };
      env: { client: string; server: string };
      downloads: string[];
      fileSize: number;
    }> = [];

    for (const folder of indexedFolders) {
      const folderDir = path.join(inst.gameRoot, folder);
      if (!fs.existsSync(folderDir)) continue;
      for (const entry of ctx.listPackwizEntries(folderDir, folder)) {
        if (!entry.installedFilename || !entry.meta.downloadUrl) continue;
        let urlOk = false;
        try {
          const u = new URL(entry.meta.downloadUrl);
          urlOk = u.protocol === "https:" && options.allowedDownloadHosts.has(u.hostname.toLowerCase());
        } catch {
          urlOk = false;
        }
        if (!urlOk) continue;

        const diskPath = path.join(folderDir, entry.installedFilename);
        if (!fs.existsSync(diskPath) || fs.lstatSync(diskPath).isSymbolicLink() || !fs.statSync(diskPath).isFile()) {
          continue;
        }
        const raw = fs.readFileSync(diskPath);
        const sha1 = crypto.createHash("sha1").update(raw).digest("hex");
        const sha512 = crypto.createHash("sha512").update(raw).digest("hex");
        const isDisabled = !entry.enabled && entry.installedFilename.endsWith(".disabled");
        const outFilename = optionalFiles && isDisabled ? entry.installedFilename.slice(0, -9) : entry.installedFilename;
        const relOut = `${folder}/${outFilename}`;
        const side = entry.meta.side;
        const baseEnv = optionalFiles && isDisabled ? "optional" : "required";
        const env = {
          client: side === "server" ? "unsupported" : baseEnv,
          server: side === "client" ? "unsupported" : baseEnv,
        };

        mrpackFiles.push({
          path: relOut,
          hashes: { sha1, sha512 },
          env,
          downloads: [entry.meta.downloadUrl],
          fileSize: raw.length,
        });
        indexedRelSet.add(`${folder}/${entry.installedFilename}`);
      }
    }

    const skipTopDirs = new Set(["logs", "crash-reports", ".cache", ".fabric", ".quilt", ".tmp"]);
    if (!includeSaves) skipTopDirs.add("saves");
    const overrideEntries: Array<{ name: string; content: Buffer }> = [];
    let totalOverrideBytes = 0;

    const collectOverrides = (dir: string, relPrefix: string) => {
      if (!fs.existsSync(dir)) return;
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (dirent.isSymbolicLink()) continue;
        if (dirent.name === ".DS_Store" || dirent.name.toLowerCase() === "thumbs.db") continue;
        if (dirent.name.startsWith(".prism-mcp-") || dirent.name.endsWith(".tmp")) continue;
        const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        const full = path.join(dir, dirent.name);
        if (dirent.isDirectory()) {
          if (!relPrefix && skipTopDirs.has(dirent.name)) continue;
          if (dirent.name === ".index") continue;
          collectOverrides(full, rel);
        } else if (dirent.isFile()) {
          if (dirent.name.endsWith(".pw.toml")) continue;
          if (indexedRelSet.has(rel)) continue;
          assertWithinRoots(full, [inst.gameRoot]);
          const stat = fs.statSync(full);
          totalOverrideBytes += stat.size;
          if (totalOverrideBytes > maxArchiveBytes || overrideEntries.length >= 10_000) {
            throw new PrismMcpError(
              "EXPORT_TOO_LARGE",
              `Instance overrides exceed safety cap (${maxArchiveBytes} bytes or 10,000 entries).`
            );
          }
          if (!dryRun) {
            overrideEntries.push({
              name: `overrides/${rel}`,
              content: fs.readFileSync(full),
            });
          } else {
            overrideEntries.push({ name: `overrides/${rel}`, content: Buffer.alloc(0) });
          }
        }
      }
    };
    if (fs.existsSync(inst.gameRoot)) {
      collectOverrides(inst.gameRoot, "");
    }

    if (dryRun) {
      return {
        dry_run: true,
        exported: false,
        instance_id: inst.summary.id,
        output_path: destPath,
        existing_output_exists: existingOutput,
        pack_name: packName,
        version_id: versionId,
        summary,
        dependencies,
        indexed_file_count: mrpackFiles.length,
        override_file_count: overrideEntries.length,
        total_override_bytes: totalOverrideBytes,
        indexed_files: mrpackFiles.map((f) => ({ path: f.path, size_bytes: f.fileSize, env: f.env })),
      };
    }

    const indexObj: Record<string, unknown> = {
      formatVersion: 1,
      game: "minecraft",
      versionId,
      name: packName,
      ...(summary ? { summary } : {}),
      dependencies,
      files: mrpackFiles,
    };
    const zipBuf = buildZipBuffer([
      { name: "modrinth.index.json", content: JSON.stringify(indexObj, null, 2) },
      ...overrideEntries,
    ]);
    const sha512 = crypto.createHash("sha512").update(zipBuf).digest("hex");

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmpZipPath = ctx.assertWritePath(path.join(path.dirname(destPath), `.prism-mcp-export-${crypto.randomUUID()}.tmp`));
    let replacedTrashPath: string | undefined;
    try {
      fs.writeFileSync(tmpZipPath, zipBuf);
      if (existingOutput && overwrite) {
        const trashDir = ctx.allocateTrashDir(path.basename(destPath));
        replacedTrashPath = ctx.assertWritePath(path.join(trashDir, path.basename(destPath)));
        ctx.renameIntoTrash(destPath, replacedTrashPath);
      }
      fs.renameSync(tmpZipPath, destPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpZipPath)) fs.rmSync(tmpZipPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }

    return {
      dry_run: false,
      exported: true,
      instance_id: inst.summary.id,
      output_path: destPath,
      existing_output_exists: existingOutput,
      pack_name: packName,
      version_id: versionId,
      summary,
      dependencies,
      indexed_file_count: mrpackFiles.length,
      override_file_count: overrideEntries.length,
      total_override_bytes: totalOverrideBytes,
      size_bytes: zipBuf.length,
      sha512,
      ...(replacedTrashPath ? { replaced_trash_path: replacedTrashPath } : {}),
      indexed_files: mrpackFiles.map((f) => ({ path: f.path, size_bytes: f.fileSize, env: f.env })),
    };
  }

