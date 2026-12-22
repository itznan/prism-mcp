import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";
import { createServer } from "../src/index.js";
import { readEmbeddedModMetadata } from "../src/parsers/modArchive.js";
import { readAccountsAllowlist } from "../src/safety/secretGuard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DATA_DIR = path.resolve(__dirname, "fixtures", "prism-data");
const ZIPSLIP_FIXTURE = path.resolve(__dirname, "fixtures", "zipslip.zip");

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse(first.text ?? "{}") as Record<string, unknown>;
}

async function createInMemoryClient(allowExtraDirs = false): Promise<{ client: Client; close: () => Promise<void> }> {
  const config = resolveConfig({
    env: {
      PRISM_DATA_DIR: FIXTURE_DATA_DIR,
      PRISM_ALLOW_EXTRA_DIRS: allowExtraDirs ? "1" : "0",
    },
  });
  const server = createServer(config);
  const client = new Client({ name: "test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("read-only MCP tools against fixture data dir", () => {
  it("lists all registered tools with expected readOnly, destructive, and idempotent annotations", async () => {
    const { client, close } = await createInMemoryClient();
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "check_mod_updates",
        "clean_logs",
        "copy_instance",
        "copy_world",
        "create_instance",
        "create_shortcut",
        "delete_instance",
        "delete_mod",
        "delete_screenshot",
        "delete_world",
        "export_instance",
        "export_mod_list",
        "export_modpack",
        "export_world",
        "get_global_settings",
        "get_instance",
        "get_instance_logs",
        "get_instance_notes",
        "get_launch_status",
        "import_modpack",
        "import_resource",
        "import_world",
        "install_datapack",
        "install_loader",
        "install_mod",
        "launch_instance",
        "list_accounts",
        "list_datapacks",
        "list_game_versions",
        "list_instance_groups",
        "list_instances",
        "list_java_installs",
        "list_mod_configs",
        "list_mods",
        "list_resourcepacks",
        "list_screenshots",
        "list_servers",
        "list_shaderpacks",
        "list_texturepacks",
        "list_trashed_instances",
        "list_worlds",
        "manage_components",
        "manage_instance_groups",
        "manage_mod_metadata",
        "manage_servers",
        "ping_server",
        "read_game_options",
        "read_mod_config",
        "rename_instance",
        "rename_screenshot",
        "rename_world",
        "reset_world_icon",
        "restore_instance",
        "search_mods",
        "set_instance_icon",
        "set_mod_update_lock",
        "stop_instance",
        "toggle_mod",
        "update_global_settings",
        "update_instance_notes",
        "update_instance_settings",
        "update_mod",
        "write_game_options",
        "write_mod_config",
      ]);

      const writeTools = new Set([
        "clean_logs",
        "copy_instance",
        "copy_world",
        "create_instance",
        "create_shortcut",
        "delete_instance",
        "delete_mod",
        "delete_screenshot",
        "delete_world",
        "export_instance",
        "export_modpack",
        "export_world",
        "import_modpack",
        "import_resource",
        "import_world",
        "install_datapack",
        "install_loader",
        "install_mod",
        "launch_instance",
        "manage_components",
        "manage_instance_groups",
        "manage_mod_metadata",
        "manage_servers",
        "rename_instance",
        "rename_screenshot",
        "rename_world",
        "reset_world_icon",
        "restore_instance",
        "set_instance_icon",
        "set_mod_update_lock",
        "stop_instance",
        "toggle_mod",
        "update_global_settings",
        "update_instance_notes",
        "update_instance_settings",
        "update_mod",
        "write_game_options",
        "write_mod_config",
      ]);
      const destructiveTools = new Set([
        "clean_logs",
        "delete_instance",
        "delete_mod",
        "delete_screenshot",
        "delete_world",
        "stop_instance",
      ]);
      const idempotentWriteTools = new Set([
        "create_shortcut",
        "reset_world_icon",
        "set_instance_icon",
        "set_mod_update_lock",
        "toggle_mod",
        "update_global_settings",
        "update_instance_notes",
        "update_instance_settings",
        "write_game_options",
        "write_mod_config",
      ]);

      for (const tool of listed.tools) {
        if (writeTools.has(tool.name)) {
          expect(tool.annotations?.readOnlyHint).toBe(false);
          expect(tool.annotations?.destructiveHint).toBe(destructiveTools.has(tool.name));
          expect(tool.annotations?.idempotentHint).toBe(idempotentWriteTools.has(tool.name));
        } else {
          expect(tool.annotations?.readOnlyHint).toBe(true);
          expect(tool.annotations?.destructiveHint).toBe(false);
        }
      }
    } finally {
      await close();
    }
  });

  it("list_instances discovers primary, .minecraft, and read-only AdditionalInstanceDirs", async () => {
    const { client, close } = await createInMemoryClient(false);
    try {
      const res = await client.callTool({ name: "list_instances", arguments: {} });
      const data = parseToolJson(res as { content: Array<{ type: string; text?: string }> });
      expect(data.total).toBe(3);

      const instances = data.instances as Array<Record<string, unknown>>;
      const fab = instances.find((i) => i.id === "fabric-1.21.4");
      expect(fab).toMatchObject({
        name: "Fabric 1.21.4 Pack",
        mc_version: "1.21.4",
        loader: "fabric",
        loader_version: "0.16.10",
        group: "Modded",
        managed_pack: true,
        root_type: "primary",
        readonly: false,
      });

      const ext = instances.find((i) => i.id === "external-ro");
      expect(ext).toMatchObject({
        name: "ReadOnly External",
        mc_version: "1.20.1",
        loader: "none",
        root_type: "extra_dir",
        readonly: true,
      });

      const filtered = await client.callTool({ name: "list_instances", arguments: { group: "Modded" } });
      const filteredData = parseToolJson(filtered as { content: Array<{ type: string; text?: string }> });
      expect(filteredData.total).toBe(1);
    } finally {
      await close();
    }
  });

  it("get_instance resolves by ID or UUID, supports .minecraft fallback, and redacts any cfg secret", async () => {
    const { client, close } = await createInMemoryClient();
    try {
      // Lookup by UUID
      const fabRes = await client.callTool({
        name: "get_instance",
        arguments: { instance_id: "11111111222233334444555566667777" },
      });
      const fab = parseToolJson(fabRes as { content: Array<{ type: string; text?: string }> });
      expect(fab.id).toBe("fabric-1.21.4");
      expect(fab.counts).toMatchObject({ mods: 2, enabled_mods: 1, resourcepacks: 1, shaderpacks: 1, worlds: 1 });

      // .minecraft fallback instance
      const dotMcRes = await client.callTool({
        name: "get_instance",
        arguments: { instance_id: "legacy-dotmc" },
      });
      const dotMc = parseToolJson(dotMcRes as { content: Array<{ type: string; text?: string }> });
      expect(String(dotMc.game_root)).toMatch(/[\\/]\.minecraft$/);
      expect(dotMc.counts).toMatchObject({ mods: 1, enabled_mods: 1 });

      // Missing instance returns actionable error
      const missingRes = await client.callTool({
        name: "get_instance",
        arguments: { instance_id: "does-not-exist" },
      });
      expect(missingRes.isError).toBe(true);
      const errText = ((missingRes.content as Array<{ text?: string }>)[0]?.text ?? "");
      expect(errText).toContain("list_instances");
    } finally {
      await close();
    }
  });

  it("list_mods reads embedded fabric/mcmod metadata, .disabled status, and Packwiz .pw.toml", async () => {
    const { client, close } = await createInMemoryClient();
    try {
      const res = await client.callTool({
        name: "list_mods",
        arguments: { instance_id: "fabric-1.21.4" },
      });
      const data = parseToolJson(res as { content: Array<{ type: string; text?: string }> });
      expect(data.total).toBe(2);
      const mods = data.mods as Array<Record<string, unknown>>;

      const iris = mods.find((m) => m.filename === "iris-1.8.0.jar.disabled");
      expect(iris).toMatchObject({
        enabled: false,
        mod_id: "iris",
        name: "Iris Shaders",
        version: "1.8.0",
        loader: "fabric",
      });

      const sodium = mods.find((m) => m.filename === "sodium-fabric-0.6.0.jar");
      expect(sodium).toMatchObject({
        enabled: true,
        mod_id: "sodium",
        platform: "modrinth",
        project_id: "AANobbMI",
        version_id: "verSodium",
      });

      // Legacy .minecraft instance
      const oldRes = await client.callTool({
        name: "list_mods",
        arguments: { instance_id: "legacy-dotmc", enabled_only: true },
      });
      const oldData = parseToolJson(oldRes as { content: Array<{ type: string; text?: string }> });
      expect((oldData.mods as Array<Record<string, unknown>>)[0]).toMatchObject({
        mod_id: "oldmod",
        name: "Old Forge Mod",
        loader: "forge",
      });
    } finally {
      await close();
    }
  });

  it("list_worlds parses gzipped level.dat NBT across primary and extra instances", async () => {
    const { client, close } = await createInMemoryClient();
    try {
      const res = await client.callTool({
        name: "list_worlds",
        arguments: { instance_id: "fabric-1.21.4" },
      });
      const data = parseToolJson(res as { content: Array<{ type: string; text?: string }> });
      expect(data.total).toBe(1);
      expect((data.worlds as Array<Record<string, unknown>>)[0]).toEqual({
        folder_name: "Survival World",
        level_name: "My Survival Base",
        game_type: "Survival",
        seed: "1234567890123456789",
        last_played_ms: 1730000000000,
        has_icon: true,
      });

      const extRes = await client.callTool({
        name: "list_worlds",
        arguments: { instance_id: "external-ro" },
      });
      const extData = parseToolJson(extRes as { content: Array<{ type: string; text?: string }> });
      expect((extData.worlds as Array<Record<string, unknown>>)[0]).toMatchObject({
        folder_name: "Creative Test",
        level_name: "Creative Sandbox",
        game_type: "Creative",
        seed: "-987654321098765432",
      });
    } finally {
      await close();
    }
  });

  it("list_resourcepacks and list_shaderpacks parse pack.mcmeta, ignore .txt sidecars, and attach .pw.toml", async () => {
    const { client, close } = await createInMemoryClient();
    try {
      const rp = parseToolJson(
        (await client.callTool({
          name: "list_resourcepacks",
          arguments: { instance_id: "fabric-1.21.4" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(rp.total).toBe(1);
      expect((rp.resourcepacks as Array<Record<string, unknown>>)[0]).toMatchObject({
        filename: "TestDirPack",
        enabled: true,
        is_dir: true,
        pack_format: 46,
        description: "Sample Fixture Resource Pack",
      });

      const sp = parseToolJson(
        (await client.callTool({
          name: "list_shaderpacks",
          arguments: { instance_id: "fabric-1.21.4" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(sp.total).toBe(1);
      expect((sp.shaderpacks as Array<Record<string, unknown>>)[0]).toMatchObject({
        filename: "Complementary.zip",
        name: "Complementary",
        enabled: true,
        platform: "modrinth",
        project_id: "HVnmMxH1",
      });
    } finally {
      await close();
    }
  });

  it("list_java_installs and list_accounts enforce allowlists and leak zero secrets", async () => {
    const { client, close } = await createInMemoryClient();
    try {
      const javas = parseToolJson(
        (await client.callTool({ name: "list_java_installs", arguments: {} })) as {
          content: Array<{ type: string; text?: string }>;
        }
      );
      expect(javas.configured_java_path).toBe("/usr/bin/java");
      const serializedJava = JSON.stringify(javas);
      expect(serializedJava).not.toContain("FAKE_MODRINTH_TOKEN_DO_NOT_LEAK");
      expect(serializedJava).not.toContain("FAKE_PROXY_PASSWORD_DO_NOT_LEAK");
      const managed = (javas.installs as Array<Record<string, unknown>>).find(
        (j) => j.source === "managed_runtime"
      );
      expect(managed).toMatchObject({
        source: "managed_runtime",
        version: "21.0.5",
        implementor: "Eclipse Adoptium",
        arch: "x86_64",
      });

      const accRes = parseToolJson(
        (await client.callTool({ name: "list_accounts", arguments: {} })) as {
          content: Array<{ type: string; text?: string }>;
        }
      );
      expect(accRes.total).toBe(2);
      const serializedAcc = JSON.stringify(accRes);
      for (const forbidden of [
        "FAKE_MSA_ACCESS_TOKEN_XYZ",
        "FAKE_MSA_REFRESH_TOKEN_ABC",
        "FAKE_UTOKEN_789",
        "FAKE_XRP_TOKEN_DEF",
        "FAKE_YGG_SESSION_TOKEN_123",
        "FAKE_MSA_CLIENT_ID_456",
        "FAKE_OFFLINE_CLIENT_TOKEN_000",
        "deadbeef000011112222333344445555",
      ]) {
        expect(serializedAcc).not.toContain(forbidden);
      }
      for (const acc of accRes.accounts as Array<Record<string, unknown>>) {
        expect(Object.keys(acc).sort()).toEqual(["is_default", "name", "type"]);
      }
    } finally {
      await close();
    }
  });
});

describe("fixture security checks", () => {
  it("never leaks any fake token or extra key from fixtures/accounts.json", () => {
    const accountsPath = path.join(FIXTURE_DATA_DIR, "accounts.json");
    const raw = fs.readFileSync(accountsPath, "utf8");
    expect(raw).toContain("FAKE_MSA_ACCESS_TOKEN_XYZ");

    const accounts = readAccountsAllowlist(accountsPath);
    expect(accounts).toEqual([
      { name: "BuilderSteve", type: "MSA", is_default: true },
      { name: "OfflineAlex", type: "Offline", is_default: false },
    ]);

    const serialized = JSON.stringify(accounts);
    for (const secret of [
      "FAKE_MSA_ACCESS_TOKEN_XYZ",
      "FAKE_MSA_REFRESH_TOKEN_ABC",
      "FAKE_UTOKEN_789",
      "FAKE_XRP_TOKEN_DEF",
      "FAKE_YGG_SESSION_TOKEN_123",
      "FAKE_MSA_CLIENT_ID_456",
      "FAKE_OFFLINE_CLIENT_TOKEN_000",
      "deadbeef000011112222333344445555",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const item of accounts) {
      expect(Object.keys(item).sort()).toEqual(["is_default", "name", "type"]);
    }
  });

  it("rejects zip-slip traversal entry in zipslip.zip fixture", async () => {
    await expect(readEmbeddedModMetadata(ZIPSLIP_FIXTURE)).rejects.toThrow();
  });

  it("runs compiled dist/index.js over real stdio transport cleanly", async () => {
    const distEntry = path.resolve(__dirname, "..", "dist", "index.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      env: {
        ...process.env,
        PRISM_DATA_DIR: FIXTURE_DATA_DIR,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-e2e", version: "0.1.0" });
    try {
      await client.connect(transport);
      const res = await client.callTool({ name: "list_instances", arguments: {} });
      const data = parseToolJson(res as { content: Array<{ type: string; text?: string }> });
      expect(data.total).toBe(3);
    } finally {
      await client.close();
      await transport.close();
    }
  });
});
