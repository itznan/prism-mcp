import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { CliAdapter } from "../src/adapters/CliAdapter.js";
import { FileAdapter } from "../src/adapters/FileAdapter.js";
import { FetchLike, WebAdapter } from "../src/adapters/WebAdapter.js";
import { resolveConfig } from "../src/config.js";
import { createServer } from "../src/index.js";
import { ProcessInfo } from "../src/safety/runningGuard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DATA_DIR = path.resolve(__dirname, "fixtures", "prism-data");

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse(first.text ?? "{}") as Record<string, unknown>;
}

function copyFixtureDataDir(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-phase3-test-"));
  fs.cpSync(FIXTURE_DATA_DIR, tmp, { recursive: true });
  return tmp;
}

function sha512Hex(buf: Buffer): string {
  return crypto.createHash("sha512").update(buf).digest("hex");
}

function sha1Hex(buf: Buffer): string {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

async function createHarness(
  dataDir: string,
  opts: {
    fetchFn?: FetchLike;
    processes?: ProcessInfo[];
    probeProcessesFn?: () => Promise<ProcessInfo[]>;
    allowExtraDirs?: boolean;
  } = {}
) {
  const config = resolveConfig({
    env: {
      PRISM_DATA_DIR: dataDir,
      PRISM_BIN: "/mock/bin/prismlauncher",
      PRISM_ALLOW_EXTRA_DIRS: opts.allowExtraDirs ? "1" : "0",
    },
  });
  const fileAdapter = new FileAdapter(config);
  const webAdapter = new WebAdapter({
    fetchFn: opts.fetchFn ?? (async () => new Response("{}", { status: 404 })),
    sleepFn: async () => {},
    searchCacheTtlMs: 0,
  });
  const cliAdapter = new CliAdapter(config, fileAdapter, {
    binaryExistsFn: () => true,
    probeProcessesFn: opts.probeProcessesFn ?? (async () => opts.processes ?? []),
    tmpDir: path.join(dataDir, "__empty_tmp__"),
  });
  const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
  const client = new Client({ name: "phase3-test", version: "0.1.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);

  return {
    client,
    fileAdapter,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("Phase 3 Feature 1: check_mod_updates & update_mod", () => {
  it("checks Modrinth updates respecting lock-update, updates mods atomically, and changes to explicit version_id", async () => {
    const tmp = copyFixtureDataDir();
    const sodiumNew = Buffer.from("SODIUM_0.6.5_BYTES");
    const sodiumOld = Buffer.from("SODIUM_0.6.0_BYTES");
    const irisNew = Buffer.from("IRIS_1.8.5_BYTES");

    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/project/AANobbMI")) {
        return new Response(
          JSON.stringify({ id: "AANobbMI", slug: "sodium", title: "Sodium", project_type: "mod", client_side: "required", server_side: "unsupported" }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://api.modrinth.com/v2/project/AANobbMI/version")) {
        return new Response(
          JSON.stringify([
            {
              id: "verSodiumNew",
              project_id: "AANobbMI",
              name: "Sodium 0.6.5",
              version_number: "0.6.5",
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["fabric"],
              date_published: "2025-02-01",
              dependencies: [],
              files: [
                {
                  url: "https://cdn.modrinth.com/data/AANobbMI/versions/verSodiumNew/sodium-fabric-0.6.5.jar",
                  filename: "sodium-fabric-0.6.5.jar",
                  primary: true,
                  size: sodiumNew.length,
                  hashes: { sha512: sha512Hex(sodiumNew), sha1: sha1Hex(sodiumNew) },
                },
              ],
            },
            {
              id: "verSodiumOld",
              project_id: "AANobbMI",
              name: "Sodium 0.6.0",
              version_number: "0.6.0",
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["fabric"],
              date_published: "2025-01-01",
              dependencies: [],
              files: [
                {
                  url: "https://cdn.modrinth.com/data/AANobbMI/versions/verSodiumOld/sodium-fabric-0.6.0.jar",
                  filename: "sodium-fabric-0.6.0.jar",
                  primary: true,
                  size: sodiumOld.length,
                  hashes: { sha512: sha512Hex(sodiumOld), sha1: sha1Hex(sodiumOld) },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/v2/version/verSodiumOld")) {
        return new Response(
          JSON.stringify({
            id: "verSodiumOld",
            project_id: "AANobbMI",
            name: "Sodium 0.6.0",
            version_number: "0.6.0",
            version_type: "release",
            game_versions: ["1.21.4"],
            loaders: ["fabric"],
            date_published: "2025-01-01",
            dependencies: [],
            files: [
              {
                url: "https://cdn.modrinth.com/data/AANobbMI/versions/verSodiumOld/sodium-fabric-0.6.0.jar",
                filename: "sodium-fabric-0.6.0.jar",
                primary: true,
                size: sodiumOld.length,
                hashes: { sha512: sha512Hex(sodiumOld), sha1: sha1Hex(sodiumOld) },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v2/project/YL57xq9U")) {
        return new Response(
          JSON.stringify({ id: "YL57xq9U", slug: "iris", title: "Iris Shaders", project_type: "mod", client_side: "required", server_side: "unsupported" }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://api.modrinth.com/v2/project/YL57xq9U/version")) {
        return new Response(
          JSON.stringify([
            {
              id: "verIrisNew",
              project_id: "YL57xq9U",
              name: "Iris 1.8.5",
              version_number: "1.8.5",
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["fabric"],
              date_published: "2025-02-01",
              dependencies: [],
              files: [
                {
                  url: "https://cdn.modrinth.com/data/YL57xq9U/versions/verIrisNew/iris-1.8.5.jar",
                  filename: "iris-1.8.5.jar",
                  primary: true,
                  size: irisNew.length,
                  hashes: { sha512: sha512Hex(irisNew), sha1: sha1Hex(irisNew) },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("sodium-fabric-0.6.5.jar")) return new Response(sodiumNew, { status: 200 });
      if (url.endsWith("sodium-fabric-0.6.0.jar")) return new Response(sodiumOld, { status: 200 });
      if (url.endsWith("iris-1.8.5.jar")) return new Response(irisNew, { status: 200 });
      return new Response("{}", { status: 404 });
    };

    try {
      // Seed locked iris .pw.toml and a CurseForge mod .pw.toml to test skip/lock behavior
      const modsDir = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "mods");
      const indexDir = path.join(modsDir, ".index");
      fs.writeFileSync(
        path.join(indexDir, "iris.pw.toml"),
        [
          'name = "Iris Shaders"',
          'filename = "iris-1.8.0.jar"',
          'side = "client"',
          "x-prismlauncher-lock-update = true",
          'x-prismlauncher-version-number = "1.8.0"',
          "",
          "[update.modrinth]",
          'mod-id = "YL57xq9U"',
          'version = "verIrisOld"',
        ].join("\n")
      );
      fs.writeFileSync(
        path.join(indexDir, "cfmod.pw.toml"),
        [
          'name = "CF Mod"',
          'filename = "cfmod.jar"',
          "[update.curseforge]",
          "project-id = 12345",
          "file-id = 67890",
        ].join("\n")
      );

      const { client, close } = await createHarness(tmp, { fetchFn: fakeFetch });
      try {
        const checked = parseToolJson(
          (await client.callTool({
            name: "check_mod_updates",
            arguments: { instance_id: "fabric-1.21.4" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(checked.updates_available_count).toBe(1);
        expect(checked.locked_count).toBe(1);
        const items = checked.items as Array<Record<string, unknown>>;
        expect(items.find((i) => i.slug === "sodium")).toMatchObject({
          status: "update_available",
          update_available: true,
          latest_version_id: "verSodiumNew",
        });
        expect(items.find((i) => i.slug === "iris")).toMatchObject({
          status: "locked",
          locked: true,
          update_available: false,
        });
        expect(items.find((i) => i.slug === "cfmod")).toMatchObject({
          status: "skipped_non_modrinth",
          update_available: false,
        });

        // dry_run update_mod previews without writing
        const dryUpd = parseToolJson(
          (await client.callTool({
            name: "update_mod",
            arguments: { instance_id: "fabric-1.21.4" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryUpd.dry_run).toBe(true);
        expect((dryUpd.planned_updates as Array<unknown>)).toHaveLength(1);
        expect((dryUpd.skipped_locked as Array<unknown>)).toHaveLength(1);
        expect(fs.existsSync(path.join(modsDir, "sodium-fabric-0.6.0.jar"))).toBe(true);

        // Execute bulk update -> updates sodium, trashes old jar, leaves locked iris alone
        const execUpd = parseToolJson(
          (await client.callTool({
            name: "update_mod",
            arguments: { instance_id: "fabric-1.21.4", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execUpd.updated).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "sodium-fabric-0.6.0.jar"))).toBe(false);
        expect(fs.existsSync(path.join(modsDir, "sodium-fabric-0.6.5.jar"))).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "iris-1.8.0.jar.disabled"))).toBe(true);

        const updatedToml = parseToml(fs.readFileSync(path.join(indexDir, "sodium.pw.toml"), "utf8")) as Record<string, unknown>;
        expect(updatedToml).toMatchObject({
          filename: "sodium-fabric-0.6.5.jar",
          "x-prismlauncher-version-number": "0.6.5",
          update: { modrinth: { version: "verSodiumNew" } },
        });

        // Updating locked mod explicitly refuses without force_locked=true
        const lockedRefused = await client.callTool({
          name: "update_mod",
          arguments: { instance_id: "fabric-1.21.4", filename: "iris-1.8.0.jar.disabled", dry_run: false },
        });
        expect(lockedRefused.isError).toBe(true);
        expect((lockedRefused.content as Array<{ text?: string }>)[0]?.text).toContain("MOD_UPDATE_LOCKED");

        // With force_locked=true & preserve_disabled=true, iris updates while keeping .disabled and lockUpdate=true
        const forcedIris = parseToolJson(
          (await client.callTool({
            name: "update_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              filename: "iris-1.8.0.jar.disabled",
              force_locked: true,
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(forcedIris.updated).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "iris-1.8.0.jar.disabled"))).toBe(false);
        expect(fs.existsSync(path.join(modsDir, "iris-1.8.5.jar.disabled"))).toBe(true);
        const irisToml = parseToml(fs.readFileSync(path.join(indexDir, "iris.pw.toml"), "utf8")) as Record<string, unknown>;
        expect(irisToml["x-prismlauncher-lock-update"]).toBe(true);
        expect(irisToml.filename).toBe("iris-1.8.5.jar");

        // Explicit version_id downgrade on sodium
        const badVersionCall = await client.callTool({
          name: "update_mod",
          arguments: { instance_id: "fabric-1.21.4", version_id: "verSodiumOld", dry_run: false },
        });
        expect(badVersionCall.isError).toBe(true);

        const downgraded = parseToolJson(
          (await client.callTool({
            name: "update_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              filename: "sodium-fabric-0.6.5.jar",
              version_id: "verSodiumOld",
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(downgraded.updated).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "sodium-fabric-0.6.5.jar"))).toBe(false);
        expect(fs.existsSync(path.join(modsDir, "sodium-fabric-0.6.0.jar"))).toBe(true);
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3 Feature 2: set_mod_update_lock & manage_mod_metadata", () => {
  it("reads/toggles lock-update, resets metadata to trash, and relinks local jars by SHA-512", async () => {
    const tmp = copyFixtureDataDir();
    const modsDir = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "mods");
    const sodiumJarPath = path.join(modsDir, "sodium-fabric-0.6.0.jar");
    const sodiumBytes = fs.readFileSync(sodiumJarPath);
    const pwPath = path.join(modsDir, ".index", "sodium.pw.toml");

    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/project/sodium")) {
        return new Response(
          JSON.stringify({ id: "AANobbMI", slug: "sodium", title: "Sodium", project_type: "mod", client_side: "required", server_side: "unsupported" }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://api.modrinth.com/v2/project/AANobbMI/version")) {
        return new Response(
          JSON.stringify([
            {
              id: "verSodiumMatched",
              project_id: "AANobbMI",
              name: "Sodium 0.6.0",
              version_number: "0.6.0",
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["fabric"],
              date_published: "2025-01-01",
              dependencies: [],
              files: [
                {
                  url: "https://cdn.modrinth.com/data/AANobbMI/versions/verSodiumMatched/sodium-fabric-0.6.0.jar",
                  filename: "sodium-fabric-0.6.0.jar",
                  primary: true,
                  size: sodiumBytes.length,
                  hashes: { sha512: sha512Hex(sodiumBytes), sha1: sha1Hex(sodiumBytes) },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    try {
      const { client, close } = await createHarness(tmp, { fetchFn: fakeFetch });
      try {
        // list_mods exposes lock_update=false initially
        const listBefore = parseToolJson(
          (await client.callTool({ name: "list_mods", arguments: { instance_id: "fabric-1.21.4", search: "sodium" } })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect((listBefore.mods as Array<Record<string, unknown>>)[0].lock_update).toBe(false);

        // dry_run lock makes no change
        const dryLock = parseToolJson(
          (await client.callTool({
            name: "set_mod_update_lock",
            arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar", action: "lock" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryLock.dry_run).toBe(true);
        expect(dryLock.locked).toBe(true);
        expect((parseToml(fs.readFileSync(pwPath, "utf8")) as Record<string, unknown>)["x-prismlauncher-lock-update"]).toBeUndefined();

        // Execute lock -> check_mod_updates skips it
        const execLock = parseToolJson(
          (await client.callTool({
            name: "set_mod_update_lock",
            arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar", action: "lock", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execLock.changed).toBe(true);
        expect(execLock.locked).toBe(true);

        const listAfterLock = parseToolJson(
          (await client.callTool({ name: "list_mods", arguments: { instance_id: "fabric-1.21.4", search: "sodium" } })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect((listAfterLock.mods as Array<Record<string, unknown>>)[0].lock_update).toBe(true);

        const checkLocked = parseToolJson(
          (await client.callTool({
            name: "check_mod_updates",
            arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect((checkLocked.items as Array<Record<string, unknown>>)[0].status).toBe("locked");

        // Toggle back to unlocked
        const toggled = parseToolJson(
          (await client.callTool({
            name: "set_mod_update_lock",
            arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar", action: "toggle", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(toggled.locked).toBe(false);

        // Reset metadata moves .pw.toml to trash (dry_run first, then execute)
        const dryReset = parseToolJson(
          (await client.callTool({
            name: "manage_mod_metadata",
            arguments: { instance_id: "fabric-1.21.4", action: "reset", filename: "sodium-fabric-0.6.0.jar" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryReset.dry_run).toBe(true);
        expect(fs.existsSync(pwPath)).toBe(true);

        const execReset = parseToolJson(
          (await client.callTool({
            name: "manage_mod_metadata",
            arguments: { instance_id: "fabric-1.21.4", action: "reset", filename: "sodium-fabric-0.6.0.jar", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execReset.reset).toBe(true);
        expect(fs.existsSync(pwPath)).toBe(false);
        expect(fs.existsSync((execReset.trash_paths as string[])[0])).toBe(true);

        // Relink matches local SHA-512 against Modrinth and recreates .pw.toml
        const execRelink = parseToolJson(
          (await client.callTool({
            name: "manage_mod_metadata",
            arguments: {
              instance_id: "fabric-1.21.4",
              action: "relink",
              filename: "sodium-fabric-0.6.0.jar",
              project_id: "sodium",
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execRelink.relinked).toBe(true);
        expect(execRelink.hash_verified).toBe(true);
        expect(execRelink.version_id).toBe("verSodiumMatched");
        expect(fs.existsSync(pwPath)).toBe(true);
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3 Feature 3: copy_instance & rename_instance", () => {
  it("clones an instance with selective exclusions/playtime reset and safely renames folder, instance.cfg, and instgroups.json", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const fabRoot = path.join(tmp, "instances", "fabric-1.21.4");
      const fabGame = path.join(fabRoot, "minecraft");
      fs.mkdirSync(path.join(fabGame, "screenshots"), { recursive: true });
      fs.writeFileSync(path.join(fabGame, "screenshots", "shot1.png"), "PNG");

      const { client, close } = await createHarness(tmp);
      try {
        // 1. copy_instance dry_run=true creates nothing
        const dryCopy = parseToolJson(
          (await client.callTool({
            name: "copy_instance",
            arguments: {
              instance_id: "fabric-1.21.4",
              new_name: "Fabric Clone",
              include_saves: false,
              include_screenshots: false,
              include_logs: false,
              keep_playtime: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryCopy.dry_run).toBe(true);
        expect(dryCopy.target_instance_id).toBe("Fabric Clone");
        expect(dryCopy.excluded_paths).toEqual([
          "minecraft/saves",
          "minecraft/screenshots",
          "minecraft/logs",
          "minecraft/crash-reports",
        ]);
        expect(fs.existsSync(String(dryCopy.target_instance_root))).toBe(false);

        // 2. Execute copy_instance
        const execCopy = parseToolJson(
          (await client.callTool({
            name: "copy_instance",
            arguments: {
              instance_id: "fabric-1.21.4",
              new_name: "Fabric Clone",
              include_saves: false,
              include_screenshots: false,
              include_logs: false,
              keep_playtime: false,
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execCopy.copied).toBe(true);
        const cloneRoot = String(execCopy.target_instance_root);
        expect(fs.existsSync(path.join(cloneRoot, "minecraft", "mods", "sodium-fabric-0.6.0.jar"))).toBe(true);
        expect(fs.existsSync(path.join(cloneRoot, "minecraft", "saves"))).toBe(false);
        expect(fs.existsSync(path.join(cloneRoot, "minecraft", "screenshots"))).toBe(false);
        expect(fs.existsSync(path.join(cloneRoot, "minecraft", "logs"))).toBe(false);
        expect(fs.existsSync(path.join(cloneRoot, "minecraft", "crash-reports"))).toBe(false);

        const cloneDetail = parseToolJson(
          (await client.callTool({ name: "get_instance", arguments: { instance_id: "Fabric Clone" } })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(cloneDetail.name).toBe("Fabric Clone");
        expect(cloneDetail.uuid).not.toBe("11111111222233334444555566667777");
        expect(cloneDetail.total_played_sec).toBe(0);

        // Collision refusal
        const dupCopy = await client.callTool({
          name: "copy_instance",
          arguments: { instance_id: "fabric-1.21.4", new_name: "Fabric Clone", dry_run: false },
        });
        expect(dupCopy.isError).toBe(true);

        // 3. rename_instance dry_run + execute updates folder, instance.cfg, and instgroups.json
        const dryRename = parseToolJson(
          (await client.callTool({
            name: "rename_instance",
            arguments: { instance_id: "fabric-1.21.4", new_name: "Fabric Renamed" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryRename.dry_run).toBe(true);
        expect(dryRename.new_instance_id).toBe("Fabric Renamed");
        expect(fs.existsSync(fabRoot)).toBe(true);

        const execRename = parseToolJson(
          (await client.callTool({
            name: "rename_instance",
            arguments: { instance_id: "fabric-1.21.4", new_name: "Fabric Renamed", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execRename.renamed).toBe(true);
        expect(execRename.folder_renamed).toBe(true);
        expect(execRename.groups_updated).toBe(true);
        expect(fs.existsSync(fabRoot)).toBe(false);
        expect(fs.existsSync(path.join(tmp, "instances", "Fabric Renamed", "instance.cfg"))).toBe(true);

        const renamedDetail = parseToolJson(
          (await client.callTool({ name: "get_instance", arguments: { instance_id: "Fabric Renamed" } })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(renamedDetail.name).toBe("Fabric Renamed");
        expect(renamedDetail.group).toBe("Modded");

        // Reject reserved Windows name
        const badRename = await client.callTool({
          name: "rename_instance",
          arguments: { instance_id: "Fabric Renamed", new_name: "CON", dry_run: false },
        });
        expect(badRename.isError).toBe(true);
      } finally {
        await close();
      }

      // 4. Refuses rename when Prism is running or probe fails unless force=true
      const hRunning = await createHarness(tmp, {
        processes: [{ pid: 800, name: "prismlauncher.exe", commandLine: "prismlauncher.exe" }],
      });
      try {
        const blocked = await hRunning.client.callTool({
          name: "rename_instance",
          arguments: { instance_id: "Fabric Renamed", new_name: "Blocked Name", dry_run: false },
        });
        expect(blocked.isError).toBe(true);
        expect((blocked.content as Array<{ text?: string }>)[0]?.text).toContain("RUNNING_PRISM_REFUSED");
      } finally {
        await hRunning.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3 Feature 4: list_instance_groups & manage_instance_groups", () => {
  it("lists, creates, renames, assigns, unassigns, and deletes instance groups in instgroups.json", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const { client, close } = await createHarness(tmp);
      try {
        const initial = parseToolJson(
          (await client.callTool({ name: "list_instance_groups", arguments: {} })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(initial.total_groups).toBe(1);
        expect((initial.groups as Array<Record<string, unknown>>)[0]).toMatchObject({
          name: "Modded",
          instances: ["fabric-1.21.4"],
        });
        expect(initial.ungrouped_instances).toContain("legacy-dotmc");

        // dry_run create_group does not modify instgroups.json
        const dryCreate = parseToolJson(
          (await client.callTool({
            name: "manage_instance_groups",
            arguments: { action: "create_group", group: "Vanilla", icon: "grass" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryCreate.dry_run).toBe(true);
        expect(dryCreate.changed).toBe(true);
        expect((parseToolJson(
          (await client.callTool({ name: "list_instance_groups", arguments: {} })) as {
            content: Array<{ type: string; text?: string }>;
          }
        )).total_groups).toBe(1);

        // Execute create_group + assign_instance (moves fabric-1.21.4 from Modded -> Vanilla)
        await client.callTool({
          name: "manage_instance_groups",
          arguments: { action: "create_group", group: "Vanilla", icon: "grass", dry_run: false },
        });
        const assigned = parseToolJson(
          (await client.callTool({
            name: "manage_instance_groups",
            arguments: { action: "assign_instance", group: "Vanilla", instance_id: "fabric-1.21.4", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(assigned.previous_group).toBe("Modded");

        // Rename group Vanilla -> Favorites
        await client.callTool({
          name: "manage_instance_groups",
          arguments: { action: "rename_group", group: "Vanilla", new_group: "Favorites", dry_run: false },
        });
        const afterRename = parseToolJson(
          (await client.callTool({ name: "list_instance_groups", arguments: {} })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect((afterRename.groups as Array<Record<string, unknown>>).find((g) => g.name === "Favorites")).toMatchObject({
          icon: "grass",
          instances: ["fabric-1.21.4"],
        });

        // Unassign fabric-1.21.4
        await client.callTool({
          name: "manage_instance_groups",
          arguments: { action: "unassign_instance", instance_id: "fabric-1.21.4", dry_run: false },
        });
        const afterUnassign = parseToolJson(
          (await client.callTool({ name: "list_instance_groups", arguments: {} })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(afterUnassign.ungrouped_instances).toContain("fabric-1.21.4");

        // Delete group Favorites
        await client.callTool({
          name: "manage_instance_groups",
          arguments: { action: "delete_group", group: "Favorites", dry_run: false },
        });
        const afterDelete = parseToolJson(
          (await client.callTool({ name: "list_instance_groups", arguments: {} })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(afterDelete.total_groups).toBe(1);
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3 Feature 5: instance notes & mod config files", () => {
  it("reads/updates instance notes and safely lists, reads, and edits minecraft/config/ files with path & extension guards", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const cfgDir = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "config");
      fs.mkdirSync(path.join(cfgDir, "sub"), { recursive: true });
      fs.writeFileSync(path.join(cfgDir, "sodium-options.json"), '{"quality":"fancy"}\n');
      fs.writeFileSync(path.join(cfgDir, "sub", "mod.toml"), 'enabled = true\napi_key = "SECRET_CFG_KEY_123"\n');
      fs.writeFileSync(path.join(cfgDir, "ignored.bin"), "binary");

      const { client, close } = await createHarness(tmp);
      try {
        // Notes dry_run + execute + read
        const dryNotes = parseToolJson(
          (await client.callTool({
            name: "update_instance_notes",
            arguments: { instance_id: "fabric-1.21.4", notes: "Line 1\nLine 2" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryNotes.dry_run).toBe(true);
        expect(dryNotes.updated).toBe(false);

        const execNotes = parseToolJson(
          (await client.callTool({
            name: "update_instance_notes",
            arguments: { instance_id: "fabric-1.21.4", notes: "Line 1\nLine 2", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execNotes.updated).toBe(true);
        expect(fs.readFileSync(path.join(tmp, "instances", "fabric-1.21.4", "notes.txt"), "utf8")).toBe("Line 1\nLine 2");

        const readNotes = parseToolJson(
          (await client.callTool({ name: "get_instance_notes", arguments: { instance_id: "fabric-1.21.4" } })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(readNotes.notes).toBe("Line 1\nLine 2");
        expect(readNotes.instance_cfg_notes).toBe("Line 1\nLine 2");
        expect(readNotes.notes_txt_exists).toBe(true);

        // List configs filters out non-allowed extensions
        const listed = parseToolJson(
          (await client.callTool({ name: "list_mod_configs", arguments: { instance_id: "fabric-1.21.4" } })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect((listed.files as Array<{ relative_path: string }>).map((f) => f.relative_path)).toEqual([
          "sodium-options.json",
          "sub/mod.toml",
        ]);

        // Read config redacts secret patterns
        const readToml = parseToolJson(
          (await client.callTool({
            name: "read_mod_config",
            arguments: { instance_id: "fabric-1.21.4", file: "sub/mod.toml" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(String(readToml.content)).not.toContain("SECRET_CFG_KEY_123");
        expect(readToml.redactions_applied).toBeGreaterThanOrEqual(1);

        // Path traversal & disallowed extensions blocked on both read and write
        for (const bad of ["../options.txt", "..\\instance.cfg", "C:\\evil.json", "script.sh", "bad.jar"]) {
          const r = await client.callTool({
            name: "read_mod_config",
            arguments: { instance_id: "fabric-1.21.4", file: bad },
          });
          expect(r.isError).toBe(true);
          const w = await client.callTool({
            name: "write_mod_config",
            arguments: { instance_id: "fabric-1.21.4", file: bad, content: "x", dry_run: false },
          });
          expect(w.isError).toBe(true);
        }

        // Invalid JSON syntax rejected
        const badJson = await client.callTool({
          name: "write_mod_config",
          arguments: { instance_id: "fabric-1.21.4", file: "sodium-options.json", content: "{bad", dry_run: false },
        });
        expect(badJson.isError).toBe(true);

        // Overwrite valid config -> dry_run first, then execute with backup to trash
        const dryWrite = parseToolJson(
          (await client.callTool({
            name: "write_mod_config",
            arguments: {
              instance_id: "fabric-1.21.4",
              file: "sodium-options.json",
              content: '{"quality":"fast"}\n',
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryWrite.dry_run).toBe(true);
        expect(fs.readFileSync(path.join(cfgDir, "sodium-options.json"), "utf8")).toContain("fancy");

        const execWrite = parseToolJson(
          (await client.callTool({
            name: "write_mod_config",
            arguments: {
              instance_id: "fabric-1.21.4",
              file: "sodium-options.json",
              content: '{"quality":"fast"}\n',
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execWrite.written).toBe(true);
        expect(fs.existsSync(String(execWrite.backup_trash_path))).toBe(true);
        expect(fs.readFileSync(String(execWrite.backup_trash_path), "utf8")).toContain("fancy");
        expect(fs.readFileSync(path.join(cfgDir, "sodium-options.json"), "utf8")).toContain("fast");
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3 Feature 6: datapacks (global & per-world)", () => {
  it("manages global and per-world datapacks (list, install local + Modrinth, toggle, trash)", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const fabRoot = path.join(tmp, "instances", "fabric-1.21.4");
      const globalDpDir = path.join(fabRoot, "minecraft", "datapacks");
      const worldDpDir = path.join(fabRoot, "minecraft", "saves", "Survival World", "datapacks");
      fs.mkdirSync(globalDpDir, { recursive: true });
      fs.mkdirSync(worldDpDir, { recursive: true });

      const buildStoredZip = (entries: Array<{ name: string; content: string | Buffer }>): Buffer => {
        const crcTable = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
          let c = i;
          for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
          crcTable[i] = c >>> 0;
        }
        const crc32 = (b: Buffer) => {
          let c = 0xffffffff;
          for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
          return (c ^ 0xffffffff) >>> 0;
        };
        const locals: Buffer[] = [];
        const centrals: Buffer[] = [];
        let offset = 0;
        for (const e of entries) {
          const nameBuf = Buffer.from(e.name, "utf8");
          const dataBuf = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
          const crc = crc32(dataBuf);
          const lh = Buffer.alloc(30 + nameBuf.length);
          lh.writeUInt32LE(0x04034b50, 0);
          lh.writeUInt16LE(20, 4);
          lh.writeUInt32LE(crc, 14);
          lh.writeUInt32LE(dataBuf.length, 18);
          lh.writeUInt32LE(dataBuf.length, 22);
          lh.writeUInt16LE(nameBuf.length, 26);
          nameBuf.copy(lh, 30);
          locals.push(lh, dataBuf);

          const ch = Buffer.alloc(46 + nameBuf.length);
          ch.writeUInt32LE(0x02014b50, 0);
          ch.writeUInt16LE(20, 4);
          ch.writeUInt16LE(20, 6);
          ch.writeUInt32LE(crc, 16);
          ch.writeUInt32LE(dataBuf.length, 20);
          ch.writeUInt32LE(dataBuf.length, 24);
          ch.writeUInt16LE(nameBuf.length, 28);
          ch.writeUInt32LE(offset, 42);
          nameBuf.copy(ch, 46);
          centrals.push(ch);
          offset += lh.length + dataBuf.length;
        }
        const cd = Buffer.concat(centrals);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(entries.length, 8);
        eocd.writeUInt16LE(entries.length, 10);
        eocd.writeUInt32LE(cd.length, 12);
        eocd.writeUInt32LE(offset, 16);
        return Buffer.concat([...locals, cd, eocd]);
      };

      const localZipBuf = buildStoredZip([
        {
          name: "pack.mcmeta",
          content: JSON.stringify({ pack: { pack_format: 61, description: "Local Helper Pack" } }),
        },
        { name: "data/helper/function/tick.mcfunction", content: "say hi\n" },
      ]);
      const localZipPath = path.join(tmp, "local-helper.zip");
      fs.writeFileSync(localZipPath, localZipBuf);

      const remoteZipBuf = buildStoredZip([
        {
          name: "pack.mcmeta",
          content: JSON.stringify({ pack: { pack_format: 61, description: "Terralith Remote Pack" } }),
        },
      ]);
      const existingWorldZip = buildStoredZip([
        {
          name: "pack.mcmeta",
          content: JSON.stringify({ pack: { pack_format: 61, description: "World Local Pack" } }),
        },
      ]);
      fs.writeFileSync(path.join(worldDpDir, "world-existing.zip.disabled"), existingWorldZip);

      const seenQueries: string[] = [];
      const mockFetch: FetchLike = async (input) => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr === "https://api.modrinth.com/v2/project/terralith") {
          return new Response(
            JSON.stringify({
              id: "TRL12345",
              slug: "terralith",
              title: "Terralith",
              project_type: "datapack",
              client_side: "optional",
              server_side: "required",
            }),
            { status: 200 }
          );
        }
        if (urlStr.startsWith("https://api.modrinth.com/v2/project/TRL12345/version")) {
          seenQueries.push(urlStr);
          return new Response(
            JSON.stringify([
              {
                id: "v-dp-1",
                project_id: "TRL12345",
                name: "Terralith 2.5.8",
                version_number: "2.5.8",
                version_type: "release",
                loaders: ["datapack"],
                game_versions: ["1.21.4"],
                dependencies: [],
                files: [
                  {
                    url: "https://cdn.modrinth.com/data/TRL12345/versions/v-dp-1/Terralith_v2.5.8.zip",
                    filename: "Terralith_v2.5.8.zip",
                    primary: true,
                    size: remoteZipBuf.length,
                    hashes: { sha512: sha512Hex(remoteZipBuf), sha1: sha1Hex(remoteZipBuf) },
                  },
                ],
              },
            ]),
            { status: 200 }
          );
        }
        if (urlStr === "https://cdn.modrinth.com/data/TRL12345/versions/v-dp-1/Terralith_v2.5.8.zip") {
          return new Response(new Uint8Array(remoteZipBuf), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      const { client, close } = await createHarness(tmp, { fetchFn: mockFetch });
      try {
        // 1. Install local datapack into global datapacks/ (dry_run=true then dry_run=false)
        const dryLocal = parseToolJson(
          (await client.callTool({
            name: "install_datapack",
            arguments: { instance_id: "fabric-1.21.4", local_path: "local-helper.zip" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryLocal.dry_run).toBe(true);
        expect(dryLocal.scope).toBe("global");
        expect(dryLocal.pack_format).toBe(61);
        expect(fs.existsSync(path.join(globalDpDir, "local-helper.zip"))).toBe(false);

        const execLocal = parseToolJson(
          (await client.callTool({
            name: "install_datapack",
            arguments: { instance_id: "fabric-1.21.4", local_path: localZipPath, dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execLocal.installed).toBe(true);
        expect(fs.existsSync(path.join(globalDpDir, "local-helper.zip"))).toBe(true);

        // Reject outside-dataDir local zip & traversal world names
        const outsidePath = path.join(os.tmpdir(), "outside-evil.zip");
        const badLocal = await client.callTool({
          name: "install_datapack",
          arguments: { instance_id: "fabric-1.21.4", local_path: outsidePath, dry_run: false },
        });
        expect(badLocal.isError).toBe(true);

        const badWorld = await client.callTool({
          name: "list_datapacks",
          arguments: { instance_id: "fabric-1.21.4", world: "../mods" },
        });
        expect(badWorld.isError).toBe(true);

        // 2. Install Modrinth datapack into per-world saves/Survival World/datapacks/
        const dryModrinth = parseToolJson(
          (await client.callTool({
            name: "install_datapack",
            arguments: {
              instance_id: "fabric-1.21.4",
              world: "Survival World",
              project_id: "terralith",
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryModrinth.dry_run).toBe(true);
        expect(dryModrinth.scope).toBe("world");
        expect(dryModrinth.world).toBe("Survival World");
        expect(seenQueries.some((q) => q.includes("datapack"))).toBe(true);

        const execModrinth = parseToolJson(
          (await client.callTool({
            name: "install_datapack",
            arguments: {
              instance_id: "fabric-1.21.4",
              world: "Survival World",
              project_id: "terralith",
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execModrinth.installed).toBe(true);
        expect(fs.existsSync(path.join(worldDpDir, "Terralith_v2.5.8.zip"))).toBe(true);
        expect(fs.existsSync(path.join(worldDpDir, ".index", "terralith.pw.toml"))).toBe(true);

        // 3. List both global and world datapacks
        const listGlobal = parseToolJson(
          (await client.callTool({
            name: "list_datapacks",
            arguments: { instance_id: "fabric-1.21.4" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(listGlobal.scope).toBe("global");
        expect((listGlobal.datapacks as Array<{ filename: string }>).map((d) => d.filename)).toEqual(["local-helper.zip"]);

        const listWorld = parseToolJson(
          (await client.callTool({
            name: "list_datapacks",
            arguments: { instance_id: "fabric-1.21.4", world: "Survival World" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(listWorld.scope).toBe("world");
        expect(listWorld.total).toBe(2);

        // 4. Enable/disable world datapack via toggle_mod (folder='datapacks', world='Survival World')
        const enabledRes = parseToolJson(
          (await client.callTool({
            name: "toggle_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              folder: "datapacks",
              world: "Survival World",
              filename: "world-existing.zip.disabled",
              action: "enable",
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(enabledRes.enabled).toBe(true);
        expect(enabledRes.new_filename).toBe("world-existing.zip");
        expect(fs.existsSync(path.join(worldDpDir, "world-existing.zip"))).toBe(true);

        // 5. Trash Modrinth world datapack via delete_mod (dry_run then execute)
        const delRes = parseToolJson(
          (await client.callTool({
            name: "delete_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              folder: "datapacks",
              world: "Survival World",
              filename: "Terralith_v2.5.8.zip",
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(delRes.deleted).toBe(true);
        expect(fs.existsSync(path.join(worldDpDir, "Terralith_v2.5.8.zip"))).toBe(false);
        expect(fs.existsSync(String(delRes.trash_path))).toBe(true);
        expect((delRes.deleted_metadata as string[]).length).toBe(1);
      } finally {
        await close();
      }

      // 6. Unknown running probe blocks datapack replace/delete without force=true
      const unknownHarness = await createHarness(tmp, {
        probeProcessesFn: async () => {
          throw new Error("probe failed");
        },
      });
      try {
        const refusedReplace = await unknownHarness.client.callTool({
          name: "install_datapack",
          arguments: {
            instance_id: "fabric-1.21.4",
            local_path: "local-helper.zip",
            replace: true,
            dry_run: false,
          },
        });
        expect(refusedReplace.isError).toBe(true);

        const forcedReplace = parseToolJson(
          (await unknownHarness.client.callTool({
            name: "install_datapack",
            arguments: {
              instance_id: "fabric-1.21.4",
              local_path: "local-helper.zip",
              replace: true,
              force: true,
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(forcedReplace.installed).toBe(true);
        expect((forcedReplace.trashed_files as unknown[]).length).toBe(1);
      } finally {
        await unknownHarness.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3 Feature 7: export_modpack & export_mod_list", () => {
  it("exports formatted mod lists (markdown, json, csv, plaintext) and round-trips .mrpack export cleanly", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const fabRoot = path.join(tmp, "instances", "fabric-1.21.4");
      const fabGame = path.join(fabRoot, "minecraft");
      const modsDir = path.join(fabGame, "mods");
      const sodiumJar = fs.readFileSync(path.join(modsDir, "sodium-fabric-0.6.0.jar"));
      // Add an override config file + a disabled optional Modrinth mod
      const cfgDir = path.join(fabGame, "config");
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(path.join(cfgDir, "override.json"), '{"exported":true}\n');
      const optBytes = Buffer.from("optional-jar-bytes");
      fs.writeFileSync(path.join(modsDir, "lithium-0.14.0.jar.disabled"), optBytes);
      fs.writeFileSync(
        path.join(modsDir, ".index", "lithium.pw.toml"),
        [
          'filename = "lithium-0.14.0.jar"',
          'name = "Lithium"',
          'side = "both"',
          "",
          "[download]",
          'hash-format = "sha512"',
          `hash = "${sha512Hex(optBytes)}"`,
          'mode = "url"',
          'url = "https://cdn.modrinth.com/data/gvQqBUqZ/versions/vLith/lithium-0.14.0.jar"',
          "",
          "[update.modrinth]",
          'mod-id = "gvQqBUqZ"',
          'version = "vLith"',
          "",
        ].join("\n")
      );
      // Rewrite sodium.pw.toml to match actual jar hash & CDN URL
      fs.writeFileSync(
        path.join(modsDir, ".index", "sodium.pw.toml"),
        [
          'filename = "sodium-fabric-0.6.0.jar"',
          'name = "Sodium"',
          'side = "client"',
          "",
          "[download]",
          'hash-format = "sha512"',
          `hash = "${sha512Hex(sodiumJar)}"`,
          'mode = "url"',
          'url = "https://cdn.modrinth.com/data/AANobbMI/versions/vSod/sodium-fabric-0.6.0.jar"',
          "",
          "[update.modrinth]",
          'mod-id = "AANobbMI"',
          'version = "vSod"',
          "",
        ].join("\n")
      );

      const mockFetch: FetchLike = async (input) => {
        const url = String(input);
        if (url === "https://meta.prismlauncher.org/v1/net.minecraft/index.json") {
          return new Response(
            JSON.stringify({
              name: "Minecraft",
              uid: "net.minecraft",
              versions: [{ version: "1.21.4", type: "release", recommended: true }],
            }),
            { status: 200 }
          );
        }
        if (url === "https://meta.prismlauncher.org/v1/net.fabricmc.fabric-loader/index.json") {
          return new Response(
            JSON.stringify({
              name: "Fabric Loader",
              uid: "net.fabricmc.fabric-loader",
              versions: [{ version: "0.16.10", type: "release", recommended: true }],
            }),
            { status: 200 }
          );
        }
        if (url === "https://meta.prismlauncher.org/v1/net.fabricmc.intermediary/index.json") {
          return new Response(
            JSON.stringify({
              name: "Intermediary Mappings",
              uid: "net.fabricmc.intermediary",
              versions: [{ version: "1.21.4", type: "release" }],
            }),
            { status: 200 }
          );
        }
        if (url === "https://cdn.modrinth.com/data/AANobbMI/versions/vSod/sodium-fabric-0.6.0.jar") {
          return new Response(new Uint8Array(sodiumJar), { status: 200 });
        }
        if (url === "https://cdn.modrinth.com/data/gvQqBUqZ/versions/vLith/lithium-0.14.0.jar") {
          return new Response(new Uint8Array(optBytes), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      const { client, close } = await createHarness(tmp, { fetchFn: mockFetch });
      try {
        // 1. export_mod_list across all 4 formats
        const mdRes = parseToolJson(
          (await client.callTool({
            name: "export_mod_list",
            arguments: { instance_id: "fabric-1.21.4", format: "markdown" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(mdRes.mod_count).toBeGreaterThanOrEqual(2);
        expect(String(mdRes.content)).toContain("https://modrinth.com/mod/sodium");

        const jsonRes = parseToolJson(
          (await client.callTool({
            name: "export_mod_list",
            arguments: { instance_id: "fabric-1.21.4", format: "json", enabled_only: true },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        const parsedJson = JSON.parse(String(jsonRes.content)) as Array<{ name: string; filename?: string }>;
        expect(parsedJson.some((m) => m.filename === "lithium-0.14.0.jar.disabled")).toBe(false);
        expect(parsedJson.some((m) => m.filename === "sodium-fabric-0.6.0.jar")).toBe(true);

        const csvRes = parseToolJson(
          (await client.callTool({
            name: "export_mod_list",
            arguments: { instance_id: "fabric-1.21.4", format: "csv" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(String(csvRes.content).split("\n")[0]).toBe("Name,Version,URL,Filename");

        const txtRes = parseToolJson(
          (await client.callTool({
            name: "export_mod_list",
            arguments: { instance_id: "fabric-1.21.4", format: "plaintext" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(String(txtRes.content)).toContain("Sodium");

        // 2. export_modpack dry_run writes nothing and previews index + overrides
        const dryExp = parseToolJson(
          (await client.callTool({
            name: "export_modpack",
            arguments: {
              instance_id: "fabric-1.21.4",
              name: "My Test Pack",
              version: "2.0.0",
              summary: "Test export",
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryExp.dry_run).toBe(true);
        expect(dryExp.exported).toBe(false);
        expect(dryExp.indexed_file_count).toBe(2);
        expect(Number(dryExp.override_file_count)).toBeGreaterThanOrEqual(1);
        expect(fs.existsSync(String(dryExp.output_path))).toBe(false);

        // Reject outside-dataDir output_path
        const outsideExp = await client.callTool({
          name: "export_modpack",
          arguments: {
            instance_id: "fabric-1.21.4",
            output_path: path.join(os.tmpdir(), "evil-outside.mrpack"),
            dry_run: false,
          },
        });
        expect(outsideExp.isError).toBe(true);

        // 3. Execute export_modpack
        const execExp = parseToolJson(
          (await client.callTool({
            name: "export_modpack",
            arguments: {
              instance_id: "fabric-1.21.4",
              name: "My Test Pack",
              version: "2.0.0",
              summary: "Test export",
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execExp.exported).toBe(true);
        const outMrpack = String(execExp.output_path);
        expect(fs.existsSync(outMrpack)).toBe(true);

        // Inspect archive structure via yauzl reader
        const { inspectZipArchive } = await import("../src/parsers/modArchive.js");
        const inspected = await inspectZipArchive(outMrpack, (p) => p === "modrinth.index.json" || p === "overrides/config/override.json");
        const indexBuf = inspected.matchedFiles.get("modrinth.index.json");
        expect(indexBuf).toBeDefined();
        const manifest = JSON.parse(indexBuf!.toString("utf8")) as {
          formatVersion: number;
          name: string;
          versionId: string;
          dependencies: Record<string, string>;
          files: Array<{ path: string; env: { client: string; server: string } }>;
        };
        expect(manifest.formatVersion).toBe(1);
        expect(manifest.name).toBe("My Test Pack");
        expect(manifest.dependencies.minecraft).toBe("1.21.4");
        expect(manifest.dependencies["fabric-loader"]).toBe("0.16.10");
        const optEntry = manifest.files.find((f) => f.path === "mods/lithium-0.14.0.jar");
        expect(optEntry?.env.client).toBe("optional");
        expect(inspected.matchedFiles.get("overrides/config/override.json")?.toString("utf8")).toContain("exported");
        // Excludes logs, .index/, *.pw.toml, saves
        expect(inspected.entryNames.some((n) => n.endsWith(".pw.toml") || n.includes("/logs/") || n.includes("/saves/"))).toBe(false);

        // 4. Round-trip re-import exported .mrpack via import_modpack
        const reimported = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: { source: outMrpack, name: "Reimported Pack", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(reimported.mode).toBe("headless_mrpack");
        expect(reimported.dry_run).toBe(false);
        const reimportedGame = path.join(String(reimported.target_instance_root), "minecraft");
        expect(fs.existsSync(path.join(reimportedGame, "config", "override.json"))).toBe(true);
        expect(fs.existsSync(path.join(reimportedGame, "mods", "sodium-fabric-0.6.0.jar"))).toBe(true);

        // 5. Collision refusal when overwrite=false, trash replacement when overwrite=true
        const conflictExp = await client.callTool({
          name: "export_modpack",
          arguments: { instance_id: "fabric-1.21.4", version: "2.0.0", dry_run: false },
        });
        expect(conflictExp.isError).toBe(true);

        const overwriteExp = parseToolJson(
          (await client.callTool({
            name: "export_modpack",
            arguments: {
              instance_id: "fabric-1.21.4",
              version: "2.0.0",
              overwrite: true,
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(overwriteExp.exported).toBe(true);
        expect(fs.existsSync(String(overwriteExp.replaced_trash_path))).toBe(true);
      } finally {
        await close();
      }

      // Unknown running probe blocks overwrite=true without force=true
      const unknownHarness = await createHarness(tmp, {
        probeProcessesFn: async () => {
          throw new Error("probe failed");
        },
      });
      try {
        const refusedOverwrite = await unknownHarness.client.callTool({
          name: "export_modpack",
          arguments: {
            instance_id: "fabric-1.21.4",
            version: "2.0.0",
            overwrite: true,
            dry_run: false,
          },
        });
        expect(refusedOverwrite.isError).toBe(true);
      } finally {
        await unknownHarness.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Phase 3 Feature 8: list_trashed_instances & restore_instance", () => {
  it("lists trashed instances newest-first, undoes last deletion, refuses collisions, blocks traversal, and checks runningGuard", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const fabRoot = path.join(tmp, "instances", "fabric-1.21.4");
      const vanRoot = path.join(tmp, "instances", "legacy-dotmc");

      const { client, close } = await createHarness(tmp);
      try {
        // 1. Delete two instances with distinct timestamps
        const del1 = parseToolJson(
          (await client.callTool({
            name: "delete_instance",
            arguments: { instance_id: "legacy-dotmc", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(del1.deleted).toBe(true);
        await new Promise((r) => setTimeout(r, 15));
        const del2 = parseToolJson(
          (await client.callTool({
            name: "delete_instance",
            arguments: { instance_id: "fabric-1.21.4", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(del2.deleted).toBe(true);
        expect(fs.existsSync(vanRoot)).toBe(false);
        expect(fs.existsSync(fabRoot)).toBe(false);

        // 2. list_trashed_instances returns newest deletion first
        const listedTrash = parseToolJson(
          (await client.callTool({ name: "list_trashed_instances", arguments: {} })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(listedTrash.total).toBe(2);
        const trashed = listedTrash.trashed_instances as Array<{
          trash_id: string;
          original_id: string;
          name: string;
          mc_version: string | null;
        }>;
        expect(trashed[0].original_id).toBe("fabric-1.21.4");
        expect(trashed[0].mc_version).toBe("1.21.4");
        expect(trashed[1].original_id).toBe("legacy-dotmc");

        // 3. restore_instance dry_run=true (omitting trash_id) previews restoring newest deletion
        const dryRestore = parseToolJson(
          (await client.callTool({ name: "restore_instance", arguments: {} })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(dryRestore.dry_run).toBe(true);
        expect(dryRestore.restored).toBe(false);
        expect(dryRestore.target_instance_id).toBe("fabric-1.21.4");
        expect(fs.existsSync(fabRoot)).toBe(false);

        // 4. Execute restore_instance (undo last deletion) -> fabric-1.21.4 returns
        const execRestore = parseToolJson(
          (await client.callTool({
            name: "restore_instance",
            arguments: { dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execRestore.restored).toBe(true);
        expect(execRestore.target_instance_id).toBe("fabric-1.21.4");
        expect(fs.existsSync(fabRoot)).toBe(true);
        expect(fs.existsSync(String(del2.trash_path))).toBe(false);

        // 5. Collision refusal when target folder already exists, allowed with new_name
        fs.mkdirSync(vanRoot, { recursive: true });
        fs.writeFileSync(path.join(vanRoot, "instance.cfg"), "InstanceType=OneSix\nname=Blocking\n");
        const collideRestore = await client.callTool({
          name: "restore_instance",
          arguments: { trash_id: trashed[1].trash_id, dry_run: false },
        });
        expect(collideRestore.isError).toBe(true);

        const renamedRestore = parseToolJson(
          (await client.callTool({
            name: "restore_instance",
            arguments: {
              trash_id: trashed[1].trash_id,
              new_name: "Legacy Restored",
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(renamedRestore.restored).toBe(true);
        expect(renamedRestore.target_instance_id).toBe("Legacy Restored");
        const restoredDetail = parseToolJson(
          (await client.callTool({ name: "get_instance", arguments: { instance_id: "Legacy Restored" } })) as {
            content: Array<{ type: string; text?: string }>;
          }
        );
        expect(restoredDetail.name).toBe("Legacy Restored");

        // Path traversal on trash_id blocked
        const badTrash = await client.callTool({
          name: "restore_instance",
          arguments: { trash_id: "../fabric-1.21.4", dry_run: false },
        });
        expect(badTrash.isError).toBe(true);
      } finally {
        await close();
      }

      // 6. Re-trash fabric-1.21.4 to verify running/unknown probe refusal on restore_instance
      const cleanupHarness = await createHarness(tmp);
      try {
        await cleanupHarness.client.callTool({
          name: "delete_instance",
          arguments: { instance_id: "fabric-1.21.4", dry_run: false },
        });
      } finally {
        await cleanupHarness.close();
      }

      const unknownHarness = await createHarness(tmp, {
        probeProcessesFn: async () => {
          throw new Error("probe failed");
        },
      });
      try {
        const refusedUnknown = await unknownHarness.client.callTool({
          name: "restore_instance",
          arguments: { dry_run: false },
        });
        expect(refusedUnknown.isError).toBe(true);

        const forcedUnknown = parseToolJson(
          (await unknownHarness.client.callTool({
            name: "restore_instance",
            arguments: { dry_run: false, force: true },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(forcedUnknown.restored).toBe(true);
      } finally {
        await unknownHarness.close();
      }

      const runningHarness = await createHarness(tmp, {
        processes: [{ pid: 9999, name: "prismlauncher.exe", commandLine: "prismlauncher.exe" }],
      });
      try {
        await runningHarness.client.callTool({
          name: "delete_instance",
          arguments: { instance_id: "fabric-1.21.4", dry_run: false, force: true },
        });
        const refusedRunning = await runningHarness.client.callTool({
          name: "restore_instance",
          arguments: { dry_run: false },
        });
        expect(refusedRunning.isError).toBe(true);
      } finally {
        await runningHarness.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
