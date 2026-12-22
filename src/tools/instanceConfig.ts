import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { PrismMcpError } from "../errors.js";
import { parseIni, removeIniKeys, serializeIni, setIniValue } from "../parsers/ini.js";
import { parseMmcPack, serializeMmcPack } from "../parsers/mmcPack.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { redactConfigEntries } from "../safety/secretGuard.js";
import { moveToTrash, writeFileAtomic } from "./fsHelpers.js";
import { buildRunningWarnings, runTool } from "./helpers.js";

const COMMAND_KEYS = new Set([
  "OverrideCommands",
  "OverrideLaunchCmd",
  "PreLoadCommand",
  "PreLaunchCommand",
  "WrapperCommand",
  "PostExitCommand",
  "OverrideEnv",
  "Env",
]);

const SECRET_KEYS = new Set([
  "ProxyPass",
  "ProxyPassword",
  "FlameKeyOverride",
  "CFKeyOverride",
  "ModrinthToken",
]);

const ICON_EXTS = new Set([".png", ".jpg", ".jpeg", ".svg", ".ico", ".webp"]);

export function registerInstanceConfigTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  cliAdapter: CliAdapter
): void {
  server.registerTool(
    "update_instance_settings",
    {
      description:
        "Update keys in an instance's instance.cfg (memory, window, console, quick-join server/world, Java path/args, performance/native flags, etc.). Command/Env keys require allow_commands=true. Secret keys are rejected. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        set: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("INI keys to set under [General]"),
        remove: z.array(z.string().min(1)).optional().describe("INI keys to remove"),
        allow_commands: z
          .boolean()
          .default(false)
          .describe("Required to modify PreLaunchCommand, WrapperCommand, PostExitCommand, or Env keys"),
        dry_run: z.boolean().default(true).describe("Preview changes without writing instance.cfg"),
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
        const inst = fileAdapter.resolveInstance(a.instance_id);
        fileAdapter.assertInstanceWritable(inst);

        const cfgPath = path.join(inst.instanceRoot, "instance.cfg");
        assertWithinRoots(cfgPath, [inst.instanceRoot]);
        if (!fs.existsSync(cfgPath)) {
          throw new PrismMcpError("FILE_NOT_FOUND", `instance.cfg not found in '${inst.summary.id}'.`);
        }

        const setEntries = Object.entries(a.set ?? {});
        const removeKeys = a.remove ?? [];
        for (const [k] of setEntries) {
          if (SECRET_KEYS.has(k)) {
            throw new PrismMcpError("FORBIDDEN_KEY", `Refusing to write secret key '${k}'.`);
          }
          if (COMMAND_KEYS.has(k) && !a.allow_commands) {
            throw new PrismMcpError(
              "UNSAFE_CONFIG_KEY",
              `Key '${k}' requires allow_commands=true because it can execute commands or change process env.`
            );
          }
        }
        for (const k of removeKeys) {
          if (SECRET_KEYS.has(k)) {
            throw new PrismMcpError("FORBIDDEN_KEY", `Refusing to remove secret key '${k}'.`);
          }
          if (COMMAND_KEYS.has(k) && !a.allow_commands) {
            throw new PrismMcpError("UNSAFE_CONFIG_KEY", `Key '${k}' requires allow_commands=true.`);
          }
        }

        const running = await cliAdapter.checkRunningStatus();
        const warnings = buildRunningWarnings(running);
        if ((running.confidence === "confirmed" || running.running === "unknown") && !a.force && !a.dry_run) {
          throw new PrismMcpError("PRISM_RUNNING", warnings.join(" ") || "Prism Launcher is running; pass force=true.");
        }

        const doc = parseIni(fs.readFileSync(cfgPath, "utf8"));
        const toSet: Record<string, string> = {};
        for (const [k, v] of setEntries) {
          const strVal = String(v);
          toSet[k] = strVal;
          setIniValue(doc, k, strVal, "General");
        }
        if (removeKeys.length > 0) {
          removeIniKeys(doc, new Set(removeKeys));
        }

        if (a.dry_run) {
          return {
            dry_run: true,
            instance_id: inst.summary.id,
            set: redactConfigEntries(toSet),
            removed: removeKeys,
            warnings,
          };
        }

        const backupPath = moveToTrash(fileAdapter.getDataDir(), cfgPath, `instance-cfg-${inst.summary.id}.cfg`);
        writeFileAtomic(cfgPath, serializeIni(doc));
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          set: redactConfigEntries(toSet),
          removed: removeKeys,
          backup_path: backupPath,
          warnings,
        };
      })
  );

  server.registerTool(
    "manage_components",
    {
      description:
        "Inspect or edit components in an instance's mmc-pack.json (list, set_version, add, remove, toggle_disabled, reorder). Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        action: z.enum(["list", "set_version", "add", "remove", "toggle_disabled", "reorder"]).describe("Component action"),
        uid: z.string().min(1).optional().describe("Component UID (e.g. 'net.minecraft', 'net.fabricmc.fabric-loader')"),
        version: z.string().min(1).optional().describe("Version string (for add / set_version)"),
        cached_name: z.string().optional().describe("Optional display name when adding a component"),
        disabled: z.boolean().optional().describe("Explicit disabled state for toggle_disabled (toggles if omitted)"),
        new_index: z.number().int().min(0).optional().describe("Destination index for reorder"),
        dry_run: z.boolean().default(true).describe("Preview changes without writing mmc-pack.json"),
        force: z.boolean().default(false).describe("Allow writing even if Prism is confirmed running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        const packPath = path.join(inst.instanceRoot, "mmc-pack.json");
        assertWithinRoots(packPath, [inst.instanceRoot]);
        if (!fs.existsSync(packPath)) {
          throw new PrismMcpError("FILE_NOT_FOUND", `mmc-pack.json not found in '${inst.summary.id}'.`);
        }

        const pack = parseMmcPack(fs.readFileSync(packPath, "utf8"));
        if (a.action === "list") {
          return {
            instance_id: inst.summary.id,
            format_version: pack.formatVersion,
            total: pack.components.length,
            components: pack.components.map((c, index) => ({
              index,
              uid: c.uid,
              version: c.version ?? null,
              disabled: Boolean(c.disabled),
              important: Boolean(c.important),
              cached_name: c.cachedName ?? null,
            })),
          };
        }

        fileAdapter.assertInstanceWritable(inst);
        if (!a.uid) {
          throw new PrismMcpError("INVALID_INPUT", `Action '${a.action}' requires uid.`);
        }

        const idx = pack.components.findIndex((c) => c.uid === a.uid);
        if (a.action === "add") {
          if (idx !== -1) throw new PrismMcpError("COMPONENT_EXISTS", `Component '${a.uid}' already exists.`);
          if (!a.version) throw new PrismMcpError("INVALID_INPUT", "add requires version.");
          pack.components.push({
            uid: a.uid,
            version: a.version,
            cachedName: a.cached_name ?? a.uid,
            cachedVersion: a.version,
            important: a.uid === "net.minecraft",
            disabled: false,
          });
        } else {
          if (idx === -1) throw new PrismMcpError("COMPONENT_NOT_FOUND", `Component '${a.uid}' not found.`);
          if (a.action === "set_version") {
            if (!a.version) throw new PrismMcpError("INVALID_INPUT", "set_version requires version.");
            pack.components[idx] = { ...pack.components[idx], version: a.version, cachedVersion: a.version };
          } else if (a.action === "remove") {
            pack.components.splice(idx, 1);
          } else if (a.action === "toggle_disabled") {
            const next = a.disabled !== undefined ? a.disabled : !Boolean(pack.components[idx].disabled);
            pack.components[idx] = { ...pack.components[idx], disabled: next };
          } else if (a.action === "reorder") {
            if (a.new_index === undefined || a.new_index >= pack.components.length) {
              throw new PrismMcpError("INVALID_INPUT", "reorder requires valid new_index within components list.");
            }
            const [item] = pack.components.splice(idx, 1);
            pack.components.splice(a.new_index, 0, item);
          }
        }

        const running = await cliAdapter.checkRunningStatus();
        const warnings = buildRunningWarnings(running);
        if ((running.confidence === "confirmed" || running.running === "unknown") && !a.force && !a.dry_run) {
          throw new PrismMcpError("PRISM_RUNNING", warnings.join(" ") || "Prism Launcher is running; pass force=true.");
        }

        const summary = pack.components.map((c, index) => ({
          index,
          uid: c.uid,
          version: c.version ?? null,
          disabled: Boolean(c.disabled),
        }));

        if (a.dry_run) {
          return { dry_run: true, instance_id: inst.summary.id, action: a.action, components: summary, warnings };
        }

        const backupPath = moveToTrash(fileAdapter.getDataDir(), packPath, `mmc-pack-${inst.summary.id}.json`);
        writeFileAtomic(packPath, serializeMmcPack(pack));
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          action: a.action,
          backup_path: backupPath,
          components: summary,
          warnings,
        };
      })
  );

  server.registerTool(
    "set_instance_icon",
    {
      description:
        "Set an instance's iconKey in instance.cfg, optionally copying an image file from inside <dataDir> into <dataDir>/icons/. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        icon_key: z.string().min(1).describe("Built-in or custom iconKey name (without extension)"),
        source_image_path: z
          .string()
          .min(1)
          .optional()
          .describe("Optional image file path inside <dataDir> to copy into <dataDir>/icons/<icon_key>.<ext>"),
        dry_run: z.boolean().default(true).describe("Preview without modifying icon or instance.cfg"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        fileAdapter.assertInstanceWritable(inst);
        const safeKey = fileAdapter.assertSafeSingleSegment(a.icon_key, "icon_key");
        const dataDir = fileAdapter.getDataDir();
        const cfgPath = path.join(inst.instanceRoot, "instance.cfg");
        let installedIconPath: string | null = null;

        if (a.source_image_path) {
          const src = path.resolve(dataDir, a.source_image_path);
          assertWithinRoots(src, [dataDir]);
          const ext = path.extname(src).toLowerCase();
          if (!ICON_EXTS.has(ext)) {
            throw new PrismMcpError("INVALID_INPUT", `Unsupported icon extension: ${ext}`);
          }
          if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
            throw new PrismMcpError("FILE_NOT_FOUND", `Source icon image not found: ${src}`);
          }
          installedIconPath = path.join(dataDir, "icons", `${safeKey}${ext}`);
          assertWithinRoots(installedIconPath, [path.join(dataDir, "icons")]);
          if (!a.dry_run) {
            fs.mkdirSync(path.dirname(installedIconPath), { recursive: true });
            fs.copyFileSync(src, installedIconPath);
          }
        }

        if (!a.dry_run) {
          const doc = parseIni(fs.readFileSync(cfgPath, "utf8"));
          setIniValue(doc, "iconKey", safeKey, "General");
          writeFileAtomic(cfgPath, serializeIni(doc));
        }

        return {
          dry_run: a.dry_run,
          instance_id: inst.summary.id,
          icon_key: safeKey,
          installed_icon_path: installedIconPath,
        };
      })
  );

  server.registerTool(
    "create_shortcut",
    {
      description:
        "Create a launch shortcut file (.cmd on Windows, .sh/.desktop on Unix) inside <dataDir>/shortcuts/ that launches the given instance via Prism CLI. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        name: z.string().min(1).optional().describe("Shortcut filename base (defaults to instance ID)"),
        server: z.string().optional().describe("Optional server address to auto-join"),
        world: z.string().optional().describe("Optional world name to auto-join"),
        dry_run: z.boolean().default(true).describe("Preview shortcut content without writing"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        const dataDir = fileAdapter.getDataDir();
        const shortcutsDir = path.join(dataDir, "shortcuts");
        const baseName = fileAdapter.assertSafeSingleSegment(a.name ?? inst.summary.id, "shortcut name");
        const isWin = process.platform === "win32";
        const filename = isWin ? `${baseName}.cmd` : `${baseName}.sh`;
        const outPath = path.join(shortcutsDir, filename);
        assertWithinRoots(outPath, [shortcutsDir]);

        const argsList = ["-d", dataDir, "--launch", inst.summary.id];
        if (a.server) argsList.push("--server", a.server);
        else if (a.world) argsList.push("--world", a.world);

        const prismBin = "prismlauncher";
        const content = isWin
          ? `@echo off\r\nstart "" "${prismBin}" ${argsList.map((x) => `"${x.replace(/"/g, '""')}"`).join(" ")}\r\n`
          : `#!/bin/sh\nexec ${prismBin} ${argsList.map((x) => `'${x.replace(/'/g, "'\\''")}'`).join(" ")} &\n`;

        if (!a.dry_run) {
          writeFileAtomic(outPath, content);
          if (!isWin) {
            try {
              fs.chmodSync(outPath, 0o755);
            } catch {
              // best effort
            }
          }
        }

        return {
          dry_run: a.dry_run,
          instance_id: inst.summary.id,
          shortcut_path: outPath,
          content,
        };
      })
  );
}
