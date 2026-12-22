#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CliAdapter } from "./adapters/CliAdapter.js";
import { FileAdapter } from "./adapters/FileAdapter.js";
import { WebAdapter } from "./adapters/WebAdapter.js";
import { PrismConfig, resolveConfig } from "./config.js";
import { logger } from "./logger.js";
import { registerExtraTools } from "./tools/extras.js";
import { registerGlobalSettingsTools } from "./tools/globalSettings.js";
import { registerInstanceConfigTools } from "./tools/instanceConfig.js";
import { registerInstanceTools } from "./tools/instances.js";
import { registerLaunchTools } from "./tools/launch.js";
import { registerLogTools } from "./tools/logs.js";
import { registerOptionsTools } from "./tools/options.js";
import { registerPlatformTools } from "./tools/platform.js";
import { registerResourceTools } from "./tools/resources.js";
import { registerScreenshotTools } from "./tools/screenshots.js";
import { registerServerTools } from "./tools/servers.js";
import { registerSystemTools } from "./tools/system.js";
import { registerWorldTools } from "./tools/worlds.js";
import { registerResources } from "./resources/index.js";
import { registerPrompts } from "./prompts/index.js";

export interface ServerDeps {
  fileAdapter?: FileAdapter;
  webAdapter?: WebAdapter;
  cliAdapter?: CliAdapter;
}

export function createServer(config: PrismConfig, deps: ServerDeps = {}): McpServer {
  const server = new McpServer({
    name: "prism-mcp",
    version: "0.4.0",
  });

  const fileAdapter = deps.fileAdapter ?? new FileAdapter(config);
  const webAdapter = deps.webAdapter ?? new WebAdapter();
  const cliAdapter = deps.cliAdapter ?? new CliAdapter(config, fileAdapter);

  registerInstanceTools(server, fileAdapter, webAdapter, cliAdapter);
  registerInstanceConfigTools(server, fileAdapter, cliAdapter, webAdapter);
  registerResourceTools(server, fileAdapter, cliAdapter);
  registerWorldTools(server, fileAdapter, cliAdapter);
  registerServerTools(server, fileAdapter, cliAdapter);
  registerOptionsTools(server, fileAdapter, cliAdapter);
  registerScreenshotTools(server, fileAdapter);
  registerLogTools(server, fileAdapter);
  registerPlatformTools(server, fileAdapter, webAdapter, cliAdapter);
  registerLaunchTools(server, cliAdapter);
  registerGlobalSettingsTools(server, fileAdapter, cliAdapter);
  registerExtraTools(server, fileAdapter);
  registerSystemTools(server, fileAdapter);
  registerResources(server, fileAdapter, config);
  registerPrompts(server, fileAdapter, webAdapter);

  logger.info("Initialized prism-mcp server", {
    dataDir: config.dataDir,
    dataDirSource: config.dataDirSource,
    prismBinSource: config.prismBinSource,
    allowExtraDirs: config.allowExtraDirs,
  });

  return server;
}

async function main(): Promise<void> {
  // Guard stdout strictly for MCP JSON-RPC frames
  console.log = (...args: unknown[]) => {
    logger.warn("Redirected console.log to stderr", { args: args.map(String) });
  };

  const config = resolveConfig();
  const server = createServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("prism-mcp stdio transport connected");
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err: unknown) => {
    logger.error("Fatal error starting prism-mcp", {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
