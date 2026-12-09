import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { runTool } from "./helpers.js";

export function registerLaunchTools(server: McpServer, cliAdapter: CliAdapter): void {
  server.registerTool(
    "launch_instance",
    {
      description:
        "Launch a Prism Launcher Minecraft instance via the prismlauncher CLI and return immediately with cli_pid, forwarded_to_running_instance, running signals, and expected log paths (does NOT tail logs). Call get_launch_status afterwards to inspect JVM startup.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        server: z
          .string()
          .min(1)
          .optional()
          .describe("Server address to join on launch (host or host:port); mutually exclusive with world"),
        world: z
          .string()
          .min(1)
          .optional()
          .describe("World folder_name from list_worlds to load on launch; mutually exclusive with server"),
        profile: z
          .string()
          .min(1)
          .optional()
          .describe("Account profile name from accounts.json allowlist to use for launch"),
        offline: z
          .string()
          .min(1)
          .optional()
          .describe("Launch offline using this player username"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const result = await cliAdapter.launchInstance({
          instance_id: a.instance_id,
          server: a.server,
          world: a.world,
          profile: a.profile,
          offline: a.offline,
        });
        return { ...result };
      })
  );

  server.registerTool(
    "get_launch_status",
    {
      description:
        "Check whether an instance's Minecraft JVM is currently starting, running, exited, or unknown by probing OS Java processes (matching instance natives dir + org.prismlauncher.EntryPoint), Prism running signals, and log paths. Read-only.",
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
      runTool(args, async (a) => {
        const result = await cliAdapter.getLaunchStatus(a.instance_id);
        return { ...result };
      })
  );
}
