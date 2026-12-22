import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CliAdapter } from "../src/adapters/CliAdapter.js";
import { FileAdapter } from "../src/adapters/FileAdapter.js";
import { FetchLike, WebAdapter } from "../src/adapters/WebAdapter.js";
import { resolveConfig } from "../src/config.js";
import { createServer } from "../src/index.js";
import { parseMmcPack } from "../src/parsers/mmcPack.js";

const tempDirs: string[] = [];

function makeVanillaInstanceDir() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-loader-test-"));
  tempDirs.push(dataDir);
  const instRoot = path.join(dataDir, "instances", "Vanilla-1.21.4");
  const modsDir = path.join(instRoot, "minecraft", "mods");
  fs.mkdirSync(modsDir, { recursive: true });
  fs.writeFileSync(
    path.join(instRoot, "instance.cfg"),
    "[General]\nInstanceType=OneSix\nname=Vanilla 1.21.4\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(instRoot, "mmc-pack.json"),
    JSON.stringify(
      {
        formatVersion: 1,
        components: [
          { uid: "org.lwjgl3", version: "3.3.3", cachedName: "LWJGL 3" },
          { uid: "net.minecraft", version: "1.21.4", important: true },
        ],
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(path.join(modsDir, "existing-mod.jar"), Buffer.from("PK\x03\x04mod"));
  return { dataDir, instRoot, modsDir };
}

function makeFakeMetaFetch(): FetchLike {
  return async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/net.minecraft/index.json")) {
      return new Response(
        JSON.stringify({
          formatVersion: 1,
          uid: "net.minecraft",
          versions: [{ version: "1.21.4", type: "release", recommended: true }],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/v1/net.fabricmc.intermediary/index.json")) {
      return new Response(
        JSON.stringify({
          formatVersion: 1,
          uid: "net.fabricmc.intermediary",
          versions: [{ version: "1.21.4", type: "release", recommended: true }],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/v1/net.fabricmc.fabric-loader/index.json")) {
      return new Response(
        JSON.stringify({
          formatVersion: 1,
          uid: "net.fabricmc.fabric-loader",
          versions: [
            { version: "0.16.10", type: "release", recommended: true },
            { version: "0.16.9", type: "release", recommended: false },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/v1/org.quiltmc.quilt-loader/index.json")) {
      return new Response(
        JSON.stringify({
          formatVersion: 1,
          uid: "org.quiltmc.quilt-loader",
          versions: [{ version: "0.27.1", type: "release", recommended: true }],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/v1/net.neoforged/index.json")) {
      return new Response(
        JSON.stringify({
          formatVersion: 1,
          uid: "net.neoforged",
          versions: [],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/v1/net.minecraftforge/index.json")) {
      return new Response(
        JSON.stringify({
          formatVersion: 1,
          uid: "net.minecraftforge",
          versions: [{ version: "54.0.1", type: "release", recommended: true }],
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };
}

async function createClient(dataDir: string, probeProcessesFn: () => Promise<Array<{ pid: number; name: string; commandLine: string }>>) {
  const config = resolveConfig({ env: { PRISM_DATA_DIR: dataDir, PRISM_BIN: "/mock/prism" } });
  const fileAdapter = new FileAdapter(config);
  const webAdapter = new WebAdapter({ fetchFn: makeFakeMetaFetch() });
  const cliAdapter = new CliAdapter(config, fileAdapter, {
    binaryExistsFn: () => true,
    probeProcessesFn,
    tmpDir: path.join(dataDir, "mock-tmp"),
  });
  const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
  const client = new Client({ name: "loader-test", version: "1.0.0" });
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

function parseRes(res: Awaited<ReturnType<Client["callTool"]>>) {
  const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}";
  try {
    return { isError: Boolean(res.isError), data: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { isError: Boolean(res.isError), data: { raw: text } };
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("install_loader tool", () => {
  it("installs Fabric onto vanilla instance, backs up by copy, keeps original on write failure, upgrades same loader, handles already-installed, and switches to Quilt keeping intermediary", async () => {
    const { dataDir, instRoot, modsDir } = makeVanillaInstanceDir();
    const packPath = path.join(instRoot, "mmc-pack.json");
    const origContent = fs.readFileSync(packPath, "utf8");
    const { client, close } = await createClient(dataDir, async () => []);

    try {
      // 1. dry_run preview
      const dry = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", loader_version: "0.16.9", dry_run: true },
        })
      );
      expect(dry.isError).toBe(false);
      expect(dry.data.dry_run).toBe(true);
      expect((dry.data.added as Array<{ uid: string }>).map((c) => c.uid)).toEqual([
        "net.fabricmc.intermediary",
        "net.fabricmc.fabric-loader",
      ]);
      expect(fs.readFileSync(packPath, "utf8")).toBe(origContent);

      // 2. Simulated write failure: original mmc-pack.json stays intact and backup copy exists
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
        throw new Error("EIO: simulated disk write failure");
      });
      const failed = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", loader_version: "0.16.9", dry_run: false },
        })
      );
      renameSpy.mockRestore();
      expect(failed.isError).toBe(true);
      expect(fs.existsSync(packPath)).toBe(true);
      expect(fs.readFileSync(packPath, "utf8")).toBe(origContent);
      const trashRoot = path.join(dataDir, ".prism-mcp-trash");
      expect(fs.existsSync(trashRoot)).toBe(true);
      expect(fs.readdirSync(trashRoot).length).toBeGreaterThan(0);

      // 3. Real install succeeds and preserves org.lwjgl3
      const installed = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", loader_version: "0.16.9", dry_run: false },
        })
      );
      expect(installed.isError).toBe(false);
      expect(installed.data.changed).toBe(true);
      expect(fs.existsSync(installed.data.backup_path as string)).toBe(true);
      const afterPack = parseMmcPack(fs.readFileSync(packPath, "utf8"));
      expect(afterPack.components.some((c) => c.uid === "org.lwjgl3")).toBe(true);
      expect(afterPack.components.some((c) => c.uid === "net.fabricmc.intermediary")).toBe(true);

      // 4. Already installed: writes nothing and creates no new backup
      const trashCountBefore = fs.readdirSync(trashRoot).length;
      const already = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", loader_version: "0.16.9", dry_run: false },
        })
      );
      expect(already.isError).toBe(false);
      expect(already.data.already_installed).toBe(true);
      expect(already.data.changed).toBe(false);
      expect(already.data.backup_path).toBeNull();
      expect(fs.readdirSync(trashRoot).length).toBe(trashCountBefore);

      // 5. Same loader version upgrade is NOT a conflict and shows old/new versions in dry run
      const upgradeDry = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", loader_version: "0.16.10", dry_run: true },
        })
      );
      expect(upgradeDry.isError).toBe(false);
      expect(upgradeDry.data.updated).toEqual([
        { uid: "net.fabricmc.fabric-loader", old_version: "0.16.9", new_version: "0.16.10", re_enabled: false },
      ]);

      // 6. Switching Fabric -> Quilt: refuses by default (LOADER_CONFLICT)
      const conflictRefused = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "quilt", dry_run: true },
        })
      );
      expect(conflictRefused.isError).toBe(true);
      expect(String(conflictRefused.data.raw ?? "")).toContain("LOADER_CONFLICT");

      // 7. Switching Fabric -> Quilt with on_conflict='disable': keeps intermediary, warns about mods, leaves mods untouched
      const switched = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "quilt", on_conflict: "disable", dry_run: false },
        })
      );
      expect(switched.isError).toBe(false);
      expect((switched.data.disabled as Array<{ uid: string }>).map((c) => c.uid)).toEqual([
        "net.fabricmc.fabric-loader",
      ]);
      expect((switched.data.warnings as string[]).some((w) => /incompatible/i.test(w))).toBe(true);
      const quiltPack = parseMmcPack(fs.readFileSync(packPath, "utf8"));
      const inter = quiltPack.components.find((c) => c.uid === "net.fabricmc.intermediary");
      expect(inter).toBeTruthy();
      expect(Boolean(inter?.disabled)).toBe(false);
      expect(fs.existsSync(path.join(modsDir, "existing-mod.jar"))).toBe(true);

      // 8. Incompatible loader & invalid loader version rejected
      const incompatible = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "neoforge", dry_run: true },
        })
      );
      expect(incompatible.isError).toBe(true);
      expect(String(incompatible.data.raw ?? "")).toContain("INCOMPATIBLE_LOADER");

      const badVer = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", loader_version: "9.9.9", dry_run: true },
        })
      );
      expect(badVer.isError).toBe(true);
      expect(String(badVer.data.raw ?? "")).toContain("INVALID_LOADER_VERSION");
    } finally {
      await close();
    }
  });

  it("refuses install_loader when JVM is running or probe fails unless force=true or dry_run=true", async () => {
    const { dataDir, instRoot } = makeVanillaInstanceDir();

    // JVM running
    const running = await createClient(dataDir, async () => [
      {
        pid: 7070,
        name: "javaw.exe",
        commandLine: `javaw.exe -Djava.library.path=${path.join(instRoot, "natives")} org.prismlauncher.EntryPoint`,
      },
    ]);
    try {
      const refused = parseRes(
        await running.client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", dry_run: false },
        })
      );
      expect(refused.isError).toBe(true);
      expect(String(refused.data.raw ?? "")).toContain("INSTANCE_RUNNING");

      const dryOk = parseRes(
        await running.client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", dry_run: true },
        })
      );
      expect(dryOk.isError).toBe(false);
    } finally {
      await running.close();
    }

    // Probe failure
    const unknown = await createClient(dataDir, async () => {
      throw new Error("probe timeout");
    });
    try {
      const refused = parseRes(
        await unknown.client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", dry_run: false },
        })
      );
      expect(refused.isError).toBe(true);
      expect(String(refused.data.raw ?? "")).toContain("RUNNING_STATUS_UNKNOWN");

      const forced = parseRes(
        await unknown.client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Vanilla-1.21.4", loader: "fabric", dry_run: false, force: true },
        })
      );
      expect(forced.isError).toBe(false);
    } finally {
      await unknown.close();
    }
  });

  it("removes Fabric Loader and Intermediary when switching to NeoForge with on_conflict='remove', preserving unrelated components and backup", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-loader-remove-"));
    tempDirs.push(dataDir);
    const instRoot = path.join(dataDir, "instances", "Fabric-1.21.1");
    const modsDir = path.join(instRoot, "minecraft", "mods");
    fs.mkdirSync(modsDir, { recursive: true });
    fs.writeFileSync(path.join(instRoot, "instance.cfg"), "[General]\nInstanceType=OneSix\nname=Fabric 1.21.1\n", "utf8");
    const packPath = path.join(instRoot, "mmc-pack.json");
    const originalJson = JSON.stringify(
      {
        formatVersion: 1,
        components: [
          { uid: "org.lwjgl3", version: "3.3.3", cachedName: "LWJGL 3" },
          { uid: "net.minecraft", version: "1.21.1", important: true },
          { uid: "net.fabricmc.intermediary", version: "1.21.1" },
          { uid: "net.fabricmc.fabric-loader", version: "0.16.10" },
        ],
      },
      null,
      2
    );
    fs.writeFileSync(packPath, originalJson, "utf8");
    fs.writeFileSync(path.join(modsDir, "fabric-mod.jar"), Buffer.from("PK\x03\x04mod"));

    const config = resolveConfig({ env: { PRISM_DATA_DIR: dataDir, PRISM_BIN: "/mock/prism" } });
    const fileAdapter = new FileAdapter(config);
    const webAdapter = new WebAdapter({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith("/v1/net.minecraft/index.json")) {
          return new Response(
            JSON.stringify({ formatVersion: 1, uid: "net.minecraft", versions: [{ version: "1.21.1", type: "release", recommended: true }] }),
            { status: 200 }
          );
        }
        if (url.endsWith("/v1/net.neoforged/index.json")) {
          return new Response(
            JSON.stringify({
              formatVersion: 1,
              uid: "net.neoforged",
              versions: [
                {
                  version: "21.1.72",
                  type: "release",
                  recommended: true,
                  requires: [{ uid: "net.minecraft", equals: "1.21.1" }],
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response("{}", { status: 404 });
      },
    });
    const cliAdapter = new CliAdapter(config, fileAdapter, {
      binaryExistsFn: () => true,
      probeProcessesFn: async () => [],
      tmpDir: path.join(dataDir, "mock-tmp"),
    });
    const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
    const client = new Client({ name: "loader-remove-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const res = parseRes(
        await client.callTool({
          name: "install_loader",
          arguments: { instance_id: "Fabric-1.21.1", loader: "neoforge", on_conflict: "remove", dry_run: false },
        })
      );
      expect(res.isError).toBe(false);
      expect(res.data.changed).toBe(true);
      expect((res.data.removed as Array<{ uid: string }>).map((c) => c.uid).sort()).toEqual([
        "net.fabricmc.fabric-loader",
        "net.fabricmc.intermediary",
      ]);
      expect((res.data.warnings as string[]).some((w) => /incompatible/i.test(w))).toBe(true);

      const afterPack = parseMmcPack(fs.readFileSync(packPath, "utf8"));
      expect(afterPack.components.some((c) => c.uid === "org.lwjgl3")).toBe(true);
      expect(afterPack.components.some((c) => c.uid === "net.minecraft" && c.version === "1.21.1")).toBe(true);
      expect(afterPack.components.some((c) => c.uid === "net.neoforged" && c.version === "21.1.72")).toBe(true);
      expect(afterPack.components.some((c) => c.uid === "net.fabricmc.fabric-loader")).toBe(false);
      expect(afterPack.components.some((c) => c.uid === "net.fabricmc.intermediary")).toBe(false);
      expect(fs.existsSync(path.join(modsDir, "fabric-mod.jar"))).toBe(true);

      const backupPath = res.data.backup_path as string;
      expect(fs.existsSync(backupPath)).toBe(true);
      expect(fs.readFileSync(backupPath, "utf8")).toBe(originalJson);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
