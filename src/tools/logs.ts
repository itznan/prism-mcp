import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { moveToTrash } from "./fsHelpers.js";
import { runTool } from "./helpers.js";

export function registerLogTools(server: McpServer, fileAdapter: FileAdapter): void {
  server.registerTool(
    "get_instance_logs",
    {
      description:
        "Inspect available log/crash files or tail the end of a specific log (.log, .log.gz, .txt) for a Prism instance. Supports latest.log, crash-reports, rotated gzipped logs, and PrismLauncher-0.log. Automatically redacts token-like secrets and enforces tail line and byte limits.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        log_type: z
          .enum(["latest", "crash_report", "launcher", "list"])
          .default("latest")
          .describe("Target log source: latest (logs/latest.log), crash_report, launcher (PrismLauncher-0.log), or list"),
        file: z
          .string()
          .optional()
          .describe("Optional relative log filename (e.g. '2026-12-03-1.log.gz' or 'crash-reports/crash-1.txt')"),
        lines: z.number().int().min(1).max(1000).default(200).describe("Trailing line count (1-1000, default 200)"),
        max_bytes: z
          .number()
          .int()
          .min(256)
          .max(131072)
          .default(65536)
          .describe("Max UTF-8 bytes returned (256-131072, default 65536)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        if (a.log_type === "list") {
          const all = fileAdapter.listInstanceLogs(a.instance_id);
          return {
            instance_id: fileAdapter.resolveInstance(a.instance_id).summary.id,
            total: all.length,
            files: all.slice(0, 100),
          };
        }

        const result = fileAdapter.tailInstanceLog(a.instance_id, {
          logType: a.log_type,
          file: a.file,
          lines: a.lines,
          maxBytes: a.max_bytes,
        });
        return { ...result };
      })
  );

  server.registerTool(
    "clean_logs",
    {
      description:
        "Move old rotated logs (*.log.gz), crash reports, and/or hs_err_pid* files for an instance into .prism-mcp-trash/. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        include_rotated: z.boolean().default(true).describe("Include logs/*.log.gz"),
        include_crash_reports: z.boolean().default(true).describe("Include crash-reports/*"),
        include_hs_err: z.boolean().default(true).describe("Include hs_err_pid*.log in game root"),
        older_than_days: z.number().min(0).default(0).describe("Only clean files older than this many days (0 = all matching)"),
        dry_run: z.boolean().default(true).describe("Preview matched files without moving to trash"),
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
        const cutoffMs = Date.now() - a.older_than_days * 86_400_000;
        const targets: Array<{ path: string; size_bytes: number; modified_ms: number; category: string }> = [];

        const scan = (dir: string, category: string, pred: (name: string) => boolean) => {
          if (!fs.existsSync(dir)) return;
          assertWithinRoots(dir, [inst.gameRoot]);
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !pred(entry.name)) continue;
            const full = path.join(dir, entry.name);
            const st = fs.statSync(full);
            if (a.older_than_days > 0 && st.mtimeMs > cutoffMs) continue;
            targets.push({ path: full, size_bytes: st.size, modified_ms: Math.floor(st.mtimeMs), category });
          }
        };

        if (a.include_rotated) {
          scan(path.join(inst.gameRoot, "logs"), "rotated_log", (n) => n.toLowerCase().endsWith(".log.gz"));
        }
        if (a.include_crash_reports) {
          scan(path.join(inst.gameRoot, "crash-reports"), "crash_report", (n) =>
            /\.(txt|log|log\.gz)$/i.test(n)
          );
        }
        if (a.include_hs_err) {
          scan(inst.gameRoot, "hs_err", (n) => /^hs_err_pid\d+\.log$/i.test(n));
        }

        const totalBytes = targets.reduce((s, t) => s + t.size_bytes, 0);
        if (a.dry_run) {
          return {
            dry_run: true,
            instance_id: inst.summary.id,
            matched_count: targets.length,
            total_bytes: totalBytes,
            files: targets,
          };
        }

        const moved: Array<{ from: string; trash_path: string; category: string }> = [];
        for (const t of targets) {
          const trashPath = moveToTrash(fileAdapter.getDataDir(), t.path, `log-${path.basename(t.path)}`);
          moved.push({ from: t.path, trash_path: trashPath, category: t.category });
        }
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          cleaned_count: moved.length,
          total_bytes: totalBytes,
          moved,
        };
      })
  );
}
