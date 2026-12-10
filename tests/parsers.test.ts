import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { getIniMap, getIniValue, parseIni, serializeIni, setIniValue } from "../src/parsers/ini.js";
import { extractInstanceVersions, parseMmcPack, serializeMmcPack } from "../src/parsers/mmcPack.js";
import { readEmbeddedModMetadata } from "../src/parsers/modArchive.js";
import { parseLevelDat } from "../src/parsers/nbt.js";
import {
  derivePackwizSlug,
  mapModrinthSide,
  parseModrinthCdnUrl,
  parsePackwizToml,
  serializeModrinthPackwizToml,
} from "../src/parsers/packwiz.js";
import { assertSafeZipEntryPath, assertWithinRoots } from "../src/safety/pathGuard.js";
import { readAccountsAllowlist, redactConfigEntries } from "../src/safety/secretGuard.js";

function buildMinimalLevelDat(opts: {
  levelName: string;
  gameType: number;
  lastPlayed: bigint;
  seed: bigint;
}): Buffer {
  const parts: Buffer[] = [];
  const pushStr = (s: string) => {
    const b = Buffer.from(s, "utf8");
    const len = Buffer.alloc(2);
    len.writeUInt16BE(b.length, 0);
    parts.push(len, b);
  };
  const pushNamedHeader = (tagType: number, name: string) => {
    parts.push(Buffer.from([tagType]));
    pushStr(name);
  };

  // Root compound ""
  pushNamedHeader(10, "");
  // Child compound "Data"
  pushNamedHeader(10, "Data");
  // LevelName (String = 8)
  pushNamedHeader(8, "LevelName");
  pushStr(opts.levelName);
  // GameType (Int = 3)
  pushNamedHeader(3, "GameType");
  const gt = Buffer.alloc(4);
  gt.writeInt32BE(opts.gameType, 0);
  parts.push(gt);
  // LastPlayed (Long = 4)
  pushNamedHeader(4, "LastPlayed");
  const lp = Buffer.alloc(8);
  lp.writeBigInt64BE(opts.lastPlayed, 0);
  parts.push(lp);
  // WorldGenSettings (Compound = 10) -> seed (Long = 4)
  pushNamedHeader(10, "WorldGenSettings");
  pushNamedHeader(4, "seed");
  const sd = Buffer.alloc(8);
  sd.writeBigInt64BE(opts.seed, 0);
  parts.push(sd);
  parts.push(Buffer.from([0])); // End WorldGenSettings
  parts.push(Buffer.from([0])); // End Data
  parts.push(Buffer.from([0])); // End root

  return zlib.gzipSync(Buffer.concat(parts));
}

describe("ini parser round-trip", () => {
  it("preserves @ByteArray, @Variant, unknown sections/keys, and comments byte-for-byte", () => {
    const input = [
      "[General]",
      "ConfigVersion=1.3",
      "InstanceType=OneSix",
      "name=My Pack",
      "MainWindowGeometry=@ByteArray(\\x1\\xd9\\xd0\\xcb\\0\\x3\\0\\0)",
      "CustomVariant=@Variant(\\0\\0\\0\\x7f\\0\\0\\0\\xf)",
      'PreLaunchCommand="\\"$INST_JAVA\\" -jar foo.jar ; bar"',
      "Env=\"{}\"",
      "",
      "[UI/Mods_Page]",
      "Columns=@ByteArray(\\0\\0\\0\\xff)",
      "",
    ].join("\n");

    const doc = parseIni(input);
    expect(getIniValue(doc, "name")).toBe("My Pack");
    expect(getIniValue(doc, "MainWindowGeometry")).toBe("@ByteArray(\\x1\\xd9\\xd0\\xcb\\0\\x3\\0\\0)");
    expect(getIniValue(doc, "PreLaunchCommand")).toBe('"$INST_JAVA" -jar foo.jar ; bar');

    // Update one key without touching others
    setIniValue(doc, "name", "My Renamed;Pack");
    const out = serializeIni(doc, true);

    expect(out).toContain("name=\"My Renamed;Pack\"");
    expect(out).toContain("MainWindowGeometry=@ByteArray(\\x1\\xd9\\xd0\\xcb\\0\\x3\\0\\0)");
    expect(out).toContain("CustomVariant=@Variant(\\0\\0\\0\\x7f\\0\\0\\0\\xf)");
    expect(out).toContain("[UI/Mods_Page]\nColumns=@ByteArray(\\0\\0\\0\\xff)");
    expect(out).toContain('PreLaunchCommand="\\"$INST_JAVA\\" -jar foo.jar ; bar"');
  });

  it("adds ConfigVersion=1.3 when requested and reads ungrouped keys", () => {
    const doc = parseIni("InstanceType=OneSix\nname=Vanilla\n");
    const out = serializeIni(doc, true);
    expect(out).toContain("ConfigVersion=1.3");
    const map = getIniMap(parseIni(out));
    expect(map.InstanceType).toBe("OneSix");
    expect(map.name).toBe("Vanilla");
  });
});

