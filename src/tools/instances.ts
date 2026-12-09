import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { WebAdapter } from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import { buildRunningWarnings, paginate, runTool } from "./helpers.js";
import { resolveMetaComponents } from "./platform.js";

export function registerInstanceTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  cliAdapter: CliAdapter
): void {
  server.registerTool(
    "list_instances",
    {
      description:
        "Discover Minecraft instances in Prism Launcher's InstanceDir and AdditionalInstanceDirs. Use this first to find valid instance IDs, Minecraft versions, and mod loaders. Returns paginated instance summaries with id, uuid, name, mc_version, loader, group, and read-only status.",
      inputSchema: {
        group: z.string().optional().describe("Filter by instance group name from instgroups.json"),
        search: z.string().optional().describe("Case-insensitive substring match against instance id or name"),
        limit: z.number().int().min(1).max(100).default(25).describe("Max instances to return (1-100)"),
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
        let items = fileAdapter.discoverInstances().map((d) => d.summary);
        if (a.group !== undefined) {
          const targetGroup = a.group.trim().toLowerCase();
          items = items.filter((i) => (i.group ?? "").toLowerCase() === targetGroup);
        }
        if (a.search !== undefined && a.search.trim() !== "") {
          const q = a.search.trim().toLowerCase();
          items = items.filter((i) => i.id.toLowerCase().includes(q) || i.name.toLowerCase().includes(q));
        }
        const page = paginate(items, a.limit, a.offset);
        return {
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          instances: page.items,
        };
      })
  );

  server.registerTool(
    "get_instance",
    {
      description:
        "Get detailed configuration, installed components (mmc-pack.json), folder paths (instance_root and game_root), and mod/resourcepack/shaderpack/world counts for one Prism Launcher instance. Call list_instances first to obtain an instance_id.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const detail = fileAdapter.getInstanceDetail(a.instance_id);
        return { ...detail };
      })
  );

  server.registerTool(
    "create_instance",
    {
      description:
        "Create a new Prism instance (instance.cfg + mmc-pack.json) validated against meta.prismlauncher.org/v1/. Defaults to dry_run=true. Stages in .tmp/ and renames atomically so running Prism picks it up; never overwrites existing folders or writes instgroups.json.",
      inputSchema: {
        name: z.string().min(1).describe("Display name for the new instance"),
        mc_version: z.string().min(1).describe("Minecraft version ID (validated against Prism Meta, e.g. '1.21.4')"),
        loader: z
          .enum(["none", "fabric", "quilt", "forge", "neoforge"])
          .default("none")
          .describe("Optional mod loader"),
        loader_version: z.string().min(1).optional().describe("Optional explicit loader version (defaults to recommended/latest)"),
        dry_run: z.boolean().default(true).describe("Preview plan without creating files on disk (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const safeId = fileAdapter.deriveSafeInstanceId(a.name);
        fileAdapter.checkInstanceIdCollision(safeId);

        const resolvedMeta = await resolveMetaComponents(
          webAdapter,
          a.mc_version.trim(),
          a.loader,
          a.loader_version?.trim()
        );

        const runningStatus = await cliAdapter.checkRunningStatus();
        const warnings = buildRunningWarnings(runningStatus, null);

        const primaryDir = fileAdapter.getPrimaryInstanceDir();
        const targetRoot = fileAdapter.assertWritePath(path.join(primaryDir, safeId));

        if (a.dry_run) {
          return {
            dry_run: true,
            created: false,
            instance_id: safeId,
            name: a.name.trim(),
            instance_root: targetRoot,
            mc_version: a.mc_version.trim(),
            loader: a.loader,
            loader_version: resolvedMeta.loaderVersion,
            components: resolvedMeta.components,
            planned_files: [
              path.join(targetRoot, "instance.cfg"),
              path.join(targetRoot, "mmc-pack.json"),
              path.join(targetRoot, "minecraft"),
            ],
            warnings,
          };
        }

        const created = fileAdapter.createInstanceAtomic({
          displayName: a.name.trim(),
          folderId: safeId,
          components: resolvedMeta.components,
        });

        return {
          dry_run: false,
          created: true,
          ...created,
          name: a.name.trim(),
          mc_version: a.mc_version.trim(),
          loader: a.loader,
          loader_version: resolvedMeta.loaderVersion,
          components: resolvedMeta.components,
          warnings,
        };
      })
  );

  server.registerTool(
    "delete_instance",
    {
      description:
        "Safely remove a Prism instance directory. Defaults to dry_run=true. Moves into <dataDir>/.prism-mcp-trash/<ISO-timestamp>-<id>/ via rename (never inside instances/); permanent=true requires dry_run=false and exact confirm_name. Refuses if Prism is confirmed running or instance JVM is live unless force=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        dry_run: z.boolean().default(true).describe("Preview plan without modifying disk (default true)"),
        permanent: z
          .boolean()
          .default(false)
          .describe("Permanently delete instead of moving to .prism-mcp-trash (requires dry_run=false & confirm_name)"),
        confirm_name: z.string().optional().describe("Exact instance id or name required when permanent=true"),
        force: z.boolean().default(false).describe("Allow deletion even if Prism Launcher OS process is confirmed running"),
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

        if (!a.dry_run && !a.force) {
          if (launchStatus.jvm_pid !== null) {
            throw new PrismMcpError(
              "RUNNING_JVM_CONFLICT",
              `Refusing to delete instance '${launchStatus.instance_id}' while its Minecraft JVM (PID ${launchStatus.jvm_pid}) is running.`,
              "Close Minecraft first, or pass force=true if intentional."
            );
          }
          if (runningStatus.confidence === "confirmed") {
            throw new PrismMcpError(
              "RUNNING_PRISM_REFUSED",
              `Refusing to delete instance '${launchStatus.instance_id}' while Prism Launcher is confirmed running (PIDs: ${runningStatus.prism_pids.join(", ")}).`,
              "Close Prism Launcher first, or pass force=true to override."
            );
          }
        }

        const res = fileAdapter.deleteInstance(a.instance_id, {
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
