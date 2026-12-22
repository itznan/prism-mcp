import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { PrismMcpError } from "../errors.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { moveToTrash } from "./fsHelpers.js";
import { paginate, runTool } from "./helpers.js";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg"]);

export function registerScreenshotTools(server: McpServer, fileAdapter: FileAdapter): void {
  server.registerTool(
    "list_screenshots",
    {
      description: "List screenshots in an instance's screenshots/ directory (newest first).",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        limit: z.number().int().min(1).max(200).default(50).describe("Max screenshots to return"),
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
        const dir = path.join(inst.gameRoot, "screenshots");
        if (!fs.existsSync(dir)) {
          return { instance_id: inst.summary.id, total: 0, offset: 0, limit: a.limit, screenshots: [] };
        }
        assertWithinRoots(dir, [inst.gameRoot]);
        const items = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isFile() && IMAGE_EXTS.has(path.extname(e.name).toLowerCase()))
          .map((e) => {
            const full = path.join(dir, e.name);
            const st = fs.statSync(full);
            return {
              filename: e.name,
              path: full,
              size_bytes: st.size,
              modified_ms: Math.floor(st.mtimeMs),
            };
          })
          .sort((x, y) => y.modified_ms - x.modified_ms);
        const page = paginate(items, a.limit, a.offset);
        return {
          instance_id: inst.summary.id,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          screenshots: page.items,
        };
      })
  );

  server.registerTool(
    "rename_screenshot",
    {
      description: "Rename a screenshot file inside an instance's screenshots/ directory. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        filename: z.string().min(1).describe("Existing screenshot filename"),
        new_filename: z.string().min(1).describe("New screenshot filename"),
        dry_run: z.boolean().default(true).describe("Preview without renaming"),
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
        const dir = path.join(inst.gameRoot, "screenshots");
        const oldName = fileAdapter.assertSafeSingleSegment(a.filename, "filename");
        const newName = fileAdapter.assertSafeSingleSegment(a.new_filename, "new_filename");
        if (!IMAGE_EXTS.has(path.extname(newName).toLowerCase())) {
          throw new PrismMcpError("INVALID_INPUT", "new_filename must end with .png, .jpg, or .jpeg.");
        }
        const src = path.join(dir, oldName);
        const dst = path.join(dir, newName);
        assertWithinRoots(src, [dir]);
        assertWithinRoots(dst, [dir]);
        if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
          throw new PrismMcpError("FILE_NOT_FOUND", `Screenshot not found: ${oldName}`);
        }
        if (fs.existsSync(dst)) {
          throw new PrismMcpError("FILE_EXISTS", `Screenshot already exists: ${newName}`);
        }
        if (!a.dry_run) {
          fs.renameSync(src, dst);
        }
        return { dry_run: a.dry_run, instance_id: inst.summary.id, old_filename: oldName, new_filename: newName };
      })
  );

  server.registerTool(
    "delete_screenshot",
    {
      description:
        "Move a screenshot to .prism-mcp-trash/ (or permanently delete with permanent=true, dry_run=false, and exact confirm_name). Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        filename: z.string().min(1).describe("Screenshot filename"),
        permanent: z.boolean().default(false).describe("Permanently delete instead of trashing"),
        confirm_name: z.string().optional().describe("Exact filename required when permanent=true"),
        dry_run: z.boolean().default(true).describe("Preview without deleting"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        fileAdapter.assertInstanceWritable(inst);
        const dir = path.join(inst.gameRoot, "screenshots");
        const safeName = fileAdapter.assertSafeSingleSegment(a.filename, "filename");
        const target = path.join(dir, safeName);
        assertWithinRoots(target, [dir]);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          throw new PrismMcpError("FILE_NOT_FOUND", `Screenshot not found: ${safeName}`);
        }
        if (a.permanent && !a.dry_run && a.confirm_name !== safeName) {
          throw new PrismMcpError("CONFIRMATION_REQUIRED", `permanent=true requires confirm_name='${safeName}'.`);
        }
        if (a.dry_run) {
          return { dry_run: true, instance_id: inst.summary.id, filename: safeName, permanent: a.permanent };
        }
        if (a.permanent) {
          fs.unlinkSync(target);
          return { dry_run: false, instance_id: inst.summary.id, filename: safeName, permanent: true, trash_path: null };
        }
        const trashPath = moveToTrash(fileAdapter.getDataDir(), target, `screenshot-${safeName}`);
        return { dry_run: false, instance_id: inst.summary.id, filename: safeName, permanent: false, trash_path: trashPath };
      })
  );
}
