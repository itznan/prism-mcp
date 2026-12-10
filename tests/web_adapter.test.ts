import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { FetchLike, MRPACK_ALLOWED_HOSTS, WebAdapter } from "../src/adapters/WebAdapter.js";
import { resolveConfig } from "../src/config.js";
import { PrismMcpError } from "../src/errors.js";
import { createServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DATA_DIR = path.resolve(__dirname, "fixtures", "prism-data");
const FIXTURE_WEB_DIR = path.resolve(__dirname, "fixtures", "web");

function makeJsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse(first.text ?? "{}") as Record<string, unknown>;
}

const MOCK_MODRINTH_SEARCH = {
  total_hits: 1,
  offset: 0,
  limit: 10,
  hits: [
    {
      project_id: "AANobbMI",
      project_type: "mod",
      slug: "sodium",
      title: "Sodium",
      description: "The fastest and most compatible rendering optimization mod for Minecraft.",
      categories: ["optimization", "fabric", "quilt", "neoforge"],
      display_categories: ["optimization", "fabric", "neoforge"],
      versions: [
        "1.16.5", "1.17.1", "1.18.2", "1.19.2", "1.19.4",
        "1.20.1", "1.20.4", "1.20.6", "1.21", "1.21.1", "1.21.3", "1.21.4",
      ],
      downloads: 50000000,
    },
  ],
};

const MOCK_META_MC = {
  formatVersion: 1,
  name: "Minecraft",
  uid: "net.minecraft",
  versions: [
    { version: "1.21.5-rc1", type: "snapshot", releaseTime: "2025-03-01T10:00:00+00:00", recommended: false },
    { version: "1.21.4", type: "release", releaseTime: "2024-12-03T10:00:00+00:00", recommended: true },
    { version: "1.20.1", type: "release", releaseTime: "2023-06-12T10:00:00+00:00", recommended: false },
  ],
};

const MOCK_META_FORGE = {
  formatVersion: 1,
  name: "Forge",
  uid: "net.minecraftforge",
  versions: [
    {
      version: "54.1.0",
      recommended: true,
      releaseTime: "2025-01-10T10:00:00+00:00",
      requires: [{ uid: "net.minecraft", equals: "1.21.4" }],
    },
    {
      version: "47.3.0",
      recommended: false,
      releaseTime: "2024-06-01T10:00:00+00:00",
      requires: [{ uid: "net.minecraft", equals: "1.20.1" }],
    },
  ],
};

const MOCK_META_FABRIC = {
  formatVersion: 1,
  name: "Fabric Loader",
  uid: "net.fabricmc.fabric-loader",
  versions: [
    {
      version: "0.16.10",
      type: "release",
      recommended: true,
      releaseTime: "2025-01-05T10:00:00+00:00",
      requires: [{ uid: "net.fabricmc.intermediary" }],
    },
    {
      version: "0.16.9",
      type: "release",
      recommended: false,
      releaseTime: "2024-12-01T10:00:00+00:00",
      requires: [{ uid: "net.fabricmc.intermediary" }],
    },
  ],
};

const MOCK_META_INTERMEDIARY = {
  formatVersion: 1,
  name: "Intermediary Mappings",
  uid: "net.fabricmc.intermediary",
  versions: [
    {
      version: "1.21.4",
      type: "release",
      recommended: true,
      releaseTime: "2024-12-03T10:00:00+00:00",
      requires: [{ uid: "net.minecraft", equals: "1.21.4" }],
    },
  ],
};

