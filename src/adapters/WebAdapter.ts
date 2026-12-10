import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../errors.js";
import { logger } from "../logger.js";

export type FetchLike = typeof fetch;

export interface WebAdapterOptions {
  fetchFn?: FetchLike;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  timeoutMs?: number;
  maxRetries?: number;
  metaCacheTtlMs?: number;
  searchCacheTtlMs?: number;
  userAgent?: string;
}

export interface ModrinthSearchParams {
  query?: string;
  projectType?: "mod" | "resourcepack" | "shader" | "datapack" | "modpack";
  mcVersion?: string;
  loader?: string;
  sort?: "relevance" | "downloads" | "follows" | "newest" | "updated";
  limit?: number;
  offset?: number;
}

export interface ModrinthSearchHit {
  project_id: string;
  slug: string;
  title: string;
  description: string;
  downloads: number;
  versions: string[];
  loaders: string[];
  project_type: string;
  url: string;
}

export interface ModrinthSearchResult {
  total_hits: number;
  offset: number;
  limit: number;
  hits: ModrinthSearchHit[];
}

export type MetaLoaderType = "fabric" | "quilt" | "forge" | "neoforge";

export interface MetaVersionRequirement {
  uid: string;
  equals?: string;
  suggests?: string;
}

export interface MetaVersionEntry {
  version: string;
  type: "release" | "snapshot" | string;
  release_time: string;
  recommended: boolean;
  requires_mc: string | null;
}

export interface MetaVersionListResult {
  component: "minecraft" | MetaLoaderType;
  uid: string;
  name: string;
  versions: MetaVersionEntry[];
}

export interface ModrinthVersionFile {
  url: string;
  filename: string;
  primary: boolean;
  size: number;
  hashes: {
    sha512?: string;
    sha1?: string;
  };
}

export interface ModrinthVersionDependency {
  version_id: string | null;
  project_id: string | null;
  file_name: string | null;
  dependency_type: "required" | "optional" | "incompatible" | "embedded" | string;
}

export interface ModrinthVersionRecord {
  id: string;
  project_id: string;
  name: string;
  version_number: string;
  version_type: string;
  game_versions: string[];
  loaders: string[];
  date_published: string;
  dependencies: ModrinthVersionDependency[];
  files: ModrinthVersionFile[];
}

export interface ModrinthProjectRecord {
  id: string;
  slug: string;
  title: string;
  project_type: string;
  game_versions: string[];
  loaders: string[];
  client_side?: string;
  server_side?: string;
}

export const MODRINTH_CDN_HOSTS = new Set(["cdn.modrinth.com"]);
export const MRPACK_ALLOWED_HOSTS = new Set([
  "cdn.modrinth.com",
  "github.com",
  "raw.githubusercontent.com",
  "gitlab.com",
]);

interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

export const MODRINTH_API_BASE = "https://api.modrinth.com/v2";
export const PRISM_META_BASE = "https://meta.prismlauncher.org/v1";

const LOADER_UID_MAP: Record<MetaLoaderType, { uid: string; label: string }> = {
  fabric: { uid: "net.fabricmc.fabric-loader", label: "Fabric Loader" },
  quilt: { uid: "org.quiltmc.quilt-loader", label: "Quilt Loader" },
  forge: { uid: "net.minecraftforge", label: "Forge" },
  neoforge: { uid: "net.neoforged", label: "NeoForge" },
};

const KNOWN_MODRINTH_LOADERS = new Set([
  "fabric",
  "quilt",
  "forge",
  "neoforge",
  "liteloader",
  "rift",
  "datapack",
  "ornithe",
  "legacy-fabric",
  "babric",
  "bta-babric",
  "iris",
  "optifine",
  "canvas",
  "vanilla",
  "minecraft",
]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterSeconds(headerValue: string | null, nowMs: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(1, Math.ceil(Number(trimmed)));
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const diffSec = Math.ceil((parsedDate - nowMs) / 1000);
    return Math.max(1, diffSec);
  }
  return null;
}

function extractTlsCauseCode(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as { code?: unknown; cause?: unknown };
  if (typeof rec.code === "string" && /CERT|TLS|SSL|UNTRUSTED/i.test(rec.code)) {
    return rec.code;
  }
  if (rec.cause) {
    return extractTlsCauseCode(rec.cause);
  }
  return null;
}

