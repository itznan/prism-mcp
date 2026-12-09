import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { paginate, runTool } from "./helpers.js";

export function registerWorldTools(server: McpServer, fileAdapter: FileAdapter): void {
  server.registerTool(
    "list_worlds",
    {
      description:
        "List singleplayer worlds in a Prism instance's saves/ directory by parsing gzipped NBT level.dat files. Use to obtain world folder names, display names, game mode, seed, and last-played timestamps.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max worlds to return (1-100)"),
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
        const worlds = fileAdapter.listWorlds(a.instance_id);
        const page = paginate(worlds, a.limit, a.offset);
        return {
          instance_id: a.instance_id,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          worlds: page.items,
        };
      })
  );
}
