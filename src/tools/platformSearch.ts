import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { MetaLoaderType, WebAdapter } from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import { paginate, runTool } from "./helpers.js";

export function registerPlatformSearchTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter
): void {
  server.registerTool(
    "search_mods",
    {
      description:
        "Search Modrinth v2 projects (mods, resourcepacks, shaders, datapacks, modpacks) with optional Minecraft version and loader filters. Pass instance_id to infer mc_version and loader from the instance's mmc-pack.json. Returns paginated hits with project_id, slug, title, description, downloads, supported versions/loaders, and project_type.",
      inputSchema: {
        query: z.string().default("").describe("Search keywords (empty browses top projects matching filters)"),
        project_type: z
          .enum(["mod", "resourcepack", "shader", "datapack", "modpack"])
          .default("mod")
          .describe("Modrinth project type"),
        mc_version: z.string().min(1).optional().describe("Filter by Minecraft version (e.g. '1.21.4')"),
        loader: z
          .string()
          .min(1)
          .optional()
          .describe("Filter by mod loader/category (e.g. 'fabric', 'neoforge', 'forge', 'quilt')"),
        instance_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional instance ID/UUID to infer mc_version and loader from mmc-pack.json"),
        sort: z
          .enum(["relevance", "downloads", "follows", "newest", "updated"])
          .default("relevance")
          .describe("Sort order"),
        limit: z.number().int().min(1).max(25).default(10).describe("Max results to return (1-25, default 10)"),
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
        let effectiveMc = a.mc_version?.trim() || undefined;
        let effectiveLoader = a.loader?.trim().toLowerCase() || undefined;
        let inferredFromInstance: string | null = null;

        if (a.instance_id !== undefined) {
          const inst = fileAdapter.resolveInstance(a.instance_id);
          inferredFromInstance = inst.summary.id;
          if (!effectiveMc && inst.summary.mc_version) {
            effectiveMc = inst.summary.mc_version;
          }
          if (!effectiveLoader && inst.summary.loader !== "none") {
            effectiveLoader = inst.summary.loader;
          }
        }

        const res = await webAdapter.searchModrinth({
          query: a.query,
          projectType: a.project_type,
          mcVersion: effectiveMc,
          loader: effectiveLoader,
          sort: a.sort,
          limit: a.limit,
          offset: a.offset,
        });

        return {
          total_hits: res.total_hits,
          offset: res.offset,
          limit: res.limit,
          filters: {
            query: a.query,
            project_type: a.project_type,
            mc_version: effectiveMc ?? null,
            loader: effectiveLoader ?? null,
            inferred_from_instance: inferredFromInstance,
          },
          hits: res.hits,
        };
      })
  );

  server.registerTool(
    "list_game_versions",
    {
      description:
        "List Minecraft game versions or compatible mod loader versions (fabric, quilt, forge, neoforge) from Prism Launcher's metadata server (meta.prismlauncher.org/v1/). Filter by release/snapshot type and optional mc_version for loader compatibility.",
      inputSchema: {
        loader: z
          .enum(["fabric", "quilt", "forge", "neoforge"])
          .optional()
          .describe("Optional mod loader; omit for Minecraft game versions"),
        mc_version: z
          .string()
          .min(1)
          .optional()
          .describe("Optional Minecraft version filter for compatible loader versions (e.g. '1.21.4')"),
        type: z
          .enum(["release", "snapshot", "all"])
          .default("release")
          .describe("Version type filter (default 'release')"),
        limit: z.number().int().min(1).max(100).default(25).describe("Max versions to return (1-100, default 25)"),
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
        const component = a.loader ?? "minecraft";
        const meta = await webAdapter.getMetaVersions(component, a.mc_version?.trim() || undefined);

        const filtered =
          a.type === "all"
            ? meta.versions
            : a.type === "snapshot" && a.loader !== undefined
              ? meta.versions.filter((v) => v.type === "snapshot" || v.type === "beta")
              : meta.versions.filter((v) => v.type === a.type);

        const page = paginate(filtered, a.limit, a.offset);
        const out: Record<string, unknown> = {
          component: meta.component,
          uid: meta.uid,
          mc_version_filter: a.mc_version ?? null,
          type_filter: a.type,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          versions: page.items,
        };

        if ((a.loader === "fabric" || a.loader === "quilt") && a.mc_version && page.total === 0) {
          out.note = `Minecraft '${a.mc_version}' was not found in Prism Meta intermediary mappings.`;
        }

        return out;
      })
  );

}