function truncateText(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen - 3).trimEnd() + "...";
}

function trimVersions(allVersions: unknown, targetMc?: string): string[] {
  if (!Array.isArray(allVersions)) return [];
  const valid = allVersions.filter((v): v is string => typeof v === "string" && v.length > 0);
  if (valid.length <= 10) return valid;
  const recent = valid.slice(-10);
  if (targetMc && valid.includes(targetMc) && !recent.includes(targetMc)) {
    return [targetMc, ...recent.slice(-9)];
  }
  return recent;
}

function extractLoaders(hit: Record<string, unknown>): string[] {
  const fromHit = hit.loaders;
  if (Array.isArray(fromHit)) {
    const clean = fromHit.filter((l): l is string => typeof l === "string" && l.length > 0);
    if (clean.length > 0) return clean.slice(0, 10);
  }
  const candidates = [
    ...(Array.isArray(hit.display_categories) ? hit.display_categories : []),
    ...(Array.isArray(hit.categories) ? hit.categories : []),
  ];
  const out: string[] = [];
  for (const c of candidates) {
    if (typeof c === "string" && KNOWN_MODRINTH_LOADERS.has(c) && !out.includes(c)) {
      out.push(c);
      if (out.length >= 10) break;
    }
  }
  return out;
}

export class WebAdapter {
  private readonly fetchFn: FetchLike;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly metaCacheTtlMs: number;
  private readonly searchCacheTtlMs: number;
  private readonly userAgent: string;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly maxCacheEntries = 100;

  constructor(options: WebAdapterOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.nowFn = options.nowFn ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.metaCacheTtlMs = options.metaCacheTtlMs ?? 10 * 60 * 1000;
    this.searchCacheTtlMs = options.searchCacheTtlMs ?? 2 * 60 * 1000;
    this.userAgent = options.userAgent ?? "prism-mcp/0.2.0 (local MCP server)";
  }

  clearCache(): void {
    this.cache.clear();
  }

  private getCached<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (this.nowFn() >= entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value as T;
  }