describe("WebAdapter HTTP behavior, retries, caching, and errors", () => {
  it("sends prism-mcp User-Agent, encodes facets, trims versions, and caches within TTL", async () => {
    const calls: Array<{ url: string; ua: string | null }> = [];
    let now = 1_000_000;

    const fakeFetch: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), ua: headers.get("user-agent") });
      return makeJsonResponse(MOCK_MODRINTH_SEARCH);
    };

    const web = new WebAdapter({
      fetchFn: fakeFetch,
      nowFn: () => now,
      searchCacheTtlMs: 120_000,
    });

    const first = await web.searchModrinth({
      query: "sodium",
      mcVersion: "1.21.4",
      loader: "fabric",
      projectType: "mod",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].ua).toMatch(/^prism-mcp\/0\.2\.0/);
    const parsedUrl = new URL(calls[0].url);
    expect(parsedUrl.searchParams.get("query")).toBe("sodium");
    expect(JSON.parse(parsedUrl.searchParams.get("facets") ?? "[]")).toEqual([
      ["project_type:mod"],
      ["versions:1.21.4"],
      ["categories:fabric"],
    ]);

    expect(first.hits[0]).toMatchObject({
      project_id: "AANobbMI",
      slug: "sodium",
      title: "Sodium",
      loaders: ["fabric", "neoforge", "quilt"],
      project_type: "mod",
    });
    expect(first.hits[0].versions.length).toBeLessThanOrEqual(10);

    // Hit cache before TTL expires
    await web.searchModrinth({ query: "sodium", mcVersion: "1.21.4", loader: "fabric", projectType: "mod" });
    expect(calls).toHaveLength(1);

    // Cache expires after 2 min
    now += 120_001;
    await web.searchModrinth({ query: "sodium", mcVersion: "1.21.4", loader: "fabric", projectType: "mod" });
    expect(calls).toHaveLength(2);
  });

  it("retries 429 with short Retry-After and surfaces actionable rate-limit error on long Retry-After", async () => {
    const slept: number[] = [];
    let attempt = 0;

    const retryFetch: FetchLike = async () => {
      attempt++;
      if (attempt === 1) {
        return makeJsonResponse({ error: "slow down" }, 429, { "Retry-After": "2" });
      }
      return makeJsonResponse(MOCK_MODRINTH_SEARCH);
    };

    const webRetry = new WebAdapter({
      fetchFn: retryFetch,
      sleepFn: async (ms) => {
        slept.push(ms);
      },
    });

    const ok = await webRetry.searchModrinth({ query: "sodium" });
    expect(ok.hits).toHaveLength(1);
    expect(slept).toEqual([2000]);

    const blockedFetch: FetchLike = async () =>
      makeJsonResponse({ error: "rate limited" }, 429, { "Retry-After": "42" });

    const webBlocked = new WebAdapter({
      fetchFn: blockedFetch,
      sleepFn: async () => {},
    });

    await expect(webBlocked.searchModrinth({ query: "sodium" })).rejects.toThrow(
      /Modrinth rate limited; retry after 42 s\./
    );
  });

  it("retries 5xx errors with exponential backoff and translates timeouts and TLS errors", async () => {
    const sleeps: number[] = [];
    let count = 0;

    const flakyFetch: FetchLike = async () => {
      count++;
      if (count < 3) {
        return makeJsonResponse({ error: "upstream" }, 503);
      }
      return makeJsonResponse(MOCK_META_MC);
    };

    const web = new WebAdapter({
      fetchFn: flakyFetch,
      maxRetries: 2,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await web.getMetaVersions("minecraft");
    expect(res.versions).toHaveLength(3);
    expect(sleeps).toEqual([250, 500]);

    const tlsFetch: FetchLike = async () => {
      const err = new TypeError("fetch failed") as TypeError & { cause?: { code: string } };
      err.cause = { code: "SELF_SIGNED_CERT_IN_CHAIN" };
      throw err;
    };
    const webTls = new WebAdapter({ fetchFn: tlsFetch, sleepFn: async () => {} });
    await expect(webTls.searchModrinth({ query: "x" })).rejects.toMatchObject({
      code: "TLS_ERROR",
    });

    const abortFetch: FetchLike = async () => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    };
    const webTimeout = new WebAdapter({
      fetchFn: abortFetch,
      maxRetries: 0,
      timeoutMs: 1234,
      sleepFn: async () => {},
    });
    await expect(webTimeout.getMetaVersions("minecraft")).rejects.toThrow(/timed out after 1234 ms/);
  });
});