describe("mmcPack parser", () => {
  it("extracts MC version and mod loader", () => {
    const text = serializeMmcPack({
      formatVersion: 1,
      components: [
        { uid: "net.minecraft", version: "1.21.4", important: true },
        { uid: "net.fabricmc.fabric-loader", version: "0.16.10" },
      ],
    });
    const parsed = parseMmcPack(text);
    expect(extractInstanceVersions(parsed)).toEqual({
      mcVersion: "1.21.4",
      loader: "fabric",
      loaderVersion: "0.16.10",
    });
  });
});

describe("nbt level.dat parser", () => {
  it("parses gzipped level.dat including 64-bit seed", () => {
    const buf = buildMinimalLevelDat({
      levelName: "Survival Base",
      gameType: 0,
      lastPlayed: 1700000000000n,
      seed: -842109481209481209n,
    });
    const parsed = parseLevelDat(buf);
    expect(parsed).toEqual({
      levelName: "Survival Base",
      gameType: "Survival",
      lastPlayedMs: 1700000000000,
      seed: "-842109481209481209",
    });
  });
});

describe("packwiz parser", () => {
  it("parses Modrinth .pw.toml metadata", () => {
    const toml = [
      'name = "Sodium"',
      'filename = "sodium-fabric-0.6.0.jar"',
      'side = "client"',
      'x-prismlauncher-loaders = ["fabric"]',
      'x-prismlauncher-mc-versions = ["1.21.4"]',
      'x-prismlauncher-version-number = "0.6.0"',
      "[update.modrinth]",
      'mod-id = "AANobbMI"',
      'version = "ver123"',
    ].join("\n");
    const meta = parsePackwizToml(toml);
    expect(meta).toMatchObject({
      name: "Sodium",
      filename: "sodium-fabric-0.6.0.jar",
      provider: "modrinth",
      projectId: "AANobbMI",
      versionId: "ver123",
    });
  });

  it("serializes Prism-compatible Modrinth .pw.toml and parses CDN URLs / sides", () => {
    expect(mapModrinthSide("required", "unsupported")).toBe("client");
    expect(mapModrinthSide("unsupported", "required")).toBe("server");
    expect(mapModrinthSide("required", "optional")).toBe("both");
    expect(mapModrinthSide(undefined, undefined)).toBe("both");
    expect(derivePackwizSlug("Sodium Extra.jar.disabled")).toBe("sodium-extra");
    expect(parseModrinthCdnUrl("https://cdn.modrinth.com/data/AANobbMI/versions/WpLMZKBh/sodium.jar")).toEqual({
      projectId: "AANobbMI",
      versionId: "WpLMZKBh",
    });

    const rendered = serializeModrinthPackwizToml({
      name: "Sodium",
      filename: "sodium-fabric-0.9.4+mc26.3.jar",
      side: "client",
      loaders: ["fabric"],
      mcVersions: ["26.3"],
      releaseType: "release",
      versionNumber: "mc26.3-0.9.4-fabric",
      dependencies: [{ addonId: "P7dR8mSH", type: "required" }],
      lockUpdate: false,
      downloadUrl: "https://cdn.modrinth.com/data/AANobbMI/versions/WpLMZKBh/sodium-fabric-0.9.4%2Bmc26.3.jar",
      hashFormat: "sha512",
      hash: "deadbeef",
      projectId: "AANobbMI",
      versionId: "WpLMZKBh",
    });
    expect(rendered).toContain("[download]");
    expect(rendered).toContain("[update.modrinth]");
    expect(rendered).toContain('mode = "url"');
    expect(rendered).toContain('hash-format = "sha512"');
    const roundTripped = parsePackwizToml(rendered);
    expect(roundTripped).toMatchObject({
      name: "Sodium",
      filename: "sodium-fabric-0.9.4+mc26.3.jar",
      side: "client",
      loaders: ["fabric"],
      mcVersions: ["26.3"],
      releaseType: "release",
      versionNumber: "mc26.3-0.9.4-fabric",
      provider: "modrinth",
      projectId: "AANobbMI",
      versionId: "WpLMZKBh",
    });
  });
});

