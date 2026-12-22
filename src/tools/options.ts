import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { moveToTrash, writeFileAtomic } from "./fsHelpers.js";
import { assertInstanceNotRunning, buildRunningWarnings, runTool } from "./helpers.js";

function parseOptionsTxt(raw: string): { entries: Map<string, string>; order: string[] } {
  const entries = new Map<string, string>();
  const order: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1);
    if (!entries.has(key)) order.push(key);
    entries.set(key, value);
  }
  return { entries, order };
}

function serializeOptionsTxt(entries: Map<string, string>, order: string[]): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const k of order) {
    if (entries.has(k)) {
      lines.push(`${k}:${entries.get(k)}`);
      seen.add(k);
    }
  }
  for (const [k, v] of entries.entries()) {
    if (!seen.has(k)) lines.push(`${k}:${v}`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

export function registerOptionsTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  cliAdapter?: CliAdapter
): void {
  server.registerTool(
    "read_game_options",
    {
      description:
        "Read Minecraft's options.txt from an instance's game root (render distance, FOV, FPS cap, GUI scale, audio, keybinds). Supports optional key filtering.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        prefix: z.string().optional().describe("Optional key prefix filter (e.g. 'key_', 'soundCategory_')"),
        keys: z.array(z.string().min(1)).optional().describe("Optional exact list of keys to return"),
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
        const filePath = path.join(inst.gameRoot, "options.txt");
        assertWithinRoots(filePath, [inst.gameRoot]);
        if (!fs.existsSync(filePath)) {
          return { instance_id: inst.summary.id, exists: false, total: 0, options: {} };
        }
        const { entries } = parseOptionsTxt(fs.readFileSync(filePath, "utf8"));
        const wanted = a.keys ? new Set(a.keys) : null;
        const options: Record<string, string> = {};
        for (const [k, v] of entries.entries()) {
          if (wanted && !wanted.has(k)) continue;
          if (a.prefix && !k.startsWith(a.prefix)) continue;
          options[k] = v;
        }
        return {
          instance_id: inst.summary.id,
          exists: true,
          total: Object.keys(options).length,
          options,
        };
      })
  );

  server.registerTool(
    "write_game_options",
    {
      description:
        "Update or remove keys in an instance's Minecraft options.txt. Backs up existing options.txt to trash before overwriting. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        set: z.record(z.string(), z.string()).optional().describe("Key/value pairs to set in options.txt"),
        remove: z.array(z.string().min(1)).optional().describe("Keys to remove from options.txt"),
        dry_run: z.boolean().default(true).describe("Preview changes without writing options.txt"),
        force: z.boolean().default(false).describe("Allow writing even if the instance JVM is confirmed running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        fileAdapter.assertInstanceWritable(inst);
        const filePath = path.join(inst.gameRoot, "options.txt");
        assertWithinRoots(filePath, [inst.gameRoot]);

        const warnings: string[] = [];
        if (cliAdapter) {
          const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(inst.summary.id);
          warnings.push(...buildRunningWarnings(runningStatus, launchStatus.jvm_pid));
          assertInstanceNotRunning(
            "write options.txt",
            inst.summary.id,
            runningStatus,
            launchStatus.jvm_pid,
            a.dry_run,
            a.force
          );
        }

        const exists = fs.existsSync(filePath);
        const parsed = exists
          ? parseOptionsTxt(fs.readFileSync(filePath, "utf8"))
          : { entries: new Map<string, string>(), order: [] as string[] };

        const changed: Record<string, { before: string | null; after: string | null }> = {};
        for (const [k, v] of Object.entries(a.set ?? {})) {
          const cleanKey = k.trim();
          if (!cleanKey || cleanKey.includes(":") || cleanKey.includes("\n") || cleanKey.includes("\r")) continue;
          const cleanVal = v.replace(/[\r\n]/g, "");
          const before = parsed.entries.get(cleanKey) ?? null;
          if (before !== cleanVal) {
            if (!parsed.entries.has(cleanKey)) parsed.order.push(cleanKey);
            parsed.entries.set(cleanKey, cleanVal);
            changed[cleanKey] = { before, after: cleanVal };
          }
        }
        for (const k of a.remove ?? []) {
          if (parsed.entries.has(k)) {
            changed[k] = { before: parsed.entries.get(k) ?? null, after: null };
            parsed.entries.delete(k);
          }
        }

        if (a.dry_run || Object.keys(changed).length === 0) {
          return {
            dry_run: a.dry_run,
            instance_id: inst.summary.id,
            changed_count: Object.keys(changed).length,
            changed,
            backup_path: null,
          };
        }

        let backupPath: string | null = null;
        if (exists) {
          backupPath = moveToTrash(fileAdapter.getDataDir(), filePath, `options-${inst.summary.id}.txt`);
        }
        writeFileAtomic(filePath, serializeOptionsTxt(parsed.entries, parsed.order));
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          changed_count: Object.keys(changed).length,
          changed,
          backup_path: backupPath,
        };
      })
  );
}
