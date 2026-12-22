import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { parse as parseToml } from "smol-toml";
import { PrismConfig } from "../config.js";
import { PrismMcpError } from "../errors.js";
import { getIniMap, getIniValue, parseIni, removeIniKeys, serializeIni, setIniValue } from "../parsers/ini.js";
import {
  extractInstanceVersions,
  KnownModLoader,
  MmcComponent,
  parseMmcPack,
  serializeMmcPack,
} from "../parsers/mmcPack.js";
import { buildZipBuffer, inspectZipArchive, readEmbeddedModMetadata, readPackMcmeta } from "../parsers/modArchive.js";
import { parseLevelDat, WorldGameType } from "../parsers/nbt.js";
import {
  derivePackwizSlug,
  ModrinthPackwizWriteInput,
  PackwizIndexMeta,
  parsePackwizToml,
  serializeModrinthPackwizToml,
  setPackwizTomlLockUpdate,
} from "../parsers/packwiz.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { redactConfigEntries, redactLogText } from "../safety/secretGuard.js";

export interface TrashedInstanceEntry {
  trash_id: string;
  trash_path: string;
  original_id: string;
  name: string;
  uuid: string | null;
  mc_version: string | null;
  loader: KnownModLoader;
  loader_version: string | null;
  deleted_at: string;
  deleted_ms: number;
}

export interface InstanceDirEntry {
  dir: string;
  rootType: "primary" | "extra_dir";
}

export interface InstanceSummary {
  id: string;
  uuid: string | null;
  name: string;
  mc_version: string | null;
  loader: KnownModLoader;
  loader_version: string | null;
  group: string | null;
  managed_pack: boolean;
  last_launch_ms: number | null;
  total_played_sec: number;
  root_type: "primary" | "extra_dir";
  readonly: boolean;
}

export type ModFolderKind = "mods" | "coremods" | "nilmods" | "resourcepacks" | "shaderpacks" | "datapacks" | "texturepacks";
export type DownloadableFolderKind = "mods" | "resourcepacks" | "shaderpacks" | "datapacks";

const MAX_CONFIG_READ_BYTES = 1024 * 1024;
const ALLOWED_MOD_CONFIG_EXTENSIONS = new Set([
  ".toml",
  ".json",
  ".json5",
  ".cfg",
  ".properties",
  ".yaml",
  ".yml",
]);

export interface ModConfigFileEntry {
  relative_path: string;
  extension: string;
  size_bytes: number;
  modified_ms: number;
}

export interface InstanceGroupEntry {
  name: string;
  hidden: boolean;
  icon: string;
  instances: string[];
  instance_count: number;
}

export interface DiscoveredInstance {
  summary: InstanceSummary;
  instanceRoot: string;
  gameRoot: string;
  configMap: Record<string, string>;
  components: MmcComponent[];
  managedPackInfo?: {
    type: string;
    id: string;
    name: string;
    version_id: string;
    version_name: string;
  };
}

export interface InstanceDetail extends InstanceSummary {
  instance_root: string;
  game_root: string;
  config: Record<string, string>;
  components: Array<{
    uid: string;
    version: string | null;
    disabled: boolean;
    cached_name: string | null;
  }>;
  counts: {
    mods: number;
    enabled_mods: number;
    resourcepacks: number;
    shaderpacks: number;
    worlds: number;
  };
  managed_pack_info?: {
    type: string;
    id: string;
    name: string;
    version_id: string;
    version_name: string;
  };
}

export interface ModEntry {
  filename: string;
  base_name: string;
  enabled: boolean;
  type: "zip" | "litemod" | "singlefile";
  size_bytes: number;
  mod_id?: string;
  name?: string;
  version?: string;
  loader?: string;
  platform?: "modrinth" | "curseforge";
  project_id?: string;
  version_id?: string;
  lock_update?: boolean;
}

export interface ResourcePackEntry {
  filename: string;
  name: string;
  enabled: boolean;
  is_dir: boolean;
  size_bytes: number;
  pack_format?: number;
  description?: string;
  platform?: "modrinth" | "curseforge";
  project_id?: string;
  version_id?: string;
  lock_update?: boolean;
}

export interface ShaderPackEntry {
  filename: string;
  name: string;
  enabled: boolean;
  is_dir: boolean;
  size_bytes: number;
  platform?: "modrinth" | "curseforge";
  project_id?: string;
  version_id?: string;
  lock_update?: boolean;
}

export interface JavaInstallRecord {
  path: string;
  source: "global_default" | "pinned_java" | "instance_override" | "managed_runtime";
  instance_id?: string;
  java_major?: string;
  version?: string;
  implementor?: string;
  arch?: string;
  exists?: boolean;
}

export interface JavaInstallsSummary {
  configured_java_path: string | null;
  pinned_javas: Record<string, string>;
  installs: JavaInstallRecord[];
}

export interface PackwizEntryRecord {
  metadataPath: string;
  metadataFilename: string;
  slug: string;
  meta: PackwizIndexMeta;
  installedFilename: string | null;
  enabled: boolean;
}

export interface WorldEntry {
  folder_name: string;
  level_name: string;
  game_type: WorldGameType;
  seed: string | null;
  last_played_ms: number | null;
  has_icon: boolean;
}

export type LogCategory = "latest" | "crash_report" | "launcher";

export interface LogFileEntry {
  relative_path: string;
  category: LogCategory;
  size_bytes: number;
  modified_ms: number;
  compressed: boolean;
}

export interface TailLogResult {
  instance_id: string;
  log_type: LogCategory;
  file: string;
  lines_requested: number;
  lines_returned: number;
  bytes_returned: number;
  total_file_bytes: number;
  truncated: boolean;
  redactions_applied: number;
  content: string;
}

const MAX_TAIL_READ_WINDOW = 1024 * 1024; // 1 MiB read window for plain-text logs
const MAX_GZ_FILE_BYTES = 16 * 1024 * 1024;
const MAX_GZ_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

function isAllowedLogFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".log") || lower.endsWith(".log.gz") || lower.endsWith(".txt") || lower.endsWith(".txt.gz");
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  // Skip UTF-8 continuation bytes so we don't split a multibyte codepoint
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