  private setCached(key: string, value: unknown, ttlMs: number): void {
    if (ttlMs <= 0) return;
    if (this.cache.size >= this.maxCacheEntries && !this.cache.has(key)) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, { expiresAt: this.nowFn() + ttlMs, value });
  }

  private async fetchJson(url: string, serviceName: string, ttlMs: number): Promise<unknown> {
    const cached = this.getCached<unknown>(url);
    if (cached !== null) {
      return cached;
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: "GET",
          headers: {
            "User-Agent": this.userAgent,
            Accept: "application/json",
          },
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const tlsCode = extractTlsCauseCode(err);
        if (tlsCode) {
          throw new PrismMcpError(
            "TLS_ERROR",
            `TLS certificate verification failed (${tlsCode}) connecting to ${serviceName}.`,
            "Check HTTPS proxy/antivirus inspection or configure NODE_EXTRA_CA_CERTS."
          );
        }

        const isAbort = err instanceof Error && err.name === "AbortError";
        lastError = err;
        if (attempt < this.maxRetries) {
          const backoffMs = 250 * 2 ** attempt;
          logger.warn("Transient web request failure; retrying", {
            serviceName,
            attempt: attempt + 1,
            reason: isAbort ? "timeout" : err instanceof Error ? err.message : String(err),
          });
          await this.sleepFn(backoffMs);
          continue;
        }
        throw new PrismMcpError(
          isAbort ? "WEB_TIMEOUT" : "WEB_NETWORK_ERROR",
          `${serviceName} request ${isAbort ? `timed out after ${this.timeoutMs} ms` : `failed: ${err instanceof Error ? err.message : String(err)}`}.`,
          "Verify network connectivity and try again."
        );
      }
      clearTimeout(timer);

      if (response.status === 429) {
        const retrySec = parseRetryAfterSeconds(response.headers.get("retry-after"), this.nowFn()) ?? 5;
        if (attempt < this.maxRetries && retrySec <= 5) {
          logger.warn("Rate limited; waiting Retry-After before retry", {
            serviceName,
            retrySec,
            attempt: attempt + 1,
          });
          await this.sleepFn(retrySec * 1000);
          continue;
        }
        throw new PrismMcpError(
          "RATE_LIMITED",
          `${serviceName} rate limited; retry after ${retrySec} s.`,
          `Wait at least ${retrySec} seconds before querying ${serviceName} again.`
        );
      }

      if (response.status >= 500 && response.status <= 599) {
        if (attempt < this.maxRetries) {
          const retryHeaderSec = parseRetryAfterSeconds(response.headers.get("retry-after"), this.nowFn());
          const delayMs = retryHeaderSec !== null ? Math.min(retryHeaderSec, 5) * 1000 : 250 * 2 ** attempt;
          logger.warn("Upstream 5xx response; retrying", {
            serviceName,
            status: response.status,
            attempt: attempt + 1,
          });
          await this.sleepFn(delayMs);
          continue;
        }
        throw new PrismMcpError(
          "WEB_UPSTREAM_ERROR",
          `${serviceName} returned HTTP ${response.status} after ${this.maxRetries + 1} attempts.`,
          `The ${serviceName} service may be experiencing an outage; try again shortly.`
        );
      }

      if (!response.ok) {
        const bodyPreview = truncateText(await response.text().catch(() => ""), 200);
        throw new PrismMcpError(
          response.status === 404 ? "WEB_NOT_FOUND" : "WEB_HTTP_ERROR",
          `${serviceName} returned HTTP ${response.status}${bodyPreview ? `: ${bodyPreview}` : "."}`,
          response.status === 400
            ? "Check your query parameters (versions, loaders, project_type)."
            : undefined
        );
      }

      let json: unknown;
      try {
        json = await response.json();
      } catch (err) {
        throw new PrismMcpError(
          "WEB_PARSE_ERROR",
          `Invalid JSON response from ${serviceName}: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      this.setCached(url, json, ttlMs);
      return json;
    }

    throw new PrismMcpError(
      "WEB_NETWORK_ERROR",
      `${serviceName} request failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    );
  }

  async searchModrinth(params: ModrinthSearchParams): Promise<ModrinthSearchResult> {
    const limit = Math.min(Math.max(params.limit ?? 10, 1), 25);
    const offset = Math.max(params.offset ?? 0, 0);
    const projectType = params.projectType ?? "mod";
    const sort = params.sort ?? "relevance";

    const facets: string[][] = [[`project_type:${projectType}`]];
    if (params.mcVersion) {
      facets.push([`versions:${params.mcVersion}`]);
    }
    if (params.loader) {
      facets.push([`categories:${params.loader}`]);
    }

    const url = new URL(`${MODRINTH_API_BASE}/search`);
    if (params.query && params.query.trim().length > 0) {
      url.searchParams.set("query", params.query.trim());
    }
    url.searchParams.set("facets", JSON.stringify(facets));
    url.searchParams.set("index", sort);
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("offset", String(offset));

    const raw = (await this.fetchJson(url.toString(), "Modrinth", this.searchCacheTtlMs)) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.hits)) {
      throw new PrismMcpError("WEB_PARSE_ERROR", "Modrinth search response missing 'hits' array.");
    }

    const hits: ModrinthSearchHit[] = [];
    for (const item of raw.hits) {
      if (!item || typeof item !== "object") continue;
      const h = item as Record<string, unknown>;
      const projectId = typeof h.project_id === "string" ? h.project_id : "";
      const slug = typeof h.slug === "string" ? h.slug : projectId;
      const hitType = typeof h.project_type === "string" ? h.project_type : projectType;
      if (!projectId) continue;

      const urlTypePath = hitType === "shader" ? "shader" : hitType === "resourcepack" ? "resourcepack" : hitType;
      hits.push({
        project_id: projectId,
        slug,
        title: typeof h.title === "string" ? h.title : slug,
        description: typeof h.description === "string" ? truncateText(h.description, 240) : "",
        downloads: typeof h.downloads === "number" ? h.downloads : 0,
        versions: trimVersions(h.versions, params.mcVersion),
        loaders: extractLoaders(h),
        project_type: hitType,
        url: `https://modrinth.com/${urlTypePath}/${slug}`,
      });
    }

    return {
      total_hits: typeof raw.total_hits === "number" ? raw.total_hits : hits.length,
      offset: typeof raw.offset === "number" ? raw.offset : offset,
      limit: typeof raw.limit === "number" ? raw.limit : limit,
      hits,
    };
  }

  private async fetchMetaPackageRaw(uid: string): Promise<{ name: string; versions: Array<Record<string, unknown>> }> {
    const url = `${PRISM_META_BASE}/${encodeURIComponent(uid)}/index.json`;
    const raw = (await this.fetchJson(url, "Prism Meta", this.metaCacheTtlMs)) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.versions)) {
      throw new PrismMcpError("WEB_PARSE_ERROR", `Prism Meta response for '${uid}' missing 'versions' array.`);
    }
    return {
      name: typeof raw.name === "string" ? raw.name : uid,
      versions: raw.versions.filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object")),
    };
  }

  async getMetaVersions(component: "minecraft" | MetaLoaderType, mcVersionFilter?: string): Promise<MetaVersionListResult> {
    const uid = component === "minecraft" ? "net.minecraft" : LOADER_UID_MAP[component].uid;
    const pkg = await this.fetchMetaPackageRaw(uid);

    // Fabric & Quilt loader metadata depend on intermediary mappings rather than direct net.minecraft requires.
    let intermediarySet: Set<string> | null = null;
    if (mcVersionFilter && (component === "fabric" || component === "quilt")) {
      const intermediaryPkg = await this.fetchMetaPackageRaw("net.fabricmc.intermediary");
      intermediarySet = new Set(
        intermediaryPkg.versions
          .map((v) => (typeof v.version === "string" ? v.version : ""))
          .filter(Boolean)
      );
      if (!intermediarySet.has(mcVersionFilter)) {
        return {
          component,
          uid,
          name: pkg.name,
          versions: [],
        };
      }
    }

    const versions: MetaVersionEntry[] = [];
    for (const v of pkg.versions) {
      const version = typeof v.version === "string" ? v.version : "";
      if (!version) continue;

      const reqs = Array.isArray(v.requires) ? (v.requires as Array<Record<string, unknown>>) : [];
      const mcReq = reqs.find((r) => r && r.uid === "net.minecraft" && typeof r.equals === "string");
      const requiresMc = mcReq ? String(mcReq.equals) : intermediarySet ? mcVersionFilter ?? null : null;

      if (mcVersionFilter) {
        if (component === "minecraft") {
          if (version !== mcVersionFilter) continue;
        } else if (component === "forge" || component === "neoforge") {
          if (requiresMc !== mcVersionFilter) continue;
        }
      }

      versions.push({
        version,
        type: typeof v.type === "string" && v.type.length > 0 ? v.type : "release",
        release_time: typeof v.releaseTime === "string" ? v.releaseTime : "",
        recommended: v.recommended === true,
        requires_mc: requiresMc,
      });
    }

    return {
      component,
      uid,
      name: pkg.name,
      versions,
    };
  }

  private normalizeModrinthVersion(raw: unknown): ModrinthVersionRecord {
    if (!raw || typeof raw !== "object") {
      throw new PrismMcpError("WEB_PARSE_ERROR", "Invalid Modrinth version JSON object.");
    }
    const v = raw as Record<string, unknown>;
    const rawFiles = Array.isArray(v.files) ? v.files : [];
    const files: ModrinthVersionFile[] = [];
    for (const rf of rawFiles) {
      if (!rf || typeof rf !== "object") continue;
      const f = rf as Record<string, unknown>;
      const h = (f.hashes && typeof f.hashes === "object" ? f.hashes : {}) as Record<string, unknown>;
      if (typeof f.url !== "string" || typeof f.filename !== "string") continue;
      files.push({
        url: f.url,
        filename: f.filename,
        primary: f.primary === true,
        size: typeof f.size === "number" ? f.size : 0,
        hashes: {
          sha512: typeof h.sha512 === "string" ? h.sha512.toLowerCase() : undefined,
          sha1: typeof h.sha1 === "string" ? h.sha1.toLowerCase() : undefined,
        },
      });
    }

    const rawDeps = Array.isArray(v.dependencies) ? v.dependencies : [];
    const dependencies: ModrinthVersionDependency[] = [];
    for (const rd of rawDeps) {
      if (!rd || typeof rd !== "object") continue;
      const d = rd as Record<string, unknown>;
      dependencies.push({
        version_id: typeof d.version_id === "string" ? d.version_id : null,
        project_id: typeof d.project_id === "string" ? d.project_id : null,
        file_name: typeof d.file_name === "string" ? d.file_name : null,
        dependency_type: typeof d.dependency_type === "string" ? d.dependency_type : "optional",
      });
    }

    return {
      id: String(v.id ?? ""),
      project_id: String(v.project_id ?? ""),
      name: String(v.name ?? ""),
      version_number: String(v.version_number ?? ""),
      version_type: String(v.version_type ?? "release"),
      game_versions: Array.isArray(v.game_versions)
        ? v.game_versions.filter((x): x is string => typeof x === "string")
        : [],
      loaders: Array.isArray(v.loaders) ? v.loaders.filter((x): x is string => typeof x === "string") : [],
      date_published: String(v.date_published ?? ""),
      dependencies,
      files,
    };
  }

  async getModrinthProject(projectIdOrSlug: string): Promise<ModrinthProjectRecord> {
    const clean = encodeURIComponent(projectIdOrSlug.trim());
    const url = `${MODRINTH_API_BASE}/project/${clean}`;
    const raw = (await this.fetchJson(url, "Modrinth", this.searchCacheTtlMs)) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string") {
      throw new PrismMcpError("WEB_PARSE_ERROR", `Invalid Modrinth project response for '${projectIdOrSlug}'.`);
    }
    return {
      id: raw.id,
      slug: typeof raw.slug === "string" ? raw.slug : raw.id,
      title: typeof raw.title === "string" ? raw.title : raw.id,
      project_type: typeof raw.project_type === "string" ? raw.project_type : "mod",
      game_versions: Array.isArray(raw.game_versions)
        ? raw.game_versions.filter((x): x is string => typeof x === "string")
        : [],
      loaders: Array.isArray(raw.loaders) ? raw.loaders.filter((x): x is string => typeof x === "string") : [],
      client_side: typeof raw.client_side === "string" ? raw.client_side : undefined,
      server_side: typeof raw.server_side === "string" ? raw.server_side : undefined,
    };
  }

  async getModrinthProjectVersions(
    projectIdOrSlug: string,
    filters: { mcVersion?: string; loader?: string } = {}
  ): Promise<ModrinthVersionRecord[]> {
    const clean = encodeURIComponent(projectIdOrSlug.trim());
    const url = new URL(`${MODRINTH_API_BASE}/project/${clean}/version`);
    if (filters.mcVersion) {
      url.searchParams.set("game_versions", JSON.stringify([filters.mcVersion]));
    }
    if (filters.loader) {
      url.searchParams.set("loaders", JSON.stringify([filters.loader]));
    }
    const raw = await this.fetchJson(url.toString(), "Modrinth", this.searchCacheTtlMs);
    if (!Array.isArray(raw)) {
      throw new PrismMcpError("WEB_PARSE_ERROR", `Modrinth versions response for '${projectIdOrSlug}' is not an array.`);
    }
    return raw.map((item) => this.normalizeModrinthVersion(item));
  }

  async getModrinthVersion(versionId: string): Promise<ModrinthVersionRecord> {
    const clean = encodeURIComponent(versionId.trim());
    const url = `${MODRINTH_API_BASE}/version/${clean}`;
    const raw = await this.fetchJson(url, "Modrinth", this.searchCacheTtlMs);
    return this.normalizeModrinthVersion(raw);
  }

  pickPrimaryVersionFile(version: ModrinthVersionRecord): ModrinthVersionFile {
    if (version.files.length === 0) {
      throw new PrismMcpError("MODRINTH_NO_FILES", `Modrinth version '${version.id}' has no downloadable files.`);
    }
    return version.files.find((f) => f.primary) ?? version.files[0];
  }

  validateDownloadUrl(urlStr: string, allowedHosts: ReadonlySet<string>): URL {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      throw new PrismMcpError("UNSAFE_DOWNLOAD_URL", `Invalid download URL '${urlStr}'.`);
    }
    if (parsed.protocol !== "https:") {
      throw new PrismMcpError("UNSAFE_DOWNLOAD_URL", `Blocked non-HTTPS download URL '${urlStr}'.`);
    }
    if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
      throw new PrismMcpError(
        "UNSAFE_DOWNLOAD_HOST",
        `Blocked download host '${parsed.hostname}'; allowed hosts: ${Array.from(allowedHosts).join(", ")}.`
      );
    }
    return parsed;
  }

  async downloadFileVerified(
    urlStr: string,
    destTempPath: string,
    options: {
      expectedSha512?: string;
      expectedSha1?: string;
      maxBytes?: number;
      allowedHosts?: ReadonlySet<string>;
      timeoutMs?: number;
    } = {}
  ): Promise<{ bytesWritten: number; sha512: string; sha1: string }> {
    const allowedHosts = options.allowedHosts ?? MODRINTH_CDN_HOSTS;
    const maxBytes = options.maxBytes ?? 100 * 1024 * 1024;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const maxRedirects = 5;
    const redirectStatuses = new Set([301, 302, 303, 307, 308]);
    this.validateDownloadUrl(urlStr, allowedHosts);

    fs.mkdirSync(path.dirname(destTempPath), { recursive: true });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let outStream: fs.WriteStream | null = null;
    try {
      let currentUrl = urlStr;
      let response: Response;
      for (let redirects = 0; ; redirects++) {
        this.validateDownloadUrl(currentUrl, allowedHosts);
        response = await this.fetchFn(currentUrl, {
          method: "GET",
          headers: { "User-Agent": this.userAgent },
          signal: controller.signal,
          redirect: "manual",
        });

        if (response.redirected && response.url) {
          this.validateDownloadUrl(response.url, allowedHosts);
        }

        if (redirectStatuses.has(response.status)) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location) {
            throw new PrismMcpError(
              "DOWNLOAD_HTTP_ERROR",
              `Redirect HTTP ${response.status} missing Location header for '${currentUrl}'.`
            );
          }
          if (redirects >= maxRedirects) {
            throw new PrismMcpError(
              "DOWNLOAD_HTTP_ERROR",
              `Too many redirects (${maxRedirects}) downloading '${urlStr}'.`
            );
          }
          currentUrl = new URL(location, currentUrl).toString();
          this.validateDownloadUrl(currentUrl, allowedHosts);
          continue;
        }
        break;
      }

      if (!response.ok) {
        if (response.status === 429) {
          const retrySec = parseRetryAfterSeconds(response.headers.get("retry-after"), this.nowFn()) ?? 5;
          throw new PrismMcpError("RATE_LIMITED", `Download rate limited; retry after ${retrySec} s.`);
        }
        throw new PrismMcpError("DOWNLOAD_HTTP_ERROR", `Download failed with HTTP ${response.status} for '${currentUrl}'.`);
      }

      const contentLenRaw = response.headers.get("content-length");
      if (contentLenRaw && Number(contentLenRaw) > maxBytes) {
        throw new PrismMcpError(
          "DOWNLOAD_TOO_LARGE",
          `File size ${contentLenRaw} bytes exceeds cap of ${maxBytes} bytes.`
        );
      }

      const sha512Hash = crypto.createHash("sha512");
      const sha1Hash = crypto.createHash("sha1");
      outStream = fs.createWriteStream(destTempPath);

      let streamError: Error | null = null;
      let onStreamError: ((err: Error) => void) | null = null;
      outStream.on("error", (err) => {
        streamError = err;
        const cb = onStreamError;
        onStreamError = null;
        cb?.(err);
      });

      const writeChunk = (chunk: Buffer): Promise<void> =>
        new Promise<void>((res, rej) => {
          if (streamError) {
            rej(streamError);
            return;
          }
          let settled = false;
          const finish = (err?: Error | null) => {
            if (settled) return;
            settled = true;
            outStream?.off("drain", onDrain);
            if (onStreamError === finishErr) onStreamError = null;
            if (err) rej(err);
            else res();
          };
          const finishErr = (err: Error) => finish(err);
          const onDrain = () => finish();
          onStreamError = finishErr;
          const ok = outStream!.write(chunk, (err) => {
            if (err) finish(err);
            else if (ok) finish();
          });
          if (!ok && !settled) {
            outStream!.once("drain", onDrain);
          }
        });

      let bytesWritten = 0;
      const body = response.body;
      if (!body) {
        const buf = Buffer.from(await response.arrayBuffer());
        bytesWritten = buf.length;
        if (bytesWritten > maxBytes) {
          throw new PrismMcpError("DOWNLOAD_TOO_LARGE", `Downloaded ${bytesWritten} bytes exceeds cap of ${maxBytes} bytes.`);
        }
        sha512Hash.update(buf);
        sha1Hash.update(buf);
        await writeChunk(buf);
      } else {
        const reader = body.getReader();
        try {
          while (true) {
            if (streamError) throw streamError;
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            bytesWritten += value.byteLength;
            if (bytesWritten > maxBytes) {
              await reader.cancel().catch(() => {});
              throw new PrismMcpError(
                "DOWNLOAD_TOO_LARGE",
                `Download exceeded cap of ${maxBytes} bytes.`
              );
            }
            const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            sha512Hash.update(chunk);
            sha1Hash.update(chunk);
            await writeChunk(chunk);
          }
        } catch (readOrWriteErr) {
          await reader.cancel().catch(() => {});
          throw readOrWriteErr;
        }
      }

      await new Promise<void>((res, rej) => {
        if (streamError) {
          rej(streamError);
          return;
        }
        let settled = false;
        const finish = (err?: Error | null) => {
          if (settled) return;
          settled = true;
          outStream?.off("finish", onFinish);
          outStream?.off("close", onClose);
          if (onStreamError === finishErr) onStreamError = null;
          if (err) rej(err);
          else res();
        };
        const finishErr = (err: Error) => finish(err);
        const onFinish = () => finish();
        const onClose = () => finish(streamError);
        onStreamError = finishErr;
        outStream!.once("finish", onFinish);
        outStream!.once("close", onClose);
        outStream!.end((err?: Error | null) => {
          if (err) finish(err);
        });
      });
      outStream = null;

      const sha512 = sha512Hash.digest("hex").toLowerCase();
      const sha1 = sha1Hash.digest("hex").toLowerCase();

      if (options.expectedSha512 && sha512 !== options.expectedSha512.toLowerCase()) {
        throw new PrismMcpError(
          "HASH_MISMATCH",
          `SHA-512 mismatch for '${path.basename(destTempPath)}': expected ${options.expectedSha512}, got ${sha512}.`
        );
      }
      if (options.expectedSha1 && sha1 !== options.expectedSha1.toLowerCase()) {
        throw new PrismMcpError(
          "HASH_MISMATCH",
          `SHA-1 mismatch for '${path.basename(destTempPath)}': expected ${options.expectedSha1}, got ${sha1}.`
        );
      }

      return { bytesWritten, sha512, sha1 };
    } catch (err) {
      if (outStream) {
        await new Promise<void>((resolveClose) => {
          if (outStream!.closed) {
            resolveClose();
            return;
          }
          const closeFallback = setTimeout(resolveClose, 200);
          closeFallback.unref?.();
          outStream!.once("close", () => {
            clearTimeout(closeFallback);
            resolveClose();
          });
          try {
            outStream!.destroy();
          } catch {
            clearTimeout(closeFallback);
            resolveClose();
          }
        });
      }
      try {
        if (fs.existsSync(destTempPath)) fs.rmSync(destTempPath, { force: true });
      } catch {
        // ignore cleanup failure
      }

      const tlsCode = extractTlsCauseCode(err);
      if (tlsCode) {
        throw new PrismMcpError(
          "TLS_ERROR",
          `TLS certificate verification failed (${tlsCode}) downloading '${urlStr}'.`
        );
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new PrismMcpError("WEB_TIMEOUT", `Download timed out after ${timeoutMs} ms for '${urlStr}'.`);
      }
      if (err instanceof PrismMcpError) throw err;
      throw new PrismMcpError(
        "DOWNLOAD_ERROR",
        `Download failed for '${urlStr}': ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
