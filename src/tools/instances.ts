import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { WebAdapter } from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import { RunningPrismStatus } from "../safety/runningGuard.js";
import { buildRunningWarnings, paginate, runTool } from "./helpers.js";
import { resolveMetaComponents } from "../services/platform.js";

function assertInstanceMutationAllowed(
  actionVerb: string,
  targetLabel: string,
  runningStatus: RunningPrismStatus,
  jvmPid: number | null,
  dryRun: boolean,
  force: boolean
): void {
  if (dryRun || force) return;
  if (jvmPid !== null) {
    throw new PrismMcpError(
      "RUNNING_JVM_CONFLICT",
      `Refusing to ${actionVerb} ${targetLabel} while its Minecraft JVM (PID ${jvmPid}) is running.`,
      "Close Minecraft first, or pass force=true if intentional."
    );
  }
  if (runningStatus.confidence === "confirmed") {
    throw new PrismMcpError(
      "RUNNING_PRISM_REFUSED",
      `Refusing to ${actionVerb} ${targetLabel} while Prism Launcher is confirmed running (PIDs: ${runningStatus.prism_pids.join(", ")}).`,
      "Close Prism Launcher first, or pass force=true to override."
    );
  }
  if (runningStatus.running === "unknown" || runningStatus.confidence === "unknown") {
    throw new PrismMcpError(
      "RUNNING_STATUS_UNKNOWN",
      `Refusing to ${actionVerb} ${targetLabel} because Prism Launcher running status is unknown (${runningStatus.note}).`,
      "Ensure Prism Launcher is closed and pass force=true to override."
    );
  }
}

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
        "Safely remove a Prism instance directory. Defaults to dry_run=true. Moves into <dataDir>/.prism-mcp-trash/<ISO-timestamp>-<id>/ via rename (never inside instances/); permanent=true requires dry_run=false and exact confirm_name. Refuses if Prism is confirmed running, running status is unknown (process probe failed), or instance JVM is live unless force=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        dry_run: z.boolean().default(true).describe("Preview plan without modifying disk (default true)"),
        permanent: z
          .boolean()
          .default(false)
          .describe("Permanently delete instead of moving to .prism-mcp-trash (requires dry_run=false & confirm_name)"),
        confirm_name: z.string().optional().describe("Exact instance id or name required when permanent=true"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow deletion even if Prism Launcher OS process is confirmed running or running status is unknown"),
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

        assertInstanceMutationAllowed(
          "delete",
          `instance '${launchStatus.instance_id}'`,
          runningStatus,
          launchStatus.jvm_pid,
          a.dry_run,
          a.force
        );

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

  server.registerTool(
    "copy_instance",
    {
      description:
        "Clone an existing Prism Launcher instance into a new instance folder with a fresh UUID, optionally including or excluding saves, screenshots, logs, and playtime. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Source instance directory ID or UUID"),
        new_name: z.string().min(1).describe("Display name for the copied instance"),
        include_saves: z.boolean().default(true).describe("Include saves/ worlds (default true)"),
        include_screenshots: z.boolean().default(true).describe("Include screenshots/ (default true)"),
        include_logs: z.boolean().default(true).describe("Include logs/ and crash-reports/ (default true)"),
        keep_playtime: z.boolean().default(true).describe("Preserve playtime and lastLaunchTime (default true)"),
        dry_run: z.boolean().default(true).describe("Preview copy plan without writing files (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(a.instance_id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);
        const res = fileAdapter.copyInstance(a.instance_id, {
          newName: a.new_name,
          includeSaves: a.include_saves,
          includeScreenshots: a.include_screenshots,
          includeLogs: a.include_logs,
          keepPlaytime: a.keep_playtime,
          dryRun: a.dry_run,
        });
        return {
          ...res,
          warnings,
        };
      })
  );

  server.registerTool(
    "rename_instance",
    {
      description:
        "Safely rename an instance's display name in instance.cfg and (by default) its folder ID, updating instgroups.json if present. Defaults to dry_run=true. Refuses if Prism is running, running status is unknown, or instance JVM is live unless force=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        new_name: z.string().min(1).describe("New display name (also used for folder name when rename_folder=true)"),
        rename_folder: z
          .boolean()
          .default(true)
          .describe("Rename the instance folder alongside instance.cfg name (default true)"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow rename even if Prism Launcher is running or running status is unknown"),
        dry_run: z.boolean().default(true).describe("Preview rename plan without modifying disk (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(a.instance_id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);

        assertInstanceMutationAllowed(
          "rename",
          `instance '${launchStatus.instance_id}'`,
          runningStatus,
          launchStatus.jvm_pid,
          a.dry_run,
          a.force
        );

        const res = fileAdapter.renameInstance(a.instance_id, {
          newName: a.new_name,
          renameFolder: a.rename_folder,
          dryRun: a.dry_run,
        });
        return {
          ...res,
          warnings,
        };
      })
  );

  server.registerTool(
    "list_instance_groups",
    {
      description:
        "List Prism Launcher instance groups from instgroups.json along with assigned instance IDs and ungrouped instances.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, () => {
        return { ...fileAdapter.listInstanceGroups() };
      })
  );

  server.registerTool(
    "manage_instance_groups",
    {
      description:
        "Create, rename, or delete instance groups and assign or unassign instances in instgroups.json atomically. Defaults to dry_run=true. Warns if Prism Launcher is running (Prism overwrites instgroups.json on change/exit), and refuses delete_group when running status is unknown unless force=true.",
      inputSchema: {
        action: z
          .enum(["create_group", "rename_group", "delete_group", "assign_instance", "unassign_instance"])
          .describe("Group management operation"),
        group: z.string().min(1).optional().describe("Target group name"),
        new_group: z.string().min(1).optional().describe("New group name (for rename_group)"),
        instance_id: z
          .string()
          .min(1)
          .optional()
          .describe("Instance ID or UUID (for assign_instance / unassign_instance)"),
        hidden: z.boolean().optional().describe("Whether the group is collapsed/hidden (for create_group / new group)"),
        icon: z.string().optional().describe("Optional group icon key (for create_group / new group)"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow delete_group even if Prism Launcher running status is unknown"),
        dry_run: z.boolean().default(true).describe("Preview instgroups.json change without writing (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const runningStatus = await cliAdapter.checkRunningStatus();
        const warnings = buildRunningWarnings(runningStatus, null);
        if (
          !a.dry_run &&
          !a.force &&
          a.action === "delete_group" &&
          (runningStatus.running === "unknown" || runningStatus.confidence === "unknown")
        ) {
          throw new PrismMcpError(
            "RUNNING_STATUS_UNKNOWN",
            `Refusing to delete group '${a.group ?? ""}' because Prism Launcher running status is unknown (${runningStatus.note}).`,
            "Ensure Prism Launcher is closed and pass force=true to override."
          );
        }
        const res = fileAdapter.manageInstanceGroups({
          action: a.action,
          group: a.group,
          newGroup: a.new_group,
          instanceId: a.instance_id,
          hidden: a.hidden,
          icon: a.icon,
          dryRun: a.dry_run,
        });
        return {
          ...res,
          warnings,
        };
      })
  );

  server.registerTool(
    "get_instance_notes",
    {
      description:
        "Read an instance's notes from instance.cfg ('notes' key, Prism Launcher's native NotesPage storage) and notes.txt if present.",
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
        return { ...fileAdapter.getInstanceNotes(a.instance_id) };
      })
  );

  server.registerTool(
    "update_instance_notes",
    {
      description:
        "Update an instance's notes in instance.cfg and/or notes.txt atomically. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        notes: z.string().describe("Full notes text content"),
        storage: z
          .enum(["both", "instance_cfg", "notes_txt"])
          .default("both")
          .describe("Where to write notes: 'both' (instance.cfg + notes.txt, default), 'instance_cfg', or 'notes_txt'"),
        dry_run: z.boolean().default(true).describe("Preview update without modifying disk (default true)"),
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
        const res = fileAdapter.updateInstanceNotes(a.instance_id, {
          notes: a.notes,
          storage: a.storage,
          dryRun: a.dry_run,
        });
        return {
          ...res,
          warnings,
        };
      })
  );

  server.registerTool(
    "list_trashed_instances",
    {
      description:
        "List trashed instances stored in <dataDir>/.prism-mcp-trash/ (newest first) with trash_id, original_id, name, mc_version, loader, and deleted_at timestamp.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(50).describe("Max trashed instances to return (1-100)"),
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
        const all = fileAdapter.listTrashedInstances();
        const page = paginate(all, a.limit, a.offset);
        return {
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          trashed_instances: page.items,
        };
      })
  );

  server.registerTool(
    "restore_instance",
    {
      description:
        "Undo instance deletion by restoring a trashed instance from <dataDir>/.prism-mcp-trash/ back into Prism's primary instances directory. Omit trash_id to undo the most recent deletion. Refuses overwrite if target exists (pass new_name to restore under another name) and refuses if Prism is running or running status is unknown unless force=true. Defaults to dry_run=true.",
      inputSchema: {
        trash_id: z
          .string()
          .min(1)
          .optional()
          .describe("Trash folder name from list_trashed_instances (omit to restore the most recent deletion)"),
        new_name: z
          .string()
          .min(1)
          .optional()
          .describe("Optional replacement instance name / folder ID (updates instance.cfg name)"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow restore even if Prism Launcher is confirmed running or running status is unknown"),
        dry_run: z.boolean().default(true).describe("Preview restore plan without modifying disk (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const runningStatus = await cliAdapter.checkRunningStatus();
        const warnings = buildRunningWarnings(runningStatus, null);
        assertInstanceMutationAllowed(
          "restore",
          a.trash_id ? `trashed instance '${a.trash_id}'` : "last trashed instance",
          runningStatus,
          null,
          a.dry_run,
          a.force
        );
        const res = fileAdapter.restoreInstance({
          trashId: a.trash_id,
          newName: a.new_name,
          dryRun: a.dry_run,
        });
        return {
          ...res,
          warnings,
        };
      })
  );
}