describe("safety guards", () => {
  it("rejects path traversal and zip-slip entries", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-guard-"));
    try {
      expect(() => assertWithinRoots(path.join(tmp, "..", "outside.txt"), [tmp])).toThrow();
      expect(() => assertSafeZipEntryPath("../evil.jar")).toThrow();
      expect(() => assertSafeZipEntryPath("overrides/../../evil.jar")).toThrow();
      expect(() => assertSafeZipEntryPath("/etc/passwd")).toThrow();
      expect(() => assertSafeZipEntryPath("C:\\evil.txt")).toThrow();
      expect(assertSafeZipEntryPath("mods/sodium.jar")).toBe("mods/sodium.jar");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("extracts accounts using strict allowlist and redacts cfg secrets", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-sec-"));
    try {
      const accPath = path.join(tmp, "accounts.json");
      const fakeTokens = ["FAKE_MSA_TOKEN_999", "FAKE_REFRESH_888", "FAKE_YGG_777", "FAKE_CLIENT_666"];
      fs.writeFileSync(
        accPath,
        JSON.stringify({
          formatVersion: 3,
          accounts: [
            {
              type: "MSA",
              active: true,
              "msa-client-id": fakeTokens[3],
              msa: { token: fakeTokens[0], refresh_token: fakeTokens[1] },
              ygg: { token: fakeTokens[2] },
              profile: { id: "0123456789abcdef", name: "BuilderAlice" },
            },
          ],
        })
      );

      const accounts = readAccountsAllowlist(accPath);
      expect(accounts).toEqual([{ name: "BuilderAlice", type: "MSA", is_default: true }]);
      const serialized = JSON.stringify(accounts);
      for (const tok of fakeTokens) {
        expect(serialized).not.toContain(tok);
      }
      expect(Object.keys(accounts[0]).sort()).toEqual(["is_default", "name", "type"]);

      const redacted = redactConfigEntries({
        InstanceDir: "instances",
        ModrinthToken: "FAKE_MR_SECRET",
        ProxyPass: "FAKE_PROXY_PW",
      });
      expect(redacted.InstanceDir).toBe("instances");
      expect(redacted.ModrinthToken).toBe("[REDACTED]");
      expect(redacted.ProxyPass).toBe("[REDACTED]");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("real-data parser regression cases", () => {
  it("preserves unquoted escaped JSON Env, UI backslash keys, and ModDownloadLoaders", () => {
    const raw = [
      "[General]",
      'Env={\\"__GL_THREADED_OPTIMIZATIONS\\":\\"0\\"}',
      'ModDownloadLoaders="[\\"ornithe\\", \\"legacy-fabric\\"]"',
      "",
      "[UI]",
      'mods_Page\\ColumnSizes="{\\"Version\\":100}"',
      "mods_Page\\Columns=@ByteArray(\\0\\0\\0\\x1)",
      "",
    ].join("\n");

    const doc = parseIni(raw);
    expect(getIniValue(doc, "Env")).toBe('{"__GL_THREADED_OPTIMIZATIONS":"0"}');
    expect(getIniValue(doc, "ModDownloadLoaders")).toBe('["ornithe", "legacy-fabric"]');
    expect(serializeIni(doc)).toBe(raw);

    setIniValue(doc, "MaxMemAlloc", "4096");
    const edited = serializeIni(doc);
    expect(getIniValue(parseIni(edited), "Env")).toBe('{"__GL_THREADED_OPTIMIZATIONS":"0"}');
    expect(edited).toContain("mods_Page\\Columns=@ByteArray(\\0\\0\\0\\x1)");
  });

  it("extracts seed from world_gen_settings.dat when level.dat omits RandomSeed (MC 26.3+)", () => {
    const parts: Buffer[] = [];
    const pushStr = (s: string) => {
      const b = Buffer.from(s, "utf8");
      const len = Buffer.alloc(2);
      len.writeUInt16BE(b.length, 0);
      parts.push(len, b);
    };
    const pushNamed = (tag: number, name: string) => {
      parts.push(Buffer.from([tag]));
      pushStr(name);
    };
    // level.dat without RandomSeed or WorldGenSettings
    pushNamed(10, "");
    pushNamed(10, "Data");
    pushNamed(8, "LevelName");
    pushStr("26.3 World");
    pushNamed(3, "GameType");
    const gt = Buffer.alloc(4);
    gt.writeInt32BE(0, 0);
    parts.push(gt);
    parts.push(Buffer.from([0, 0]));
    const levelBuf = zlib.gzipSync(Buffer.concat(parts));

    // world_gen_settings.dat with top-level "data.seed"
    const wgParts: Buffer[] = [];
    const pushWgStr = (s: string) => {
      const b = Buffer.from(s, "utf8");
      const len = Buffer.alloc(2);
      len.writeUInt16BE(b.length, 0);
      wgParts.push(len, b);
    };
    const pushWgNamed = (tag: number, name: string) => {
      wgParts.push(Buffer.from([tag]));
      pushWgStr(name);
    };
    pushWgNamed(10, "");
    pushWgNamed(10, "data");
    pushWgNamed(4, "seed");
    const sd = Buffer.alloc(8);
    sd.writeBigInt64BE(5136441136871056629n, 0);
    wgParts.push(sd);
    wgParts.push(Buffer.from([0, 0]));
    const wgBuf = zlib.gzipSync(Buffer.concat(wgParts));

    const parsed = parseLevelDat(levelBuf, wgBuf);
    expect(parsed.levelName).toBe("26.3 World");
    expect(parsed.seed).toBe("5136441136871056629");
  });

  it("preserves '#' inside unquoted QSettings INI values while still stripping ';' inline comments", () => {
    const raw = [
      "[General]",
      "ConfigVersion=1.3",
      "name=Pack #1",
      "color=#ff8800",
      "mixed=keep#this ; drop this comment",
      "b=a\\nb\\t\\n\\\\C:\\\\Program files\\\\#thisIsNotAComment",
      "",
    ].join("\n");

    const doc = parseIni(raw);
    expect(getIniValue(doc, "name")).toBe("Pack #1");
    expect(getIniValue(doc, "color")).toBe("#ff8800");
    expect(getIniValue(doc, "mixed")).toBe("keep#this");
    expect(getIniValue(doc, "b")).toBe("a\nb\t\n\\C:\\Program files\\#thisIsNotAComment");

    setIniValue(doc, "name", "Updated #2");
    const serialized = serializeIni(doc);
    expect(getIniValue(parseIni(serialized), "name")).toBe("Updated #2");
    expect(getIniValue(parseIni(serialized), "color")).toBe("#ff8800");
  });

  it("reads fabric.mod.json from large mod jars exceeding 10,000 zip entries", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-bigjar-"));
    try {
      const entries: Array<{ name: string; data: Buffer }> = [];
      for (let i = 0; i < 10_500; i++) {
        entries.push({ name: `assets/mod/c_${i}.class`, data: Buffer.alloc(0) });
      }
      entries.push({
        name: "fabric.mod.json",
        data: Buffer.from(JSON.stringify({ id: "polyplus", name: "PolyPlus", version: "2.6.2" })),
      });

      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const e of entries) {
        const nameBuf = Buffer.from(e.name, "utf8");
        const lh = Buffer.alloc(30 + nameBuf.length);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt32LE(e.data.length, 18);
        lh.writeUInt32LE(e.data.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(lh, 30);
        locals.push(lh, e.data);

        const ch = Buffer.alloc(46 + nameBuf.length);
        ch.writeUInt32LE(0x02014b50, 0);
        ch.writeUInt16LE(20, 4);
        ch.writeUInt16LE(20, 6);
        ch.writeUInt32LE(e.data.length, 20);
        ch.writeUInt32LE(e.data.length, 24);
        ch.writeUInt16LE(nameBuf.length, 28);
        ch.writeUInt32LE(offset, 42);
        nameBuf.copy(ch, 46);
        centrals.push(ch);

        offset += lh.length + e.data.length;
      }
      const cd = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(offset, 16);

      const jarPath = path.join(tmp, "big.jar");
      fs.writeFileSync(jarPath, Buffer.concat([...locals, cd, eocd]));

      const meta = await readEmbeddedModMetadata(jarPath);
      expect(meta).toEqual({
        modId: "polyplus",
        name: "PolyPlus",
        version: "2.6.2",
        loader: "fabric",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
