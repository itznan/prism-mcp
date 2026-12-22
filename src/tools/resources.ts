import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { PrismMcpError } from "../errors.js";
import { assertInstanceNotRunning, buildRunningWarnings, paginate, runTool } from "./helpers.js";

export function registerResourceTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  cliAdapter: CliAdapter
): void {
  server.registerTool(
    "list_mods",
    {
      description:
        "List mods installed in a Prism instance's mods/ (or coremods/nilmods) folder, including enabled state (.disabled suffix), embedded archive metadata (Fabric, Quilt, Forge, NeoForge, LiteLoader), and Packwiz .index/*.pw.toml metadata. Returns paginated mod records.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        folder: z.enum(["mods", "coremods", "nilmods"]).default("mods").describe("Target mod folder"),
        enabled_only: z.boolean().optional().describe("If true, return only enabled mods"),
        search: z.string().optional().describe("Case-insensitive filter against filename, name, or mod_id"),
        limit: z.number().int().min(1).max(200).default(50).describe("Max mods to return (1-200)"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const mods = await fileAdapter.listMods(a.instance_id, a.folder, {
          enabledOnly: a.enabled_only,
          search: a.search,
        });
        const page = paginate(mods, a.limit, a.offset);
        return {
          instance_id: a.instance_id,
          folder: a.folder,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          mods: page.items,
        };
      })
  );

  server.registerTool(
    "list_resourcepacks",
    {
      description:
        "List resource packs in a Prism instance's resourcepacks/ directory, including enabled state (.disabled suffix), pack.mcmeta format/description, and Packwiz .index/*.pw.toml metadata. Returns paginated resourcepack records.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        enabled_only: z.boolean().optional().describe("If true, return only enabled resourcepacks"),
        search: z.string().optional().describe("Case-insensitive filter against filename, name, or description"),
        limit: z.number().int().min(1).max(200).default(50).describe("Max resourcepacks to return (1-200)"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const items = await fileAdapter.listResourcePacks(a.instance_id, {
          enabledOnly: a.enabled_only,
          search: a.search,
        });
        const page = paginate(items, a.limit, a.offset);
        return {
          instance_id: a.instance_id,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          resourcepacks: page.items,
        };
      })
  );

  server.registerTool(
    "list_shaderpacks",
    {
      description:
        "List shader packs in a Prism instance's shaderpacks/ directory, including enabled state (.disabled suffix) and Packwiz *.pw.toml metadata while ignoring *.zip.txt config sidecars. Returns paginated shaderpack records.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        enabled_only: z.boolean().optional().describe("If true, return only enabled shaderpacks"),
        search: z.string().optional().describe("Case-insensitive filter against filename or name"),
        limit: z.number().int().min(1).max(200).default(50).describe("Max shaderpacks to return (1-200)"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const items = await fileAdapter.listShaderPacks(a.instance_id, {
          enabledOnly: a.enabled_only,
          search: a.search,
        });
        const page = paginate(items, a.limit, a.offset);
        return {
          instance_id: a.instance_id,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          shaderpacks: page.items,
        };
      })
  );

  server.registerTool(
    "list_datapacks",
    {
      description:
        "List datapacks in an instance's global datapacks/ folder or a specific world's saves/<world>/datapacks/ folder (zip, folder, disabled status, pack.mcmeta, and Packwiz metadata).",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("Optional world folder name inside saves/ (omit for instance-level global datapacks/)"),
        enabled_only: z.boolean().default(false).describe("Return only enabled datapacks"),
        search: z.string().optional().describe("Case-insensitive filter against filename, name, or description"),
        limit: z.number().int().min(1).max(200).default(50).describe("Max entries to return (1-200)"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const listed = await fileAdapter.listDataPacks(a.instance_id, {
          world: a.world,
          enabledOnly: a.enabled_only,
          search: a.search,
        });
        const page = paginate(listed.datapacks, a.limit, a.offset);
        return {
          instance_id: listed.instance_id,
          scope: listed.scope,
          world: listed.world,
          global_datapacks_enabled: listed.global_datapacks_enabled,
          datapacks_dir: listed.datapacks_dir,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          datapacks: page.items,
        };
      })
  );

  server.registerTool(
    "toggle_mod",
    {
      description:
        "Enable, disable, or toggle a mod, resource pack, shader pack, texture pack, or datapack by adding or removing '.disabled'. Idempotent when action='enable' or 'disable'. Refuses if the target instance's Minecraft JVM is confirmed running unless force=true; warns if only Prism Launcher is running.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        filename: z.string().min(1).describe("Exact filename (including .disabled if currently disabled)"),
        action: z.enum(["enable", "disable", "toggle"]).default("toggle").describe("Toggle action"),
        folder: z
          .enum(["mods", "coremods", "nilmods", "resourcepacks", "shaderpacks", "datapacks", "texturepacks"])
          .default("mods")
          .describe("Target pack folder"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("Optional world folder name inside saves/ when folder='datapacks'"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow toggling even if the target instance's Minecraft JVM is confirmed running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(a.instance_id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        assertInstanceNotRunning(
          `toggle '${a.filename}'`,
          a.instance_id,
          runningStatus,
          launchStatus.jvm_pid,
          false,
          a.force
        );
        const res = fileAdapter.toggleMod(a.instance_id, a.filename, a.action, a.folder, a.world);
        return {
          ...res,
          warnings,
        };
      })
  );

  server.registerTool(
    "delete_mod",
    {
      description:
        "Safely remove a mod, resource pack, shader pack, texture pack, or datapack (plus matching .pw.toml metadata). Defaults to dry_run=true. By default moves targets into <dataDir>/.prism-mcp-trash/<ISO-timestamp>-<name>/ via atomic rename; permanent=true requires dry_run=false and exact confirm_name. Refuses if the target instance's Minecraft JVM is confirmed running or if Prism Launcher running status is unknown (process probe failed) unless force=true; warns if only Prism Launcher is running. dry_run=true always succeeds.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        filename: z.string().min(1).describe("Exact filename to remove"),
        folder: z
          .enum(["mods", "coremods", "nilmods", "resourcepacks", "shaderpacks", "datapacks", "texturepacks"])
          .default("mods")
          .describe("Target folder"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("Optional world folder name inside saves/ when folder='datapacks'"),
        dry_run: z.boolean().default(true).describe("Preview plan without modifying disk (default true)"),
        permanent: z
          .boolean()
          .default(false)
          .describe("Permanently unlink instead of moving to .prism-mcp-trash (requires dry_run=false & exact confirm_name)"),
        confirm_name: z.string().optional().describe("Required to match filename exactly when permanent=true"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow deletion even if the instance JVM is running or Prism running status is unknown"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(a.instance_id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        assertInstanceNotRunning(
          `delete '${a.filename}'`,
          a.instance_id,
          runningStatus,
          launchStatus.jvm_pid,
          a.dry_run,
          a.force
        );
        const res = fileAdapter.deleteMod(a.instance_id, a.filename, {
          folder: a.folder,
          world: a.world,
          dryRun: a.dry_run,
          permanent: a.permanent,
          confirmName: a.confirm_name,
        });
        return {
          ...res,
          warnings,
        };
      })
  );

  server.registerTool(
    "list_mod_configs",
    {
      description:
        "List text mod configuration files (.toml, .json, .json5, .cfg, .properties, .yaml, .yml) inside an instance's minecraft/config/ folder.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        search: z.string().optional().describe("Case-insensitive filter against relative config path"),
        limit: z.number().int().min(1).max(200).default(50).describe("Max config files to return (1-200)"),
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
        const items = fileAdapter.listModConfigs(a.instance_id, { search: a.search });
        const page = paginate(items, a.limit, a.offset);
        return {
          instance_id: a.instance_id,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          files: page.items,
        };
      })
  );

  server.registerTool(
    "read_mod_config",
    {
      description:
        "Read a text config file (.toml, .json, .json5, .cfg, .properties, .yaml, .yml) inside an instance's minecraft/config/ folder with strict path traversal guards and secret redaction.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        file: z.string().min(1).describe("Relative path inside minecraft/config/ (e.g. 'sodium-options.json')"),
        max_bytes: z
          .number()
          .int()
          .min(256)
          .max(1048576)
          .default(262144)
          .describe("Max UTF-8 bytes to read (default 256 KiB, max 1 MiB)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        return { ...fileAdapter.readModConfig(a.instance_id, a.file, a.max_bytes) };
      })
  );

  server.registerTool(
    "write_mod_config",
    {
      description:
        "Safely create or update a text config file (.toml, .json, .json5, .cfg, .properties, .yaml, .yml) inside minecraft/config/ with strict path traversal guards, JSON/TOML syntax check, .prism-mcp-trash backup of overwritten files, and atomic writes. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        file: z.string().min(1).describe("Relative path inside minecraft/config/ (e.g. 'sodium-options.json')"),
        content: z.string().describe("Full UTF-8 config file content"),
        create_if_missing: z.boolean().default(true).describe("Create file if it does not exist yet (default true)"),
        validate_syntax: z
          .boolean()
          .default(true)
          .describe("Validate .json and .toml syntax before writing (default true)"),
        dry_run: z.boolean().default(true).describe("Preview write without modifying disk (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(a.instance_id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        const res = fileAdapter.writeModConfig(a.instance_id, a.file, {
          content: a.content,
          createIfMissing: a.create_if_missing,
          validateSyntax: a.validate_syntax,
          dryRun: a.dry_run,
        });
        return {
          ...res,
          warnings,
        };
      })
  );
}
