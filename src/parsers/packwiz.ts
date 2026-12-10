import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

export type ModrinthSide = "client" | "server" | "both";

export interface PackwizIndexMeta {
  name?: string;
  filename?: string;
  side?: string;
  loaders?: string[];
  mcVersions?: string[];
  releaseType?: string;
  versionNumber?: string;
  dependencies?: PackwizDependencyEntry[];
  lockUpdate?: boolean;
  downloadMode?: string;
  downloadUrl?: string;
  hashFormat?: string;
  hash?: string;
  provider?: "modrinth" | "curseforge";
  projectId?: string;
  versionId?: string;
}

export interface PackwizDependencyEntry {
  addonId: string;
  type: string;
  version?: string;
}

export interface ModrinthPackwizWriteInput {
  name: string;
  filename: string;
  side: ModrinthSide;
  loaders: string[];
  mcVersions: string[];
  releaseType: "release" | "beta" | "alpha";
  versionNumber: string;
  dependencies?: PackwizDependencyEntry[];
  lockUpdate?: boolean;
  downloadUrl: string;
  hashFormat: "sha512" | "sha1";
  hash: string;
  projectId: string;
  versionId: string;
}

/**
 * Maps Modrinth client/server side flags ("required" | "optional" | "unsupported")
 * using Prism Launcher's ModrinthPackIndex::loadIndexedPack rules.
 */
export function mapModrinthSide(clientSide?: string, serverSide?: string): ModrinthSide {
  const client = clientSide === "required" || clientSide === "optional";
  const server = serverSide === "required" || serverSide === "optional";
  if (server && client) return "both";
  if (server) return "server";
  if (client) return "client";
  return "both";
}

export function derivePackwizSlug(slugOrFilename: string): string {
  const stripped = slugOrFilename
    .trim()
    .replace(/\.pw\.toml$/i, "")
    .replace(/\.disabled$/i, "")
    .replace(/\.(?:jar|zip|litemod)$/i, "");
  const clean = stripped
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean.length > 0 ? clean : "resource";
}

export function normalizePackwizReleaseType(versionType?: string): "release" | "beta" | "alpha" {
  const lower = (versionType ?? "").toLowerCase();
  if (lower === "beta" || lower === "alpha") return lower;
  return "release";
}

export function parseModrinthCdnUrl(urlStr: string): { projectId: string; versionId: string } | null {
  try {
    const parsed = new URL(urlStr);
    if (parsed.hostname.toLowerCase() !== "cdn.modrinth.com") return null;
    const match = parsed.pathname.match(/^\/data\/([^/]+)\/versions\/([^/]+)\//);
    if (!match) return null;
    return {
      projectId: decodeURIComponent(match[1]),
      versionId: decodeURIComponent(match[2]),
    };
  } catch {
    return null;
  }
}

export function serializeModrinthPackwizToml(input: ModrinthPackwizWriteInput): string {
  const table: Record<string, unknown> = {
    name: input.name,
    filename: input.filename,
    side: input.side,
    "x-prismlauncher-loaders": input.loaders,
    "x-prismlauncher-mc-versions": input.mcVersions,
    "x-prismlauncher-release-type": input.releaseType,
    "x-prismlauncher-version-number": input.versionNumber,
    "x-prismlauncher-dependencies": (input.dependencies ?? []).map((dep) => {
      const obj: Record<string, string> = {
        addonId: dep.addonId,
        type: dep.type.toUpperCase(),
      };
      if (dep.version) obj.version = dep.version;
      return obj;
    }),
  };

  if (input.lockUpdate !== undefined) {
    table["x-prismlauncher-lock-update"] = input.lockUpdate;
  }

  table.download = {
    mode: "url",
    url: input.downloadUrl,
    "hash-format": input.hashFormat,
    hash: input.hash,
  };
  table.update = {
    modrinth: {
      "mod-id": input.projectId,
      version: input.versionId,
    },
  };

  return stringifyToml(table);
}

export function parsePackwizToml(tomlText: string): PackwizIndexMeta | null {
  try {
    const raw = parseToml(tomlText) as Record<string, unknown>;
    const meta: PackwizIndexMeta = {};

    if (typeof raw.name === "string") meta.name = raw.name;
    if (typeof raw.filename === "string") meta.filename = raw.filename;
    if (typeof raw.side === "string") meta.side = raw.side;
    if (Array.isArray(raw["x-prismlauncher-loaders"])) {
      meta.loaders = raw["x-prismlauncher-loaders"].filter((x): x is string => typeof x === "string");
    }
    if (Array.isArray(raw["x-prismlauncher-mc-versions"])) {
      meta.mcVersions = raw["x-prismlauncher-mc-versions"].filter((x): x is string => typeof x === "string");
    }
    if (typeof raw["x-prismlauncher-release-type"] === "string") {
      meta.releaseType = raw["x-prismlauncher-release-type"];
    }
    if (typeof raw["x-prismlauncher-version-number"] === "string") {
      meta.versionNumber = raw["x-prismlauncher-version-number"];
    }
    if (typeof raw["x-prismlauncher-lock-update"] === "boolean") {
      meta.lockUpdate = raw["x-prismlauncher-lock-update"];
    }
    if (Array.isArray(raw["x-prismlauncher-dependencies"])) {
      const deps: PackwizDependencyEntry[] = [];
      for (const d of raw["x-prismlauncher-dependencies"]) {
        if (!d || typeof d !== "object") continue;
        const rec = d as Record<string, unknown>;
        if (rec.addonId !== undefined && typeof rec.type === "string") {
          deps.push({
            addonId: String(rec.addonId),
            type: rec.type,
            ...(typeof rec.version === "string" && rec.version ? { version: rec.version } : {}),
          });
        }
      }
      meta.dependencies = deps;
    }

    if (raw.download && typeof raw.download === "object") {
      const dl = raw.download as Record<string, unknown>;
      if (typeof dl.mode === "string") meta.downloadMode = dl.mode;
      if (typeof dl.url === "string") meta.downloadUrl = dl.url;
      if (typeof dl["hash-format"] === "string") meta.hashFormat = dl["hash-format"];
      if (typeof dl.hash === "string") meta.hash = dl.hash;
    }

    const update = raw.update;
    if (update && typeof update === "object") {
      const u = update as Record<string, unknown>;
      if (u.modrinth && typeof u.modrinth === "object") {
        const mr = u.modrinth as Record<string, unknown>;
        meta.provider = "modrinth";
        if (typeof mr["mod-id"] === "string") meta.projectId = mr["mod-id"];
        if (typeof mr.version === "string") meta.versionId = mr.version;
      } else if (u.curseforge && typeof u.curseforge === "object") {
        const cf = u.curseforge as Record<string, unknown>;
        meta.provider = "curseforge";
        if (cf["project-id"] !== undefined) meta.projectId = String(cf["project-id"]);
        if (cf["file-id"] !== undefined) meta.versionId = String(cf["file-id"]);
      }
    }

    return meta;
  } catch {
    return null;
  }
}

export function setPackwizTomlLockUpdate(tomlText: string, locked: boolean): string {
  const raw = parseToml(tomlText) as Record<string, unknown>;
  raw["x-prismlauncher-lock-update"] = locked;
  return stringifyToml(raw);
}
