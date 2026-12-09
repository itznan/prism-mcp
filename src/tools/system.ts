import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { readAccountsAllowlist } from "../safety/secretGuard.js";
import { paginate, runTool } from "./helpers.js";

export function registerSystemTools(server: McpServer, fileAdapter: FileAdapter): void {
  server.registerTool(
    "list_java_installs",
    {
      description:
        "List configured Java paths from prismlauncher.cfg / instance.cfg and Prism-managed Java runtimes under <dataDir>/java/. Reads <javaHome>/release metadata inside <dataDir>/java/ without executing Java binaries.",
      inputSchema: {
        instance_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional instance ID/UUID to include only that instance's Java override"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max installs to return (1-100)"),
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
        const summary = fileAdapter.listJavaInstalls(a.instance_id);
        const page = paginate(summary.installs, a.limit, a.offset);
        return {
          configured_java_path: summary.configured_java_path,
          pinned_javas: summary.pinned_javas,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          installs: page.items,
        };
      })
  );

  server.registerTool(
    "list_accounts",
    {
      description:
        "List Minecraft account profile names, types (MSA or Offline), and default marker from accounts.json via strict allowlist. Never exposes access tokens, refresh tokens, client IDs, or UUIDs.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, () => {
        const accountsPath = path.join(fileAdapter.getDataDir(), "accounts.json");
        const accounts = readAccountsAllowlist(accountsPath);
        return {
          total: accounts.length,
          accounts: accounts.map((acc) => ({
            name: acc.name,
            type: acc.type,
            is_default: acc.is_default,
          })),
        };
      })
  );
}
