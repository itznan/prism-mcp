import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { PrismMcpError } from "../errors.js";
import { getIniMap, parseIni, removeIniKeys, serializeIni, setIniValue } from "../parsers/ini.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { redactConfigEntries } from "../safety/secretGuard.js";
import { moveToTrash, writeFileAtomic } from "./fsHelpers.js";
import { buildRunningWarnings, runTool } from "./helpers.js";

const SECRET_GLOBAL_KEYS = new Set([
  "ProxyPass",
  "ProxyPassword",
  "FlameKeyOverride",
  "CFKeyOverride",
  "ModrinthToken",
  "MSAClientIDOverride",
]);

const COMMAND_GLOBAL_KEYS = new Set([
  "PreLoadCommand",
  "PreLaunchCommand",
  "WrapperCommand",
  "PostExitCommand",
  "Env",
  "JsonEditor",
  "JProfilerPath",
  "JVisualVMPath",
  "WorldTools",
]);

export function registerGlobalSettingsTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  cliAdapter: CliAdapter
): void {
  server.registerTool(
    "get_global_settings",
    {
      description:
        "Read secret-redacted settings from <dataDir>/prismlauncher.cfg. Supports optional key prefix or explicit key list filtering.",
      inputSchema: {
        prefix: z.string().optional().describe("Optional key prefix filter (e.g. 'Java', 'Proxy', 'Minecraft')"),
        keys: z.array(z.string().min(1)).optional().describe("Optional exact keys to return"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const dataDir = fileAdapter.getDataDir();
        const cfgPath = path.join(dataDir, "prismlauncher.cfg");
        assertWithinRoots(cfgPath, [dataDir]);
        if (!fs.existsSync(cfgPath)) {
          return { exists: false, path: cfgPath, total: 0, settings: {} };
        }
        const doc = parseIni(fs.readFileSync(cfgPath, "utf8"));
        const raw = getIniMap(doc, "General");
        const redacted = redactConfigEntries(raw);
        const wanted = a.keys ? new Set(a.keys) : null;
        const filtered: Record<string, string> = {};
        for (const [k, v] of Object.entries(redacted)) {
          if (wanted && !wanted.has(k)) continue;
          if (a.prefix && !k.startsWith(a.prefix)) continue;
          filtered[k] = v;
        }
        return {
          exists: true,
          path: cfgPath,
          total: Object.keys(filtered).length,
          settings: filtered,
        };
      })
  );

  server.registerTool(
    "update_global_settings",
    {
      description:
        "Update or remove non-secret settings in <dataDir>/prismlauncher.cfg (e.g. Language, IconTheme, ApplicationTheme, MinMemAlloc, MaxMemAlloc, JavaPath, ProxyHost/Port, URL overrides). Secret keys are forbidden; command/external-tool keys require allow_commands=true. Defaults to dry_run=true.",
      inputSchema: {
        set: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("INI keys to set under [General]"),
        remove: z.array(z.string().min(1)).optional().describe("INI keys to remove"),
        allow_commands: z.boolean().default(false).describe("Required to change command, Env, or external tool path keys"),
        dry_run: z.boolean().default(true).describe("Preview changes without writing prismlauncher.cfg"),
        force: z.boolean().default(false).describe("Allow writing even if Prism is confirmed running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const dataDir = fileAdapter.getDataDir();
        const cfgPath = path.join(dataDir, "prismlauncher.cfg");
        assertWithinRoots(cfgPath, [dataDir]);

        const setEntries = Object.entries(a.set ?? {});
        const removeKeys = a.remove ?? [];
        for (const [k] of [...setEntries, ...removeKeys.map((rk) => [rk, ""] as const)]) {
          if (SECRET_GLOBAL_KEYS.has(k)) {
            throw new PrismMcpError("FORBIDDEN_KEY", `Refusing to modify secret key '${k}'.`);
          }
          if (COMMAND_GLOBAL_KEYS.has(k) && !a.allow_commands) {
            throw new PrismMcpError("UNSAFE_CONFIG_KEY", `Key '${k}' requires allow_commands=true.`);
          }
        }

        const running = await cliAdapter.checkRunningStatus();
        const warnings = buildRunningWarnings(running);
        if ((running.confidence === "confirmed" || running.running === "unknown") && !a.force && !a.dry_run) {
          throw new PrismMcpError("PRISM_RUNNING", warnings.join(" ") || "Prism Launcher is running; pass force=true.");
        }

        const exists = fs.existsSync(cfgPath);
        const doc = parseIni(exists ? fs.readFileSync(cfgPath, "utf8") : "[General]\n");
        const previewSet: Record<string, string> = {};
        for (const [k, v] of setEntries) {
          const strVal = String(v);
          previewSet[k] = strVal;
          setIniValue(doc, k, strVal, "General");
        }
        if (removeKeys.length > 0) {
          removeIniKeys(doc, new Set(removeKeys));
        }

        if (a.dry_run) {
          return {
            dry_run: true,
            path: cfgPath,
            set: redactConfigEntries(previewSet),
            removed: removeKeys,
            warnings,
          };
        }

        const backupPath = exists ? moveToTrash(dataDir, cfgPath, "prismlauncher.cfg") : null;
        writeFileAtomic(cfgPath, serializeIni(doc));
        return {
          dry_run: false,
          path: cfgPath,
          backup_path: backupPath,
          set: redactConfigEntries(previewSet),
          removed: removeKeys,
          warnings,
        };
      })
  );
}
