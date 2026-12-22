import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { PrismMcpError } from "../errors.js";
import { buildZipBuffer } from "../parsers/modArchive.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { collectFilesForZip, writeFileAtomic } from "./fsHelpers.js";
import { paginate, runTool } from "./helpers.js";

const RESOURCE_DIRS = {
  mods: "mods",
  resourcepacks: "resourcepacks",
  shaderpacks: "shaderpacks",
  texturepacks: "texturepacks",
  datapacks: "datapacks",
} as const;

export function registerExtraTools(server: McpServer, fileAdapter: FileAdapter): void {
  server.registerTool(
    "export_instance",
    {
      description:
        "Export a Prism instance as a MultiMC/Prism-compatible .zip archive inside <dataDir>. Can optionally exclude saves, screenshots, and logs. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        output_path: z
          .string()
          .min(1)
          .optional()
          .describe("Output .zip path inside <dataDir> (defaults to <dataDir>/exports/<instance>.zip)"),
        include_saves: z.boolean().default(false).describe("Include saves/ worlds in export"),
        include_screenshots: z.boolean().default(false).describe("Include screenshots/ in export"),
        include_logs: z.boolean().default(false).describe("Include logs/ and crash-reports/ in export"),
        overwrite: z.boolean().default(false).describe("Allow overwriting an existing output file"),
        dry_run: z.boolean().default(true).describe("Preview export without writing the .zip"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        const dataDir = fileAdapter.getDataDir();
        const destPath = a.output_path
          ? path.resolve(dataDir, a.output_path)
          : path.join(dataDir, "exports", `${inst.summary.id}.zip`);
        assertWithinRoots(destPath, [dataDir]);
        if (fs.existsSync(destPath) && !a.overwrite) {
          throw new PrismMcpError("FILE_EXISTS", `Output file already exists: ${destPath} (pass overwrite=true).`);
        }

        const excludes = new Set<string>(["natives", ".prism-mcp-trash", "tmp", ".tmp"]);
        if (!a.include_saves) {
          excludes.add("minecraft/saves");
          excludes.add(".minecraft/saves");
        }
        if (!a.include_screenshots) {
          excludes.add("minecraft/screenshots");
          excludes.add(".minecraft/screenshots");
        }
        if (!a.include_logs) {
          excludes.add("minecraft/logs");
          excludes.add(".minecraft/logs");
          excludes.add("minecraft/crash-reports");
          excludes.add(".minecraft/crash-reports");
        }

        const files = collectFilesForZip(inst.instanceRoot, inst.summary.id, excludes);
        const totalBytes = files.reduce((s, f) => s + f.content.length, 0);
        if (a.dry_run) {
          return {
            dry_run: true,
            instance_id: inst.summary.id,
            output_path: destPath,
            file_count: files.length,
            uncompressed_bytes: totalBytes,
          };
        }

        const zipBuf = buildZipBuffer(files);
        writeFileAtomic(destPath, zipBuf);
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          output_path: destPath,
          file_count: files.length,
          uncompressed_bytes: totalBytes,
          zip_bytes: zipBuf.length,
        };
      })
  );

  server.registerTool(
    "import_resource",
    {
      description:
        "Import a local .jar/.zip/.litemod/.nilmod resource file from inside <dataDir> into an instance's mods/, resourcepacks/, shaderpacks/, texturepacks/, or datapacks/ directory. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        folder: z.enum(["mods", "resourcepacks", "shaderpacks", "texturepacks", "datapacks"]).describe("Target resource folder"),
        source_path: z.string().min(1).describe("Path to local archive file inside <dataDir>"),
        target_filename: z.string().min(1).optional().describe("Optional destination filename"),
        overwrite: z.boolean().default(false).describe("Allow overwriting an existing file"),
        dry_run: z.boolean().default(true).describe("Preview without copying"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        fileAdapter.assertInstanceWritable(inst);
        const dataDir = fileAdapter.getDataDir();
        const src = path.resolve(dataDir, a.source_path);
        assertWithinRoots(src, [dataDir]);
        if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
          throw new PrismMcpError("FILE_NOT_FOUND", `Source file not found: ${src}`);
        }
        const ext = path.extname(src).toLowerCase();
        if (!new Set([".jar", ".zip", ".litemod", ".nilmod"]).has(ext)) {
          throw new PrismMcpError("INVALID_INPUT", `Unsupported resource extension: ${ext}`);
        }
        const destName = fileAdapter.assertSafeSingleSegment(a.target_filename ?? path.basename(src), "target_filename");
        const targetDir = path.join(inst.gameRoot, RESOURCE_DIRS[a.folder]);
        const dst = path.join(targetDir, destName);
        assertWithinRoots(dst, [targetDir]);
        if (fs.existsSync(dst) && !a.overwrite) {
          throw new PrismMcpError("FILE_EXISTS", `Destination file already exists: ${destName} (pass overwrite=true).`);
        }

        const sizeBytes = fs.statSync(src).size;
        if (!a.dry_run) {
          fs.mkdirSync(targetDir, { recursive: true });
          fs.copyFileSync(src, dst);
        }
        return {
          dry_run: a.dry_run,
          instance_id: inst.summary.id,
          folder: a.folder,
          source_path: src,
          dest_path: dst,
          size_bytes: sizeBytes,
        };
      })
  );

  server.registerTool(
    "list_texturepacks",
    {
      description: "List legacy texture packs in an instance's texturepacks/ directory.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        limit: z.number().int().min(1).max(200).default(50).describe("Max texture packs to return"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        const dir = path.join(inst.gameRoot, "texturepacks");
        if (!fs.existsSync(dir)) {
          return { instance_id: inst.summary.id, total: 0, offset: 0, limit: a.limit, texturepacks: [] };
        }
        assertWithinRoots(dir, [inst.gameRoot]);
        const items = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => !e.name.startsWith(".") && (e.isFile() || e.isDirectory()))
          .map((e) => {
            const full = path.join(dir, e.name);
            const st = fs.statSync(full);
            const enabled = !e.name.endsWith(".disabled");
            return {
              filename: e.name,
              enabled,
              is_dir: e.isDirectory(),
              size_bytes: e.isFile() ? st.size : null,
              modified_ms: Math.floor(st.mtimeMs),
            };
          })
          .sort((x, y) => x.filename.localeCompare(y.filename));
        const page = paginate(items, a.limit, a.offset);
        return {
          instance_id: inst.summary.id,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          texturepacks: page.items,
        };
      })
  );
}
