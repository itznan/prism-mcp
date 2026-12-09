import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { buildRunningWarnings, paginate, runTool } from "./helpers.js";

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
    "toggle_mod",
    {
      description:
        "Enable, disable, or toggle a mod, resource pack, or shader pack by adding or removing '.disabled'. Idempotent when action='enable' or 'disable'. Allowed while Prism/game runs (warns; reports OS lock errors clearly on Windows).",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        filename: z.string().min(1).describe("Exact filename (including .disabled if currently disabled)"),
        action: z.enum(["enable", "disable", "toggle"]).default("toggle").describe("Toggle action"),
        folder: z
          .enum(["mods", "coremods", "nilmods", "resourcepacks", "shaderpacks"])
          .default("mods")
          .describe("Target pack folder"),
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
        const res = fileAdapter.toggleMod(a.instance_id, a.filename, a.action, a.folder);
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
        "Safely remove a mod, resource pack, or shader pack (plus matching .pw.toml metadata). Defaults to dry_run=true. By default moves targets into <dataDir>/.prism-mcp-trash/<ISO-timestamp>-<name>/ via atomic rename; permanent=true requires dry_run=false and exact confirm_name.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        filename: z.string().min(1).describe("Exact filename to remove"),
        folder: z
          .enum(["mods", "coremods", "nilmods", "resourcepacks", "shaderpacks"])
          .default("mods")
          .describe("Target folder"),
        dry_run: z.boolean().default(true).describe("Preview plan without modifying disk (default true)"),
        permanent: z
          .boolean()
          .default(false)
          .describe("Permanently unlink instead of moving to .prism-mcp-trash (requires dry_run=false & exact confirm_name)"),
        confirm_name: z.string().optional().describe("Required to match filename exactly when permanent=true"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(a.instance_id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        const res = fileAdapter.deleteMod(a.instance_id, a.filename, {
          folder: a.folder,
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
}
