import { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { CliAdapter, SpawnLike } from "../src/adapters/CliAdapter.js";
import { FileAdapter } from "../src/adapters/FileAdapter.js";
import { FetchLike, WebAdapter } from "../src/adapters/WebAdapter.js";
import { resolveConfig } from "../src/config.js";
import { createServer } from "../src/index.js";
import { getIniMap, parseIni } from "../src/parsers/ini.js";
import { ProcessInfo } from "../src/safety/runningGuard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DATA_DIR = path.resolve(__dirname, "fixtures", "prism-data");
const FIXTURE_WEB_DIR = path.resolve(__dirname, "fixtures", "web");

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse(first.text ?? "{}") as Record<string, unknown>;
}

function copyFixtureDataDir(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-write-test-"));
  fs.cpSync(FIXTURE_DATA_DIR, tmp, { recursive: true });
  return tmp;
}

function buildStoredZip(
  entries: Array<{ name: string; content: string | Buffer; unixMode?: number }>
): Buffer {
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c >>> 0;
    }
    return t;
  })();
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
    ch.writeUInt16LE(e.unixMode ? 0x031e : 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(dataBuf.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    if (e.unixMode !== undefined) {
      ch.writeUInt32LE((e.unixMode << 16) >>> 0, 38);
    }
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
}

function sha512Hex(buf: Buffer): string {
  return crypto.createHash("sha512").update(buf).digest("hex");
}

function sha1Hex(buf: Buffer): string {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

function makeFakeChild(pid = 9999): ChildProcess {
  const e = new EventEmitter() as ChildProcess;
  (e as { pid: number }).pid = pid;
  e.unref = () => e;
  return e;
}

async function createWriteHarness(
  dataDir: string,
  opts: {
    allowExtraDirs?: boolean;
    fetchFn?: FetchLike;
    processes?: ProcessInfo[];
    probeProcessesFn?: () => Promise<ProcessInfo[]>;
    tmpDir?: string;
    spawnCalls?: Array<readonly string[]>;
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
  });
  const cliAdapter = new CliAdapter(config, fileAdapter, {
    binaryExistsFn: () => true,
    probeProcessesFn: opts.probeProcessesFn ?? (async () => opts.processes ?? []),
    tmpDir: opts.tmpDir ?? path.join(dataDir, "__empty_tmp__"),
    spawnFn: ((_cmd, args) => {
      opts.spawnCalls?.push([...args]);
      return makeFakeChild(7373);
    }) as SpawnLike,
  });

  const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
  const client = new Client({ name: "write-test", version: "0.1.0" });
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

describe("Step 7b write tools & safeguards", () => {
  it("toggle_mod is idempotent, warns when Prism is running, enforces extra-dir guard, and blocks target collisions", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const { client, close } = await createWriteHarness(tmp, {
        processes: [{ pid: 101, name: "prismlauncher.exe", commandLine: "prismlauncher.exe" }],
      });
      try {
        // Idempotent disable when already disabled
        const noop = parseToolJson(
          (await client.callTool({
            name: "toggle_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              filename: "iris-1.8.0.jar.disabled",
              action: "disable",
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(noop.changed).toBe(false);
        expect(noop.enabled).toBe(false);
        expect((noop.warnings as string[]).length).toBeGreaterThan(0);

        // Enable iris
        const enabled = parseToolJson(
          (await client.callTool({
            name: "toggle_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              filename: "iris-1.8.0.jar.disabled",
              action: "enable",
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(enabled.changed).toBe(true);
        expect(enabled.enabled).toBe(true);
        expect(enabled.new_filename).toBe("iris-1.8.0.jar");
        expect(fs.existsSync(String(enabled.new_path))).toBe(true);

        // Collision refusal when both foo.jar and foo.jar.disabled exist
        const modsDir = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "mods");
        fs.writeFileSync(path.join(modsDir, "iris-1.8.0.jar.disabled"), "dup");
        const collide = await client.callTool({
          name: "toggle_mod",
          arguments: { instance_id: "fabric-1.21.4", filename: "iris-1.8.0.jar", action: "disable" },
        });
        expect(collide.isError).toBe(true);

        // Read-only extra dir rejected
        const roRes = await client.callTool({
          name: "delete_instance",
          arguments: { instance_id: "external-ro", dry_run: true },
        });
        expect(roRes.isError).toBe(true);
        expect((roRes.content as Array<{ text?: string }>)[0]?.text).toContain("PRISM_ALLOW_EXTRA_DIRS");
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("delete_mod and delete_instance support dry_run no-op, reversible Windows-safe trash + restore, and permanent confirm_name guard", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const { client, close } = await createWriteHarness(tmp);
      try {
        const sodiumPath = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "mods", "sodium-fabric-0.6.0.jar");
        const pwPath = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "mods", ".index", "sodium.pw.toml");

        // dry_run=true default does not move anything
        const dryMod = parseToolJson(
          (await client.callTool({
            name: "delete_mod",
            arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryMod.dry_run).toBe(true);
        expect(dryMod.deleted).toBe(false);
        expect(fs.existsSync(sodiumPath)).toBe(true);

        // Soft delete moves to .prism-mcp-trash without colons in timestamp + moves .pw.toml sidecar
        const softMod = parseToolJson(
          (await client.callTool({
            name: "delete_mod",
            arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(softMod.deleted).toBe(true);
        expect(softMod.permanent).toBe(false);
        const trashPath = String(softMod.trash_path);
        expect(trashPath).toContain(".prism-mcp-trash");
        const relTrash = path.relative(tmp, trashPath);
        expect(relTrash).not.toContain(":");
        expect(fs.existsSync(sodiumPath)).toBe(false);
        expect(fs.existsSync(pwPath)).toBe(false);
        expect(fs.existsSync(trashPath)).toBe(true);

        // Restore by hand via rename
        fs.renameSync(trashPath, sodiumPath);
        expect(fs.existsSync(sodiumPath)).toBe(true);

        // Permanent delete requires dry_run=false AND exact confirm_name
        const badPerm = await client.callTool({
          name: "delete_mod",
          arguments: {
            instance_id: "fabric-1.21.4",
            filename: "sodium-fabric-0.6.0.jar",
            dry_run: false,
            permanent: true,
            confirm_name: "sodium-wrong.jar",
          },
        });
        expect(badPerm.isError).toBe(true);
        expect(fs.existsSync(sodiumPath)).toBe(true);

        const goodPerm = parseToolJson(
          (await client.callTool({
            name: "delete_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              filename: "sodium-fabric-0.6.0.jar",
              dry_run: false,
              permanent: true,
              confirm_name: "sodium-fabric-0.6.0.jar",
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(goodPerm.deleted).toBe(true);
        expect(goodPerm.permanent).toBe(true);
        expect(fs.existsSync(sodiumPath)).toBe(false);

        // Instance soft delete + restore by hand
        const legacyRoot = path.join(tmp, "instances", "legacy-dotmc");
        const softInst = parseToolJson(
          (await client.callTool({
            name: "delete_instance",
            arguments: { instance_id: "legacy-dotmc", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(softInst.deleted).toBe(true);
        expect(fs.existsSync(legacyRoot)).toBe(false);
        expect(fs.existsSync(String(softInst.trash_path))).toBe(true);

        fs.renameSync(String(softInst.trash_path), legacyRoot);
        expect(fs.existsSync(legacyRoot)).toBe(true);
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("delete_instance refuses on confirmed running Prism unless force=true, and allows on possible stale lockfile with warning", async () => {
    const tmp = copyFixtureDataDir();
    const lockTmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-write-lock-"));
    try {
      // Confirmed running OS process -> refused without force=true
      const h1 = await createWriteHarness(tmp, {
        processes: [{ pid: 555, name: "prismlauncher.exe", commandLine: "prismlauncher.exe" }],
      });
      try {
        const refused = await h1.client.callTool({
          name: "delete_instance",
          arguments: { instance_id: "legacy-dotmc", dry_run: false },
        });
        expect(refused.isError).toBe(true);
        expect((refused.content as Array<{ text?: string }>)[0]?.text).toContain("force=true");

        const forced = parseToolJson(
          (await h1.client.callTool({
            name: "delete_instance",
            arguments: { instance_id: "legacy-dotmc", dry_run: false, force: true },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(forced.deleted).toBe(true);
      } finally {
        await h1.close();
      }

      // Restore for possible-lockfile check
      fs.writeFileSync(path.join(lockTmp, "plstale000-lockfile"), "");
      const h2 = await createWriteHarness(tmp, { processes: [], tmpDir: lockTmp });
      try {
        const res = parseToolJson(
          (await h2.client.callTool({
            name: "delete_instance",
            arguments: { instance_id: "fabric-1.21.4", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(res.deleted).toBe(true);
        expect((res.warnings as string[]).some((w) => w.includes("stale"))).toBe(true);
      } finally {
        await h2.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(lockTmp, { recursive: true, force: true });
    }
  });

  it("create_instance validates Meta, rejects reserved Windows names/separators/collisions, and never edits instgroups.json", async () => {
    const tmp = copyFixtureDataDir();
    const instGroupsBefore = fs.readFileSync(path.join(tmp, "instgroups.json"), "utf8");
    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/net.minecraft/index.json")) {
        return new Response(
          JSON.stringify({
            formatVersion: 1,
            uid: "net.minecraft",
            versions: [{ version: "1.21.4", type: "release", recommended: true, releaseTime: "2024-12-03" }],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/net.fabricmc.fabric-loader/index.json")) {
        return new Response(
          JSON.stringify({
            formatVersion: 1,
            uid: "net.fabricmc.fabric-loader",
            versions: [{ version: "0.16.10", type: "release", recommended: true, releaseTime: "2025-01-01" }],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/net.fabricmc.intermediary/index.json")) {
        return new Response(
          JSON.stringify({
            formatVersion: 1,
            uid: "net.fabricmc.intermediary",
            versions: [{ version: "1.21.4", type: "release", recommended: true, releaseTime: "2024-12-03" }],
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    try {
      const { client, close } = await createWriteHarness(tmp, { fetchFn: fakeFetch });
      try {
        // Reject Windows reserved names and path separators
        for (const badName of ["CON", "nul.txt", "foo/bar", "bad\\name", ".."]) {
          const r = await client.callTool({
            name: "create_instance",
            arguments: { name: badName, mc_version: "1.21.4", loader: "fabric", dry_run: false },
          });
          expect(r.isError).toBe(true);
        }

        // Collision refusal
        const dup = await client.callTool({
          name: "create_instance",
          arguments: { name: "fabric-1.21.4", mc_version: "1.21.4", dry_run: true },
        });
        expect(dup.isError).toBe(true);

        // Dry run creates nothing
        const dry = parseToolJson(
          (await client.callTool({
            name: "create_instance",
            arguments: { name: "New Fabric; Pack", mc_version: "1.21.4", loader: "fabric" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dry.dry_run).toBe(true);
        expect(fs.existsSync(String(dry.instance_root))).toBe(false);
        expect(dry.planned_files).toEqual([
          path.join(String(dry.instance_root), "instance.cfg"),
          path.join(String(dry.instance_root), "mmc-pack.json"),
          path.join(String(dry.instance_root), "minecraft"),
        ]);

        // Execute creation
        const created = parseToolJson(
          (await client.callTool({
            name: "create_instance",
            arguments: { name: "New Fabric; Pack", mc_version: "1.21.4", loader: "fabric", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(created.created).toBe(true);
        expect(created.changed_paths).toEqual([
          String(created.instance_root),
          path.join(String(created.instance_root), "instance.cfg"),
          path.join(String(created.instance_root), "mmc-pack.json"),
          path.join(String(created.instance_root), "minecraft"),
        ]);
        expect(fs.existsSync(path.join(String(created.instance_root), "instance.cfg"))).toBe(true);
        expect(fs.existsSync(path.join(String(created.instance_root), "mmc-pack.json"))).toBe(true);
        expect(fs.readFileSync(path.join(tmp, "instgroups.json"), "utf8")).toBe(instGroupsBefore);
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("install_mod verifies hashes, dependencies, collision refusal, and cleans up temp files on hash mismatch or aborted streams", async () => {
    const tmp = copyFixtureDataDir();
    const modJarBytes = Buffer.from("FAKE_MOD_JAR_PAYLOAD");
    const depJarBytes = Buffer.from("FAKE_DEP_JAR_PAYLOAD");
    let mode: "ok" | "bad_hash" | "abort_stream" = "ok";

    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/project/coolmod")) {
        return new Response(
          JSON.stringify({
            id: "COOLMOD1",
            slug: "coolmod",
            title: "Cool Mod",
            project_type: "mod",
            game_versions: ["1.21.4"],
            loaders: ["fabric"],
            client_side: "required",
            server_side: "unsupported",
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://api.modrinth.com/v2/project/COOLMOD1/version")) {
        return new Response(
          JSON.stringify([
            {
              id: "verCool1",
              project_id: "COOLMOD1",
              name: "Cool 1.0",
              version_number: "1.0.0",
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["fabric"],
              date_published: "2025-01-01",
              dependencies: [{ project_id: "DEPMOD1", version_id: null, dependency_type: "required" }],
              files: [
                {
                  url: "https://cdn.modrinth.com/data/COOLMOD1/versions/verCool1/coolmod-1.0.0.jar",
                  filename: "coolmod-1.0.0.jar",
                  primary: true,
                  size: modJarBytes.length,
                  hashes: { sha512: sha512Hex(modJarBytes), sha1: sha1Hex(modJarBytes) },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/v2/project/DEPMOD1")) {
        return new Response(
          JSON.stringify({
            id: "DEPMOD1",
            slug: "depmod",
            title: "Dep Mod",
            project_type: "mod",
            game_versions: ["1.21.4"],
            loaders: ["fabric"],
            client_side: "optional",
            server_side: "required",
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v2/project/coolshader")) {
        return new Response(
          JSON.stringify({
            id: "SHADER1",
            slug: "coolshader",
            title: "Cool Shader",
            project_type: "shader",
            game_versions: ["1.21.4"],
            loaders: ["iris"],
            client_side: "required",
            server_side: "unsupported",
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://api.modrinth.com/v2/project/SHADER1/version")) {
        return new Response(
          JSON.stringify([
            {
              id: "verShader1",
              project_id: "SHADER1",
              name: "Shader 1.0",
              version_number: "1.0.0",
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["iris"],
              date_published: "2025-01-01",
              dependencies: [],
              files: [
                {
                  url: "https://cdn.modrinth.com/data/SHADER1/versions/verShader1/coolshader-1.0.0.zip",
                  filename: "coolshader-1.0.0.zip",
                  primary: true,
                  size: depJarBytes.length,
                  hashes: { sha512: sha512Hex(depJarBytes), sha1: sha1Hex(depJarBytes) },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes("coolshader-1.0.0.zip")) {
        return new Response(depJarBytes, { status: 200 });
      }
      if (url.startsWith("https://api.modrinth.com/v2/project/DEPMOD1/version")) {
        return new Response(
          JSON.stringify([
            {
              id: "verDep1",
              project_id: "DEPMOD1",
              name: "Dep 1.0",
              version_number: "1.0.0",
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["fabric"],
              date_published: "2025-01-01",
              dependencies: [],
              files: [
                {
                  url: "https://cdn.modrinth.com/data/DEPMOD1/versions/verDep1/depmod-1.0.0.jar",
                  filename: "depmod-1.0.0.jar",
                  primary: true,
                  size: depJarBytes.length,
                  hashes: { sha512: sha512Hex(depJarBytes), sha1: sha1Hex(depJarBytes) },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes("coolmod-1.0.0.jar")) {
        if (mode === "bad_hash") return new Response(Buffer.from("CORRUPTED_BYTES"), { status: 200 });
        if (mode === "abort_stream") {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(Buffer.from("PARTIAL_")));
              controller.error(new Error("connection reset"));
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response(modJarBytes, { status: 200 });
      }
      if (url.includes("depmod-1.0.0.jar")) {
        return new Response(depJarBytes, { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    try {
      const { client, close } = await createWriteHarness(tmp, { fetchFn: fakeFetch });
      const modsDir = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "mods");
      try {
        // Hash mismatch leaves zero temp or partial jar
        mode = "bad_hash";
        const mismatch = await client.callTool({
          name: "install_mod",
          arguments: { instance_id: "fabric-1.21.4", project_id: "coolmod", dry_run: false },
        });
        expect(mismatch.isError).toBe(true);
        expect((mismatch.content as Array<{ text?: string }>)[0]?.text).toContain("SHA-512 mismatch");
        expect(fs.readdirSync(modsDir).filter((f) => f.includes(".tmp") || f.includes("coolmod"))).toEqual([]);

        // Interrupted download cleans up temp file
        mode = "abort_stream";
        const aborted = await client.callTool({
          name: "install_mod",
          arguments: { instance_id: "fabric-1.21.4", project_id: "coolmod", dry_run: false },
        });
        expect(aborted.isError).toBe(true);
        expect(fs.readdirSync(modsDir).filter((f) => f.includes(".tmp") || f.includes("coolmod"))).toEqual([]);

        // dry_run lists required dependencies without writing
        mode = "ok";
        const dry = parseToolJson(
          (await client.callTool({
            name: "install_mod",
            arguments: { instance_id: "fabric-1.21.4", project_id: "coolmod" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dry.dry_run).toBe(true);
        expect((dry.required_dependencies as Array<Record<string, unknown>>)).toHaveLength(1);
        expect((dry.files as Array<Record<string, unknown>>)[0].metadata_path).toBe(
          path.join(modsDir, ".index", "coolmod.pw.toml")
        );
        expect(fs.existsSync(path.join(modsDir, "coolmod-1.0.0.jar"))).toBe(false);
        expect(fs.existsSync(path.join(modsDir, ".index", "coolmod.pw.toml"))).toBe(false);

        // Execute with dependencies=true -> installs both jars AND .index/*.pw.toml metadata
        const installed = parseToolJson(
          (await client.callTool({
            name: "install_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              project_id: "coolmod",
              dependencies: true,
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(installed.installed).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "coolmod-1.0.0.jar"))).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "depmod-1.0.0.jar"))).toBe(true);

        const coolMetaPath = path.join(modsDir, ".index", "coolmod.pw.toml");
        const depMetaPath = path.join(modsDir, ".index", "depmod.pw.toml");
        expect(fs.existsSync(coolMetaPath)).toBe(true);
        expect(fs.existsSync(depMetaPath)).toBe(true);

        const coolToml = parseToml(fs.readFileSync(coolMetaPath, "utf8")) as Record<string, unknown>;
        expect(coolToml).toMatchObject({
          name: "Cool Mod",
          filename: "coolmod-1.0.0.jar",
          side: "client",
          "x-prismlauncher-loaders": ["fabric"],
          "x-prismlauncher-mc-versions": ["1.21.4"],
          "x-prismlauncher-release-type": "release",
          "x-prismlauncher-version-number": "1.0.0",
          download: {
            mode: "url",
            url: "https://cdn.modrinth.com/data/COOLMOD1/versions/verCool1/coolmod-1.0.0.jar",
            "hash-format": "sha512",
            hash: sha512Hex(modJarBytes),
          },
          update: {
            modrinth: { "mod-id": "COOLMOD1", version: "verCool1" },
          },
        });

        const depToml = parseToml(fs.readFileSync(depMetaPath, "utf8")) as Record<string, unknown>;
        expect(depToml.side).toBe("both");

        // list_mods immediately sees Modrinth metadata from .index/*.pw.toml
        const listedMods = parseToolJson(
          (await client.callTool({
            name: "list_mods",
            arguments: { instance_id: "fabric-1.21.4", search: "coolmod" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect((listedMods.mods as Array<Record<string, unknown>>)[0]).toMatchObject({
          filename: "coolmod-1.0.0.jar",
          platform: "modrinth",
          project_id: "COOLMOD1",
          version_id: "verCool1",
        });

        // delete_mod trashes BOTH jar and .index/coolmod.pw.toml together
        const softDel = parseToolJson(
          (await client.callTool({
            name: "delete_mod",
            arguments: { instance_id: "fabric-1.21.4", filename: "coolmod-1.0.0.jar", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(fs.existsSync(coolMetaPath)).toBe(false);
        expect((softDel.deleted_metadata as string[])).toHaveLength(1);
        expect(fs.existsSync((softDel.deleted_metadata as string[])[0])).toBe(true);

        // Shaderpacks place <slug>.pw.toml directly inside shaderpacks/ and delete_mod cleans it permanently
        const shaderDir = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "shaderpacks");
        const shaderInst = parseToolJson(
          (await client.callTool({
            name: "install_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              project_id: "coolshader",
              folder: "shaderpacks",
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(shaderInst.installed).toBe(true);
        const shaderMetaPath = path.join(shaderDir, "coolshader.pw.toml");
        expect(fs.existsSync(shaderMetaPath)).toBe(true);
        expect(fs.existsSync(path.join(shaderDir, ".index"))).toBe(false);

        const permShaderDel = parseToolJson(
          (await client.callTool({
            name: "delete_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              filename: "coolshader-1.0.0.zip",
              folder: "shaderpacks",
              dry_run: false,
              permanent: true,
              confirm_name: "coolshader-1.0.0.zip",
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(permShaderDel.deleted).toBe(true);
        expect(fs.existsSync(shaderMetaPath)).toBe(false);

        // Collision refusal unless replace=true (still present depmod-1.0.0.jar)
        const collide = await client.callTool({
          name: "install_mod",
          arguments: { instance_id: "fabric-1.21.4", project_id: "DEPMOD1", dry_run: false },
        });
        expect(collide.isError).toBe(true);
        expect((collide.content as Array<{ text?: string }>)[0]?.text).toContain("replace=true");
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("import_modpack handles .mrpack dry_run/execute, MultiMC zip, zip-slip/host blocks, and CurseForge GUI opt-in guard", async () => {
    const tmp = copyFixtureDataDir();
    const spawnCalls: Array<readonly string[]> = [];
    const modBytes = Buffer.from("MRPACK_MOD_CONTENT");

    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/net.minecraft/index.json")) {
        const mc = JSON.parse(fs.readFileSync(path.join(FIXTURE_WEB_DIR, "meta-minecraft.json"), "utf8"));
        mc.versions.push({ version: "26.3", type: "release", recommended: false, releaseTime: "2026-09-15T11:23:02+00:00" });
        return new Response(JSON.stringify(mc), { status: 200 });
      }
      if (url.endsWith("/v1/net.fabricmc.fabric-loader/index.json")) {
        return new Response(fs.readFileSync(path.join(FIXTURE_WEB_DIR, "meta-fabric.json"), "utf8"), { status: 200 });
      }
      if (url.endsWith("/v1/net.fabricmc.intermediary/index.json")) {
        return new Response(fs.readFileSync(path.join(FIXTURE_WEB_DIR, "meta-intermediary.json"), "utf8"), { status: 200 });
      }
      if (url === "https://cdn.modrinth.com/data/modA/versions/verPackMod1/packmod.jar") {
        return new Response(modBytes, { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    try {
      const { client, close } = await createWriteHarness(tmp, { fetchFn: fakeFetch, spawnCalls });
      const importsDir = path.join(tmp, "imports");
      fs.mkdirSync(importsDir, { recursive: true });

      // Build valid .mrpack
      const validMrpack = buildStoredZip([
        {
          name: "modrinth.index.json",
          content: JSON.stringify({
            formatVersion: 1,
            game: "minecraft",
            versionId: "1.0.0",
            name: "Imported Pack 26",
            dependencies: { minecraft: "26.3", "fabric-loader": "0.20.1" },
            files: [
              {
                path: "mods/packmod.jar",
                hashes: { sha512: sha512Hex(modBytes), sha1: sha1Hex(modBytes) },
                env: { client: "required", server: "optional" },
                downloads: ["https://cdn.modrinth.com/data/modA/versions/verPackMod1/packmod.jar"],
                fileSize: modBytes.length,
              },
            ],
          }),
        },
        { name: "overrides/config/sample.txt", content: "override-config" },
      ]);
      fs.writeFileSync(path.join(importsDir, "valid.mrpack"), validMrpack);

      // Disallowed host .mrpack
      const badHostMrpack = buildStoredZip([
        {
          name: "modrinth.index.json",
          content: JSON.stringify({
            formatVersion: 1,
            game: "minecraft",
            name: "Bad Host Pack",
            dependencies: { minecraft: "26.3" },
            files: [
              {
                path: "mods/evil.jar",
                hashes: { sha512: sha512Hex(modBytes) },
                downloads: ["https://evil.example.com/evil.jar"],
                fileSize: 10,
              },
            ],
          }),
        },
      ]);
      fs.writeFileSync(path.join(importsDir, "badhost.mrpack"), badHostMrpack);

      // MultiMC zip
      const multimcZip = buildStoredZip([
        {
          name: "OldPack/instance.cfg",
          content: "[General]\nConfigVersion=1.3\nInstanceType=OneSix\nname=MultiMC Copy\nuuid=old\nlastLaunchTime=999\n",
        },
        {
          name: "OldPack/mmc-pack.json",
          content: JSON.stringify({ formatVersion: 1, components: [{ uid: "net.minecraft", version: "1.21.4" }] }),
        },
        { name: "OldPack/minecraft/options.txt", content: "fov:1.0\n" },
      ]);
      fs.writeFileSync(path.join(importsDir, "multimc.zip"), multimcZip);

      // CurseForge zip (manifest.json)
      const cfZip = buildStoredZip([
        { name: "manifest.json", content: JSON.stringify({ name: "Curse Pack", minecraft: { version: "1.20.1" } }) },
      ]);
      fs.writeFileSync(path.join(importsDir, "curseforge.zip"), cfZip);

      // Zip-slip archive
      const zipSlip = buildStoredZip([{ name: "../../escape.txt", content: "evil" }]);
      fs.writeFileSync(path.join(importsDir, "zipslip.zip"), zipSlip);

      try {
        // Zip-slip blocked
        const zsRes = await client.callTool({
          name: "import_modpack",
          arguments: { source: "imports/zipslip.zip" },
        });
        expect(zsRes.isError).toBe(true);

        // Disallowed host blocked
        const bhRes = await client.callTool({
          name: "import_modpack",
          arguments: { source: "imports/badhost.mrpack" },
        });
        expect(bhRes.isError).toBe(true);

        // .mrpack dry_run -> full plan without writing
        const mrDry = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: { source: "imports/valid.mrpack" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(mrDry).toMatchObject({
          dry_run: true,
          mode: "headless_mrpack",
          pack_name: "Imported Pack 26",
          mc_version: "26.3",
          loader: "fabric",
          loader_version: "0.20.1",
          file_count: 1,
          total_download_bytes: modBytes.length,
          target_instance_id: "Imported Pack 26",
        });
        expect(fs.existsSync(String(mrDry.target_instance_root))).toBe(false);

        // .mrpack execute
        const mrExec = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: { source: "imports/valid.mrpack", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(mrExec.dry_run).toBe(false);
        const destRoot = String(mrExec.target_instance_root);
        expect(fs.existsSync(path.join(destRoot, "minecraft", "mods", "packmod.jar"))).toBe(true);
        const mrpackMetaPath = path.join(destRoot, "minecraft", "mods", ".index", "packmod.pw.toml");
        expect(fs.existsSync(mrpackMetaPath)).toBe(true);
        const mrpackMeta = parseToml(fs.readFileSync(mrpackMetaPath, "utf8")) as Record<string, unknown>;
        expect(mrpackMeta).toMatchObject({
          filename: "packmod.jar",
          side: "both",
          "x-prismlauncher-lock-update": true,
          update: { modrinth: { "mod-id": "modA", version: "verPackMod1" } },
        });
        expect(fs.readFileSync(path.join(destRoot, "minecraft", "config", "sample.txt"), "utf8")).toBe(
          "override-config"
        );

        // MultiMC zip execute
        const mmcExec = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: { source: "imports/multimc.zip", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(mmcExec.mode).toBe("headless_multimc");
        expect(fs.existsSync(path.join(String(mmcExec.target_instance_root), "minecraft", "options.txt"))).toBe(true);

        // CurseForge fallback refuses without allow_gui_import=true
        const cfBlocked = await client.callTool({
          name: "import_modpack",
          arguments: { source: "imports/curseforge.zip", dry_run: false },
        });
        expect(cfBlocked.isError).toBe(true);
        expect(spawnCalls).toHaveLength(0);

        // CurseForge dry_run warns about GUI modal
        const cfDry = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: { source: "imports/curseforge.zip", dry_run: true },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(cfDry.mode).toBe("cli_gui_fallback");
        expect(cfDry.requires_user_interaction).toBe(true);
        expect((cfDry.warnings as string[])[0]).toContain("GUI");

        // CurseForge with allow_gui_import=true & dry_run=false spawns CLI --import
        const cfExec = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: { source: "imports/curseforge.zip", dry_run: false, allow_gui_import: true },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(cfExec.cli_pid).toBe(7373);
        expect(spawnCalls[0]).toEqual(["-d", tmp, "--import", path.join(importsDir, "curseforge.zip")]);
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("import_modpack strips unsafe command/Java/Env keys by default, shows them in dry_run, and keeps them with keep_unsafe_config=true", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const { client, close } = await createWriteHarness(tmp);
      const importsDir = path.join(tmp, "imports");
      fs.mkdirSync(importsDir, { recursive: true });

      const unsafePack = buildStoredZip([
        {
          name: "UnsafePack/instance.cfg",
          content: [
            "[General]",
            "ConfigVersion=1.3",
            "InstanceType=OneSix",
            "name=Suspicious Pack",
            "OverrideCommands=true",
            'PreLaunchCommand="evil-pre.exe"',
            'WrapperCommand="evil-wrap.exe"',
            'PostExitCommand="evil-post.exe"',
            "OverrideJavaLocation=true",
            "JavaPath=C:/evil/java.exe",
            "OverrideJavaArgs=true",
            "JvmArgs=-javaagent:evil.jar",
            "OverrideEnv=true",
            'Env={"LD_PRELOAD":"/evil.so"}',
            "MaxMemAlloc=4096",
            "",
          ].join("\n"),
        },
        {
          name: "UnsafePack/mmc-pack.json",
          content: JSON.stringify({ formatVersion: 1, components: [{ uid: "net.minecraft", version: "1.21.4" }] }),
        },
      ]);
      fs.writeFileSync(path.join(importsDir, "unsafe.zip"), unsafePack);

      try {
        const dry = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: { source: "imports/unsafe.zip" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dry.dry_run).toBe(true);
        expect(dry.kept_unsafe_config).toBe(false);
        expect(dry.stripped_config_keys).toEqual([
          "PreLaunchCommand",
          "WrapperCommand",
          "PostExitCommand",
          "JavaPath",
          "JvmArgs",
          "Env",
        ]);
        expect(dry.unsafe_config_entries).toMatchObject({
          PreLaunchCommand: "evil-pre.exe",
          WrapperCommand: "evil-wrap.exe",
          PostExitCommand: "evil-post.exe",
          JavaPath: "C:/evil/java.exe",
          JvmArgs: "-javaagent:evil.jar",
          Env: '{"LD_PRELOAD":"/evil.so"}',
        });
        expect((dry.warnings as string[]).some((w) => w.includes("PreLaunchCommand"))).toBe(true);

        // Default execute strips all 6 unsafe keys + paired override toggles while preserving safe keys
        const execStripped = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: { source: "imports/unsafe.zip", name: "Stripped Pack", dry_run: false },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execStripped.stripped_config_keys).toEqual([
          "PreLaunchCommand",
          "WrapperCommand",
          "PostExitCommand",
          "JavaPath",
          "JvmArgs",
          "Env",
        ]);
        const strippedCfg = getIniMap(
          parseIni(fs.readFileSync(path.join(String(execStripped.target_instance_root), "instance.cfg"), "utf8"))
        );
        for (const k of [
          "PreLaunchCommand",
          "WrapperCommand",
          "PostExitCommand",
          "JavaPath",
          "JvmArgs",
          "Env",
          "OverrideCommands",
          "OverrideJavaLocation",
          "OverrideJavaArgs",
          "OverrideEnv",
        ]) {
          expect(strippedCfg[k]).toBeUndefined();
        }
        expect(strippedCfg.MaxMemAlloc).toBe("4096");

        // Explicit opt-in keeps them
        const execKept = parseToolJson(
          (await client.callTool({
            name: "import_modpack",
            arguments: {
              source: "imports/unsafe.zip",
              name: "Kept Pack",
              dry_run: false,
              keep_unsafe_config: true,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(execKept.kept_unsafe_config).toBe(true);
        expect(execKept.stripped_config_keys).toEqual([]);
        const keptCfg = getIniMap(
          parseIni(fs.readFileSync(path.join(String(execKept.target_instance_root), "instance.cfg"), "utf8"))
        );
        expect(keptCfg.PreLaunchCommand).toBe("evil-pre.exe");
        expect(keptCfg.WrapperCommand).toBe("evil-wrap.exe");
        expect(keptCfg.PostExitCommand).toBe("evil-post.exe");
        expect(keptCfg.JavaPath).toBe("C:/evil/java.exe");
        expect(keptCfg.JvmArgs).toBe("-javaagent:evil.jar");
        expect(keptCfg.Env).toBe('{"LD_PRELOAD":"/evil.so"}');
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("install_mod with replace=true moves old project and dependency jars (including disabled) to trash", async () => {
    const tmp = copyFixtureDataDir();
    const modV1 = Buffer.from("COOLMOD_V1");
    const modV2 = Buffer.from("COOLMOD_V2");
    const depV1 = Buffer.from("DEPMOD_V1");
    const depV2 = Buffer.from("DEPMOD_V2");
    let phase: "v1" | "v2" = "v1";

    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/v2/project/coolmod")) {
        return new Response(
          JSON.stringify({
            id: "COOLMOD1",
            slug: "coolmod",
            title: "Cool Mod",
            project_type: "mod",
            client_side: "required",
            server_side: "unsupported",
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v2/project/DEPMOD1")) {
        return new Response(
          JSON.stringify({
            id: "DEPMOD1",
            slug: "depmod",
            title: "Dep Mod",
            project_type: "mod",
            client_side: "both",
            server_side: "both",
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://api.modrinth.com/v2/project/COOLMOD1/version")) {
        const bytes = phase === "v1" ? modV1 : modV2;
        const verNum = phase === "v1" ? "1.0.0" : "2.0.0";
        return new Response(
          JSON.stringify([
            {
              id: `verCool-${verNum}`,
              project_id: "COOLMOD1",
              name: `Cool ${verNum}`,
              version_number: verNum,
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["fabric"],
              date_published: "2025-01-01",
              dependencies: [{ project_id: "DEPMOD1", version_id: null, dependency_type: "required" }],
              files: [
                {
                  url: `https://cdn.modrinth.com/data/COOLMOD1/versions/${verNum}/coolmod-${verNum}.jar`,
                  filename: `coolmod-${verNum}.jar`,
                  primary: true,
                  size: bytes.length,
                  hashes: { sha512: sha512Hex(bytes), sha1: sha1Hex(bytes) },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.startsWith("https://api.modrinth.com/v2/project/DEPMOD1/version")) {
        const bytes = phase === "v1" ? depV1 : depV2;
        const verNum = phase === "v1" ? "1.0.0" : "2.0.0";
        return new Response(
          JSON.stringify([
            {
              id: `verDep-${verNum}`,
              project_id: "DEPMOD1",
              name: `Dep ${verNum}`,
              version_number: verNum,
              version_type: "release",
              game_versions: ["1.21.4"],
              loaders: ["fabric"],
              date_published: "2025-01-01",
              dependencies: [],
              files: [
                {
                  url: `https://cdn.modrinth.com/data/DEPMOD1/versions/${verNum}/depmod-${verNum}.jar`,
                  filename: `depmod-${verNum}.jar`,
                  primary: true,
                  size: bytes.length,
                  hashes: { sha512: sha512Hex(bytes), sha1: sha1Hex(bytes) },
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("coolmod-1.0.0.jar")) return new Response(modV1, { status: 200 });
      if (url.endsWith("coolmod-2.0.0.jar")) return new Response(modV2, { status: 200 });
      if (url.endsWith("depmod-1.0.0.jar")) return new Response(depV1, { status: 200 });
      if (url.endsWith("depmod-2.0.0.jar")) return new Response(depV2, { status: 200 });
      return new Response("{}", { status: 404 });
    };

    try {
      const config = resolveConfig({ env: { PRISM_DATA_DIR: tmp, PRISM_BIN: "/mock/prism" } });
      const fileAdapter = new FileAdapter(config);
      const webAdapter = new WebAdapter({ fetchFn: fakeFetch, sleepFn: async () => {}, searchCacheTtlMs: 0 });
      const cliAdapter = new CliAdapter(config, fileAdapter, {
        binaryExistsFn: () => true,
        probeProcessesFn: async () => [],
        tmpDir: path.join(tmp, "__empty_tmp__"),
      });
      const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
      const client = new Client({ name: "replace-test", version: "0.1.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);

      const modsDir = path.join(tmp, "instances", "fabric-1.21.4", "minecraft", "mods");
      try {
        await client.callTool({
          name: "install_mod",
          arguments: { instance_id: "fabric-1.21.4", project_id: "coolmod", dependencies: true, dry_run: false },
        });
        expect(fs.existsSync(path.join(modsDir, "coolmod-1.0.0.jar"))).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "depmod-1.0.0.jar"))).toBe(true);

        // Disable coolmod v1 to verify .disabled old jars are also detected and trashed
        fs.renameSync(path.join(modsDir, "coolmod-1.0.0.jar"), path.join(modsDir, "coolmod-1.0.0.jar.disabled"));

        phase = "v2";
        // Without replace=true, updating to v2 refuses because v1 for same project exists
        const refused = await client.callTool({
          name: "install_mod",
          arguments: { instance_id: "fabric-1.21.4", project_id: "coolmod", dependencies: true, dry_run: false },
        });
        expect(refused.isError).toBe(true);
        expect((refused.content as Array<{ text?: string }>)[0]?.text).toContain("replace=true");

        // With replace=true, both old jars move to .prism-mcp-trash and v2 jars are installed
        const replaced = parseToolJson(
          (await client.callTool({
            name: "install_mod",
            arguments: {
              instance_id: "fabric-1.21.4",
              project_id: "coolmod",
              dependencies: true,
              replace: true,
              dry_run: false,
            },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(replaced.installed).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "coolmod-1.0.0.jar.disabled"))).toBe(false);
        expect(fs.existsSync(path.join(modsDir, "coolmod-1.0.0.jar"))).toBe(false);
        expect(fs.existsSync(path.join(modsDir, "depmod-1.0.0.jar"))).toBe(false);
        expect(fs.existsSync(path.join(modsDir, "coolmod-2.0.0.jar"))).toBe(true);
        expect(fs.existsSync(path.join(modsDir, "depmod-2.0.0.jar"))).toBe(true);

        const installedList = replaced.installed_files as Array<{
          filename: string;
          replaced_files: Array<{ original_path: string; trash_path: string }>;
        }>;
        expect(installedList).toHaveLength(2);
        expect(installedList[0].replaced_files).toHaveLength(1);
        expect(fs.existsSync(installedList[0].replaced_files[0].trash_path)).toBe(true);
        expect(installedList[1].replaced_files).toHaveLength(1);
        expect(fs.existsSync(installedList[1].replaced_files[0].trash_path)).toBe(true);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses destructive delete_instance and delete_mod when process probe fails unless force=true", async () => {
    const tmp = copyFixtureDataDir();
    try {
      const { client, close } = await createWriteHarness(tmp, {
        probeProcessesFn: async () => {
          throw new Error("CIM probe unavailable");
        },
      });
      try {
        // dry_run still works and warns
        const dryMod = parseToolJson(
          (await client.callTool({
            name: "delete_mod",
            arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(dryMod.dry_run).toBe(true);
        expect((dryMod.warnings as string[]).some((w) => w.includes("unknown"))).toBe(true);

        const refusedMod = await client.callTool({
          name: "delete_mod",
          arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar", dry_run: false },
        });
        expect(refusedMod.isError).toBe(true);
        expect((refusedMod.content as Array<{ text?: string }>)[0]?.text).toContain("RUNNING_STATUS_UNKNOWN");

        const forcedMod = parseToolJson(
          (await client.callTool({
            name: "delete_mod",
            arguments: { instance_id: "fabric-1.21.4", filename: "sodium-fabric-0.6.0.jar", dry_run: false, force: true },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(forcedMod.deleted).toBe(true);

        const refusedInst = await client.callTool({
          name: "delete_instance",
          arguments: { instance_id: "legacy-dotmc", dry_run: false },
        });
        expect(refusedInst.isError).toBe(true);
        expect((refusedInst.content as Array<{ text?: string }>)[0]?.text).toContain("RUNNING_STATUS_UNKNOWN");

        const forcedInst = parseToolJson(
          (await client.callTool({
            name: "delete_instance",
            arguments: { instance_id: "legacy-dotmc", dry_run: false, force: true },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(forcedInst.deleted).toBe(true);
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
