import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";
import { PrismConfig } from "../src/config.js";
import { parseLevelDat, parseServersDat, serializeServersDat, updateLevelDatName } from "../src/parsers/nbt.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures", "prism-data");
const tempDirs: string[] = [];

function makeTempPrismDir(): PrismConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-new-tools-"));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE_DIR, dir, { recursive: true });
  return {
    dataDir: dir,
    dataDirSource: "env",
    prismBin: "prismlauncher",
    prismBinSource: "env",
    allowExtraDirs: false,
  };
}

async function connectTestClient(config: PrismConfig) {
  const server = createServer(config);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { server, client };
}

function parseResult(res: Awaited<ReturnType<Client["callTool"]>>) {
  const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}";
  try {
    return { isError: Boolean(res.isError), data: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { isError: Boolean(res.isError), data: { raw: text } };
  }
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("NBT write helpers", () => {
  it("round-trips servers.dat entries cleanly", () => {
    const buf = serializeServersDat([
      { name: "Play", ip: "play.example.com:25565", hidden: false, acceptTextures: true },
      { name: "Local", ip: "127.0.0.1" },
    ]);
    const parsed = parseServersDat(buf);
    expect(parsed).toEqual([
      { name: "Play", ip: "play.example.com:25565", hidden: false, acceptTextures: true },
      { name: "Local", ip: "127.0.0.1" },
    ]);
  });

  it("renames level.dat LevelName without losing GameType or seed", () => {
    const levelPath = path.join(FIXTURE_DIR, "instances", "fabric-1.21.4", "minecraft", "saves", "MyWorld", "level.dat");
    if (!fs.existsSync(levelPath)) return;
    const orig = fs.readFileSync(levelPath);
    const before = parseLevelDat(orig);
    const updated = updateLevelDatName(orig, "Renamed World");
    const after = parseLevelDat(updated);
    expect(after.levelName).toBe("Renamed World");
    expect(after.gameType).toBe(before.gameType);
    expect(after.seed).toBe(before.seed);
  });
});

describe("New Prism MCP tools", () => {
  it("manages game options, screenshots, servers, components, settings, logs, icons, shortcuts, and exports", async () => {
    const config = makeTempPrismDir();
    const instId = "fabric-1.21.4";
    const gameRoot = path.join(config.dataDir, "instances", instId, "minecraft");
    const { client } = await connectTestClient(config);

    // 1. Game options
    const optWriteDry = parseResult(
      await client.callTool({
        name: "write_game_options",
        arguments: { instance_id: instId, set: { renderDistance: "16", fov: "0.5" }, dry_run: true },
      })
    );
    expect(optWriteDry.isError).toBe(false);
    expect(optWriteDry.data.dry_run).toBe(true);

    const optWrite = parseResult(
      await client.callTool({
        name: "write_game_options",
        arguments: { instance_id: instId, set: { renderDistance: "16", fov: "0.5" }, dry_run: false },
      })
    );
    expect(optWrite.isError).toBe(false);
    const optRead = parseResult(
      await client.callTool({ name: "read_game_options", arguments: { instance_id: instId, keys: ["renderDistance"] } })
    );
    expect((optRead.data.options as Record<string, string>).renderDistance).toBe("16");

    // 2. Servers
    const srvAdd = parseResult(
      await client.callTool({
        name: "manage_servers",
        arguments: { instance_id: instId, action: "add", name: "Main", ip: "mc.example.org", dry_run: false },
      })
    );
    expect(srvAdd.isError).toBe(false);
    expect(srvAdd.data.total).toBe(1);
    const srvList = parseResult(await client.callTool({ name: "list_servers", arguments: { instance_id: instId } }));
    expect(srvList.data.total).toBe(1);

    // 3. Screenshots
    const shotsDir = path.join(gameRoot, "screenshots");
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(path.join(shotsDir, "shot1.png"), Buffer.from([1, 2, 3]));
    const shotList = parseResult(await client.callTool({ name: "list_screenshots", arguments: { instance_id: instId } }));
    expect(shotList.data.total).toBe(1);
    const shotRen = parseResult(
      await client.callTool({
        name: "rename_screenshot",
        arguments: { instance_id: instId, filename: "shot1.png", new_filename: "shot2.png", dry_run: false },
      })
    );
    expect(shotRen.isError).toBe(false);
    const shotDel = parseResult(
      await client.callTool({
        name: "delete_screenshot",
        arguments: { instance_id: instId, filename: "shot2.png", dry_run: false },
      })
    );
    expect(shotDel.isError).toBe(false);
    expect(shotDel.data.trash_path).toBeTruthy();

    // 4. Instance settings gates
    const blockedCmd = parseResult(
      await client.callTool({
        name: "update_instance_settings",
        arguments: { instance_id: instId, set: { PreLaunchCommand: "echo hi" }, dry_run: false },
      })
    );
    expect(blockedCmd.isError).toBe(true);

    const blockedSecret = parseResult(
      await client.callTool({
        name: "update_instance_settings",
        arguments: { instance_id: instId, set: { ModrinthToken: "nope" }, dry_run: false },
      })
    );
    expect(blockedSecret.isError).toBe(true);

    const okMem = parseResult(
      await client.callTool({
        name: "update_instance_settings",
        arguments: { instance_id: instId, set: { OverrideMemory: true, MaxMemAlloc: 4096 }, dry_run: false, force: true },
      })
    );
    expect(okMem.isError).toBe(false);

    // 5. Components
    const compList = parseResult(
      await client.callTool({ name: "manage_components", arguments: { instance_id: instId, action: "list" } })
    );
    expect(compList.isError).toBe(false);
    expect((compList.data.total as number) >= 1).toBe(true);

    // 6. Icon & shortcut
    const iconRes = parseResult(
      await client.callTool({
        name: "set_instance_icon",
        arguments: { instance_id: instId, icon_key: "fabric_icon", dry_run: false },
      })
    );
    expect(iconRes.isError).toBe(false);
    const shortcutRes = parseResult(
      await client.callTool({ name: "create_shortcut", arguments: { instance_id: instId, dry_run: false } })
    );
    expect(shortcutRes.isError).toBe(false);
    expect(fs.existsSync(shortcutRes.data.shortcut_path as string)).toBe(true);

    // 7. Global settings
    const gsRead = parseResult(await client.callTool({ name: "get_global_settings", arguments: {} }));
    expect(gsRead.isError).toBe(false);
    const gsBlocked = parseResult(
      await client.callTool({ name: "update_global_settings", arguments: { set: { ProxyPass: "x" }, dry_run: false } })
    );
    expect(gsBlocked.isError).toBe(true);
    const gsOk = parseResult(
      await client.callTool({
        name: "update_global_settings",
        arguments: { set: { Language: "en_US" }, dry_run: false, force: true },
      })
    );
    expect(gsOk.isError).toBe(false);

    // 8. clean_logs, list_texturepacks, export_instance, import_resource
    fs.mkdirSync(path.join(gameRoot, "logs"), { recursive: true });
    fs.writeFileSync(path.join(gameRoot, "logs", "old.log.gz"), Buffer.from([0x1f, 0x8b]));
    const cleanRes = parseResult(
      await client.callTool({ name: "clean_logs", arguments: { instance_id: instId, dry_run: false } })
    );
    expect(cleanRes.isError).toBe(false);
    expect((cleanRes.data.cleaned_count as number) >= 1).toBe(true);

    const tpRes = parseResult(await client.callTool({ name: "list_texturepacks", arguments: { instance_id: instId } }));
    expect(tpRes.isError).toBe(false);

    const expRes = parseResult(
      await client.callTool({ name: "export_instance", arguments: { instance_id: instId, dry_run: false } })
    );
    expect(expRes.isError).toBe(false);
    expect(fs.existsSync(expRes.data.output_path as string)).toBe(true);

    const localJar = path.join(config.dataDir, "sample-mod.jar");
    fs.writeFileSync(localJar, Buffer.from("PK\x03\x04dummy"));
    const impRes = parseResult(
      await client.callTool({
        name: "import_resource",
        arguments: { instance_id: instId, folder: "mods", source_path: "sample-mod.jar", dry_run: false },
      })
    );
    expect(impRes.isError).toBe(false);
    expect(fs.existsSync(impRes.data.dest_path as string)).toBe(true);

    // 9. stop_instance with no running JVM
    const stopRes = parseResult(
      await client.callTool({ name: "stop_instance", arguments: { instance_id: instId, dry_run: true } })
    );
    expect(stopRes.isError).toBe(false);
    expect(stopRes.data.stopped).toBe(false);

    // 10. Worlds (if fixture has a save)
    const worldsDir = path.join(gameRoot, "saves");
    if (fs.existsSync(worldsDir)) {
      const saves = fs.readdirSync(worldsDir).filter((n) => fs.statSync(path.join(worldsDir, n)).isDirectory());
      if (saves.length > 0) {
        const w = saves[0];
        const copyRes = parseResult(
          await client.callTool({
            name: "copy_world",
            arguments: { instance_id: instId, world: w, new_folder: `${w}-copy`, new_name: "Copy World", dry_run: false },
          })
        );
        expect(copyRes.isError).toBe(false);
        const expWorld = parseResult(
          await client.callTool({
            name: "export_world",
            arguments: { instance_id: instId, world: `${w}-copy`, dry_run: false },
          })
        );
        expect(expWorld.isError).toBe(false);
        const impWorld = parseResult(
          await client.callTool({
            name: "import_world",
            arguments: {
              instance_id: instId,
              zip_path: expWorld.data.output_path as string,
              folder_name: `${w}-reimported`,
              dry_run: false,
            },
          })
        );
        expect(impWorld.isError).toBe(false);
        const delWorld = parseResult(
          await client.callTool({
            name: "delete_world",
            arguments: { instance_id: instId, world: `${w}-reimported`, dry_run: false, force: true },
          })
        );
        expect(delWorld.isError).toBe(false);
      }
    }

    await client.close();
  });
});
