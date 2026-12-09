import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FileAdapter } from "../adapters/FileAdapter.js";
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
}
