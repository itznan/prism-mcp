import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { CliAdapter } from "../src/adapters/CliAdapter.js";
import { FileAdapter } from "../src/adapters/FileAdapter.js";
import { FetchLike, WebAdapter } from "../src/adapters/WebAdapter.js";
import { resolveConfig } from "../src/config.js";
import { createServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DATA_DIR = path.resolve(__dirname, "fixtures", "prism-data");
const FIXTURE_WEB_DIR = path.resolve(__dirname, "fixtures", "web");

function copyFixtureDataDir(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-res-prompt-test-"));
  fs.cpSync(FIXTURE_DATA_DIR, tmp, { recursive: true });
  return tmp;
}

async function createTestHarness(dataDir: string, fetchFn?: FetchLike) {
  const config = resolveConfig({
    env: { PRISM_DATA_DIR: dataDir, PRISM_BIN: "/mock/prism" },
  });
  const fileAdapter = new FileAdapter(config);
  const webAdapter = new WebAdapter({
    fetchFn: fetchFn ?? (async () => new Response("{}", { status: 404 })),
  });
  const cliAdapter = new CliAdapter(config, fileAdapter, {
    binaryExistsFn: () => true,
    probeProcessesFn: async () => [],
    tmpDir: path.join(dataDir, "mock-tmp"),
  });

  const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
  const client = new Client({ name: "resources-prompts-test", version: "0.1.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);

  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("MCP Resources & Prompts (Step 8)", () => {
  it("lists static resources, resource templates, and reads instances, details, mods, redacted logs, redacted config, and errors on unknown URIs", async () => {
    const tmp = copyFixtureDataDir();
    try {
      // Seed a >250 line latest.log with fake secrets and a custom token-bearing setting in prismlauncher.cfg
      const logsDir = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      const lines = Array.from({ length: 240 }, (_, i) => `[22:00:00] [main/INFO]: line ${i + 1}`);
      lines.push(
        "Authorization: Bearer FAKE_LOG_BEARER_SECRET_123",
        "Token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.sig_fake_12345",
        "(Session ID is token:FAKE_MC_SESSION_999:deadbeef000011112222333344445555)",
        "[22:01:00] [main/INFO]: tail end line"
      );
      fs.writeFileSync(path.join(logsDir, "latest.log"), lines.join("\n"), "utf8");
      fs.appendFileSync(path.join(tmp, "prismlauncher.cfg"), "\nCustomTokenSetting=Bearer FAKE_CFG_BEARER_XYZ\n");

      const { client, close } = await createTestHarness(tmp);
      try {
        const listed = await client.listResources();
        const uris = listed.resources.map((r) => r.uri);
        expect(uris).toContain("prism://instances");
        expect(uris).toContain("prism://config");
        expect(uris).toContain("prism://instances/fabric-1.21.4");
        expect(uris).toContain("prism://instances/fabric-1.21.4/mods");
        expect(uris).toContain("prism://instances/fabric-1.21.4/logs/latest");
        // legacy-dotmc has no latest.log so should not advertise a broken logs/latest entry
        expect(uris).not.toContain("prism://instances/legacy-dotmc/logs/latest");

        const templates = await client.listResourceTemplates();
        expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toEqual(
          expect.arrayContaining([
            "prism://instances/{id}",
            "prism://instances/{id}/mods",
            "prism://instances/{id}/logs/latest",
          ])
        );

        // Read prism://instances
        const instancesRes = await client.readResource({ uri: "prism://instances" });
        const instancesJson = JSON.parse((instancesRes.contents[0] as { text: string }).text);
        expect(instancesJson.total).toBe(3);
        expect(instancesJson.instances.map((i: { id: string }) => i.id)).toContain("fabric-1.21.4");

        // Read prism://instances/{id}
        const detailRes = await client.readResource({ uri: "prism://instances/fabric-1.21.4" });
        const detailJson = JSON.parse((detailRes.contents[0] as { text: string }).text);
        expect(detailJson.id).toBe("fabric-1.21.4");
        expect(detailJson.loader).toBe("fabric");
        expect(detailJson.counts.mods).toBe(2);

        // Read prism://instances/{id}/mods
        const modsRes = await client.readResource({ uri: "prism://instances/fabric-1.21.4/mods" });
        const modsJson = JSON.parse((modsRes.contents[0] as { text: string }).text);
        expect(modsJson.total).toBe(2);
        expect(modsJson.mods.some((m: { mod_id?: string }) => m.mod_id === "sodium")).toBe(true);

        // Read prism://instances/{id}/logs/latest -> tailed & redacted
        const logRes = await client.readResource({ uri: "prism://instances/fabric-1.21.4/logs/latest" });
        const logText = (logRes.contents[0] as { text: string }).text;
        expect(logText.split("\n").length).toBeLessThanOrEqual(200);
        expect(logText).not.toContain("line 1\n");
        expect(logText).toContain("tail end line");
        expect(logText).not.toContain("FAKE_LOG_BEARER_SECRET_123");
        expect(logText).not.toContain("eyJhbGciOiJIUzI1NiJ9");
        expect(logText).not.toContain("FAKE_MC_SESSION_999");
        expect(logText).toContain("[REDACTED]");
        expect(logText).toContain("[REDACTED_JWT]");

        // Read prism://config -> sanitized & zero accounts.json exposure
        const cfgRes = await client.readResource({ uri: "prism://config" });
        const cfgText = (cfgRes.contents[0] as { text: string }).text;
        const cfgJson = JSON.parse(cfgText);
        expect(cfgJson.settings.ModrinthToken).toBe("[REDACTED]");
        expect(cfgJson.settings.ProxyPass).toBe("[REDACTED]");
        expect(cfgJson.settings.MaxMemAlloc).toBe("4096");
        expect(cfgText).not.toContain("FAKE_MODRINTH_TOKEN_DO_NOT_LEAK");
        expect(cfgText).not.toContain("FAKE_PROXY_PASSWORD_DO_NOT_LEAK");
        expect(cfgText).not.toContain("FAKE_CFG_BEARER_XYZ");
        expect(cfgText).not.toContain("FAKE_MSA_ACCESS_TOKEN_XYZ");
        expect(cfgText).not.toContain("FAKE_MSA_REFRESH_TOKEN_ABC");

        // Unknown URIs & unknown instance IDs raise clean MCP errors
        await expect(client.readResource({ uri: "prism://does-not-exist" })).rejects.toThrow(/not found/i);
        await expect(client.readResource({ uri: "prism://instances/missing-instance" })).rejects.toThrow(
          /INSTANCE_NOT_FOUND/
        );
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("lists prompts and executes diagnose-crash, setup-modded-instance, and update-mods-check safely", async () => {
    const tmp = copyFixtureDataDir();
    try {
      // Seed crash report + latest.log on fabric-1.21.4 with a fake token
      const instMc = path.join(tmp, "instances", "fabric-1.21.4", "minecraft");
      fs.mkdirSync(path.join(instMc, "crash-reports"), { recursive: true });
      fs.mkdirSync(path.join(instMc, "logs"), { recursive: true });
      fs.writeFileSync(
        path.join(instMc, "crash-reports", "crash-2026-12-09.txt"),
        "---- Minecraft Crash Report ----\njava.lang.RuntimeException: Mixin apply failed\n--accessToken FAKE_CRASH_TOKEN_987\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(instMc, "logs", "latest.log"),
        "[22:00:00] [main/ERROR]: Failed to launch\n",
        "utf8"
      );

      // Seed sodium (unlocked) and iris (locked) Packwiz metadata into fabric-1.21.4/mods/.index/
      const indexDir = path.join(instMc, "mods", ".index");
      fs.mkdirSync(indexDir, { recursive: true });
      fs.writeFileSync(
        path.join(indexDir, "sodium.pw.toml"),
        [
          'filename = "sodium-fabric-0.6.0.jar"',
          'name = "Sodium"',
          'side = "client"',
          "",
          "[update.modrinth]",
          'mod-id = "AANobbMI"',
          'version = "OLDVER01"',
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(indexDir, "iris.pw.toml"),
        [
          'filename = "iris-1.8.0.jar"',
          'name = "Iris"',
          'side = "client"',
          "x-prismlauncher-lock-update = true",
          "",
          "[update.modrinth]",
          'mod-id = "YL57xq9U"',
          'version = "IRISOLD1"',
        ].join("\n"),
        "utf8"
      );

      let lockedModQueried = false;

      const fakeFetch: FetchLike = async (input) => {
        const url = String(input);
        if (url.endsWith("/v1/net.minecraft/index.json")) {
          const mc = JSON.parse(fs.readFileSync(path.join(FIXTURE_WEB_DIR, "meta-minecraft.json"), "utf8"));
          mc.versions.push({ version: "1.21.4", type: "release", recommended: true, releaseTime: "2024-12-03" });
          return new Response(JSON.stringify(mc), { status: 200 });
        }
        if (url.endsWith("/v1/net.fabricmc.fabric-loader/index.json")) {
          return new Response(fs.readFileSync(path.join(FIXTURE_WEB_DIR, "meta-fabric.json"), "utf8"), {
            status: 200,
          });
        }
        if (url.endsWith("/v1/net.fabricmc.intermediary/index.json")) {
          const inter = JSON.parse(
            fs.readFileSync(path.join(FIXTURE_WEB_DIR, "meta-intermediary.json"), "utf8")
          );
          inter.versions.push({ version: "1.21.4", type: "release", recommended: true, releaseTime: "2024-12-03" });
          return new Response(JSON.stringify(inter), { status: 200 });
        }
        if (url.includes("/v2/project/YL57xq9U/version")) {
          lockedModQueried = true;
          return new Response("[]", { status: 200 });
        }
        if (url.includes("/v2/project/AANobbMI/version")) {
          return new Response(
            JSON.stringify([
              {
                id: "NEWVER02",
                project_id: "AANobbMI",
                version_number: "mc1.21.4-0.6.13-fabric",
                game_versions: ["1.21.4"],
                loaders: ["fabric"],
                dependencies: [],
                files: [
                  {
                    filename: "sodium-fabric-0.6.13+mc1.21.4.jar",
                    url: "https://cdn.modrinth.com/data/AANobbMI/versions/NEWVER02/sodium-fabric-0.6.13%2Bmc1.21.4.jar",
                    primary: true,
                    size: 1306799,
                    hashes: { sha512: "abc", sha1: "def" },
                  },
                ],
              },
            ]),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 404 });
      };

      const { client, close } = await createTestHarness(tmp, fakeFetch);
      try {
        // prompts/list
        const listRes = await client.listPrompts();
        const names = listRes.prompts.map((p) => p.name);
        expect(names).toEqual(["diagnose-crash", "setup-modded-instance", "update-mods-check"]);
        const setupDef = listRes.prompts.find((p) => p.name === "setup-modded-instance");
        expect(setupDef?.arguments).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "mc_version", required: true }),
            expect.objectContaining({ name: "loader", required: true }),
            expect.objectContaining({ name: "mods", required: false }),
          ])
        );

        // diagnose-crash
        const diag = await client.getPrompt({
          name: "diagnose-crash",
          arguments: { instance_id: "fabric-1.21.4" },
        });
        const diagText = (diag.messages[0].content as { text: string }).text;
        expect(diagText).toContain("fabric 0.16.10");
        expect(diagText).toContain("sodium-fabric-0.6.0.jar");
        expect(diagText).toContain("Mixin apply failed");
        expect(diagText).toContain("Failed to launch");
        expect(diagText).not.toContain("FAKE_CRASH_TOKEN_987");
        expect(diagText).toContain("--accessToken [REDACTED]");

        await expect(
          client.getPrompt({ name: "diagnose-crash", arguments: { instance_id: "missing-id" } })
        ).rejects.toThrow(/INSTANCE_NOT_FOUND/);

        // setup-modded-instance
        const setup = await client.getPrompt({
          name: "setup-modded-instance",
          arguments: { mc_version: "1.21.4", loader: "fabric", mods: "sodium, lithium" },
        });
        const setupText = (setup.messages[0].content as { text: string }).text;
        expect(setupText).toContain("net.minecraft == 1.21.4");
        expect(setupText).toContain("net.fabricmc.fabric-loader == 0.20.1");
        expect(setupText).toContain('create_instance(name="<chosen-name>", mc_version="1.21.4", loader="fabric"');
        expect(setupText).toContain('project_id="sodium", dependencies=true, dry_run=true');
        expect(setupText).toContain('project_id="lithium", dependencies=true, dry_run=true');

        await expect(
          client.getPrompt({
            name: "setup-modded-instance",
            arguments: { mc_version: "99.99.99", loader: "fabric" },
          })
        ).rejects.toThrow(/INVALID_MC_VERSION/);

        // update-mods-check: unlocked mod checked & update available, locked mod skipped & never queried
        const upd = await client.getPrompt({
          name: "update-mods-check",
          arguments: { instance_id: "fabric-1.21.4" },
        });
        const updText = (upd.messages[0].content as { text: string }).text;
        expect(lockedModQueried).toBe(false);
        expect(updText).toContain("## Modrinth-Tracked Mods Checked (1/2)");
        expect(updText).toContain("UPDATE AVAILABLE -> mc1.21.4-0.6.13-fabric [NEWVER02]");
        expect(updText).toContain("## Locked Mods Skipped (1)");
        expect(updText).toContain("SKIPPED (locked via x-prismlauncher-lock-update)");
        expect(updText).toContain("dry_run=true");
        expect(updText).toContain("set_mod_update_lock");
        const checkedSection = updText.split("## Locked Mods Skipped")[0] ?? "";
        expect(checkedSection).not.toContain("YL57xq9U");
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
