import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";
import { CliAdapter } from "../src/adapters/CliAdapter.js";
import { FileAdapter } from "../src/adapters/FileAdapter.js";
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
  const fileAdapter = new FileAdapter(config);
  const cliAdapter = new CliAdapter(config, fileAdapter, {
    binaryExistsFn: () => true,
    probeProcessesFn: async () => [],
    tmpDir: path.join(config.dataDir, "mock-tmp"),
  });
  const server = createServer(config, { fileAdapter, cliAdapter });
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

  it("supports texturepacks in toggle_mod and delete_mod (toggle, trash, restore, running-status refusal)", async () => {
    const config = makeTempPrismDir();
    const instId = "fabric-1.21.4";
    const tpDir = path.join(config.dataDir, "instances", instId, "minecraft", "texturepacks");
    fs.mkdirSync(tpDir, { recursive: true });
    const packName = "retro-pack.zip";
    const packPath = path.join(tpDir, packName);
    fs.writeFileSync(packPath, Buffer.from("PK\x03\x04texturepack"));

    const fileAdapter = new FileAdapter(config);
    const cliIdle = new CliAdapter(config, fileAdapter, {
      binaryExistsFn: () => true,
      probeProcessesFn: async () => [],
      tmpDir: path.join(config.dataDir, "mock-tmp"),
    });
    const server = createServer(config, { fileAdapter, cliAdapter: cliIdle });
    const client = new Client({ name: "tp-test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // 1. Disable then re-enable via toggle_mod
      const disabled = parseResult(
        await client.callTool({
          name: "toggle_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, action: "disable" },
        })
      );
      expect(disabled.isError).toBe(false);
      expect(disabled.data.enabled).toBe(false);
      expect(fs.existsSync(`${packPath}.disabled`)).toBe(true);

      const enabled = parseResult(
        await client.callTool({
          name: "toggle_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: `${packName}.disabled`, action: "enable" },
        })
      );
      expect(enabled.isError).toBe(false);
      expect(enabled.data.enabled).toBe(true);
      expect(fs.existsSync(packPath)).toBe(true);

      // 2. Delete to trash (dry_run first, then real)
      const delDry = parseResult(
        await client.callTool({
          name: "delete_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, dry_run: true },
        })
      );
      expect(delDry.isError).toBe(false);
      expect(fs.existsSync(packPath)).toBe(true);

      const delReal = parseResult(
        await client.callTool({
          name: "delete_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, dry_run: false },
        })
      );
      expect(delReal.isError).toBe(false);
      expect(fs.existsSync(packPath)).toBe(false);

      // 3. Restore from trash
      const trashPath = delReal.data.trash_path as string;
      expect(typeof trashPath).toBe("string");
      expect(fs.existsSync(trashPath)).toBe(true);
      fs.renameSync(trashPath, packPath);
      expect(fs.existsSync(packPath)).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }

    // 4. Refuse delete_mod when running status is unknown (process probe fails) unless force=true
    const cliUnknown = new CliAdapter(config, fileAdapter, {
      binaryExistsFn: () => true,
      probeProcessesFn: async () => {
        throw new Error("process probe failed");
      },
      tmpDir: path.join(config.dataDir, "mock-tmp"),
    });
    const server2 = createServer(config, { fileAdapter, cliAdapter: cliUnknown });
    const client2 = new Client({ name: "tp-unknown-client", version: "1.0.0" });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([server2.connect(st2), client2.connect(ct2)]);

    try {
      const refused = parseResult(
        await client2.callTool({
          name: "delete_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, dry_run: false },
        })
      );
      expect(refused.isError).toBe(true);
      expect(String(refused.data.raw ?? "")).toContain("RUNNING_STATUS_UNKNOWN");
      expect(fs.existsSync(packPath)).toBe(true);
    } finally {
      await client2.close();
      await server2.close();
    }

    // 5. Confirmed running Prism + instance JVM: refuse toggle_mod & delete_mod unless force=true; dry_run still works
    const instRoot = path.join(config.dataDir, "instances", instId);
    const cliJvmRunning = new CliAdapter(config, fileAdapter, {
      binaryExistsFn: () => true,
      probeProcessesFn: async () => [
        { pid: 4242, name: "prismlauncher.exe", commandLine: "C:\\PrismLauncher\\prismlauncher.exe" },
        {
          pid: 5151,
          name: "javaw.exe",
          commandLine: `javaw.exe -Djava.library.path=${path.join(instRoot, "natives")} org.prismlauncher.EntryPoint`,
        },
      ],
      tmpDir: path.join(config.dataDir, "mock-tmp"),
    });
    const server3 = createServer(config, { fileAdapter, cliAdapter: cliJvmRunning });
    const client3 = new Client({ name: "tp-running-client", version: "1.0.0" });
    const [ct3, st3] = InMemoryTransport.createLinkedPair();
    await Promise.all([server3.connect(st3), client3.connect(ct3)]);

    try {
      const togRefused = parseResult(
        await client3.callTool({
          name: "toggle_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, action: "disable" },
        })
      );
      expect(togRefused.isError).toBe(true);
      expect(String(togRefused.data.raw ?? "")).toContain("INSTANCE_RUNNING");
      expect(fs.existsSync(packPath)).toBe(true);

      const delRefused = parseResult(
        await client3.callTool({
          name: "delete_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, dry_run: false },
        })
      );
      expect(delRefused.isError).toBe(true);
      expect(String(delRefused.data.raw ?? "")).toContain("INSTANCE_RUNNING");
      expect(fs.existsSync(packPath)).toBe(true);

      // dry_run still works while JVM is running
      const delDryWhileRunning = parseResult(
        await client3.callTool({
          name: "delete_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, dry_run: true },
        })
      );
      expect(delDryWhileRunning.isError).toBe(false);
      expect((delDryWhileRunning.data.warnings as string[]).some((w) => w.includes("5151"))).toBe(true);

      // force=true overrides JVM refusal for both
      const togForced = parseResult(
        await client3.callTool({
          name: "toggle_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, action: "disable", force: true },
        })
      );
      expect(togForced.isError).toBe(false);
      expect(fs.existsSync(`${packPath}.disabled`)).toBe(true);

      const delForced = parseResult(
        await client3.callTool({
          name: "delete_mod",
          arguments: {
            instance_id: instId,
            folder: "texturepacks",
            filename: `${packName}.disabled`,
            dry_run: false,
            force: true,
          },
        })
      );
      expect(delForced.isError).toBe(false);
      expect(fs.existsSync(`${packPath}.disabled`)).toBe(false);
      fs.renameSync(delForced.data.trash_path as string, packPath);
    } finally {
      await client3.close();
      await server3.close();
    }

    // 6. Only Prism Launcher running (no instance JVM): keep warning and proceed
    const cliPrismOnly = new CliAdapter(config, fileAdapter, {
      binaryExistsFn: () => true,
      probeProcessesFn: async () => [
        { pid: 4242, name: "prismlauncher.exe", commandLine: "C:\\PrismLauncher\\prismlauncher.exe" },
      ],
      tmpDir: path.join(config.dataDir, "mock-tmp"),
    });
    const server4 = createServer(config, { fileAdapter, cliAdapter: cliPrismOnly });
    const client4 = new Client({ name: "tp-prism-only-client", version: "1.0.0" });
    const [ct4, st4] = InMemoryTransport.createLinkedPair();
    await Promise.all([server4.connect(st4), client4.connect(ct4)]);

    try {
      const togPrismOnly = parseResult(
        await client4.callTool({
          name: "toggle_mod",
          arguments: { instance_id: instId, folder: "texturepacks", filename: packName, action: "disable" },
        })
      );
      expect(togPrismOnly.isError).toBe(false);
      expect((togPrismOnly.data.warnings as string[]).some((w) => w.includes("4242"))).toBe(true);

      const delPrismOnly = parseResult(
        await client4.callTool({
          name: "delete_mod",
          arguments: {
            instance_id: instId,
            folder: "texturepacks",
            filename: `${packName}.disabled`,
            dry_run: false,
          },
        })
      );
      expect(delPrismOnly.isError).toBe(false);
      expect((delPrismOnly.data.warnings as string[]).some((w) => w.includes("4242"))).toBe(true);
      expect(fs.existsSync(delPrismOnly.data.trash_path as string)).toBe(true);
    } finally {
      await client4.close();
      await server4.close();
    }
  });

  it("enforces INSTANCE_RUNNING guard on worlds, options, servers, install_mod, and update_mod", async () => {
    const config = makeTempPrismDir();
    const instId = "fabric-1.21.4";
    const instRoot = path.join(config.dataDir, "instances", instId);
    const savesDir = path.join(instRoot, "minecraft", "saves");
    const worldName = fs.existsSync(savesDir)
      ? fs.readdirSync(savesDir).find((n) => fs.statSync(path.join(savesDir, n)).isDirectory())
      : undefined;

    const fileAdapter = new FileAdapter(config);
    const cliJvmRunning = new CliAdapter(config, fileAdapter, {
      binaryExistsFn: () => true,
      probeProcessesFn: async () => [
        {
          pid: 6262,
          name: "javaw.exe",
          commandLine: `javaw.exe -Djava.library.path=${path.join(instRoot, "natives")} org.prismlauncher.EntryPoint`,
        },
      ],
      tmpDir: path.join(config.dataDir, "mock-tmp"),
    });
    const server = createServer(config, { fileAdapter, cliAdapter: cliJvmRunning });
    const client = new Client({ name: "jvm-guard-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // Worlds (delete_world, rename_world, copy_world, export_world)
      if (worldName) {
        for (const call of [
          { name: "delete_world", arguments: { instance_id: instId, world: worldName, dry_run: false } },
          { name: "rename_world", arguments: { instance_id: instId, world: worldName, new_name: "New", dry_run: false } },
          { name: "copy_world", arguments: { instance_id: instId, world: worldName, new_folder: `${worldName}-c`, dry_run: false } },
          { name: "export_world", arguments: { instance_id: instId, world: worldName, dry_run: false } },
        ]) {
          const refused = parseResult(await client.callTool(call));
          expect(refused.isError, `${call.name} should refuse when JVM is running`).toBe(true);
          expect(String(refused.data.raw ?? "")).toContain("INSTANCE_RUNNING");

          const dry = parseResult(
            await client.callTool({ name: call.name, arguments: { ...call.arguments, dry_run: true } })
          );
          expect(dry.isError, `${call.name} dry_run should succeed`).toBe(false);
        }
      }

      // install_mod & update_mod
      const installRefused = parseResult(
        await client.callTool({ name: "install_mod", arguments: { instance_id: instId, project_id: "sodium", dry_run: false } })
      );
      expect(installRefused.isError).toBe(true);
      expect(String(installRefused.data.raw ?? "")).toContain("INSTANCE_RUNNING");

      const updateRefused = parseResult(
        await client.callTool({ name: "update_mod", arguments: { instance_id: instId, dry_run: false } })
      );
      expect(updateRefused.isError).toBe(true);
      expect(String(updateRefused.data.raw ?? "")).toContain("INSTANCE_RUNNING");

      // write_game_options (read_game_options still works; dry_run & force=true work)
      const optRead = parseResult(
        await client.callTool({ name: "read_game_options", arguments: { instance_id: instId } })
      );
      expect(optRead.isError).toBe(false);

      const optRefused = parseResult(
        await client.callTool({
          name: "write_game_options",
          arguments: { instance_id: instId, set: { fov: "0.7" }, dry_run: false },
        })
      );
      expect(optRefused.isError).toBe(true);
      expect(String(optRefused.data.raw ?? "")).toContain("INSTANCE_RUNNING");

      const optDry = parseResult(
        await client.callTool({
          name: "write_game_options",
          arguments: { instance_id: instId, set: { fov: "0.7" }, dry_run: true },
        })
      );
      expect(optDry.isError).toBe(false);

      const optForced = parseResult(
        await client.callTool({
          name: "write_game_options",
          arguments: { instance_id: instId, set: { fov: "0.7" }, dry_run: false, force: true },
        })
      );
      expect(optForced.isError).toBe(false);

      // manage_servers (list_servers still works; dry_run & force=true work)
      const srvList = parseResult(
        await client.callTool({ name: "list_servers", arguments: { instance_id: instId } })
      );
      expect(srvList.isError).toBe(false);

      const srvRefused = parseResult(
        await client.callTool({
          name: "manage_servers",
          arguments: { instance_id: instId, action: "add", name: "S", ip: "127.0.0.1", dry_run: false },
        })
      );
      expect(srvRefused.isError).toBe(true);
      expect(String(srvRefused.data.raw ?? "")).toContain("INSTANCE_RUNNING");

      const srvDry = parseResult(
        await client.callTool({
          name: "manage_servers",
          arguments: { instance_id: instId, action: "add", name: "S", ip: "127.0.0.1", dry_run: true },
        })
      );
      expect(srvDry.isError).toBe(false);

      const srvForced = parseResult(
        await client.callTool({
          name: "manage_servers",
          arguments: { instance_id: instId, action: "add", name: "S", ip: "127.0.0.1", dry_run: false, force: true },
        })
      );
      expect(srvForced.isError).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("refuses with RUNNING_STATUS_UNKNOWN on probe failure/timeout and probes only once per call", async () => {
    const config = makeTempPrismDir();
    const instId = "fabric-1.21.4";
    const fileAdapter = new FileAdapter(config);

    let probeCalls = 0;
    const cliFail = new CliAdapter(config, fileAdapter, {
      binaryExistsFn: () => true,
      probeProcessesFn: async () => {
        probeCalls += 1;
        throw new Error("Command failed: powershell.exe timed out after 5000ms");
      },
      tmpDir: path.join(config.dataDir, "mock-tmp"),
    });
    const server = createServer(config, { fileAdapter, cliAdapter: cliFail });
    const client = new Client({ name: "probe-fail-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // Probe failure refuses with RUNNING_STATUS_UNKNOWN and calls probeProcessesFn exactly once
      probeCalls = 0;
      const optRefused = parseResult(
        await client.callTool({
          name: "write_game_options",
          arguments: { instance_id: instId, set: { fov: "0.8" }, dry_run: false },
        })
      );
      expect(optRefused.isError).toBe(true);
      expect(String(optRefused.data.raw ?? "")).toContain("RUNNING_STATUS_UNKNOWN");
      expect(String(optRefused.data.raw ?? "")).toContain("could not be checked");
      expect(probeCalls).toBe(1);

      // dry_run still succeeds
      probeCalls = 0;
      const optDry = parseResult(
        await client.callTool({
          name: "write_game_options",
          arguments: { instance_id: instId, set: { fov: "0.8" }, dry_run: true },
        })
      );
      expect(optDry.isError).toBe(false);
      expect(probeCalls).toBe(1);

      // force=true overrides unknown status
      probeCalls = 0;
      const optForced = parseResult(
        await client.callTool({
          name: "write_game_options",
          arguments: { instance_id: instId, set: { fov: "0.8" }, dry_run: false, force: true },
        })
      );
      expect(optForced.isError).toBe(false);
      expect(probeCalls).toBe(1);

      // manage_servers & install_mod & update_mod also refuse and probe once
      for (const call of [
        { name: "manage_servers", arguments: { instance_id: instId, action: "add", name: "S", ip: "127.0.0.1", dry_run: false } },
        { name: "install_mod", arguments: { instance_id: instId, project_id: "sodium", dry_run: false } },
        { name: "update_mod", arguments: { instance_id: instId, dry_run: false } },
      ]) {
        probeCalls = 0;
        const refused = parseResult(await client.callTool(call));
        expect(refused.isError, `${call.name} should refuse on probe timeout`).toBe(true);
        expect(String(refused.data.raw ?? "")).toContain("RUNNING_STATUS_UNKNOWN");
        expect(probeCalls, `${call.name} should probe only once`).toBe(1);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