describe("MCP search_mods & list_game_versions tools (mocked fetch)", () => {
  async function createWebTestClient() {
    const requestedUrls: string[] = [];
    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith("https://api.modrinth.com/v2/search")) {
        return makeJsonResponse(MOCK_MODRINTH_SEARCH);
      }
      if (url.endsWith("/v1/net.minecraft/index.json")) {
        return makeJsonResponse(MOCK_META_MC);
      }
      if (url.endsWith("/v1/net.minecraftforge/index.json")) {
        return makeJsonResponse(MOCK_META_FORGE);
      }
      if (url.endsWith("/v1/net.fabricmc.fabric-loader/index.json")) {
        return makeJsonResponse(MOCK_META_FABRIC);
      }
      if (url.endsWith("/v1/net.fabricmc.intermediary/index.json")) {
        return makeJsonResponse(MOCK_META_INTERMEDIARY);
      }
      return makeJsonResponse({ error: "unexpected url " + url }, 404);
    };

    const config = resolveConfig({ env: { PRISM_DATA_DIR: FIXTURE_DATA_DIR } });
    const webAdapter = new WebAdapter({ fetchFn: fakeFetch, sleepFn: async () => {} });
    const server = createServer(config, { webAdapter });
    const client = new Client({ name: "web-tool-test", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    return {
      client,
      requestedUrls,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  it("search_mods infers mc_version and loader from instance_id mmc-pack.json", async () => {
    const { client, requestedUrls, close } = await createWebTestClient();
    try {
      const res = await client.callTool({
        name: "search_mods",
        arguments: { query: "sodium", instance_id: "fabric-1.21.4" },
      });
      const data = parseToolJson(res as { content: Array<{ type: string; text?: string }> });
      expect(data.filters).toEqual({
        query: "sodium",
        project_type: "mod",
        mc_version: "1.21.4",
        loader: "fabric",
        inferred_from_instance: "fabric-1.21.4",
      });
      expect(data.total_hits).toBe(1);
      const url = new URL(requestedUrls[0]);
      expect(JSON.parse(url.searchParams.get("facets") ?? "[]")).toEqual([
        ["project_type:mod"],
        ["versions:1.21.4"],
        ["categories:fabric"],
      ]);
    } finally {
      await close();
    }
  });

  it("list_game_versions filters release/snapshot and loader compatibility cleanly", async () => {
    const { client, close } = await createWebTestClient();
    try {
      const mcRelease = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { type: "release" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(mcRelease.total).toBe(2);
      expect((mcRelease.versions as Array<{ version: string }>).map((v) => v.version)).toEqual(["1.21.4", "1.20.1"]);

      const mcSnap = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { type: "snapshot" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(mcSnap.total).toBe(1);
      expect((mcSnap.versions as Array<{ version: string }>)[0].version).toBe("1.21.5-rc1");

      const forge1214 = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { loader: "forge", mc_version: "1.21.4" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(forge1214.total).toBe(1);
      expect((forge1214.versions as Array<{ version: string }>)[0].version).toBe("54.1.0");

      const fabric1214 = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { loader: "fabric", mc_version: "1.21.4" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(fabric1214.total).toBe(2);

      const fabricOld = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { loader: "fabric", mc_version: "1.7.10" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(fabricOld.total).toBe(0);
      expect(String(fabricOld.note)).toContain("1.7.10");
    } finally {
      await close();
    }
  });
});

describe("recorded real API response fixtures", () => {
  it("parses trimmed live Modrinth search & Meta index fixtures (including omitted type and NeoForge beta)", async () => {
    const readWebFixture = (name: string) => fs.readFileSync(path.join(FIXTURE_WEB_DIR, name), "utf8");
    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.modrinth.com/v2/search")) {
        return new Response(readWebFixture("modrinth-search.json"), { status: 200 });
      }
      if (url.endsWith("/v1/net.minecraft/index.json")) {
        return new Response(readWebFixture("meta-minecraft.json"), { status: 200 });
      }
      if (url.endsWith("/v1/net.minecraftforge/index.json")) {
        return new Response(readWebFixture("meta-forge.json"), { status: 200 });
      }
      if (url.endsWith("/v1/net.neoforged/index.json")) {
        return new Response(readWebFixture("meta-neoforge.json"), { status: 200 });
      }
      if (url.endsWith("/v1/net.fabricmc.fabric-loader/index.json")) {
        return new Response(readWebFixture("meta-fabric.json"), { status: 200 });
      }
      if (url.endsWith("/v1/net.fabricmc.intermediary/index.json")) {
        return new Response(readWebFixture("meta-intermediary.json"), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const config = resolveConfig({ env: { PRISM_DATA_DIR: FIXTURE_DATA_DIR } });
    const webAdapter = new WebAdapter({ fetchFn: fakeFetch, sleepFn: async () => {} });
    const server = createServer(config, { webAdapter });
    const client = new Client({ name: "recorded-web-test", version: "0.1.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const mrRes = parseToolJson(
        (await client.callTool({
          name: "search_mods",
          arguments: { query: "sodium", mc_version: "1.20.1" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      const hit = (mrRes.hits as Array<Record<string, unknown>>)[0];
      expect(hit.loaders).toEqual(["fabric", "neoforge", "quilt"]);
      expect(hit.versions).toContain("1.20.1");
      expect((hit.versions as string[]).length).toBeLessThanOrEqual(10);

      // Forge index entries omit "type" -> defaulted to "release"
      const forgeRes = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { loader: "forge", mc_version: "26.3", type: "release" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(forgeRes.total).toBe(1);
      expect((forgeRes.versions as Array<{ version: string; type: string }>)[0]).toMatchObject({
        version: "66.1.11",
        type: "release",
      });

      // NeoForge "beta" excluded from release, included in snapshot filter
      const neoRelease = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { loader: "neoforge", type: "release" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect((neoRelease.versions as Array<{ version: string }>).map((v) => v.version)).toEqual(["26.3.0.119"]);

      const neoBeta = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { loader: "neoforge", type: "snapshot" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect((neoBeta.versions as Array<{ version: string; type: string }>)[0]).toMatchObject({
        version: "26.4.0.0-beta",
        type: "beta",
      });

      // Fabric resolves MC support via net.fabricmc.intermediary
      const fabric263 = parseToolJson(
        (await client.callTool({
          name: "list_game_versions",
          arguments: { loader: "fabric", mc_version: "26.3" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(fabric263.total).toBe(1);
      expect((fabric263.versions as Array<{ version: string; requires_mc: string }>)[0]).toMatchObject({
        version: "0.20.1",
        requires_mc: "26.3",
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("downloadFileVerified stream errors & redirect validation", () => {
  it("handles file write stream errors gracefully without crashing and cleans up temp files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-dl-stream-err-"));
    try {
      const payload = Buffer.from("VALID_DOWNLOAD_PAYLOAD");
      const web = new WebAdapter({
        fetchFn: async () => new Response(payload, { status: 200 }),
        sleepFn: async () => {},
      });

      // 1. Real WriteStream open error (destTempPath is an existing directory -> EISDIR)
      const dirAsFile = path.join(tmp, "existing-dir");
      fs.mkdirSync(dirAsFile);
      await expect(
        web.downloadFileVerified("https://cdn.modrinth.com/data/a/versions/b/mod.jar", dirAsFile)
      ).rejects.toMatchObject({ code: "DOWNLOAD_ERROR" });

      // 2. Simulated mid-write WriteStream 'error' event (e.g. ENOSPC) without unhandled emitter crash
      const tempDest = path.join(tmp, "partial.tmp");
      const realCreateWriteStream = fs.createWriteStream.bind(fs);
      const spy = vi.spyOn(fs, "createWriteStream").mockImplementation((...args) => {
        const fakeStream = new EventEmitter() as unknown as fs.WriteStream;
        (fakeStream as unknown as { closed: boolean }).closed = false;
        fakeStream.write = ((_chunk: unknown, _cb?: (err?: Error | null) => void) => {
          queueMicrotask(() => {
            fakeStream.emit("error", Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
          });
          return true;
        }) as fs.WriteStream["write"];
        fakeStream.end = ((cb?: () => void) => {
          cb?.();
          return fakeStream;
        }) as unknown as fs.WriteStream["end"];
        fakeStream.destroy = (() => {
          (fakeStream as unknown as { closed: boolean }).closed = true;
          queueMicrotask(() => fakeStream.emit("close"));
          return fakeStream;
        }) as unknown as fs.WriteStream["destroy"];
        expect(args[0]).toBe(tempDest);
        return fakeStream;
      });
      try {
        await expect(
          web.downloadFileVerified("https://cdn.modrinth.com/data/a/versions/b/mod.jar", tempDest)
        ).rejects.toMatchObject({ code: "DOWNLOAD_ERROR" });
      } finally {
        spy.mockRestore();
        void realCreateWriteStream;
      }
      expect(fs.existsSync(tempDest)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("revalidates allowedHosts and HTTPS on HTTP redirects before following", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-dl-redir-"));
    try {
      const requested: string[] = [];
      const payload = Buffer.from("REDIRECTED_PACK_PAYLOAD");
      const sha512 = crypto.createHash("sha512").update(payload).digest("hex");

      // Disallowed redirect target must never be requested
      const webBlockedHost = new WebAdapter({
        fetchFn: async (input) => {
          const u = String(input);
          requested.push(u);
          if (u === "https://github.com/org/pack/releases/download/v1/pack.mrpack") {
            return new Response(null, {
              status: 302,
              headers: { Location: "https://evil.example.com/malware.mrpack" },
            });
          }
          return new Response(payload, { status: 200 });
        },
      });
      await expect(
        webBlockedHost.downloadFileVerified(
          "https://github.com/org/pack/releases/download/v1/pack.mrpack",
          path.join(tmp, "blocked.tmp"),
          { allowedHosts: MRPACK_ALLOWED_HOSTS }
        )
      ).rejects.toMatchObject({ code: "UNSAFE_DOWNLOAD_HOST" });
      expect(requested).toEqual(["https://github.com/org/pack/releases/download/v1/pack.mrpack"]);

      // HTTP downgrade redirect must be blocked
      const webHttpDowngrade = new WebAdapter({
        fetchFn: async () =>
          new Response(null, {
            status: 301,
            headers: { Location: "http://cdn.modrinth.com/data/a/b.jar" },
          }),
      });
      await expect(
        webHttpDowngrade.downloadFileVerified(
          "https://cdn.modrinth.com/data/a/a.jar",
          path.join(tmp, "downgrade.tmp")
        )
      ).rejects.toMatchObject({ code: "UNSAFE_DOWNLOAD_URL" });

      // Allowed redirect target (github.com -> raw.githubusercontent.com) succeeds with hash verification
      const allowedDest = path.join(tmp, "ok.tmp");
      const webAllowedRedir = new WebAdapter({
        fetchFn: async (input) => {
          const u = String(input);
          if (u === "https://github.com/org/pack/releases/download/v1/pack.mrpack") {
            return new Response(null, {
              status: 302,
              headers: { Location: "https://raw.githubusercontent.com/org/pack/main/pack.mrpack" },
            });
          }
          if (u === "https://raw.githubusercontent.com/org/pack/main/pack.mrpack") {
            return new Response(payload, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      });
      const res = await webAllowedRedir.downloadFileVerified(
        "https://github.com/org/pack/releases/download/v1/pack.mrpack",
        allowedDest,
        { expectedSha512: sha512, allowedHosts: MRPACK_ALLOWED_HOSTS }
      );
      expect(res.sha512).toBe(sha512);
      expect(fs.readFileSync(allowedDest)).toEqual(payload);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
