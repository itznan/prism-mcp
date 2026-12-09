import { PrismMcpError } from "../errors.js";

export interface MmcRequireEntry {
  uid: string;
  equals?: string;
  suggests?: string;
}

export interface MmcComponent {
  uid: string;
  version?: string;
  dependencyOnly?: boolean;
  important?: boolean;
  disabled?: boolean;
  cachedName?: string;
  cachedVersion?: string;
  cachedRequires?: MmcRequireEntry[];
  cachedConflicts?: MmcRequireEntry[];
  cachedVolatile?: boolean;
}

export interface MmcPack {
  formatVersion: 1;
  components: MmcComponent[];
}

export type KnownModLoader = "fabric" | "quilt" | "forge" | "neoforge" | "liteloader" | "none";

export const LOADER_UID_MAP: Record<Exclude<KnownModLoader, "none">, string> = {
  fabric: "net.fabricmc.fabric-loader",
  quilt: "org.quiltmc.quilt-loader",
  forge: "net.minecraftforge",
  neoforge: "net.neoforged",
  liteloader: "com.mumfrey.liteloader",
};

const UID_TO_LOADER: Record<string, Exclude<KnownModLoader, "none">> = {
  "net.fabricmc.fabric-loader": "fabric",
  "org.quiltmc.quilt-loader": "quilt",
  "net.minecraftforge": "forge",
  "net.neoforged": "neoforge",
  "com.mumfrey.liteloader": "liteloader",
};

function parseRequiresArray(raw: unknown): MmcRequireEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MmcRequireEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.uid !== "string" || !obj.uid) continue;
    const req: MmcRequireEntry = { uid: obj.uid };
    if (typeof obj.equals === "string" && obj.equals) req.equals = obj.equals;
    if (typeof obj.suggests === "string" && obj.suggests) req.suggests = obj.suggests;
    out.push(req);
  }
  return out.length > 0 ? out : undefined;
}

export function parseMmcPack(jsonText: string): MmcPack {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (err) {
    throw new PrismMcpError(
      "MMC_PACK_PARSE_ERROR",
      `Failed to parse mmc-pack.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!raw || typeof raw !== "object") {
    throw new PrismMcpError("MMC_PACK_PARSE_ERROR", "mmc-pack.json root must be a JSON object.");
  }

  const obj = raw as Record<string, unknown>;
  if (obj.formatVersion !== 1 || !Array.isArray(obj.components)) {
    throw new PrismMcpError(
      "MMC_PACK_UNSUPPORTED_VERSION",
      `Unsupported mmc-pack.json formatVersion: ${String(obj.formatVersion)}`
    );
  }

  const components: MmcComponent[] = [];
  for (const item of obj.components) {
    if (!item || typeof item !== "object") {
      throw new PrismMcpError("MMC_PACK_PARSE_ERROR", "Component entry in mmc-pack.json must be an object.");
    }
    const c = item as Record<string, unknown>;
    if (typeof c.uid !== "string" || !c.uid) {
      throw new PrismMcpError("MMC_PACK_PARSE_ERROR", "Component entry missing string 'uid'.");
    }

    const comp: MmcComponent = { uid: c.uid };
    if (typeof c.version === "string") comp.version = c.version;
    if (c.dependencyOnly === true) comp.dependencyOnly = true;
    if (c.important === true) comp.important = true;
    if (c.disabled === true) comp.disabled = true;
    if (typeof c.cachedName === "string") comp.cachedName = c.cachedName;
    if (typeof c.cachedVersion === "string") comp.cachedVersion = c.cachedVersion;
    const reqs = parseRequiresArray(c.cachedRequires);
    if (reqs) comp.cachedRequires = reqs;
    const conflicts = parseRequiresArray(c.cachedConflicts);
    if (conflicts) comp.cachedConflicts = conflicts;
    // PackProfile.cpp:134 writes cachedVolatile while line 154 reads volatile
    if (c.cachedVolatile === true || c.volatile === true) comp.cachedVolatile = true;

    components.push(comp);
  }

  return { formatVersion: 1, components };
}

export function serializeMmcPack(pack: MmcPack): string {
  return JSON.stringify(pack, null, 4) + "\n";
}

export interface InstanceVersionsSummary {
  mcVersion: string | null;
  loader: KnownModLoader;
  loaderVersion: string | null;
}

export function extractInstanceVersions(pack: MmcPack): InstanceVersionsSummary {
  let mcVersion: string | null = null;
  let loader: KnownModLoader = "none";
  let loaderVersion: string | null = null;

  for (const comp of pack.components) {
    if (comp.disabled) continue;
    const ver = comp.version || comp.cachedVersion || null;
    if (comp.uid === "net.minecraft") {
      mcVersion = ver;
    } else if (comp.uid in UID_TO_LOADER) {
      loader = UID_TO_LOADER[comp.uid];
      loaderVersion = ver;
    }
  }

  return { mcVersion, loader, loaderVersion };
}
