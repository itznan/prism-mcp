import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { WebAdapter } from "../adapters/WebAdapter.js";
import { registerPlatformInstallTools } from "./platformInstall.js";
import { registerPlatformModpackTools } from "./platformModpacks.js";
import { registerPlatformSearchTools } from "./platformSearch.js";

export { checkModUpdatesForInstance, resolveMetaComponents } from "../services/platform.js";

export function registerPlatformTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  cliAdapter: CliAdapter
): void {
  registerPlatformSearchTools(server, fileAdapter, webAdapter);
  registerPlatformInstallTools(server, fileAdapter, webAdapter, cliAdapter);
  registerPlatformModpackTools(server, fileAdapter, webAdapter, cliAdapter);
}
