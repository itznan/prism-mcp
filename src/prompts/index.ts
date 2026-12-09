import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { WebAdapter } from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import { resolveMetaComponents } from "../tools/platform.js";

const MAX_PROMPT_MODS = 150;
const MAX_MODRINTH_UPDATE_CHECKS = 20;

function toMcpPromptError(err: unknown): never {
  if (err instanceof McpError) throw err;
  if (err instanceof PrismMcpError) {
    const msg = err.hint ? `[${err.code}] ${err.message} ${err.hint}` : `[${err.code}] ${err.message}`;
    throw new McpError(ErrorCode.InvalidParams, msg);
  }
  throw new McpError(ErrorCode.InternalError, err instanceof Error ? err.message : String(err));
}

function tryTailLog(
  fileAdapter: FileAdapter,
  instanceId: string,
  logType: "crash_report" | "latest" | "launcher",
  lines: number,
  maxBytes: number
) {
  try {
    return fileAdapter.tailInstanceLog(instanceId, { logType, lines, maxBytes });
  } catch (err) {
    if (err instanceof PrismMcpError && err.code === "LOG_NOT_FOUND") {
      return null;
    }
    throw err;
  }
}

export function registerPrompts(
  server: McpServer,
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter
): void {
  server.registerPrompt(
    "diagnose-crash",
    {
      title: "Diagnose Minecraft Crash",
      description:
        "Gather instance metadata, installed mods, latest crash report, and logs/latest.log (redacted) to triage a launch or runtime crash.",
      argsSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
      },
    },
    async ({ instance_id }) => {
      try {
        const detail = fileAdapter.getInstanceDetail(instance_id);
        const mods = await fileAdapter.listMods(detail.id, "mods");
        const crashTail = tryTailLog(fileAdapter, detail.id, "crash_report", 120, 32768);
        const latestTail = tryTailLog(fileAdapter, detail.id, "latest", 150, 32768);
        const launcherTail = crashTail || latestTail ? null : tryTailLog(fileAdapter, detail.id, "launcher", 80, 16384);

        const modLines = mods
          .slice(0, MAX_PROMPT_MODS)
          .map(
            (m) =>
              `- ${m.enabled ? "[enabled]" : "[disabled]"} ${m.filename}` +
              (m.mod_id ? ` (id=${m.mod_id}, ver=${m.version ?? "?"})` : "")
          );
        if (mods.length > MAX_PROMPT_MODS) {
          modLines.push(`... and ${mods.length - MAX_PROMPT_MODS} more mods`);
        }

        const sections: string[] = [
          `Diagnose the crash or launch failure for Prism Launcher instance '${detail.id}'.`,
          "",
          "## Instance Metadata",
          `- Name: ${detail.name}`,
          `- Minecraft: ${detail.mc_version ?? "unknown"}`,
          `- Loader: ${detail.loader}${detail.loader_version ? ` ${detail.loader_version}` : ""}`,
          `- Java path override: ${detail.config.JavaPath ?? "(inherits global setting)"}`,
          `- Memory overrides: min=${detail.config.MinMemAlloc ?? "default"} MiB, max=${detail.config.MaxMemAlloc ?? "default"} MiB`,
          `- Mods count: ${detail.counts.mods} (${detail.counts.enabled_mods} enabled)`,
          "",
          "## Installed Mods",
          ...(modLines.length > 0 ? modLines : ["(none)"]),
        ];

        if (crashTail) {
          sections.push(
            "",
            `## Latest Crash Report (${crashTail.file}, lines=${crashTail.lines_returned})`,
            "```",
            crashTail.content,
            "```"
          );
        } else {
          sections.push("", "## Latest Crash Report", "(No crash-reports/*.txt file found.)");
        }

        if (latestTail) {
          sections.push(
            "",
            `## Latest Game Log (${latestTail.file}, lines=${latestTail.lines_returned})`,
            "```",
            latestTail.content,
            "```"
          );
        } else if (launcherTail) {
          sections.push(
            "",
            `## Launcher Log (${launcherTail.file}, lines=${launcherTail.lines_returned})`,
            "```",
            launcherTail.content,
            "```"
          );
        } else {
          sections.push("", "## Game Log", "(No logs/latest.log or PrismLauncher-0.log found.)");
        }

        sections.push(
          "",
          "## Triage Instructions",
          "1. Identify the root-cause exception, missing/incompatible dependency mod, loader/MC mismatch, mixin conflict, or Java version incompatibility.",
          "2. Point to the exact mod filenames or components involved.",
          "3. Recommend safe recovery actions using reversible MCP tools first (e.g., `list_java_installs`, `search_mods`, `toggle_mod` to bisect offending mods, or `get_instance_logs` for older rotated logs)."
        );

        return {
          messages: [
            {
              role: "user",
              content: { type: "text", text: sections.join("\n") },
            },
          ],
        };
      } catch (err) {
        toMcpPromptError(err);
      }
    }
  );

  server.registerPrompt(
    "setup-modded-instance",
    {
      title: "Set Up Modded Instance",
      description:
        "Validate Minecraft and mod loader versions against Prism Meta and outline a safe dry-run-first create_instance + install_mod workflow.",
      argsSchema: {
        mc_version: z.string().min(1).describe("Minecraft version ID (e.g. '1.21.4')"),
        loader: z.enum(["none", "fabric", "quilt", "forge", "neoforge"]).describe("Mod loader to configure"),
        mods: z
          .string()
          .optional()
          .describe("Optional comma-separated Modrinth slugs or project IDs (e.g. 'sodium,lithium,fabric-api')"),
      },
    },
    async ({ mc_version, loader, mods }) => {
      try {
        const mcTrimmed = mc_version.trim();
        const meta = await resolveMetaComponents(webAdapter, mcTrimmed, loader);
        const modList = (mods ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
          .slice(0, 30);

        const sections: string[] = [
          `Plan and execute a clean modded Prism Launcher setup for Minecraft ${mcTrimmed} (${loader}).`,
          "",
          "## Validated Prism Meta Components",
          `- Minecraft: ${mcTrimmed}`,
          `- Loader: ${loader}${meta.loaderVersion ? ` (${meta.loaderVersion})` : ""}`,
          ...meta.components.map((c) => `- ${c.uid} == ${c.version}`),
          "",
          "## Safe Dry-Run Workflow",
          `1. Preview instance creation first: call \`create_instance(name="<chosen-name>", mc_version="${mcTrimmed}", loader="${loader}"${meta.loaderVersion ? `, loader_version="${meta.loaderVersion}"` : ""}, dry_run=true)\`.`,
          "2. Confirm target folder, absence of collisions, and running-Prism warnings, then run `create_instance(..., dry_run=false)`.",
        ];

        if (modList.length > 0) {
          sections.push(
            "3. Preview each requested mod with required dependency resolution before writing:",
            ...modList.map(
              (slug) =>
                `   - \`install_mod(instance_id="<chosen-name>", project_id="${slug}", dependencies=true, dry_run=true)\``
            ),
            "4. Present the combined file/dependency/hash download plan to the user, then apply each with `dry_run=false`.",
            "5. Verify installed mods via `list_mods` (or `prism://instances/<id>/mods`), then optionally run `launch_instance` + `get_launch_status`."
          );
        } else {
          sections.push(
            "3. Use `search_mods(instance_id=\"<chosen-name>\", query=...)` to discover compatible mods, preview with `install_mod(..., dry_run=true, dependencies=true)`, then install with `dry_run=false`."
          );
        }

        return {
          messages: [
            {
              role: "user",
              content: { type: "text", text: sections.join("\n") },
            },
          ],
        };
      } catch (err) {
        toMcpPromptError(err);
      }
    }
  );

  server.registerPrompt(
    "update-mods-check",
    {
      title: "Check Mod Updates",
      description:
        "Inspect installed mods for an instance and compare Modrinth-tracked mods against the latest compatible versions for its MC version and loader.",
      argsSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
      },
    },
    async ({ instance_id }) => {
      try {
        const detail = fileAdapter.getInstanceDetail(instance_id);
        const mods = await fileAdapter.listMods(detail.id, "mods");
        const filterLoader = detail.loader !== "none" ? detail.loader : undefined;

        const tracked = mods.filter((m) => m.platform === "modrinth" && Boolean(m.project_id));
        const untracked = mods.filter((m) => !(m.platform === "modrinth" && Boolean(m.project_id)));

        const trackedChecked = tracked.slice(0, MAX_MODRINTH_UPDATE_CHECKS);
        const updateRows: string[] = [];

        for (const mod of trackedChecked) {
          const projectId = mod.project_id!;
          try {
            const candidates = await webAdapter.getModrinthProjectVersions(projectId, {
              mcVersion: detail.mc_version ?? undefined,
              loader: filterLoader,
            });
            const latest = candidates[0];
            if (!latest) {
              updateRows.push(
                `- ${mod.filename} (project=${projectId}, current=${mod.version ?? mod.version_id ?? "?"}): no compatible version found for ${detail.mc_version ?? "?"} (${detail.loader})`
              );
            } else if (mod.version_id === latest.id) {
              updateRows.push(`- ${mod.filename} (project=${projectId}): UP TO DATE (${latest.version_number} [${latest.id}])`);
            } else {
              updateRows.push(
                `- ${mod.filename} (project=${projectId}, current_ver=${mod.version ?? "?"}, current_id=${mod.version_id ?? "?"}): UPDATE AVAILABLE -> ${latest.version_number} [${latest.id}]`
              );
            }
          } catch (err) {
            updateRows.push(
              `- ${mod.filename} (project=${projectId}): check failed (${err instanceof Error ? err.message : String(err)})`
            );
          }
        }

        if (tracked.length > MAX_MODRINTH_UPDATE_CHECKS) {
          updateRows.push(
            `... skipped checking ${tracked.length - MAX_MODRINTH_UPDATE_CHECKS} additional Modrinth-tracked mods (cap=${MAX_MODRINTH_UPDATE_CHECKS})`
          );
        }

        const untrackedLines = untracked
          .slice(0, 50)
          .map(
            (m) =>
              `- ${m.filename} (mod_id=${m.mod_id ?? "?"}, version=${m.version ?? "?"}, ${m.enabled ? "enabled" : "disabled"})`
          );
        if (untracked.length > 50) {
          untrackedLines.push(`... and ${untracked.length - 50} more mods without .pw.toml metadata`);
        }

        const sections = [
          `Review available mod updates for Prism Launcher instance '${detail.id}' (MC ${detail.mc_version ?? "unknown"}, loader=${detail.loader}).`,
          "",
          `## Modrinth-Tracked Mods Checked (${trackedChecked.length}/${tracked.length})`,
          ...(updateRows.length > 0 ? updateRows : ["(No mods have .index/*.pw.toml Modrinth metadata.)"]),
          "",
          `## Mods Without .pw.toml Metadata (${untracked.length})`,
          ...(untrackedLines.length > 0
            ? untrackedLines
            : ["(All mods have Modrinth metadata.)"]),
          "",
          "## Recommended Update Workflow",
          "1. For each mod with UPDATE AVAILABLE, preview via `install_mod(instance_id=\"" + detail.id + "\", project_id=\"<project>\", version_id=\"<version_id>\", dependencies=true, dry_run=true)`.",
          "2. Before replacing or deleting older jars, soft-delete obsolete jars via `delete_mod(..., dry_run=false)` (reversible in `.prism-mcp-trash/`) or use `replace=true` when filenames match.",
          "3. For untracked jars, search by `mod_id` or `name` using `search_mods(instance_id=\"" + detail.id + "\", query=...)` before installing.",
        ];

        return {
          messages: [
            {
              role: "user",
              content: { type: "text", text: sections.join("\n") },
            },
          ],
        };
      } catch (err) {
        toMcpPromptError(err);
      }
    }
  );
}