function parseJsonStringList(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

function resolveRelativeToDataDir(dataDir: string, candidate: string): string {
  return path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(dataDir, candidate);
}

function classifyModFile(filename: string): {
  enabled: boolean;
  baseName: string;
  type: "zip" | "litemod" | "singlefile";
} {
  let enabled = true;
  let name = filename;
  if (name.endsWith(".disabled")) {
    enabled = false;
    name = name.slice(0, -9);
  }

  let type: "zip" | "litemod" | "singlefile" = "singlefile";
  let baseName = name;
  if (name.endsWith(".jar") || name.endsWith(".zip")) {
    type = "zip";
    baseName = name.slice(0, -4);
  } else if (name.endsWith(".nilmod")) {
    type = "zip";
    baseName = name.slice(0, -7);
  } else if (name.endsWith(".litemod")) {
    type = "litemod";
    baseName = name.slice(0, -8);
  }

  return { enabled, baseName, type };
}

export class FileAdapter {
  constructor(private readonly config: PrismConfig) {}

  getDataDir(): string {
    return this.config.dataDir;
  }

  readGlobalConfig(): Record<string, string> {
    const cfgPath = path.join(this.config.dataDir, "prismlauncher.cfg");
    if (!fs.existsSync(cfgPath)) {
      return {};
    }
    const text = fs.readFileSync(cfgPath, "utf8");
    const doc = parseIni(text);
    return redactConfigEntries(getIniMap(doc, "General"));
  }

  private getRawGlobalConfigDoc() {
    const cfgPath = path.join(this.config.dataDir, "prismlauncher.cfg");
    if (!fs.existsSync(cfgPath)) {
      return parseIni("");
    }
    return parseIni(fs.readFileSync(cfgPath, "utf8"));
  }

  getInstanceDirs(): InstanceDirEntry[] {
    const doc = this.getRawGlobalConfigDoc();
    const rawPrimary = getIniValue(doc, "InstanceDir") ?? "instances";
    const primaryDir = resolveRelativeToDataDir(this.config.dataDir, rawPrimary);

    const out: InstanceDirEntry[] = [{ dir: primaryDir, rootType: "primary" }];
    const seen = new Set<string>([path.normalize(primaryDir)]);

    const additionalRaw = getIniValue(doc, "AdditionalInstanceDirs");
    for (const extra of parseJsonStringList(additionalRaw)) {
      const resolved = resolveRelativeToDataDir(this.config.dataDir, extra);
      const norm = path.normalize(resolved);
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push({ dir: resolved, rootType: "extra_dir" });
      }
    }

    return out;
  }

  private getAllowedReadRoots(): string[] {
    return [this.config.dataDir, ...this.getInstanceDirs().map((d) => d.dir)];
  }

  private getAllowedWriteRoots(): string[] {
    const dirs = this.getInstanceDirs();
    if (this.config.allowExtraDirs) {
      return [this.config.dataDir, ...dirs.map((d) => d.dir)];
    }
    const primary = dirs.find((d) => d.rootType === "primary")?.dir;
    return primary ? [this.config.dataDir, primary] : [this.config.dataDir];
  }

  assertReadPath(targetPath: string): string {
    return assertWithinRoots(targetPath, this.getAllowedReadRoots());
  }

  assertWritePath(targetPath: string): string {
    return assertWithinRoots(targetPath, this.getAllowedWriteRoots());
  }

  /**
   * Resolves gameRoot matching MinecraftInstance.cpp:372-381:
   * uses `.minecraft` only if `.minecraft` exists and `minecraft` does not.
   */
  resolveGameRoot(instanceRoot: string): string {
    const mcDir = path.join(instanceRoot, "minecraft");
    const dotMcDir = path.join(instanceRoot, ".minecraft");
    if (fs.existsSync(dotMcDir) && !fs.existsSync(mcDir)) {
      return dotMcDir;
    }
    return mcDir;
  }

  private loadInstanceGroups(primaryDir: string): Map<string, string> {
    const map = new Map<string, string>();
    const mainGroups = path.join(this.config.dataDir, "instgroups.json");
    const legacyGroups = path.join(primaryDir, "instgroups.json");
    const filePath = fs.existsSync(mainGroups) ? mainGroups : fs.existsSync(legacyGroups) ? legacyGroups : null;
    if (!filePath) return map;

    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
      if (Number(parsed.formatVersion) !== 1 || !parsed.groups || typeof parsed.groups !== "object") {
        return map;
      }
      const groups = parsed.groups as Record<string, unknown>;
      for (const [groupName, val] of Object.entries(groups)) {
        if (!groupName || !val || typeof val !== "object") continue;
        const gObj = val as Record<string, unknown>;
        if (!Array.isArray(gObj.instances)) continue;
        for (const id of gObj.instances) {
          if (typeof id === "string" && id) {
            map.set(id, groupName);
          }
        }
      }
    } catch {
      // Ignore corrupt instgroups.json during read discovery
    }
    return map;
  }

  private readInstanceMetadataDir(dirPath: string): {
    configMap: Record<string, string>;
    components: MmcComponent[];
    versions: { mcVersion: string | null; loader: KnownModLoader; loaderVersion: string | null };
  } | null {
    const cfgPath = path.join(dirPath, "instance.cfg");
    if (!fs.existsSync(cfgPath) || !fs.statSync(cfgPath).isFile()) return null;

    let configMap: Record<string, string>;
    try {
      configMap = getIniMap(parseIni(fs.readFileSync(cfgPath, "utf8")), "General");
    } catch {
      return null;
    }

    const instType = configMap.InstanceType ?? "";
    if (instType !== "" && instType !== "OneSix") {
      return null;
    }

    let components: MmcComponent[] = [];
    let versions = {
      mcVersion: null as string | null,
      loader: "none" as KnownModLoader,
      loaderVersion: null as string | null,
    };
    const packPath = path.join(dirPath, "mmc-pack.json");
    if (fs.existsSync(packPath)) {
      try {
        const pack = parseMmcPack(fs.readFileSync(packPath, "utf8"));
        components = pack.components;
        versions = extractInstanceVersions(pack);
      } catch {
        // Keep instance discoverable even if mmc-pack.json is missing/malformed
      }
    }

    return { configMap, components, versions };
  }

  discoverInstances(): DiscoveredInstance[] {
    const instDirs = this.getInstanceDirs();
    const primaryDir = instDirs[0].dir;
    const groupMap = this.loadInstanceGroups(primaryDir);

    const canonicalRoots = instDirs
      .filter((d) => fs.existsSync(d.dir))
      .map((d) => fs.realpathSync(d.dir));

    const discovered: DiscoveredInstance[] = [];
    const seenIds = new Set<string>();

    for (const rootEntry of instDirs) {
      if (!fs.existsSync(rootEntry.dir)) continue;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(rootEntry.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const candidateRoot = path.join(rootEntry.dir, entry.name);
        let isDir = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            const realTarget = fs.realpathSync(candidateRoot);
            // InstanceList.cpp:527-537: ignore symlinks pointing into any configured instance root
            if (canonicalRoots.some((r) => realTarget === r || realTarget.startsWith(r + path.sep))) {
              continue;
            }
            isDir = fs.statSync(realTarget).isDirectory();
          } catch {
            continue;
          }
        }
        if (!isDir) continue;

        const id = entry.name;
        if (seenIds.has(id)) continue;

        const parsed = this.readInstanceMetadataDir(candidateRoot);
        if (!parsed) continue;
        const { configMap, components, versions } = parsed;

        seenIds.add(id);
        const managedPack = configMap.ManagedPack === "true";
        const lastLaunchRaw = Number(configMap.lastLaunchTime);
        const totalPlayedRaw = Number(configMap.totalTimePlayed);

        const summary: InstanceSummary = {
          id,
          uuid: configMap.uuid || null,
          name: configMap.name || id,
          mc_version: versions.mcVersion,
          loader: versions.loader,
          loader_version: versions.loaderVersion,
          group: groupMap.get(id) ?? null,
          managed_pack: managedPack,
          last_launch_ms: Number.isFinite(lastLaunchRaw) && lastLaunchRaw > 0 ? lastLaunchRaw : null,
          total_played_sec: Number.isFinite(totalPlayedRaw) && totalPlayedRaw >= 0 ? totalPlayedRaw : 0,
          root_type: rootEntry.rootType,
          readonly: rootEntry.rootType === "extra_dir" && !this.config.allowExtraDirs,
        };

        const item: DiscoveredInstance = {
          summary,
          instanceRoot: candidateRoot,
          gameRoot: this.resolveGameRoot(candidateRoot),
          configMap,
          components,
        };

        if (managedPack) {
          item.managedPackInfo = {
            type: configMap.ManagedPackType ?? "",
            id: configMap.ManagedPackID ?? "",
            name: configMap.ManagedPackName ?? "",
            version_id: configMap.ManagedPackVersionID ?? "",
            version_name: configMap.ManagedPackVersionName ?? "",
          };
        }

        discovered.push(item);
      }
    }

    discovered.sort((a, b) => a.summary.name.localeCompare(b.summary.name));
    return discovered;
  }

  resolveInstance(instanceId: string): DiscoveredInstance {
    const all = this.discoverInstances();
    const match = all.find((i) => i.summary.id === instanceId || (i.summary.uuid !== null && i.summary.uuid === instanceId));
    if (!match) {
      throw new PrismMcpError(
        "INSTANCE_NOT_FOUND",
        `Instance '${instanceId}' not found.`,
        "Call list_instances to see valid instance IDs."
      );
    }
    this.assertReadPath(match.instanceRoot);
    return match;
  }

  private isCountableEntry(entry: fs.Dirent, kind: "mods" | "packs"): boolean {
    if (entry.name.startsWith(".") || entry.name.endsWith(".pw.toml")) return false;
    if (kind === "mods") return entry.isFile();
    if (entry.isDirectory()) return true;
    if (!entry.isFile()) return false;
    // Ignore shader/resource config sidecars such as Iris/OptiFine *.zip.txt
    const lower = entry.name.toLowerCase();
    const base = lower.endsWith(".disabled") ? lower.slice(0, -9) : lower;
    return base.endsWith(".zip") || base.endsWith(".jar");
  }

  private countEntries(dir: string, kind: "mods" | "packs"): { total: number; enabled: number } {
    if (!fs.existsSync(dir)) return { total: 0, enabled: 0 };
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      let total = 0;
      let enabled = 0;
      for (const e of entries) {
        if (!this.isCountableEntry(e, kind)) continue;
        total++;
        if (!e.name.endsWith(".disabled")) enabled++;
      }
      return { total, enabled };
    } catch {
      return { total: 0, enabled: 0 };
    }
  }

  private countWorlds(savesDir: string): number {
    if (!fs.existsSync(savesDir)) return 0;
    try {
      let count = 0;
      for (const e of fs.readdirSync(savesDir, { withFileTypes: true })) {
        if (e.isDirectory() && fs.existsSync(path.join(savesDir, e.name, "level.dat"))) {
          count++;
        }
      }
      return count;
    } catch {
      return 0;
    }
  }

  getInstanceDetail(instanceId: string): InstanceDetail {
    const inst = this.resolveInstance(instanceId);
    const modCounts = this.countEntries(path.join(inst.gameRoot, "mods"), "mods");
    const rpCounts = this.countEntries(path.join(inst.gameRoot, "resourcepacks"), "packs");
    const spCounts = this.countEntries(path.join(inst.gameRoot, "shaderpacks"), "packs");
    const worldCount = this.countWorlds(path.join(inst.gameRoot, "saves"));

    return {
      ...inst.summary,
      instance_root: inst.instanceRoot,
      game_root: inst.gameRoot,
      config: redactConfigEntries(inst.configMap),
      components: inst.components.map((c) => ({
        uid: c.uid,
        version: c.version ?? c.cachedVersion ?? null,
        disabled: c.disabled === true,
        cached_name: c.cachedName ?? null,
      })),
      counts: {
        mods: modCounts.total,
        enabled_mods: modCounts.enabled,
        resourcepacks: rpCounts.total,
        shaderpacks: spCounts.total,
        worlds: worldCount,
      },
      managed_pack_info: inst.managedPackInfo,
    };
  }

  private loadPackwizIndexMap(indexDir: string): Map<string, PackwizIndexMeta> {
    const byFilename = new Map<string, PackwizIndexMeta>();
    if (!fs.existsSync(indexDir)) return byFilename;

    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(indexDir, { withFileTypes: true });
    } catch {
      return byFilename;
    }

    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".pw.toml")) continue;
      try {
        const meta = parsePackwizToml(fs.readFileSync(path.join(indexDir, f.name), "utf8"));
        if (meta?.filename) {
          byFilename.set(meta.filename, meta);
        }
      } catch {
        // Ignore invalid metadata
      }
    }
    return byFilename;
  }

  async listMods(
    instanceId: string,
    folder: "mods" | "coremods" | "nilmods" = "mods",
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ModEntry[]> {
    const inst = this.resolveInstance(instanceId);
    const modsDir = path.join(inst.gameRoot, folder);
    this.assertReadPath(modsDir);

    if (!fs.existsSync(modsDir)) {
      return [];
    }

    const indexByFile = this.loadPackwizIndexMap(path.join(modsDir, ".index"));
    const entries = fs.readdirSync(modsDir, { withFileTypes: true });
    const searchLower = options.search?.trim().toLowerCase();

    const fileEntries = entries.filter((entry) => entry.isFile());
    const mods: ModEntry[] = [];
    const BATCH_SIZE = 8;

    for (let i = 0; i < fileEntries.length; i += BATCH_SIZE) {
      const batch = fileEntries.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (entry): Promise<ModEntry | null> => {
          const { enabled, baseName, type } = classifyModFile(entry.name);
          if (options.enabledOnly && !enabled) return null;

          const fullPath = path.join(modsDir, entry.name);
          const stat = fs.statSync(fullPath);

          const enabledFilename = enabled ? entry.name : entry.name.slice(0, -9);
          const pw = indexByFile.get(enabledFilename) ?? indexByFile.get(entry.name);

          const embedded =
            type === "zip" || type === "litemod" ? await readEmbeddedModMetadata(fullPath) : null;

          const displayName = pw?.name ?? embedded?.name ?? baseName;
          if (searchLower) {
            const hay = `${entry.name} ${displayName} ${embedded?.modId ?? ""}`.toLowerCase();
            if (!hay.includes(searchLower)) return null;
          }

          const modItem: ModEntry = {
            filename: entry.name,
            base_name: baseName,
            enabled,
            type,
            size_bytes: stat.size,
          };
          if (embedded?.modId) modItem.mod_id = embedded.modId;
          if (displayName) modItem.name = displayName;
          if (pw?.versionNumber ?? embedded?.version) modItem.version = pw?.versionNumber ?? embedded?.version;
          if (pw?.loaders?.[0] ?? embedded?.loader) modItem.loader = pw?.loaders?.[0] ?? embedded?.loader;
          if (pw?.provider) modItem.platform = pw.provider;
          if (pw?.projectId) modItem.project_id = pw.projectId;
          if (pw?.versionId) modItem.version_id = pw.versionId;
          if (pw) modItem.lock_update = pw.lockUpdate === true;
          return modItem;
        })
      );
      for (const item of batchResults) {
        if (item) mods.push(item);
      }
    }

    mods.sort((a, b) => (a.name ?? a.base_name).localeCompare(b.name ?? b.base_name));
    return mods;
  }

  listWorlds(instanceId: string): WorldEntry[] {
    const inst = this.resolveInstance(instanceId);
    const savesDir = path.join(inst.gameRoot, "saves");
    this.assertReadPath(savesDir);

    if (!fs.existsSync(savesDir)) {
      return [];
    }

    const worlds: WorldEntry[] = [];
    for (const entry of fs.readdirSync(savesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const worldDir = path.join(savesDir, entry.name);
      const levelDatPath = path.join(worldDir, "level.dat");
      if (!fs.existsSync(levelDatPath)) continue;

      const levelStat = fs.statSync(levelDatPath);
      const wgPath = path.join(worldDir, "data", "minecraft", "world_gen_settings.dat");
      const wgBuf = fs.existsSync(wgPath) ? fs.readFileSync(wgPath) : undefined;

      try {
        const parsed = parseLevelDat(fs.readFileSync(levelDatPath), wgBuf);
        worlds.push({
          folder_name: entry.name,
          level_name: parsed.levelName ?? entry.name,
          game_type: parsed.gameType,
          seed: parsed.seed,
          last_played_ms: parsed.lastPlayedMs ?? Math.floor(levelStat.mtimeMs),
          has_icon: fs.existsSync(path.join(worldDir, "icon.png")),
        });
      } catch {
        // Fallback if level.dat exists but fails to parse
        worlds.push({
          folder_name: entry.name,
          level_name: entry.name,
          game_type: "Undefined",
          seed: null,
          last_played_ms: Math.floor(levelStat.mtimeMs),
          has_icon: fs.existsSync(path.join(worldDir, "icon.png")),
        });
      }
    }

    worlds.sort((a, b) => (b.last_played_ms ?? 0) - (a.last_played_ms ?? 0));
    return worlds;
  }

  private collectLogEntries(
    dirPath: string,
    prefix: string,
    category: LogCategory
  ): LogFileEntry[] {
    if (!fs.existsSync(dirPath)) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return [];
    }

    const out: LogFileEntry[] = [];
    for (const e of entries) {
      if (!e.isFile() || !isAllowedLogFilename(e.name)) continue;
      try {
        const st = fs.statSync(path.join(dirPath, e.name));
        out.push({
          relative_path: prefix ? `${prefix}/${e.name}` : e.name,
          category,
          size_bytes: st.size,
          modified_ms: Math.floor(st.mtimeMs),
          compressed: e.name.toLowerCase().endsWith(".gz"),
        });
      } catch {
        // Ignore unreadable stat
      }
    }
    return out;
  }

  listInstanceLogs(instanceId: string): LogFileEntry[] {
    const inst = this.resolveInstance(instanceId);
    const logsDir = path.join(inst.gameRoot, "logs");
    const crashDir = path.join(inst.gameRoot, "crash-reports");
    const appLogsDir = path.join(this.config.dataDir, "logs");
    this.assertReadPath(inst.gameRoot);

    const instanceLogs = this.collectLogEntries(logsDir, "logs", "latest");
    const crashReports = this.collectLogEntries(crashDir, "crash-reports", "crash_report");
    const launcherLogs = this.collectLogEntries(appLogsDir, "launcher", "launcher");

    // Also include hs_err_pid*.log files placed directly inside gameRoot
    const rootCrashLogs: LogFileEntry[] = [];
    if (fs.existsSync(inst.gameRoot)) {
      try {
        for (const e of fs.readdirSync(inst.gameRoot, { withFileTypes: true })) {
          if (e.isFile() && /^hs_err_pid.*\.(?:log|txt)$/i.test(e.name)) {
            const st = fs.statSync(path.join(inst.gameRoot, e.name));
            rootCrashLogs.push({
              relative_path: e.name,
              category: "crash_report",
              size_bytes: st.size,
              modified_ms: Math.floor(st.mtimeMs),
              compressed: false,
            });
          }
        }
      } catch {
        // Ignore
      }
    }

    const all = [...instanceLogs, ...crashReports, ...rootCrashLogs, ...launcherLogs];
    all.sort((a, b) => {
      if (a.relative_path === "logs/latest.log") return -1;
      if (b.relative_path === "logs/latest.log") return 1;
      return b.modified_ms - a.modified_ms;
    });
    return all;
  }

  private resolveLogFilePath(
    inst: DiscoveredInstance,
    logType: LogCategory,
    requestedFile?: string
  ): { fullPath: string; displayPath: string } {
    const logsDir = path.join(inst.gameRoot, "logs");
    const crashDir = path.join(inst.gameRoot, "crash-reports");
    const appLogsDir = path.join(this.config.dataDir, "logs");

    if (requestedFile !== undefined && requestedFile.trim().length > 0) {
      const cleanReq = requestedFile.trim();
      if (path.isAbsolute(cleanReq) || /^[a-zA-Z]:/.test(cleanReq)) {
        throw new PrismMcpError("PATH_TRAVERSAL", `Log file path '${requestedFile}' must be relative.`);
      }

      if (cleanReq.includes("\0") || cleanReq.split(/[\\/]/).includes("..")) {
        throw new PrismMcpError("PATH_TRAVERSAL", `Log file path '${requestedFile}' must not contain '..' or null bytes.`);
      }

      if (logType === "launcher") {
        const stripped = cleanReq.replace(/^(?:launcher|logs)[\\/]+/i, "");
        const safeName = this.assertSafeSingleSegment(stripped, "launcher log filename");
        const candidate = assertWithinRoots(path.resolve(appLogsDir, safeName), [appLogsDir]);
        this.assertReadPath(candidate);
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
          throw new PrismMcpError(
            "LOG_NOT_FOUND",
            `Launcher log '${cleanReq}' not found.`,
            "Call get_instance_logs with log_type='list' to see available log files."
          );
        }
        return { fullPath: candidate, displayPath: `launcher/${path.basename(candidate)}` };
      }

      if (logType === "crash_report") {
        const hasCrashPrefix = /^crash-reports[\\/]+/i.test(cleanReq);
        const stripped = hasCrashPrefix ? cleanReq.replace(/^crash-reports[\\/]+/i, "") : cleanReq;
        const isHsErr = !hasCrashPrefix && /^hs_err_pid[^\\/]*\.(?:log|txt)$/i.test(stripped);
        if (!hasCrashPrefix && !isHsErr && /^hs_err_pid/i.test(stripped)) {
          throw new PrismMcpError(
            "PATH_TRAVERSAL",
            `hs_err log '${requestedFile}' must be a plain filename without directory traversal.`
          );
        }
        const safeName = this.assertSafeSingleSegment(stripped, "crash report filename");
        const candidate = isHsErr
          ? assertWithinRoots(path.resolve(inst.gameRoot, safeName), [inst.gameRoot])
          : assertWithinRoots(path.resolve(crashDir, safeName), [crashDir]);
        this.assertReadPath(candidate);
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
          throw new PrismMcpError(
            "LOG_NOT_FOUND",
            `Crash report '${cleanReq}' not found for instance '${inst.summary.id}'.`,
            "Call get_instance_logs with log_type='list' to see available crash reports."
          );
        }
        return {
          fullPath: candidate,
          displayPath: isHsErr ? path.basename(candidate) : `crash-reports/${path.basename(candidate)}`,
        };
      }

      // logType === "latest": allow logs/*, crash-reports/*, or plain hs_err_pid*.log
      const normalized = cleanReq.replace(/\\/g, "/");
      let candidate: string;
      let displayPath: string;
      if (normalized.startsWith("crash-reports/")) {
        const safeName = this.assertSafeSingleSegment(normalized.slice("crash-reports/".length), "crash report filename");
        candidate = assertWithinRoots(path.resolve(crashDir, safeName), [crashDir]);
        displayPath = `crash-reports/${safeName}`;
      } else if (normalized.startsWith("logs/")) {
        const safeName = this.assertSafeSingleSegment(normalized.slice("logs/".length), "log filename");
        candidate = assertWithinRoots(path.resolve(logsDir, safeName), [logsDir]);
        displayPath = `logs/${safeName}`;
      } else if (/^hs_err_pid/i.test(normalized)) {
        if (!/^hs_err_pid[^\\/]*\.(?:log|txt)$/i.test(cleanReq)) {
          throw new PrismMcpError(
            "PATH_TRAVERSAL",
            `hs_err log '${requestedFile}' must be a plain filename without directory traversal.`
          );
        }
        const safeName = this.assertSafeSingleSegment(cleanReq, "hs_err log filename");
        candidate = assertWithinRoots(path.resolve(inst.gameRoot, safeName), [inst.gameRoot]);
        displayPath = safeName;
      } else {
        const safeName = this.assertSafeSingleSegment(cleanReq, "log filename");
        candidate = assertWithinRoots(path.resolve(logsDir, safeName), [logsDir]);
        displayPath = `logs/${safeName}`;
      }
      this.assertReadPath(candidate);
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
        throw new PrismMcpError(
          "LOG_NOT_FOUND",
          `Log file '${cleanReq}' not found for instance '${inst.summary.id}'.`,
          "Call get_instance_logs with log_type='list' to see available log files."
        );
      }
      return { fullPath: candidate, displayPath };
    }

    // No explicit file passed -> pick primary file for requested log_type
    if (logType === "latest") {
      const target = assertWithinRoots(path.join(logsDir, "latest.log"), [logsDir]);
      this.assertReadPath(target);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        throw new PrismMcpError(
          "LOG_NOT_FOUND",
          `No logs/latest.log found for instance '${inst.summary.id}'.`,
          "Call get_instance_logs with log_type='list' to check rotated .log.gz files or launcher logs."
        );
      }
      return { fullPath: target, displayPath: "logs/latest.log" };
    }

    if (logType === "crash_report") {
      const reports = [
        ...this.collectLogEntries(crashDir, "crash-reports", "crash_report"),
        ...this.listInstanceLogs(inst.summary.id).filter(
          (e) => e.category === "crash_report" && !e.relative_path.startsWith("crash-reports/")
        ),
      ].sort((a, b) => b.modified_ms - a.modified_ms);

      if (reports.length === 0) {
        throw new PrismMcpError(
          "LOG_NOT_FOUND",
          `No crash reports found for instance '${inst.summary.id}'.`,
          "Call get_instance_logs with log_type='latest' or log_type='launcher' to inspect logs."
        );
      }
      const chosen = reports[0];
      const target = chosen.relative_path.startsWith("crash-reports/")
        ? assertWithinRoots(path.join(inst.gameRoot, chosen.relative_path), [crashDir])
        : assertWithinRoots(path.join(inst.gameRoot, chosen.relative_path), [inst.gameRoot]);
      this.assertReadPath(target);
      return { fullPath: target, displayPath: chosen.relative_path };
    }

    // logType === "launcher": match PrismLauncher-0.log or prismlauncher-0.log case-insensitively
    const launcherLogs = this.collectLogEntries(appLogsDir, "launcher", "launcher");
    if (launcherLogs.length === 0) {
      throw new PrismMcpError(
        "LOG_NOT_FOUND",
        `No launcher logs found in '${appLogsDir}'.`,
        "Launch Prism Launcher at least once or call get_instance_logs with log_type='latest'."
      );
    }
    const zeroLog =
      launcherLogs.find((l) => /^launcher\/(?:prism)?launcher-0\.log$/i.test(l.relative_path)) ??
      launcherLogs.sort((a, b) => b.modified_ms - a.modified_ms)[0];
    const target = assertWithinRoots(path.join(this.config.dataDir, "logs", path.basename(zeroLog.relative_path)), [
      appLogsDir,
    ]);
    this.assertReadPath(target);
    return { fullPath: target, displayPath: zeroLog.relative_path };
  }

  tailInstanceLog(
    instanceId: string,
    options: {
      logType?: LogCategory;
      file?: string;
      lines?: number;
      maxBytes?: number;
    } = {}
  ): TailLogResult {
    const inst = this.resolveInstance(instanceId);
    const logType: LogCategory = options.logType ?? "latest";
    const linesRequested = Math.min(Math.max(options.lines ?? 200, 1), 1000);
    const maxBytes = Math.min(Math.max(options.maxBytes ?? 65536, 256), 131072);

    const { fullPath, displayPath } = this.resolveLogFilePath(inst, logType, options.file);
    const stat = fs.statSync(fullPath);
    const isGzip = fullPath.toLowerCase().endsWith(".gz");

    let text: string;
    let truncated = false;

    if (isGzip) {
      if (stat.size > MAX_GZ_FILE_BYTES) {
        throw new PrismMcpError(
          "LOG_TOO_LARGE",
          `Compressed log '${displayPath}' (${stat.size} bytes) exceeds 16 MiB safety cap.`
        );
      }
      try {
        const gzBuf = fs.readFileSync(fullPath);
        const rawBuf = zlib.gunzipSync(gzBuf, { maxOutputLength: MAX_GZ_DECOMPRESSED_BYTES });
        text = rawBuf.toString("utf8");
      } catch (err) {
        throw new PrismMcpError(
          "LOG_READ_ERROR",
          `Failed to decompress gzipped log '${displayPath}': ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } else if (stat.size > MAX_TAIL_READ_WINDOW) {
      const readLen = MAX_TAIL_READ_WINDOW;
      const startPos = stat.size - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const fd = fs.openSync(fullPath, "r");
      try {
        fs.readSync(fd, buf, 0, readLen, startPos);
      } finally {
        fs.closeSync(fd);
      }
      text = buf.toString("utf8");
      // Drop partial leading line when reading mid-file
      const firstNewline = text.indexOf("\n");
      if (firstNewline !== -1) {
        text = text.slice(firstNewline + 1);
      }
      truncated = true;
    } else {
      text = fs.readFileSync(fullPath, "utf8");
    }

    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const splitLines = normalized.split("\n");
    if (splitLines.length > 0 && splitLines[splitLines.length - 1] === "") {
      splitLines.pop();
    }

    if (splitLines.length > linesRequested) {
      truncated = true;
    }
    const tailLines = splitLines.slice(-linesRequested);

    // Redact before applying byte cap so [REDACTED] replacements never leak raw prefixes
    const redactedLines = tailLines.map((line) => redactLogText(line));
    const redactionsApplied = redactedLines.reduce((sum, r) => sum + r.redactionsApplied, 0);
    const cleanLines = redactedLines.map((r) => r.text);

    while (cleanLines.length > 1 && Buffer.byteLength(cleanLines.join("\n"), "utf8") > maxBytes) {
      cleanLines.shift();
      truncated = true;
    }

    let finalContent = cleanLines.join("\n");
    if (Buffer.byteLength(finalContent, "utf8") > maxBytes) {
      finalContent = sliceUtf8Tail(finalContent, maxBytes);
      truncated = true;
    }

    const finalLineCount =
      finalContent.length === 0 ? 0 : finalContent.split("\n").length;

    return {
      instance_id: inst.summary.id,
      log_type: logType,
      file: displayPath,
      lines_requested: linesRequested,
      lines_returned: finalLineCount,
      bytes_returned: Buffer.byteLength(finalContent, "utf8"),
      total_file_bytes: stat.size,
      truncated,
      redactions_applied: redactionsApplied,
      content: finalContent,
    };
  }

  private listHintForFolder(folder: ModFolderKind): string {
    if (folder === "resourcepacks") return "Call list_resourcepacks to inspect filenames.";
    if (folder === "shaderpacks") return "Call list_shaderpacks to inspect filenames.";
    if (folder === "datapacks") return "Call list_datapacks to inspect filenames.";
    if (folder === "texturepacks") return "Call list_texturepacks to inspect filenames.";
    return "Call list_mods to inspect filenames.";
  }

  private resolveFolderTarget(
    inst: DiscoveredInstance,
    folder: ModFolderKind,
    world?: string
  ): {
    targetDir: string;
    folderLabel: string;
    scope?: "global" | "world";
    worldFolder?: string;
    globalEnabled?: boolean;
  } {
    const trimmedWorld = world?.trim();
    if (trimmedWorld) {
      if (folder !== "datapacks") {
        throw new PrismMcpError("INVALID_ARGS", "The 'world' parameter is only valid for datapacks.");
      }
      const cleanWorld = this.assertSafeSingleSegment(trimmedWorld, "world");
      const savesDir = path.join(inst.gameRoot, "saves");
      const worldDir = this.assertReadPath(assertWithinRoots(path.join(savesDir, cleanWorld), [savesDir]));
      if (!fs.existsSync(worldDir) || !fs.statSync(worldDir).isDirectory()) {
        throw new PrismMcpError(
          "WORLD_NOT_FOUND",
          `World '${cleanWorld}' not found in instance '${inst.summary.id}'.`,
          "Call list_worlds to see available world folder names."
        );
      }
      const targetDir = path.join(worldDir, "datapacks");
      this.assertReadPath(targetDir);
      return {
        targetDir,
        folderLabel: `saves/${cleanWorld}/datapacks`,
        scope: "world",
        worldFolder: cleanWorld,
      };
    }

    if (folder === "datapacks") {
      const rawRel = inst.configMap.GlobalDataPacksPath?.trim() || "";
      const targetDir = rawRel
        ? assertWithinRoots(path.resolve(inst.gameRoot, rawRel), [inst.gameRoot])
        : path.join(inst.gameRoot, "datapacks");
      this.assertReadPath(targetDir);
      const rel = path.relative(inst.gameRoot, targetDir).replace(/\\/g, "/");
      return {
        targetDir,
        folderLabel: rel || "datapacks",
        scope: "global",
        globalEnabled: inst.configMap.GlobalDataPacksEnabled?.toLowerCase() === "true",
      };
    }

    const targetDir = path.join(inst.gameRoot, folder);
    this.assertReadPath(targetDir);
    return { targetDir, folderLabel: folder };
  }

  resolveDatapackTarget(
    instanceId: string,
    world?: string
  ): {
    inst: DiscoveredInstance;
    targetDir: string;
    folderLabel: string;
    scope: "global" | "world";
    worldFolder?: string;
    globalEnabled?: boolean;
  } {
    const inst = this.resolveInstance(instanceId);
    const resolved = this.resolveFolderTarget(inst, "datapacks", world);
    return {
      inst,
      targetDir: resolved.targetDir,
      folderLabel: resolved.folderLabel,
      scope: resolved.scope ?? "global",
      worldFolder: resolved.worldFolder,
      globalEnabled: resolved.globalEnabled,
    };
  }

  private async listPackFolder(
    instanceId: string,
    folder: "resourcepacks" | "shaderpacks" | "datapacks",
    options: { enabledOnly?: boolean; search?: string; world?: string } = {}
  ): Promise<ResourcePackEntry[]> {
    const inst = this.resolveInstance(instanceId);
    const resolved = this.resolveFolderTarget(inst, folder, options.world);
    const packDir = resolved.targetDir;
    this.assertReadPath(packDir);
    if (!fs.existsSync(packDir)) return [];

    // Shaderpacks store *.pw.toml directly in shaderpacks/; resourcepacks & datapacks use .index/
    const indexDir = this.getPackwizIndexDir(packDir, folder);
    const indexByFile = this.loadPackwizIndexMap(indexDir);
    const entries = fs
      .readdirSync(packDir, { withFileTypes: true })
      .filter((e) => this.isCountableEntry(e, "packs"));
    const searchLower = options.search?.trim().toLowerCase();

    const results: ResourcePackEntry[] = [];
    const BATCH_SIZE = 8;

    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const batch = entries.slice(i, i + BATCH_SIZE);
      const batchOut = await Promise.all(
        batch.map(async (entry): Promise<ResourcePackEntry | null> => {
          const enabled = !entry.name.endsWith(".disabled");
          if (options.enabledOnly && !enabled) return null;

          const isDir = entry.isDirectory();
          const enabledFilename = enabled ? entry.name : entry.name.slice(0, -9);
          const pw = indexByFile.get(enabledFilename) ?? indexByFile.get(entry.name);
          const strippedExt = enabledFilename.replace(/\.(zip|jar)$/i, "");
          const fullPath = path.join(packDir, entry.name);
          const stat = fs.statSync(fullPath);

          const mcmeta = folder === "resourcepacks" || folder === "datapacks" ? await readPackMcmeta(fullPath, isDir) : null;
          const displayName = pw?.name ?? strippedExt;

          if (searchLower) {
            const hay = `${entry.name} ${displayName} ${mcmeta?.description ?? ""}`.toLowerCase();
            if (!hay.includes(searchLower)) return null;
          }

          const item: ResourcePackEntry = {
            filename: entry.name,
            name: displayName,
            enabled,
            is_dir: isDir,
            size_bytes: isDir ? 0 : stat.size,
          };
          if (mcmeta?.pack_format !== undefined) item.pack_format = mcmeta.pack_format;
          if (mcmeta?.description) item.description = mcmeta.description;
          if (pw?.provider) item.platform = pw.provider;
          if (pw?.projectId) item.project_id = pw.projectId;
          if (pw?.versionId) item.version_id = pw.versionId;
          if (pw) item.lock_update = pw.lockUpdate === true;
          return item;
        })
      );
      for (const r of batchOut) {
        if (r) results.push(r);
      }
    }

    results.sort((a, b) => a.name.localeCompare(b.name));
    return results;
  }

  async listResourcePacks(
    instanceId: string,
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ResourcePackEntry[]> {
    return this.listPackFolder(instanceId, "resourcepacks", options);
  }

  async listShaderPacks(
    instanceId: string,
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ShaderPackEntry[]> {
    const items = await this.listPackFolder(instanceId, "shaderpacks", options);
    return items.map(({ pack_format: _pf, description: _d, ...rest }) => rest);
  }

  async listDataPacks(
    instanceId: string,
    options: { world?: string; enabledOnly?: boolean; search?: string } = {}
  ): Promise<{
    instance_id: string;
    scope: "global" | "world";
    world: string | null;
    global_datapacks_enabled: boolean | null;
    datapacks_dir: string;
    folder_label: string;
    datapacks: ResourcePackEntry[];
  }> {
    const target = this.resolveDatapackTarget(instanceId, options.world);
    const items = await this.listPackFolder(target.inst.summary.id, "datapacks", options);
    return {
      instance_id: target.inst.summary.id,
      scope: target.scope,
      world: target.worldFolder ?? null,
      global_datapacks_enabled: target.globalEnabled ?? null,
      datapacks_dir: target.targetDir,
      folder_label: target.folderLabel,
      datapacks: items,
    };
  }

  private parseJavaReleaseFile(homeDir: string): { version?: string; implementor?: string; arch?: string } {
    const candidates = [
      path.join(homeDir, "release"),
      path.join(homeDir, "Contents", "Home", "release"),
    ];
    for (const relPath of candidates) {
      if (!fs.existsSync(relPath)) continue;
      this.assertReadPath(relPath);
      try {
        const text = fs.readFileSync(relPath, "utf8");
        const props: Record<string, string> = {};
        for (const line of text.split(/\r?\n/)) {
          const eq = line.indexOf("=");
          if (eq <= 0) continue;
          const k = line.slice(0, eq).trim();
          const v = line.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
          props[k] = v;
        }
        return {
          version: props.JAVA_VERSION || props.JAVA_RUNTIME_VERSION,
          implementor: props.IMPLEMENTOR,
          arch: props.OS_ARCH,
        };
      } catch {
        // Ignore unreadable release file
      }
    }
    return {};
  }

  listJavaInstalls(instanceId?: string): JavaInstallsSummary {
    const globalCfg = this.readGlobalConfig();
    const configuredJavaPath = globalCfg.JavaPath?.trim() || null;

    let pinnedJavas: Record<string, string> = {};
    if (globalCfg.PinnedJavaPaths) {
      try {
        const parsed = JSON.parse(globalCfg.PinnedJavaPaths) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === "string" && v.trim()) {
              pinnedJavas[k] = v.trim();
            }
          }
        }
      } catch {
        // Ignore malformed PinnedJavaPaths
      }
    }

    const installs: JavaInstallRecord[] = [];
    if (configuredJavaPath) {
      installs.push({ path: configuredJavaPath, source: "global_default" });
    }
    for (const [major, javaBin] of Object.entries(pinnedJavas)) {
      installs.push({ path: javaBin, source: "pinned_java", java_major: major });
    }

    const instancesToCheck = instanceId ? [this.resolveInstance(instanceId)] : this.discoverInstances();
    for (const inst of instancesToCheck) {
      const instJava = inst.configMap.JavaPath?.trim();
      if (instJava && (inst.configMap.OverrideJavaLocation === "true" || instanceId !== undefined)) {
        installs.push({
          path: instJava,
          source: "instance_override",
          instance_id: inst.summary.id,
          version: inst.configMap.JavaVersion?.trim() || undefined,
          implementor: inst.configMap.JavaVendor?.trim() || undefined,
          arch: inst.configMap.JavaArchitecture?.trim() || undefined,
        });
      }
    }

    // Scan managed Java runtimes inside <dataDir>/java/ without running external binaries
    const managedJavaRoot = path.join(this.config.dataDir, "java");
    if (fs.existsSync(managedJavaRoot)) {
      this.assertReadPath(managedJavaRoot);
      try {
        for (const entry of fs.readdirSync(managedJavaRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const homeDir = path.join(managedJavaRoot, entry.name);
          const binCandidates = [
            path.join(homeDir, "bin", "javaw.exe"),
            path.join(homeDir, "bin", "java.exe"),
            path.join(homeDir, "bin", "java"),
            path.join(homeDir, "Contents", "Home", "bin", "java"),
          ];
          const foundBin = binCandidates.find((p) => fs.existsSync(p));
          if (!foundBin) continue;
          const releaseInfo = this.parseJavaReleaseFile(homeDir);
          installs.push({
            path: foundBin,
            source: "managed_runtime",
            version: releaseInfo.version,
            implementor: releaseInfo.implementor,
            arch: releaseInfo.arch,
            exists: true,
          });
        }
      } catch {
        // Ignore unreadable java dir
      }
    }

    return {
      configured_java_path: configuredJavaPath,
      pinned_javas: pinnedJavas,
      installs,
    };
  }

  getPrimaryInstanceDir(): string {
    return this.getInstanceDirs()[0].dir;
  }

  assertInstanceWritable(inst: DiscoveredInstance): void {
    if (inst.summary.readonly) {
      throw new PrismMcpError(
        "INSTANCE_READONLY",
        `Instance '${inst.summary.id}' is in AdditionalInstanceDirs and read-only.`,
        "Set PRISM_ALLOW_EXTRA_DIRS=1 to allow writes to extra instance directories."
      );
    }
    this.assertWritePath(inst.instanceRoot);
  }

  assertSafeSingleSegment(name: string, label = "filename"): string {
    if (!name || name.includes("\0") || name.includes("/") || name.includes("\\")) {
      throw new PrismMcpError("INVALID_NAME", `Invalid ${label} '${name}': must not contain path separators or null bytes.`);
    }
    const base = path.basename(name);
    if (base !== name || base === "." || base === "..") {
      throw new PrismMcpError("INVALID_NAME", `Invalid ${label} '${name}': relative path segments are not allowed.`);
    }
    return base;
  }

  /**
   * Derives a safe directory ID from a display name, rejecting Windows reserved
   * device names and path separators per FileSystem.cpp:1041-1062.
   */
  deriveSafeInstanceId(displayName: string): string {
    const trimmed = displayName.trim();
    if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
      throw new PrismMcpError(
        "INVALID_INSTANCE_NAME",
        `Invalid instance name '${displayName}': must not be empty or contain path separators.`
      );
    }
    if (trimmed === "." || trimmed === "..") {
      throw new PrismMcpError("INVALID_INSTANCE_NAME", `Invalid instance name '${displayName}'.`);
    }

    const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
    if (WINDOWS_RESERVED.test(trimmed)) {
      throw new PrismMcpError(
        "INVALID_INSTANCE_NAME",
        `Instance name '${displayName}' uses a reserved Windows device name.`
      );
    }

    // Replace invalid chars (<>:"|?*\r\n!) with '-', mirror FileSystem::RemoveInvalidFilenameChars
    let safe = trimmed.replace(/[<>:"|?*\r\n!\x00-\x1f]/g, "-").replace(/[. ]+$/g, "").trim();
    if (!safe || safe === "." || safe === ".." || WINDOWS_RESERVED.test(safe)) {
      throw new PrismMcpError(
        "INVALID_INSTANCE_NAME",
        `Instance name '${displayName}' produces an invalid or reserved folder name '${safe}'.`
      );
    }
    return safe;
  }

  checkInstanceIdCollision(folderId: string): void {
    const dirs = this.getInstanceDirs();
    for (const d of dirs) {
      const candidate = path.join(d.dir, folderId);
      if (fs.existsSync(candidate)) {
        throw new PrismMcpError(
          "INSTANCE_EXISTS",
          `Instance folder '${folderId}' already exists at '${candidate}'.`,
          "Choose a different instance name so no existing folder is overwritten."
        );
      }
    }
  }

  private movePathSafely(sourcePath: string, destPath: string, actionLabel: string): void {
    this.assertWritePath(sourcePath);
    this.assertWritePath(destPath);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    try {
      fs.renameSync(sourcePath, destPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EXDEV") {
        throw new PrismMcpError(
          "CROSS_FILESYSTEM_TRASH",
          `Cannot ${actionLabel} '${sourcePath}' -> '${destPath}' across filesystems (EXDEV).`,
          "Keep InstanceDir on the same filesystem as PRISM_DATA_DIR."
        );
      }
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        throw new PrismMcpError(
          "FILE_LOCKED",
          `Failed to ${actionLabel} '${sourcePath}' (${code}): file or folder may be locked by a running game or Prism process.`,
          "Close Minecraft / Prism Launcher and retry."
        );
      }
      throw new PrismMcpError(
        "FILESYSTEM_ERROR",
        `Failed to ${actionLabel} '${sourcePath}' -> '${destPath}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private renameIntoTrash(sourcePath: string, trashDestPath: string): void {
    this.movePathSafely(sourcePath, trashDestPath, "move to trash");
  }

  private allocateTrashDir(labelName: string): string {
    const safeLabel = labelName.replace(/[<>:"/\\|?*\r\n\0]/g, "_").slice(0, 64) || "item";
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const trashRoot = path.join(this.config.dataDir, ".prism-mcp-trash");
    this.assertWritePath(trashRoot);

    let candidate = path.join(trashRoot, `${ts}-${safeLabel}`);
    let idx = 1;
    while (fs.existsSync(candidate)) {
      candidate = path.join(trashRoot, `${ts}-${safeLabel}-${idx++}`);
    }
    return this.assertWritePath(candidate);
  }

  toggleMod(
    instanceId: string,
    filename: string,
    action: "enable" | "disable" | "toggle" = "toggle",
    folder: ModFolderKind = "mods",
    world?: string
  ): {
    instance_id: string;
    folder: string;
    old_filename: string;
    new_filename: string;
    old_path: string;
    new_path: string;
    enabled: boolean;
    changed: boolean;
  } {
    const inst = this.resolveInstance(instanceId);
    this.assertInstanceWritable(inst);
    const cleanName = this.assertSafeSingleSegment(filename, "filename");
    const resolved = this.resolveFolderTarget(inst, folder, world);
    const targetDir = resolved.targetDir;
    this.assertWritePath(targetDir);

    const oldPath = this.assertWritePath(path.join(targetDir, cleanName));
    if (!fs.existsSync(oldPath)) {
      const altName = cleanName.endsWith(".disabled") ? cleanName.slice(0, -9) : `${cleanName}.disabled`;
      const altExists = fs.existsSync(path.join(targetDir, altName));
      throw new PrismMcpError(
        "FILE_NOT_FOUND",
        `File '${cleanName}' not found in '${targetDir}'.`,
        altExists ? `Did you mean '${altName}'?` : this.listHintForFolder(folder)
      );
    }

    const currentlyDisabled = cleanName.endsWith(".disabled");
    const wantEnabled =
      action === "enable" ? true : action === "disable" ? false : currentlyDisabled;

    if ((wantEnabled && !currentlyDisabled) || (!wantEnabled && currentlyDisabled)) {
      return {
        instance_id: inst.summary.id,
        folder: resolved.folderLabel,
        old_filename: cleanName,
        new_filename: cleanName,
        old_path: oldPath,
        new_path: oldPath,
        enabled: wantEnabled,
        changed: false,
      };
    }

    const newFilename = wantEnabled ? cleanName.slice(0, -9) : `${cleanName}.disabled`;
    const newPath = this.assertWritePath(path.join(targetDir, newFilename));
    if (fs.existsSync(newPath)) {
      throw new PrismMcpError(
        "TARGET_EXISTS",
        `Cannot rename '${cleanName}' to '${newFilename}': destination '${newPath}' already exists.`,
        "Remove or rename the conflicting file first."
      );
    }

    try {
      fs.renameSync(oldPath, newPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      throw new PrismMcpError(
        code === "EBUSY" || code === "EPERM" || code === "EACCES" ? "FILE_LOCKED" : "FILESYSTEM_ERROR",
        `Failed renaming '${oldPath}' -> '${newPath}' (${code ?? "error"}): ${err instanceof Error ? err.message : String(err)}`,
        code === "EBUSY" || code === "EPERM"
          ? "The file may be locked by a running Minecraft JVM on Windows."
          : undefined
      );
    }

    return {
      instance_id: inst.summary.id,
      folder: resolved.folderLabel,
      old_filename: cleanName,
      new_filename: newFilename,
      old_path: oldPath,
      new_path: newPath,
      enabled: wantEnabled,
      changed: true,
    };
  }

  getPackwizIndexDir(
    targetDir: string,
    folder: ModFolderKind
  ): string {
    return folder === "shaderpacks" ? targetDir : path.join(targetDir, ".index");
  }

  setPackwizLockUpdate(options: {
    instanceId: string;
    folder: ModFolderKind;
    world?: string;
    filename: string;
    action: "lock" | "unlock" | "toggle";
    dryRun?: boolean;
  }): {
    dry_run: boolean;
    changed: boolean;
    instance_id: string;
    folder: string;
    metadata_path: string;
    filename: string | null;
    previous_locked: boolean;
    locked: boolean;
  } {
    const inst = this.resolveInstance(options.instanceId);
    this.assertInstanceWritable(inst);
    const resolved = this.resolveFolderTarget(inst, options.folder, options.world);
    const targetDir = resolved.targetDir;
    this.assertWritePath(targetDir);

    const needle = options.filename.trim();
    const entries = this.listPackwizEntries(targetDir, options.folder);
    const matched = entries.find(
      (e) => e.installedFilename === needle || e.meta.filename === needle || e.slug === needle
    );
    if (!matched) {
      throw new PrismMcpError(
        "MOD_METADATA_NOT_FOUND",
        `No Packwiz .pw.toml metadata matching '${options.filename}' found in '${resolved.folderLabel}'.`,
        this.listHintForFolder(options.folder)
      );
    }

    this.assertWritePath(matched.metadataPath);
    const prevLocked = matched.meta.lockUpdate === true;
    const nextLocked = options.action === "lock" ? true : options.action === "unlock" ? false : !prevLocked;
    const changed = prevLocked !== nextLocked;

    if (!(options.dryRun ?? true) && changed) {
      const updatedToml = setPackwizTomlLockUpdate(fs.readFileSync(matched.metadataPath, "utf8"), nextLocked);
      const tmpPath = this.assertWritePath(
        path.join(path.dirname(matched.metadataPath), `.${matched.metadataFilename}.${crypto.randomUUID()}.tmp`)
      );
      try {
        fs.writeFileSync(tmpPath, updatedToml, "utf8");
        fs.renameSync(tmpPath, matched.metadataPath);
      } catch (err) {
        try {
          if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }
    }

    return {
      dry_run: options.dryRun ?? true,
      changed,
      instance_id: inst.summary.id,
      folder: resolved.folderLabel,
      metadata_path: matched.metadataPath,
      filename: matched.installedFilename ?? matched.meta.filename ?? null,
      previous_locked: prevLocked,
      locked: nextLocked,
    };
  }

  resetPackwizMetadata(options: {
    instanceId: string;
    folder: ModFolderKind;
    world?: string;
    filename: string;
    dryRun?: boolean;
  }): {
    dry_run: boolean;
    reset: boolean;
    instance_id: string;
    folder: string;
    original_metadata_paths: string[];
    trash_paths: string[];
  } {
    const inst = this.resolveInstance(options.instanceId);
    this.assertInstanceWritable(inst);
    const resolved = this.resolveFolderTarget(inst, options.folder, options.world);
    const targetDir = resolved.targetDir;
    this.assertWritePath(targetDir);

    const needle = options.filename.trim();
    const entries = this.listPackwizEntries(targetDir, options.folder);
    const matched = entries.filter(
      (e) => e.installedFilename === needle || e.meta.filename === needle || e.slug === needle
    );
    if (matched.length === 0) {
      throw new PrismMcpError(
        "MOD_METADATA_NOT_FOUND",
        `No Packwiz .pw.toml metadata matching '${options.filename}' found in '${resolved.folderLabel}'.`
      );
    }

    const dryRun = options.dryRun ?? true;
    const origPaths = matched.map((m) => this.assertWritePath(m.metadataPath));

    if (dryRun) {
      const plannedDir = path.join(this.config.dataDir, ".prism-mcp-trash", `<ISO-timestamp>-${derivePackwizSlug(needle)}-meta`);
      return {
        dry_run: true,
        reset: false,
        instance_id: inst.summary.id,
        folder: resolved.folderLabel,
        original_metadata_paths: origPaths,
        trash_paths: matched.map((m) => path.join(plannedDir, m.metadataFilename)),
      };
    }

    const trashDir = this.allocateTrashDir(`${derivePackwizSlug(needle)}-meta`);
    const trashPaths: string[] = [];
    for (const m of matched) {
      const dest = this.assertWritePath(path.join(trashDir, m.metadataFilename));
      this.renameIntoTrash(m.metadataPath, dest);
      trashPaths.push(dest);
    }

    return {
      dry_run: false,
      reset: true,
      instance_id: inst.summary.id,
      folder: resolved.folderLabel,
      original_metadata_paths: origPaths,
      trash_paths: trashPaths,
    };
  }

  writePackwizModrinthMetadata(options: {
    targetDir: string;
    folder: ModFolderKind;
    slug: string;
    entry: ModrinthPackwizWriteInput;
  }): string {
    const indexDir = this.assertWritePath(this.getPackwizIndexDir(options.targetDir, options.folder));
    fs.mkdirSync(indexDir, { recursive: true });

    const safeSlug = derivePackwizSlug(options.slug);
    const metaFilename = `${safeSlug}.pw.toml`;
    const finalPath = this.assertWritePath(path.join(indexDir, metaFilename));

    // Remove older Packwiz files in indexDir tracking the same Modrinth project or target filename
    for (const dirent of fs.readdirSync(indexDir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.endsWith(".pw.toml") || dirent.name === metaFilename) continue;
      const candidate = path.join(indexDir, dirent.name);
      try {
        const parsed = parsePackwizToml(fs.readFileSync(candidate, "utf8"));
        const sameModrinthProject =
          parsed?.provider === "modrinth" && parsed.projectId === options.entry.projectId;
        const sameTargetFile = parsed?.filename === options.entry.filename;
        if (sameModrinthProject || sameTargetFile) {
          this.assertWritePath(candidate);
          fs.rmSync(candidate, { force: true });
        }
      } catch {
        // Ignore unreadable unrelated toml
      }
    }

    const tmpPath = this.assertWritePath(path.join(indexDir, `.${metaFilename}.${crypto.randomUUID()}.tmp`));
    const content = serializeModrinthPackwizToml(options.entry);
    try {
      fs.writeFileSync(tmpPath, content, "utf8");
      fs.renameSync(tmpPath, finalPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
    return finalPath;
  }

  listPackwizEntries(
    targetDir: string,
    folder: ModFolderKind
  ): PackwizEntryRecord[] {
    this.assertReadPath(targetDir);
    const indexDir = this.getPackwizIndexDir(targetDir, folder);
    if (!fs.existsSync(indexDir)) return [];

    const out: PackwizEntryRecord[] = [];
    for (const f of fs.readdirSync(indexDir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".pw.toml")) continue;
      const full = path.join(indexDir, f.name);
      try {
        const meta = parsePackwizToml(fs.readFileSync(full, "utf8"));
        if (!meta) continue;
        let installedFilename: string | null = null;
        let enabled = true;
        if (meta.filename) {
          const safeBase = this.assertSafeSingleSegment(meta.filename, "packwiz filename");
          if (fs.existsSync(path.join(targetDir, safeBase))) {
            installedFilename = safeBase;
            enabled = true;
          } else if (fs.existsSync(path.join(targetDir, `${safeBase}.disabled`))) {
            installedFilename = `${safeBase}.disabled`;
            enabled = false;
          }
        }
        out.push({
          metadataPath: full,
          metadataFilename: f.name,
          slug: f.name.replace(/\.pw\.toml$/i, ""),
          meta,
          installedFilename,
          enabled,
        });
      } catch {
        // Ignore unreadable or invalid .pw.toml files
      }
    }
    out.sort((a, b) => a.slug.localeCompare(b.slug));
    return out;
  }

  findInstalledFilesForProject(
    targetDir: string,
    folder: ModFolderKind,
    projectId: string,
    targetFilename?: string
  ): string[] {
    this.assertWritePath(targetDir);
    if (!fs.existsSync(targetDir)) return [];

    const matched = new Set<string>();
    const indexDir = this.getPackwizIndexDir(targetDir, folder);
    if (fs.existsSync(indexDir)) {
      for (const f of fs.readdirSync(indexDir, { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith(".pw.toml")) continue;
        const full = path.join(indexDir, f.name);
        try {
          const meta = parsePackwizToml(fs.readFileSync(full, "utf8"));
          if (meta?.provider === "modrinth" && meta.projectId === projectId && meta.filename) {
            const baseFile = this.assertSafeSingleSegment(meta.filename, "packwiz filename");
            for (const candidate of [baseFile, `${baseFile}.disabled`]) {
              const candidatePath = this.assertWritePath(path.join(targetDir, candidate));
              if (fs.existsSync(candidatePath)) {
                matched.add(candidate);
              }
            }
          }
        } catch {
          // Ignore invalid or unsafe .pw.toml entries
        }
      }
    }

    if (targetFilename) {
      const safeTarget = this.assertSafeSingleSegment(targetFilename, "target filename");
      if (fs.existsSync(this.assertWritePath(path.join(targetDir, safeTarget)))) {
        matched.add(safeTarget);
      }
    }

    return Array.from(matched).sort();
  }

  private findAssociatedPackwizFiles(
    targetDir: string,
    folder: ModFolderKind,
    filename: string
  ): string[] {
    const enabledName = filename.endsWith(".disabled") ? filename.slice(0, -9) : filename;
    const indexDir = this.getPackwizIndexDir(targetDir, folder);
    if (!fs.existsSync(indexDir)) return [];

    const matched: string[] = [];
    for (const f of fs.readdirSync(indexDir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".pw.toml")) continue;
      const full = path.join(indexDir, f.name);
      try {
        const meta = parsePackwizToml(fs.readFileSync(full, "utf8"));
        if (meta?.filename === enabledName || meta?.filename === filename) {
          matched.push(full);
        }
      } catch {
        // Ignore corrupt toml
      }
    }
    return matched;
  }

  deleteMod(
    instanceId: string,
    filename: string,
    options: {
      folder?: ModFolderKind;
      world?: string;
      dryRun?: boolean;
      permanent?: boolean;
      confirmName?: string;
    } = {}
  ): {
    dry_run: boolean;
    deleted: boolean;
    permanent: boolean;
    instance_id: string;
    folder: string;
    original_path: string;
    trash_path?: string;
    deleted_metadata: string[];
  } {
    const folder = options.folder ?? "mods";
    const dryRun = options.dryRun ?? true;
    const permanent = options.permanent ?? false;

    const inst = this.resolveInstance(instanceId);
    this.assertInstanceWritable(inst);
    const cleanName = this.assertSafeSingleSegment(filename, "filename");
    const resolved = this.resolveFolderTarget(inst, folder, options.world);
    const targetDir = resolved.targetDir;
    this.assertWritePath(targetDir);

    const sourcePath = this.assertWritePath(path.join(targetDir, cleanName));
    if (!fs.existsSync(sourcePath)) {
      throw new PrismMcpError(
        "FILE_NOT_FOUND",
        `File '${cleanName}' not found in '${targetDir}'.`,
        this.listHintForFolder(folder)
      );
    }
    const stat = fs.statSync(sourcePath);
    if (folder !== "resourcepacks" && folder !== "shaderpacks" && folder !== "datapacks" && !stat.isFile()) {
      throw new PrismMcpError("INVALID_TARGET", `'${sourcePath}' is not a mod file.`);
    }

    if (permanent) {
      if (dryRun !== false) {
        throw new PrismMcpError(
          "CONFIRMATION_REQUIRED",
          "permanent=true requires dry_run=false and confirm_name matching the filename exactly."
        );
      }
      if (options.confirmName !== cleanName) {
        throw new PrismMcpError(
          "CONFIRMATION_MISMATCH",
          `Permanent delete aborted: confirm_name must match '${cleanName}' exactly.`
        );
      }
    }

    const metaFiles = this.findAssociatedPackwizFiles(targetDir, folder, cleanName);

    if (dryRun) {
      const plannedTrashDir = path.join(
        this.config.dataDir,
        ".prism-mcp-trash",
        `<ISO-timestamp>-${cleanName}`
      );
      return {
        dry_run: true,
        deleted: false,
        permanent: false,
        instance_id: inst.summary.id,
        folder: resolved.folderLabel,
        original_path: sourcePath,
        trash_path: path.join(plannedTrashDir, cleanName),
        deleted_metadata: metaFiles,
      };
    }

    if (permanent) {
      fs.rmSync(sourcePath, { recursive: stat.isDirectory(), force: false });
      for (const mf of metaFiles) {
        this.assertWritePath(mf);
        if (fs.existsSync(mf)) fs.rmSync(mf, { force: true });
      }
      return {
        dry_run: false,
        deleted: true,
        permanent: true,
        instance_id: inst.summary.id,
        folder: resolved.folderLabel,
        original_path: sourcePath,
        deleted_metadata: metaFiles,
      };
    }

    const trashDir = this.allocateTrashDir(cleanName);
    const trashTarget = this.assertWritePath(path.join(trashDir, cleanName));
    this.renameIntoTrash(sourcePath, trashTarget);

    const movedMeta: string[] = [];
    for (const mf of metaFiles) {
      if (!fs.existsSync(mf)) continue;
      const destMeta = this.assertWritePath(path.join(trashDir, path.basename(mf)));
      this.renameIntoTrash(mf, destMeta);
      movedMeta.push(destMeta);
    }

    return {
      dry_run: false,
      deleted: true,
      permanent: false,
      instance_id: inst.summary.id,
      folder: resolved.folderLabel,
      original_path: sourcePath,
      trash_path: trashTarget,
      deleted_metadata: movedMeta,
    };
  }

  async installLocalDatapack(options: {
    instanceId: string;
    world?: string;
    localPath: string;
    replace?: boolean;
    dryRun?: boolean;
  }): Promise<{
    dry_run: boolean;
    installed: boolean;
    source_type: "local";
    instance_id: string;
    scope: "global" | "world";
    world: string | null;
    global_datapacks_enabled: boolean | null;
    folder: string;
    source_path: string;
    target_path: string;
    filename: string;
    size_bytes: number;
    sha512: string;
    pack_format?: number;
    description?: string;
    existing_files: string[];
    trashed_files?: Array<{ original_path: string; trash_path?: string; trashed_metadata: string[] }>;
  }> {
    const target = this.resolveDatapackTarget(options.instanceId, options.world);
    this.assertInstanceWritable(target.inst);
    this.assertWritePath(target.targetDir);

    const srcTrimmed = options.localPath.trim();
    const resolvedLocal = path.isAbsolute(srcTrimmed)
      ? path.resolve(srcTrimmed)
      : path.resolve(this.config.dataDir, srcTrimmed);
    const safeSourcePath = this.assertReadPath(resolvedLocal);
    if (!fs.existsSync(safeSourcePath) || !fs.statSync(safeSourcePath).isFile()) {
      throw new PrismMcpError("FILE_NOT_FOUND", `Local datapack archive '${safeSourcePath}' not found.`);
    }

    const safeFilename = this.assertSafeSingleSegment(path.basename(safeSourcePath), "datapack filename");
    if (!safeFilename.toLowerCase().endsWith(".zip")) {
      throw new PrismMcpError(
        "INVALID_DATAPACK",
        `Local datapack '${safeFilename}' must be a .zip archive.`
      );
    }

    // Validate zip structure and path traversal / symlinks, then verify pack.mcmeta
    await inspectZipArchive(safeSourcePath, (entryPath) => entryPath === "pack.mcmeta");
    const mcmeta = await readPackMcmeta(safeSourcePath, false);
    if (!mcmeta) {
      throw new PrismMcpError(
        "INVALID_DATAPACK",
        `Local archive '${safeFilename}' does not contain a valid pack.mcmeta.`
      );
    }

    const buf = fs.readFileSync(safeSourcePath);
    const sha512 = crypto.createHash("sha512").update(buf).digest("hex");
    const targetPath = this.assertWritePath(path.join(target.targetDir, safeFilename));
    const existingFiles: string[] = [];
    for (const candidate of [safeFilename, `${safeFilename}.disabled`]) {
      const p = this.assertWritePath(path.join(target.targetDir, candidate));
      if (fs.existsSync(p)) existingFiles.push(candidate);
    }

    const dryRun = options.dryRun ?? true;
    const replace = options.replace ?? false;
    if (!dryRun && existingFiles.length > 0 && !replace) {
      throw new PrismMcpError(
        "FILE_EXISTS",
        `Datapack '${existingFiles.join(", ")}' already exists in '${target.targetDir}'.`,
        "Pass replace=true to move old file(s) to trash and install the replacement."
      );
    }

    if (dryRun) {
      return {
        dry_run: true,
        installed: false,
        source_type: "local",
        instance_id: target.inst.summary.id,
        scope: target.scope,
        world: target.worldFolder ?? null,
        global_datapacks_enabled: target.globalEnabled ?? null,
        folder: target.folderLabel,
        source_path: safeSourcePath,
        target_path: targetPath,
        filename: safeFilename,
        size_bytes: buf.length,
        sha512,
        pack_format: mcmeta.pack_format,
        description: mcmeta.description,
        existing_files: existingFiles,
      };
    }

    fs.mkdirSync(target.targetDir, { recursive: true });
    const tmpPath = this.assertWritePath(
      path.join(target.targetDir, `.prism-mcp-local-${crypto.randomUUID()}.tmp`)
    );
    const trashedFiles: Array<{ original_path: string; trash_path?: string; trashed_metadata: string[] }> = [];
    try {
      fs.copyFileSync(safeSourcePath, tmpPath);
      if (replace) {
        for (const existing of existingFiles) {
          const trashed = this.deleteMod(target.inst.summary.id, existing, {
            folder: "datapacks",
            world: target.worldFolder,
            dryRun: false,
            permanent: false,
          });
          trashedFiles.push({
            original_path: trashed.original_path,
            trash_path: trashed.trash_path,
            trashed_metadata: trashed.deleted_metadata,
          });
        }
      }
      if (fs.existsSync(targetPath)) {
        throw new PrismMcpError("FILE_EXISTS", `Target file '${targetPath}' appeared concurrently.`);
      }
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }

    return {
      dry_run: false,
      installed: true,
      source_type: "local",
      instance_id: target.inst.summary.id,
      scope: target.scope,
      world: target.worldFolder ?? null,
      global_datapacks_enabled: target.globalEnabled ?? null,
      folder: target.folderLabel,
      source_path: safeSourcePath,
      target_path: targetPath,
      filename: safeFilename,
      size_bytes: buf.length,
      sha512,
      pack_format: mcmeta.pack_format,
      description: mcmeta.description,
      existing_files: existingFiles,
      trashed_files: trashedFiles,
    };
  }

  deleteInstance(
    instanceId: string,
    options: {
      dryRun?: boolean;
      permanent?: boolean;
      confirmName?: string;
    } = {}
  ): {
    dry_run: boolean;
    deleted: boolean;
    permanent: boolean;
    instance_id: string;
    instance_root: string;
    trash_path?: string;
    mod_count: number;
    world_count: number;
  } {
    const dryRun = options.dryRun ?? true;
    const permanent = options.permanent ?? false;

    const inst = this.resolveInstance(instanceId);
    this.assertInstanceWritable(inst);
    const detail = this.getInstanceDetail(inst.summary.id);

    if (permanent) {
      if (dryRun !== false) {
        throw new PrismMcpError(
          "CONFIRMATION_REQUIRED",
          "permanent=true requires dry_run=false and confirm_name matching the instance id or name."
        );
      }
      if (options.confirmName !== inst.summary.id && options.confirmName !== inst.summary.name) {
        throw new PrismMcpError(
          "CONFIRMATION_MISMATCH",
          `Permanent delete aborted: confirm_name must match instance id '${inst.summary.id}' or name '${inst.summary.name}'.`
        );
      }
    }

    if (dryRun) {
      const plannedTrashPath = path.join(
        this.config.dataDir,
        ".prism-mcp-trash",
        `<ISO-timestamp>-${inst.summary.id}`
      );
      return {
        dry_run: true,
        deleted: false,
        permanent: false,
        instance_id: inst.summary.id,
        instance_root: inst.instanceRoot,
        trash_path: plannedTrashPath,
        mod_count: detail.counts.mods,
        world_count: detail.counts.worlds,
      };
    }

    if (permanent) {
      this.assertWritePath(inst.instanceRoot);
      fs.rmSync(inst.instanceRoot, { recursive: true, force: false });
      return {
        dry_run: false,
        deleted: true,
        permanent: true,
        instance_id: inst.summary.id,
        instance_root: inst.instanceRoot,
        mod_count: detail.counts.mods,
        world_count: detail.counts.worlds,
      };
    }

    const trashTarget = this.allocateTrashDir(inst.summary.id);
    this.renameIntoTrash(inst.instanceRoot, trashTarget);
    return {
      dry_run: false,
      deleted: true,
      permanent: false,
      instance_id: inst.summary.id,
      instance_root: inst.instanceRoot,
      trash_path: trashTarget,
      mod_count: detail.counts.mods,
      world_count: detail.counts.worlds,
    };
  }

  listTrashedInstances(): TrashedInstanceEntry[] {
    const trashRoot = path.join(this.config.dataDir, ".prism-mcp-trash");
    this.assertReadPath(trashRoot);
    if (!fs.existsSync(trashRoot)) return [];

    const dirEntries = fs.readdirSync(trashRoot, { withFileTypes: true });
    const dirNameSet = new Set(dirEntries.map((d) => d.name));
    const results: Array<TrashedInstanceEntry & { sortIdx: number }> = [];

    for (const entry of dirEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const trashPath = this.assertReadPath(assertWithinRoots(path.join(trashRoot, entry.name), [trashRoot]));
      const parsed = this.readInstanceMetadataDir(trashPath);
      if (!parsed) continue;

      const stat = fs.statSync(trashPath);
      let deletedMs = Math.floor(stat.mtimeMs);
      let deletedAt = new Date(deletedMs).toISOString();
      let originalId = parsed.configMap.name || entry.name;
      let sortIdx = 0;

      const match = entry.name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-(.+)$/);
      if (match) {
        const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
        const ms = Date.parse(iso);
        if (Number.isFinite(ms)) {
          deletedMs = ms;
          deletedAt = iso;
        }
        let labelPart = match[6];
        const tsPrefix = entry.name.slice(0, entry.name.length - labelPart.length);
        const dupMatch = labelPart.match(/^(.*)-(\d+)$/);
        if (dupMatch && dirNameSet.has(`${tsPrefix}${dupMatch[1]}`)) {
          labelPart = dupMatch[1];
          sortIdx = Number(dupMatch[2]) || 0;
        }
        originalId = labelPart || originalId;
      }

      results.push({
        trash_id: entry.name,
        trash_path: trashPath,
        original_id: originalId,
        name: parsed.configMap.name || originalId,
        uuid: parsed.configMap.uuid || null,
        mc_version: parsed.versions.mcVersion,
        loader: parsed.versions.loader,
        loader_version: parsed.versions.loaderVersion,
        deleted_at: deletedAt,
        deleted_ms: deletedMs,
        sortIdx,
      });
    }

    results.sort((a, b) => {
      if (b.deleted_ms !== a.deleted_ms) return b.deleted_ms - a.deleted_ms;
      if (b.sortIdx !== a.sortIdx) return b.sortIdx - a.sortIdx;
      return b.trash_id.localeCompare(a.trash_id);
    });

    return results.map(({ sortIdx: _idx, ...rest }) => rest);
  }

  restoreInstance(options: {
    trashId?: string;
    newName?: string;
    dryRun?: boolean;
  } = {}): {
    dry_run: boolean;
    restored: boolean;
    trash_id: string;
    trash_path: string;
    target_instance_id: string;
    target_instance_root: string;
    name: string;
    mc_version: string | null;
    loader: KnownModLoader;
  } {
    const entries = this.listTrashedInstances();
    if (entries.length === 0) {
      throw new PrismMcpError(
        "TRASH_EMPTY",
        "No trashed instances found in '.prism-mcp-trash/'.",
        "Use delete_instance with permanent=false first, or verify PRISM_DATA_DIR."
      );
    }

    let chosen: TrashedInstanceEntry;
    if (options.trashId !== undefined && options.trashId.trim() !== "") {
      const cleanTrashId = this.assertSafeSingleSegment(options.trashId.trim(), "trash_id");
      const found = entries.find((e) => e.trash_id === cleanTrashId);
      if (!found) {
        throw new PrismMcpError(
          "TRASH_ITEM_NOT_FOUND",
          `Trashed instance '${cleanTrashId}' not found in '.prism-mcp-trash/'.`,
          "Call list_trashed_instances to inspect available trash_id entries."
        );
      }
      chosen = found;
    } else {
      chosen = entries[0];
    }

    const customName = options.newName?.replace(/[\r\n\0]+/g, " ").trim().slice(0, 128);
    if (options.newName !== undefined && !customName) {
      throw new PrismMcpError("INVALID_INSTANCE_NAME", "new_name must not be empty.");
    }
    const finalName = customName || chosen.name;
    const targetId = customName
      ? this.deriveSafeInstanceId(customName)
      : this.deriveSafeInstanceId(chosen.original_id);
    this.checkInstanceIdCollision(targetId);

    const primaryDir = this.getPrimaryInstanceDir();
    this.assertWritePath(primaryDir);
    const destRoot = this.assertWritePath(path.join(primaryDir, targetId));
    const dryRun = options.dryRun ?? true;

    if (dryRun) {
      return {
        dry_run: true,
        restored: false,
        trash_id: chosen.trash_id,
        trash_path: chosen.trash_path,
        target_instance_id: targetId,
        target_instance_root: destRoot,
        name: finalName,
        mc_version: chosen.mc_version,
        loader: chosen.loader,
      };
    }

    this.checkInstanceIdCollision(targetId);
    this.movePathSafely(chosen.trash_path, destRoot, "restore");

    if (customName) {
      const cfgPath = this.assertWritePath(path.join(destRoot, "instance.cfg"));
      if (fs.existsSync(cfgPath)) {
        const doc = parseIni(fs.readFileSync(cfgPath, "utf8"));
        setIniValue(doc, "name", finalName, "General");
        this.writeFileAtomic(cfgPath, serializeIni(doc, true));
      }
    }

    return {
      dry_run: false,
      restored: true,
      trash_id: chosen.trash_id,
      trash_path: chosen.trash_path,
      target_instance_id: targetId,
      target_instance_root: destRoot,
      name: finalName,
      mc_version: chosen.mc_version,
      loader: chosen.loader,
    };
  }

  private writeFileAtomic(filePath: string, content: string | Buffer): void {
    this.assertWritePath(filePath);
    const parent = path.dirname(filePath);
    fs.mkdirSync(parent, { recursive: true });
    const tmpPath = this.assertWritePath(path.join(parent, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`));
    try {
      fs.writeFileSync(tmpPath, content);
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private getInstgroupsPaths(): { readPath: string | null; writePath: string } {
    const primaryDir = this.getPrimaryInstanceDir();
    const mainGroups = path.join(this.config.dataDir, "instgroups.json");
    const legacyGroups = path.join(primaryDir, "instgroups.json");
    const readPath = fs.existsSync(mainGroups) ? mainGroups : fs.existsSync(legacyGroups) ? legacyGroups : null;
    return { readPath, writePath: this.assertWritePath(mainGroups) };
  }

  private readInstgroupsDoc(): {
    root: Record<string, unknown>;
    groups: Record<string, { hidden: boolean; icon: string; instances: string[] }>;
    writePath: string;
  } {
    const { readPath, writePath } = this.getInstgroupsPaths();
    if (!readPath) {
      return { root: { formatVersion: "1", groups: {} }, groups: {}, writePath };
    }
    this.assertReadPath(readPath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(readPath, "utf8"));
    } catch (err) {
      throw new PrismMcpError(
        "INVALID_INSTGROUPS",
        `Failed to parse instgroups.json: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PrismMcpError("INVALID_INSTGROUPS", "instgroups.json root must be a JSON object.");
    }
    const root = parsed as Record<string, unknown>;
    if (root.formatVersion !== undefined && Number(root.formatVersion) !== 1) {
      throw new PrismMcpError(
        "INVALID_INSTGROUPS",
        `Unsupported instgroups.json formatVersion: ${String(root.formatVersion)}`
      );
    }
    const rawGroups = (root.groups && typeof root.groups === "object" && !Array.isArray(root.groups)
      ? root.groups
      : {}) as Record<string, unknown>;
    const groups: Record<string, { hidden: boolean; icon: string; instances: string[] }> = {};
    for (const [name, val] of Object.entries(rawGroups)) {
      if (!name || !val || typeof val !== "object" || Array.isArray(val)) continue;
      const gObj = val as Record<string, unknown>;
      const instances = Array.isArray(gObj.instances)
        ? Array.from(new Set(gObj.instances.filter((x): x is string => typeof x === "string" && x.length > 0)))
        : [];
      groups[name] = {
        hidden: gObj.hidden === true,
        icon: typeof gObj.icon === "string" ? gObj.icon : "",
        instances,
      };
    }
    return { root, groups, writePath };
  }

  listInstanceGroups(): {
    groups_file: string;
    total_groups: number;
    groups: InstanceGroupEntry[];
    ungrouped_instances: string[];
  } {
    const { groups, writePath } = this.readInstgroupsDoc();
    const assigned = new Set<string>();
    const groupEntries: InstanceGroupEntry[] = Object.entries(groups)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, g]) => {
        for (const id of g.instances) assigned.add(id);
        return {
          name,
          hidden: g.hidden,
          icon: g.icon,
          instances: [...g.instances],
          instance_count: g.instances.length,
        };
      });

    const ungrouped = this.discoverInstances()
      .map((d) => d.summary.id)
      .filter((id) => !assigned.has(id));

    return {
      groups_file: writePath,
      total_groups: groupEntries.length,
      groups: groupEntries,
      ungrouped_instances: ungrouped,
    };
  }

  manageInstanceGroups(options: {
    action: "create_group" | "rename_group" | "delete_group" | "assign_instance" | "unassign_instance";
    group?: string;
    newGroup?: string;
    instanceId?: string;
    hidden?: boolean;
    icon?: string;
    dryRun?: boolean;
  }): {
    dry_run: boolean;
    changed: boolean;
    action: string;
    groups_file: string;
    group?: string;
    new_group?: string;
    instance_id?: string;
    previous_group?: string | null;
    groups: InstanceGroupEntry[];
  } {
    const dryRun = options.dryRun ?? true;
    const { root, groups, writePath } = this.readInstgroupsDoc();

    const cleanGroup = options.group?.trim();
    const cleanNewGroup = options.newGroup?.trim();
    let changed = false;
    let resolvedInstId: string | undefined;
    let previousGroup: string | null | undefined;

    if (options.action === "create_group") {
      if (!cleanGroup) throw new PrismMcpError("INVALID_ARGS", "group name must not be empty for create_group.");
      if (Object.prototype.hasOwnProperty.call(groups, cleanGroup)) {
        throw new PrismMcpError("GROUP_EXISTS", `Instance group '${cleanGroup}' already exists.`);
      }
      groups[cleanGroup] = {
        hidden: options.hidden ?? false,
        icon: options.icon ?? "",
        instances: [],
      };
      changed = true;
    } else if (options.action === "rename_group") {
      if (!cleanGroup || !cleanNewGroup) {
        throw new PrismMcpError("INVALID_ARGS", "Both group and new_group are required for rename_group.");
      }
      if (!Object.prototype.hasOwnProperty.call(groups, cleanGroup)) {
        throw new PrismMcpError("GROUP_NOT_FOUND", `Instance group '${cleanGroup}' not found.`);
      }
      if (cleanGroup !== cleanNewGroup) {
        if (Object.prototype.hasOwnProperty.call(groups, cleanNewGroup)) {
          throw new PrismMcpError("GROUP_EXISTS", `Target instance group '${cleanNewGroup}' already exists.`);
        }
        groups[cleanNewGroup] = groups[cleanGroup];
        delete groups[cleanGroup];
        changed = true;
      }
    } else if (options.action === "delete_group") {
      if (!cleanGroup) throw new PrismMcpError("INVALID_ARGS", "group name is required for delete_group.");
      if (!Object.prototype.hasOwnProperty.call(groups, cleanGroup)) {
        throw new PrismMcpError("GROUP_NOT_FOUND", `Instance group '${cleanGroup}' not found.`);
      }
      delete groups[cleanGroup];
      changed = true;
    } else if (options.action === "assign_instance") {
      if (!cleanGroup || !options.instanceId) {
        throw new PrismMcpError("INVALID_ARGS", "Both instance_id and group are required for assign_instance.");
      }
      const inst = this.resolveInstance(options.instanceId);
      resolvedInstId = inst.summary.id;
      previousGroup = null;
      for (const [gName, gData] of Object.entries(groups)) {
        if (gData.instances.includes(resolvedInstId)) {
          previousGroup = gName;
          if (gName !== cleanGroup) {
            gData.instances = gData.instances.filter((id) => id !== resolvedInstId);
            changed = true;
          }
        }
      }
      if (!Object.prototype.hasOwnProperty.call(groups, cleanGroup)) {
        groups[cleanGroup] = {
          hidden: options.hidden ?? false,
          icon: options.icon ?? "",
          instances: [],
        };
        changed = true;
      }
      if (!groups[cleanGroup].instances.includes(resolvedInstId)) {
        groups[cleanGroup].instances.push(resolvedInstId);
        changed = true;
      }
    } else if (options.action === "unassign_instance") {
      if (!options.instanceId) {
        throw new PrismMcpError("INVALID_ARGS", "instance_id is required for unassign_instance.");
      }
      const inst = this.resolveInstance(options.instanceId);
      resolvedInstId = inst.summary.id;
      previousGroup = null;
      for (const [gName, gData] of Object.entries(groups)) {
        if (cleanGroup && gName !== cleanGroup) continue;
        if (gData.instances.includes(resolvedInstId)) {
          previousGroup = gName;
          gData.instances = gData.instances.filter((id) => id !== resolvedInstId);
          changed = true;
        }
      }
    }

    if (!dryRun && changed) {
      const nextDoc: Record<string, unknown> = {
        ...root,
        formatVersion: "1",
        groups,
      };
      this.writeFileAtomic(writePath, JSON.stringify(nextDoc, null, 4) + "\n");
    }

    const summaryGroups: InstanceGroupEntry[] = Object.entries(groups)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, g]) => ({
        name,
        hidden: g.hidden,
        icon: g.icon,
        instances: [...g.instances],
        instance_count: g.instances.length,
      }));

    return {
      dry_run: dryRun,
      changed,
      action: options.action,
      groups_file: writePath,
      ...(cleanGroup !== undefined ? { group: cleanGroup } : {}),
      ...(cleanNewGroup !== undefined ? { new_group: cleanNewGroup } : {}),
      ...(resolvedInstId !== undefined ? { instance_id: resolvedInstId } : {}),
      ...(previousGroup !== undefined ? { previous_group: previousGroup } : {}),
      groups: summaryGroups,
    };
  }

  private replaceInstanceIdInGroups(oldId: string, newId: string): boolean {
    if (oldId === newId) return false;
    const primaryDir = this.getPrimaryInstanceDir();
    const mainGroups = path.join(this.config.dataDir, "instgroups.json");
    const legacyGroups = path.join(primaryDir, "instgroups.json");
    const filePath = fs.existsSync(mainGroups) ? mainGroups : fs.existsSync(legacyGroups) ? legacyGroups : null;
    if (!filePath) return false;

    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (Number(raw.formatVersion) !== 1 || !raw.groups || typeof raw.groups !== "object") return false;
    const groups = raw.groups as Record<string, Record<string, unknown>>;
    let changed = false;
    for (const g of Object.values(groups)) {
      if (!g || !Array.isArray(g.instances)) continue;
      const updated = (g.instances as unknown[]).map((x) => {
        if (x === oldId) {
          changed = true;
          return newId;
        }
        return x;
      });
      g.instances = Array.from(new Set(updated));
    }
    if (changed) {
      this.writeFileAtomic(filePath, JSON.stringify(raw, null, 4) + "\n");
    }
    return changed;
  }

  private copyDirFiltered(
    srcDir: string,
    destDir: string,
    excludedRelPrefixes: ReadonlySet<string>,
    relPrefix = ""
  ): { filesCopied: number; skippedSymlinks: number } {
    fs.mkdirSync(destDir, { recursive: true });
    let filesCopied = 0;
    let skippedSymlinks = 0;

    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const relLower = rel.toLowerCase();
      if (excludedRelPrefixes.has(relLower)) continue;

      if (entry.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }

      const srcChild = path.join(srcDir, entry.name);
      const destChild = this.assertWritePath(path.join(destDir, entry.name));

      if (entry.isDirectory()) {
        const sub = this.copyDirFiltered(srcChild, destChild, excludedRelPrefixes, rel);
        filesCopied += sub.filesCopied;
        skippedSymlinks += sub.skippedSymlinks;
      } else if (entry.isFile()) {
        fs.copyFileSync(srcChild, destChild);
        filesCopied++;
      }
    }

    return { filesCopied, skippedSymlinks };
  }

  copyInstance(
    sourceInstanceId: string,
    options: {
      newName: string;
      includeSaves?: boolean;
      includeScreenshots?: boolean;
      includeLogs?: boolean;
      keepPlaytime?: boolean;
      dryRun?: boolean;
    }
  ): {
    dry_run: boolean;
    copied: boolean;
    source_instance_id: string;
    target_instance_id: string;
    target_name: string;
    target_instance_root: string;
    uuid?: string;
    options: {
      include_saves: boolean;
      include_screenshots: boolean;
      include_logs: boolean;
      keep_playtime: boolean;
    };
    excluded_paths: string[];
    files_copied?: number;
    skipped_symlinks?: number;
  } {
    const inst = this.resolveInstance(sourceInstanceId);
    this.assertReadPath(inst.instanceRoot);

    const displayName = options.newName.replace(/[\r\n\0]+/g, " ").trim().slice(0, 128);
    if (!displayName) {
      throw new PrismMcpError("INVALID_INSTANCE_NAME", "new_name must not be empty.");
    }

    const targetId = this.deriveSafeInstanceId(displayName);
    this.checkInstanceIdCollision(targetId);

    const primaryDir = this.getPrimaryInstanceDir();
    this.assertWritePath(primaryDir);
    const targetRoot = this.assertWritePath(path.join(primaryDir, targetId));

    const includeSaves = options.includeSaves ?? true;
    const includeScreenshots = options.includeScreenshots ?? true;
    const includeLogs = options.includeLogs ?? true;
    const keepPlaytime = options.keepPlaytime ?? true;
    const dryRun = options.dryRun ?? true;

    const gameFolderName = path.basename(inst.gameRoot);
    const excluded = new Set<string>([".tmp"]);
    const excludedDisplay: string[] = [];
    if (!includeSaves) {
      excluded.add(`${gameFolderName}/saves`.toLowerCase());
      excludedDisplay.push(`${gameFolderName}/saves`);
    }
    if (!includeScreenshots) {
      excluded.add(`${gameFolderName}/screenshots`.toLowerCase());
      excludedDisplay.push(`${gameFolderName}/screenshots`);
    }
    if (!includeLogs) {
      excluded.add(`${gameFolderName}/logs`.toLowerCase());
      excluded.add(`${gameFolderName}/crash-reports`.toLowerCase());
      excludedDisplay.push(`${gameFolderName}/logs`, `${gameFolderName}/crash-reports`);
    }

    if (dryRun) {
      return {
        dry_run: true,
        copied: false,
        source_instance_id: inst.summary.id,
        target_instance_id: targetId,
        target_name: displayName,
        target_instance_root: targetRoot,
        options: {
          include_saves: includeSaves,
          include_screenshots: includeScreenshots,
          include_logs: includeLogs,
          keep_playtime: keepPlaytime,
        },
        excluded_paths: excludedDisplay,
      };
    }

    const tmpBase = this.assertWritePath(path.join(primaryDir, ".tmp"));
    const stagingDir = this.assertWritePath(path.join(tmpBase, `prism-mcp-copy-${crypto.randomUUID()}`));
    const newUuid = crypto.randomUUID().replace(/-/g, "");

    try {
      const { filesCopied, skippedSymlinks } = this.copyDirFiltered(inst.instanceRoot, stagingDir, excluded);
      const stagedCfgPath = path.join(stagingDir, "instance.cfg");
      const doc = fs.existsSync(stagedCfgPath)
        ? parseIni(fs.readFileSync(stagedCfgPath, "utf8"))
        : parseIni("[General]\n");
      setIniValue(doc, "name", displayName, "General");
      setIniValue(doc, "uuid", newUuid, "General");
      removeIniKeys(doc, new Set(["shortcuts"]));
      if (!keepPlaytime) {
        setIniValue(doc, "lastLaunchTime", "0", "General");
        setIniValue(doc, "totalTimePlayed", "0", "General");
        setIniValue(doc, "lastTimePlayed", "0", "General");
      }
      fs.writeFileSync(stagedCfgPath, serializeIni(doc, true), "utf8");

      this.checkInstanceIdCollision(targetId);
      fs.renameSync(stagingDir, targetRoot);

      return {
        dry_run: false,
        copied: true,
        source_instance_id: inst.summary.id,
        target_instance_id: targetId,
        target_name: displayName,
        target_instance_root: targetRoot,
        uuid: newUuid,
        options: {
          include_saves: includeSaves,
          include_screenshots: includeScreenshots,
          include_logs: includeLogs,
          keep_playtime: keepPlaytime,
        },
        excluded_paths: excludedDisplay,
        files_copied: filesCopied,
        skipped_symlinks: skippedSymlinks,
      };
    } catch (err) {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  renameInstance(
    instanceId: string,
    options: {
      newName: string;
      renameFolder?: boolean;
      dryRun?: boolean;
    }
  ): {
    dry_run: boolean;
    renamed: boolean;
    changed: boolean;
    old_instance_id: string;
    new_instance_id: string;
    old_name: string;
    new_name: string;
    old_instance_root: string;
    new_instance_root: string;
    folder_renamed: boolean;
    groups_updated: boolean;
  } {
    const inst = this.resolveInstance(instanceId);
    this.assertInstanceWritable(inst);

    const displayName = options.newName.replace(/[\r\n\0]+/g, " ").trim().slice(0, 128);
    if (!displayName) {
      throw new PrismMcpError("INVALID_INSTANCE_NAME", "new_name must not be empty.");
    }

    const renameFolder = options.renameFolder ?? true;
    const dryRun = options.dryRun ?? true;
    const oldId = inst.summary.id;
    const oldRoot = inst.instanceRoot;
    const parentDir = path.dirname(oldRoot);

    let newId = oldId;
    let newRoot = oldRoot;
    if (renameFolder) {
      newId = this.deriveSafeInstanceId(displayName);
      newRoot = this.assertWritePath(path.join(parentDir, newId));
      if (newId !== oldId) {
        const isCaseOnlyRename =
          newId.toLowerCase() === oldId.toLowerCase() &&
          path.dirname(newRoot) === parentDir;
        if (!isCaseOnlyRename) {
          this.checkInstanceIdCollision(newId);
        } else {
          // Check collision in other instance dirs (excluding this instance's own directory)
          for (const d of this.getInstanceDirs()) {
            const candidate = path.join(d.dir, newId);
            if (path.normalize(d.dir) !== path.normalize(parentDir) && fs.existsSync(candidate)) {
              throw new PrismMcpError(
                "INSTANCE_EXISTS",
                `Instance folder '${newId}' already exists at '${candidate}'.`
              );
            }
          }
        }
      }
    }

    const nameChanged = inst.summary.name !== displayName;
    const folderChanged = oldRoot !== newRoot;
    const changed = nameChanged || folderChanged;

    if (dryRun || !changed) {
      return {
        dry_run: dryRun,
        renamed: !dryRun && changed,
        changed,
        old_instance_id: oldId,
        new_instance_id: newId,
        old_name: inst.summary.name,
        new_name: displayName,
        old_instance_root: oldRoot,
        new_instance_root: newRoot,
        folder_renamed: folderChanged,
        groups_updated: false,
      };
    }

    if (nameChanged) {
      const cfgPath = this.assertWritePath(path.join(oldRoot, "instance.cfg"));
      const doc = fs.existsSync(cfgPath) ? parseIni(fs.readFileSync(cfgPath, "utf8")) : parseIni("[General]\n");
      setIniValue(doc, "name", displayName, "General");
      this.writeFileAtomic(cfgPath, serializeIni(doc, true));
    }

    if (folderChanged) {
      if (newId.toLowerCase() === oldId.toLowerCase()) {
        const hopRoot = this.assertWritePath(path.join(parentDir, `.rename-hop-${crypto.randomUUID()}`));
        fs.renameSync(oldRoot, hopRoot);
        try {
          fs.renameSync(hopRoot, newRoot);
        } catch (err) {
          fs.renameSync(hopRoot, oldRoot);
          throw err;
        }
      } else {
        fs.renameSync(oldRoot, newRoot);
      }
    }

    const groupsUpdated = folderChanged ? this.replaceInstanceIdInGroups(oldId, newId) : false;

    return {
      dry_run: false,
      renamed: true,
      changed: true,
      old_instance_id: oldId,
      new_instance_id: newId,
      old_name: inst.summary.name,
      new_name: displayName,
      old_instance_root: oldRoot,
      new_instance_root: newRoot,
      folder_renamed: folderChanged,
      groups_updated: groupsUpdated,
    };
  }

  getInstanceNotes(instanceId: string): {
    instance_id: string;
    notes: string;
    instance_cfg_notes: string;
    notes_txt_exists: boolean;
    notes_txt: string | null;
  } {
    const inst = this.resolveInstance(instanceId);
    const cfgNotes = inst.configMap.notes ?? "";
    const notesTxtPath = this.assertReadPath(path.join(inst.instanceRoot, "notes.txt"));
    let notesTxt: string | null = null;
    let notesTxtExists = false;
    if (fs.existsSync(notesTxtPath) && fs.statSync(notesTxtPath).isFile()) {
      notesTxtExists = true;
      notesTxt = fs.readFileSync(notesTxtPath, "utf8");
    }
    return {
      instance_id: inst.summary.id,
      notes: cfgNotes || notesTxt || "",
      instance_cfg_notes: cfgNotes,
      notes_txt_exists: notesTxtExists,
      notes_txt: notesTxt,
    };
  }

  updateInstanceNotes(
    instanceId: string,
    options: {
      notes: string;
      storage?: "both" | "instance_cfg" | "notes_txt";
      dryRun?: boolean;
    }
  ): {
    dry_run: boolean;
    updated: boolean;
    instance_id: string;
    storage: "both" | "instance_cfg" | "notes_txt";
    notes_length: number;
    updated_files: string[];
  } {
    const inst = this.resolveInstance(instanceId);
    this.assertInstanceWritable(inst);
    const storage = options.storage ?? "both";
    const dryRun = options.dryRun ?? true;

    const cfgPath = this.assertWritePath(path.join(inst.instanceRoot, "instance.cfg"));
    const notesTxtPath = this.assertWritePath(path.join(inst.instanceRoot, "notes.txt"));
    const targets: string[] = [];
    if (storage === "both" || storage === "instance_cfg") targets.push(cfgPath);
    if (storage === "both" || storage === "notes_txt") targets.push(notesTxtPath);

    if (!dryRun) {
      if (storage === "both" || storage === "instance_cfg") {
        const doc = fs.existsSync(cfgPath) ? parseIni(fs.readFileSync(cfgPath, "utf8")) : parseIni("[General]\n");
        setIniValue(doc, "notes", options.notes, "General");
        this.writeFileAtomic(cfgPath, serializeIni(doc, true));
      }
      if (storage === "both" || storage === "notes_txt") {
        this.writeFileAtomic(notesTxtPath, options.notes);
      }
    }

    return {
      dry_run: dryRun,
      updated: !dryRun,
      instance_id: inst.summary.id,
      storage,
      notes_length: options.notes.length,
      updated_files: targets,
    };
  }

  private assertNoSymlinkInside(rootDir: string, targetPath: string): void {
    const rel = path.relative(rootDir, targetPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
    let cur = rootDir;
    for (const seg of rel.split(path.sep)) {
      if (!seg || seg === ".") continue;
      cur = path.join(cur, seg);
      if (!fs.existsSync(cur)) break;
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new PrismMcpError("PATH_TRAVERSAL", `Symbolic link encountered inside config directory at '${cur}'.`);
      }
    }
  }

  private resolveModConfigPath(
    inst: DiscoveredInstance,
    relativePath: string,
    forWrite: boolean
  ): { configDir: string; fullPath: string; normalizedRel: string; ext: string } {
    const clean = relativePath.trim();
    if (!clean || clean.includes("\0") || path.isAbsolute(clean) || /^[a-zA-Z]:/.test(clean)) {
      throw new PrismMcpError("PATH_TRAVERSAL", `Config file path '${relativePath}' must be relative to minecraft/config/.`);
    }
    const segments = clean.split(/[\\/]+/);
    if (segments.some((s) => s === "" || s === "." || s === "..")) {
      throw new PrismMcpError("PATH_TRAVERSAL", `Invalid relative config path '${relativePath}'.`);
    }
    const normalizedRel = segments.join("/");
    const ext = path.extname(normalizedRel).toLowerCase();
    if (!ALLOWED_MOD_CONFIG_EXTENSIONS.has(ext)) {
      throw new PrismMcpError(
        "UNSUPPORTED_CONFIG_TYPE",
        `Unsupported config file extension '${ext || "(none)"}'. Allowed: ${Array.from(ALLOWED_MOD_CONFIG_EXTENSIONS).join(", ")}.`
      );
    }

    const configDir = path.join(inst.gameRoot, "config");
    const candidate = path.resolve(configDir, ...segments);
    const guarded = forWrite
      ? this.assertWritePath(assertWithinRoots(candidate, [configDir]))
      : this.assertReadPath(assertWithinRoots(candidate, [configDir]));
    this.assertNoSymlinkInside(configDir, guarded);
    return { configDir, fullPath: guarded, normalizedRel, ext };
  }

  listModConfigs(
    instanceId: string,
    options: { search?: string } = {}
  ): ModConfigFileEntry[] {
    const inst = this.resolveInstance(instanceId);
    const configDir = path.join(inst.gameRoot, "config");
    this.assertReadPath(configDir);
    if (!fs.existsSync(configDir)) return [];

    const searchLower = options.search?.trim().toLowerCase();
    const out: ModConfigFileEntry[] = [];

    const walk = (dir: string, relPrefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full, rel);
          continue;
        }
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (!ALLOWED_MOD_CONFIG_EXTENSIONS.has(ext)) continue;
        if (searchLower && !rel.toLowerCase().includes(searchLower)) continue;
        const st = fs.statSync(full);
        out.push({
          relative_path: rel,
          extension: ext,
          size_bytes: st.size,
          modified_ms: Math.floor(st.mtimeMs),
        });
      }
    };

    walk(configDir, "");
    out.sort((a, b) => a.relative_path.localeCompare(b.relative_path));
    return out;
  }

  readModConfig(
    instanceId: string,
    relativePath: string,
    maxBytes = 262144
  ): {
    instance_id: string;
    file: string;
    extension: string;
    size_bytes: number;
    truncated: boolean;
    redactions_applied: number;
    content: string;
  } {
    const inst = this.resolveInstance(instanceId);
    const { fullPath, normalizedRel, ext } = this.resolveModConfigPath(inst, relativePath, false);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new PrismMcpError(
        "FILE_NOT_FOUND",
        `Config file '${normalizedRel}' not found in '${inst.summary.id}'.`,
        "Call list_mod_configs to see available config files."
      );
    }
    const stat = fs.statSync(fullPath);
    const cap = Math.min(Math.max(maxBytes, 256), MAX_CONFIG_READ_BYTES);
    let rawText: string;
    let truncated = false;
    if (stat.size > cap) {
      const buf = Buffer.allocUnsafe(cap);
      const fd = fs.openSync(fullPath, "r");
      try {
        fs.readSync(fd, buf, 0, cap, 0);
      } finally {
        fs.closeSync(fd);
      }
      rawText = buf.toString("utf8");
      truncated = true;
    } else {
      rawText = fs.readFileSync(fullPath, "utf8");
    }
    const redacted = redactLogText(rawText);
    return {
      instance_id: inst.summary.id,
      file: normalizedRel,
      extension: ext,
      size_bytes: stat.size,
      truncated,
      redactions_applied: redacted.redactionsApplied,
      content: redacted.text,
    };
  }

  writeModConfig(
    instanceId: string,
    relativePath: string,
    options: {
      content: string;
      createIfMissing?: boolean;
      validateSyntax?: boolean;
      dryRun?: boolean;
    }
  ): {
    dry_run: boolean;
    written: boolean;
    created: boolean;
    instance_id: string;
    file: string;
    path: string;
    bytes: number;
    backup_trash_path?: string;
  } {
    const inst = this.resolveInstance(instanceId);
    this.assertInstanceWritable(inst);
    const { fullPath, normalizedRel, ext } = this.resolveModConfigPath(inst, relativePath, true);
    const exists = fs.existsSync(fullPath);
    if (exists && !fs.statSync(fullPath).isFile()) {
      throw new PrismMcpError("INVALID_TARGET", `'${fullPath}' exists and is not a regular file.`);
    }
    if (!exists && options.createIfMissing === false) {
      throw new PrismMcpError("FILE_NOT_FOUND", `Config file '${normalizedRel}' does not exist and create_if_missing=false.`);
    }
    const byteLen = Buffer.byteLength(options.content, "utf8");
    if (byteLen > MAX_CONFIG_READ_BYTES) {
      throw new PrismMcpError("CONFIG_TOO_LARGE", `Config content (${byteLen} bytes) exceeds 1 MiB safety limit.`);
    }

    if (options.validateSyntax ?? true) {
      if (ext === ".json") {
        try {
          JSON.parse(options.content);
        } catch (err) {
          throw new PrismMcpError(
            "INVALID_CONFIG_SYNTAX",
            `Invalid JSON in '${normalizedRel}': ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else if (ext === ".toml") {
        try {
          parseToml(options.content);
        } catch (err) {
          throw new PrismMcpError(
            "INVALID_CONFIG_SYNTAX",
            `Invalid TOML in '${normalizedRel}': ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    const dryRun = options.dryRun ?? true;
    if (dryRun) {
      return {
        dry_run: true,
        written: false,
        created: !exists,
        instance_id: inst.summary.id,
        file: normalizedRel,
        path: fullPath,
        bytes: byteLen,
      };
    }

    let backupTrashPath: string | undefined;
    if (exists) {
      const trashDir = this.allocateTrashDir(`cfg-${path.basename(fullPath)}`);
      backupTrashPath = this.assertWritePath(path.join(trashDir, path.basename(fullPath)));
      fs.mkdirSync(trashDir, { recursive: true });
      fs.copyFileSync(fullPath, backupTrashPath);
    }

    this.writeFileAtomic(fullPath, options.content);
    return {
      dry_run: false,
      written: true,
      created: !exists,
      instance_id: inst.summary.id,
      file: normalizedRel,
      path: fullPath,
      bytes: byteLen,
      ...(backupTrashPath ? { backup_trash_path: backupTrashPath } : {}),
    };
  }

  async exportModList(
    instanceId: string,
    options: {
      format?: "markdown" | "json" | "csv" | "plaintext";
      folder?: "mods" | "coremods" | "nilmods";
      enabledOnly?: boolean;
      includeUrl?: boolean;
      includeVersion?: boolean;
      includeFilename?: boolean;
    } = {}
  ): Promise<{
    instance_id: string;
    instance_name: string;
    folder: string;
    format: "markdown" | "json" | "csv" | "plaintext";
    enabled_only: boolean;
    mod_count: number;
    content: string;
  }> {
    const inst = this.resolveInstance(instanceId);
    const folder = options.folder ?? "mods";
    const format = options.format ?? "markdown";
    const enabledOnly = options.enabledOnly ?? false;
    const includeUrl = options.includeUrl ?? true;
    const includeVersion = options.includeVersion ?? true;
    const includeFilename = options.includeFilename ?? true;

    const mods = await this.listMods(inst.summary.id, folder, { enabledOnly });
    const pwEntries = this.listPackwizEntries(path.join(inst.gameRoot, folder), folder);
    const slugByFile = new Map<string, string>();
    for (const pw of pwEntries) {
      if (pw.meta.provider === "modrinth") {
        if (pw.installedFilename) slugByFile.set(pw.installedFilename, pw.slug);
        if (pw.meta.filename) slugByFile.set(pw.meta.filename, pw.slug);
      }
    }

    const rows = mods.map((m) => {
      const displayName = m.name ?? m.base_name;
      const slug = slugByFile.get(m.filename) ?? (m.project_id && m.platform === "modrinth" ? m.project_id : undefined);
      const url = slug && m.platform === "modrinth" ? `https://modrinth.com/mod/${slug}` : "";
      const version = m.version ?? "";
      return {
        name: displayName,
        url,
        version,
        filename: m.filename,
        mod_id: m.mod_id,
        enabled: m.enabled,
        platform: m.platform,
        project_id: m.project_id,
      };
    });

    let content = "";
    if (format === "markdown") {
      const escMd = (s: string) => s.replace(/([\\`*_{}[\]()#+!|.-])/g, "\\$1");
      content = rows
        .map((r) => {
          let namePart = escMd(r.name);
          if (includeUrl && r.url) namePart = `[${namePart}](${r.url})`;
          let line = `- ${namePart}`;
          if (includeVersion && r.version) line += ` [${escMd(r.version)}]`;
          if (includeFilename) line += ` (${escMd(r.filename)})`;
          return line;
        })
        .join("\n");
    } else if (format === "plaintext") {
      content = rows
        .map((r) => {
          let line = r.name;
          if (includeUrl && r.url) line += ` (${r.url})`;
          if (includeVersion && r.version) line += ` [${r.version}]`;
          if (includeFilename) line += ` (${r.filename})`;
          return line;
        })
        .join("\n");
    } else if (format === "json") {
      const jsonItems = rows.map((r) => {
        const obj: Record<string, unknown> = { name: r.name, enabled: r.enabled };
        if (includeUrl && r.url) obj.url = r.url;
        if (includeVersion && r.version) obj.version = r.version;
        if (includeFilename) obj.filename = r.filename;
        if (r.mod_id) obj.mod_id = r.mod_id;
        if (r.platform) obj.platform = r.platform;
        if (r.project_id) obj.project_id = r.project_id;
        return obj;
      });
      content = JSON.stringify(jsonItems, null, 2);
    } else {
      const csvCell = (val: string) => (/[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val);
      const headers = ["Name"];
      if (includeVersion) headers.push("Version");
      if (includeUrl) headers.push("URL");
      if (includeFilename) headers.push("Filename");
      const lines = [headers.join(",")];
      for (const r of rows) {
        const cols = [csvCell(r.name)];
        if (includeVersion) cols.push(csvCell(r.version));
        if (includeUrl) cols.push(csvCell(r.url));
        if (includeFilename) cols.push(csvCell(r.filename));
        lines.push(cols.join(","));
      }
      content = lines.join("\n");
    }

    return {
      instance_id: inst.summary.id,
      instance_name: inst.summary.name,
      folder,
      format,
      enabled_only: enabledOnly,
      mod_count: rows.length,
      content,
    };
  }

  exportModpack(options: {
    instanceId: string;
    outputPath?: string;
    name?: string;
    version?: string;
    summary?: string;
    optionalFiles?: boolean;
    includeSaves?: boolean;
    overwrite?: boolean;
    allowedDownloadHosts: ReadonlySet<string>;
    maxArchiveBytes?: number;
    dryRun?: boolean;
  }): {
    dry_run: boolean;
    exported: boolean;
    instance_id: string;
    output_path: string;
    existing_output_exists: boolean;
    pack_name: string;
    version_id: string;
    summary: string;
    dependencies: Record<string, string>;
    indexed_file_count: number;
    override_file_count: number;
    total_override_bytes: number;
    size_bytes?: number;
    sha512?: string;
    replaced_trash_path?: string;
    indexed_files: Array<{ path: string; size_bytes: number; env: { client: string; server: string } }>;
  } {
    const inst = this.resolveInstance(options.instanceId);
    this.assertReadPath(inst.gameRoot);

    const packName = options.name?.trim() || inst.summary.name;
    const versionId = options.version?.trim() || "1.0.0";
    const summary = options.summary?.trim() || "";
    const optionalFiles = options.optionalFiles ?? true;
    const includeSaves = options.includeSaves ?? false;
    const overwrite = options.overwrite ?? false;
    const maxArchiveBytes = options.maxArchiveBytes ?? 256 * 1024 * 1024;
    const dryRun = options.dryRun ?? true;

    let destPath: string;
    if (options.outputPath?.trim()) {
      const rawOut = options.outputPath.trim();
      const resolvedOut = path.isAbsolute(rawOut)
        ? path.resolve(rawOut)
        : path.resolve(this.config.dataDir, rawOut);
      destPath = this.assertWritePath(resolvedOut);
    } else {
      const defaultName = `${derivePackwizSlug(inst.summary.id)}-${derivePackwizSlug(versionId)}.mrpack`;
      destPath = this.assertWritePath(path.join(this.config.dataDir, "exports", defaultName));
    }

    if (!destPath.toLowerCase().endsWith(".mrpack")) {
      throw new PrismMcpError("INVALID_ARGS", `Modpack export output_path must end with '.mrpack' (got '${destPath}').`);
    }
    const existingOutput = fs.existsSync(destPath);
    if (existingOutput && !fs.statSync(destPath).isFile()) {
      throw new PrismMcpError("INVALID_TARGET", `Export path '${destPath}' exists and is not a regular file.`);
    }
    if (!dryRun && existingOutput && !overwrite) {
      throw new PrismMcpError(
        "FILE_EXISTS",
        `Export archive '${destPath}' already exists.`,
        "Pass overwrite=true to trash the existing archive and write the replacement."
      );
    }

    const dependencies: Record<string, string> = {};
    if (inst.summary.mc_version) dependencies.minecraft = inst.summary.mc_version;
    const loaderIdMap: Record<string, string> = {
      fabric: "fabric-loader",
      quilt: "quilt-loader",
      forge: "forge",
      neoforge: "neoforge",
    };
    const depLoaderKey = loaderIdMap[inst.summary.loader];
    if (depLoaderKey && inst.summary.loader_version) {
      dependencies[depLoaderKey] = inst.summary.loader_version;
    }

    const indexedFolders: ModFolderKind[] = ["mods", "coremods", "resourcepacks", "shaderpacks", "datapacks"];
    const indexedRelSet = new Set<string>();
    const mrpackFiles: Array<{
      path: string;
      hashes: { sha1: string; sha512: string };
      env: { client: string; server: string };
      downloads: string[];
      fileSize: number;
    }> = [];

    for (const folder of indexedFolders) {
      const folderDir = path.join(inst.gameRoot, folder);
      if (!fs.existsSync(folderDir)) continue;
      for (const entry of this.listPackwizEntries(folderDir, folder)) {
        if (!entry.installedFilename || !entry.meta.downloadUrl) continue;
        let urlOk = false;
        try {
          const u = new URL(entry.meta.downloadUrl);
          urlOk = u.protocol === "https:" && options.allowedDownloadHosts.has(u.hostname.toLowerCase());
        } catch {
          urlOk = false;
        }
        if (!urlOk) continue;

        const diskPath = path.join(folderDir, entry.installedFilename);
        if (!fs.existsSync(diskPath) || fs.lstatSync(diskPath).isSymbolicLink() || !fs.statSync(diskPath).isFile()) {
          continue;
        }
        const raw = fs.readFileSync(diskPath);
        const sha1 = crypto.createHash("sha1").update(raw).digest("hex");
        const sha512 = crypto.createHash("sha512").update(raw).digest("hex");
        const isDisabled = !entry.enabled && entry.installedFilename.endsWith(".disabled");
        const outFilename = optionalFiles && isDisabled ? entry.installedFilename.slice(0, -9) : entry.installedFilename;
        const relOut = `${folder}/${outFilename}`;
        const side = entry.meta.side;
        const baseEnv = optionalFiles && isDisabled ? "optional" : "required";
        const env = {
          client: side === "server" ? "unsupported" : baseEnv,
          server: side === "client" ? "unsupported" : baseEnv,
        };

        mrpackFiles.push({
          path: relOut,
          hashes: { sha1, sha512 },
          env,
          downloads: [entry.meta.downloadUrl],
          fileSize: raw.length,
        });
        indexedRelSet.add(`${folder}/${entry.installedFilename}`);
      }
    }

    const skipTopDirs = new Set(["logs", "crash-reports", ".cache", ".fabric", ".quilt", ".tmp"]);
    if (!includeSaves) skipTopDirs.add("saves");
    const overrideEntries: Array<{ name: string; content: Buffer }> = [];
    let totalOverrideBytes = 0;

    const collectOverrides = (dir: string, relPrefix: string) => {
      if (!fs.existsSync(dir)) return;
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (dirent.isSymbolicLink()) continue;
        if (dirent.name === ".DS_Store" || dirent.name.toLowerCase() === "thumbs.db") continue;
        if (dirent.name.startsWith(".prism-mcp-") || dirent.name.endsWith(".tmp")) continue;
        const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        const full = path.join(dir, dirent.name);
        if (dirent.isDirectory()) {
          if (!relPrefix && skipTopDirs.has(dirent.name)) continue;
          if (dirent.name === ".index") continue;
          collectOverrides(full, rel);
        } else if (dirent.isFile()) {
          if (dirent.name.endsWith(".pw.toml")) continue;
          if (indexedRelSet.has(rel)) continue;
          assertWithinRoots(full, [inst.gameRoot]);
          const stat = fs.statSync(full);
          totalOverrideBytes += stat.size;
          if (totalOverrideBytes > maxArchiveBytes || overrideEntries.length >= 10_000) {
            throw new PrismMcpError(
              "EXPORT_TOO_LARGE",
              `Instance overrides exceed safety cap (${maxArchiveBytes} bytes or 10,000 entries).`
            );
          }
          if (!dryRun) {
            overrideEntries.push({
              name: `overrides/${rel}`,
              content: fs.readFileSync(full),
            });
          } else {
            overrideEntries.push({ name: `overrides/${rel}`, content: Buffer.alloc(0) });
          }
        }
      }
    };
    if (fs.existsSync(inst.gameRoot)) {
      collectOverrides(inst.gameRoot, "");
    }

    if (dryRun) {
      return {
        dry_run: true,
        exported: false,
        instance_id: inst.summary.id,
        output_path: destPath,
        existing_output_exists: existingOutput,
        pack_name: packName,
        version_id: versionId,
        summary,
        dependencies,
        indexed_file_count: mrpackFiles.length,
        override_file_count: overrideEntries.length,
        total_override_bytes: totalOverrideBytes,
        indexed_files: mrpackFiles.map((f) => ({ path: f.path, size_bytes: f.fileSize, env: f.env })),
      };
    }

    const indexObj: Record<string, unknown> = {
      formatVersion: 1,
      game: "minecraft",
      versionId,
      name: packName,
      ...(summary ? { summary } : {}),
      dependencies,
      files: mrpackFiles,
    };
    const zipBuf = buildZipBuffer([
      { name: "modrinth.index.json", content: JSON.stringify(indexObj, null, 2) },
      ...overrideEntries,
    ]);
    const sha512 = crypto.createHash("sha512").update(zipBuf).digest("hex");

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmpZipPath = this.assertWritePath(path.join(path.dirname(destPath), `.prism-mcp-export-${crypto.randomUUID()}.tmp`));
    let replacedTrashPath: string | undefined;
    try {
      fs.writeFileSync(tmpZipPath, zipBuf);
      if (existingOutput && overwrite) {
        const trashDir = this.allocateTrashDir(path.basename(destPath));
        replacedTrashPath = this.assertWritePath(path.join(trashDir, path.basename(destPath)));
        this.renameIntoTrash(destPath, replacedTrashPath);
      }
      fs.renameSync(tmpZipPath, destPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpZipPath)) fs.rmSync(tmpZipPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }

    return {
      dry_run: false,
      exported: true,
      instance_id: inst.summary.id,
      output_path: destPath,
      existing_output_exists: existingOutput,
      pack_name: packName,
      version_id: versionId,
      summary,
      dependencies,
      indexed_file_count: mrpackFiles.length,
      override_file_count: overrideEntries.length,
      total_override_bytes: totalOverrideBytes,
      size_bytes: zipBuf.length,
      sha512,
      ...(replacedTrashPath ? { replaced_trash_path: replacedTrashPath } : {}),
      indexed_files: mrpackFiles.map((f) => ({ path: f.path, size_bytes: f.fileSize, env: f.env })),
    };
  }

  createInstanceAtomic(params: {
    displayName: string;
    folderId: string;
    components: MmcComponent[];
    extraCfg?: Record<string, string>;
  }): {
    instance_id: string;
    instance_root: string;
    uuid: string;
    changed_paths: string[];
  } {
    const primaryDir = this.getPrimaryInstanceDir();
    this.assertWritePath(primaryDir);
    this.checkInstanceIdCollision(params.folderId);

    const targetRoot = this.assertWritePath(path.join(primaryDir, params.folderId));
    const tmpBase = this.assertWritePath(path.join(primaryDir, ".tmp"));
    const stagingDir = this.assertWritePath(path.join(tmpBase, `prism-mcp-${crypto.randomUUID()}`));
    const uuid = crypto.randomUUID().replace(/-/g, "");

    fs.mkdirSync(stagingDir, { recursive: true });
    try {
      const cfgLines: Record<string, string> = {
        ConfigVersion: "1.3",
        InstanceType: "OneSix",
        name: params.displayName,
        uuid,
        ...(params.extraCfg ?? {}),
      };
      const doc = parseIni("[General]\n");
      for (const [k, v] of Object.entries(cfgLines)) {
        setIniValue(doc, k, v, "General");
      }

      const cfgPath = path.join(stagingDir, "instance.cfg");
      const packPath = path.join(stagingDir, "mmc-pack.json");
      const mcDir = path.join(stagingDir, "minecraft");

      fs.writeFileSync(cfgPath, serializeIni(doc, true), "utf8");
      fs.writeFileSync(
        packPath,
        serializeMmcPack({ formatVersion: 1, components: params.components }),
        "utf8"
      );
      fs.mkdirSync(mcDir, { recursive: true });

      this.checkInstanceIdCollision(params.folderId);
      fs.renameSync(stagingDir, targetRoot);

      return {
        instance_id: params.folderId,
        instance_root: targetRoot,
        uuid,
        changed_paths: [
          targetRoot,
          path.join(targetRoot, "instance.cfg"),
          path.join(targetRoot, "mmc-pack.json"),
          path.join(targetRoot, "minecraft"),
        ],
      };
    } catch (err) {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }
}
