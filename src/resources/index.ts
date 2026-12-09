import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { PrismConfig } from "../config.js";
import { PrismMcpError } from "../errors.js";
import { redactLogText } from "../safety/secretGuard.js";

const MAX_LIST_INSTANCES = 100;
const MAX_RESOURCE_MODS = 250;

function decodeTemplateId(variables: Record<string, string | string[]>): string {
  const raw = Array.isArray(variables.id) ? variables.id[0] ?? "" : variables.id ?? "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function toMcpResourceError(err: unknown): never {
  if (err instanceof McpError) throw err;
  if (err instanceof PrismMcpError) {
    const msg = err.hint ? `[${err.code}] ${err.message} ${err.hint}` : `[${err.code}] ${err.message}`;
    throw new McpError(ErrorCode.InvalidParams, msg);
  }
  throw new McpError(ErrorCode.InternalError, err instanceof Error ? err.message : String(err));
}

function jsonResource(uri: URL, payload: unknown) {
  return {
    contents: [
      {
        uri: uri.toString(),
        mimeType: "application/json",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function registerResources(
  server: McpServer,
  fileAdapter: FileAdapter,
  config: PrismConfig
): void {
  const listInstanceIds = async () =>
    fileAdapter
      .discoverInstances()
      .slice(0, MAX_LIST_INSTANCES)
      .map((d) => d.summary.id);

  server.registerResource(
    "instances-list",
    "prism://instances",
    {
      title: "Prism Launcher Instances",
      description: "Summary list of discovered Minecraft instances (id, uuid, name, mc_version, loader, group, readonly).",
      mimeType: "application/json",
    },
    async (uri) => {
      try {
        const instances = fileAdapter.discoverInstances().map((d) => d.summary);
        return jsonResource(uri, {
          total: instances.length,
          returned: Math.min(instances.length, MAX_LIST_INSTANCES),
          instances: instances.slice(0, MAX_LIST_INSTANCES),
        });
      } catch (err) {
        toMcpResourceError(err);
      }
    }
  );

  server.registerResource(
    "instance-detail",
    new ResourceTemplate("prism://instances/{id}", {
      list: async () => ({
        resources: fileAdapter
          .discoverInstances()
          .slice(0, MAX_LIST_INSTANCES)
          .map((d) => ({
            uri: `prism://instances/${encodeURIComponent(d.summary.id)}`,
            name: d.summary.id,
            title: `Instance: ${d.summary.name}`,
            mimeType: "application/json",
          })),
      }),
      complete: { id: listInstanceIds },
    }),
    {
      title: "Instance Details",
      description: "Full instance metadata, redacted instance.cfg entries, mmc-pack.json components, and resource counts.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      try {
        const id = decodeTemplateId(variables);
        const detail = fileAdapter.getInstanceDetail(id);
        return jsonResource(uri, detail);
      } catch (err) {
        toMcpResourceError(err);
      }
    }
  );

  server.registerResource(
    "instance-mods",
    new ResourceTemplate("prism://instances/{id}/mods", {
      list: async () => ({
        resources: fileAdapter
          .discoverInstances()
          .slice(0, MAX_LIST_INSTANCES)
          .map((d) => ({
            uri: `prism://instances/${encodeURIComponent(d.summary.id)}/mods`,
            name: `${d.summary.id}-mods`,
            title: `Mods: ${d.summary.name}`,
            mimeType: "application/json",
          })),
      }),
      complete: { id: listInstanceIds },
    }),
    {
      title: "Instance Mods",
      description: "Installed mods for an instance including enabled status and archive/Packwiz metadata (capped at 250 entries).",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      try {
        const id = decodeTemplateId(variables);
        const resolvedId = fileAdapter.resolveInstance(id).summary.id;
        const mods = await fileAdapter.listMods(resolvedId, "mods");
        return jsonResource(uri, {
          instance_id: resolvedId,
          folder: "mods",
          total: mods.length,
          returned: Math.min(mods.length, MAX_RESOURCE_MODS),
          truncated: mods.length > MAX_RESOURCE_MODS,
          mods: mods.slice(0, MAX_RESOURCE_MODS),
        });
      } catch (err) {
        toMcpResourceError(err);
      }
    }
  );

  server.registerResource(
    "instance-latest-log",
    new ResourceTemplate("prism://instances/{id}/logs/latest", {
      list: async () => ({
        resources: fileAdapter
          .discoverInstances()
          .slice(0, MAX_LIST_INSTANCES)
          .filter((d) => fileAdapter.listInstanceLogs(d.summary.id).some((f) => f.category === "latest"))
          .map((d) => ({
            uri: `prism://instances/${encodeURIComponent(d.summary.id)}/logs/latest`,
            name: `${d.summary.id}-latest-log`,
            title: `Latest Log: ${d.summary.name}`,
            mimeType: "text/plain",
          })),
      }),
      complete: { id: listInstanceIds },
    }),
    {
      title: "Instance Latest Log",
      description: "Redacted tail of logs/latest.log for an instance (up to 200 lines / 64 KiB).",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      try {
        const id = decodeTemplateId(variables);
        const tailed = fileAdapter.tailInstanceLog(id, {
          logType: "latest",
          lines: 200,
          maxBytes: 65536,
        });
        return {
          contents: [
            {
              uri: uri.toString(),
              mimeType: "text/plain",
              text: tailed.content,
            },
          ],
        };
      } catch (err) {
        toMcpResourceError(err);
      }
    }
  );

  server.registerResource(
    "global-config",
    "prism://config",
    {
      title: "Sanitized Global Configuration",
      description: "Resolved paths and secret-filtered prismlauncher.cfg settings (never includes accounts.json).",
      mimeType: "application/json",
    },
    async (uri) => {
      try {
        const rawSettings = fileAdapter.readGlobalConfig();
        const sanitizedSettings: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawSettings)) {
          sanitizedSettings[k] = redactLogText(v).text;
        }
        return jsonResource(uri, {
          data_dir: fileAdapter.getDataDir(),
          data_dir_source: config.dataDirSource,
          prism_bin: config.prismBin,
          allow_extra_dirs: config.allowExtraDirs,
          config_file: "prismlauncher.cfg",
          settings: sanitizedSettings,
        });
      } catch (err) {
        toMcpResourceError(err);
      }
    }
  );
}
