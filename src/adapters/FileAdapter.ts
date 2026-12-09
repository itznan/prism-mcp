import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { PrismConfig } from "../config.js";
import { PrismMcpError } from "../errors.js";
import { getIniMap, getIniValue, parseIni, serializeIni, setIniValue } from "../parsers/ini.js";
import {
  extractInstanceVersions,
  KnownModLoader,
  MmcComponent,
  parseMmcPack,
  serializeMmcPack,
} from "../parsers/mmcPack.js";
import { readEmbeddedModMetadata, readPackMcmeta } from "../parsers/modArchive.js";
import { parseLevelDat, WorldGameType } from "../parsers/nbt.js";
import {
  derivePackwizSlug,
  ModrinthPackwizWriteInput,
  PackwizIndexMeta,
  parsePackwizToml,
  serializeModrinthPackwizToml,
} from "../parsers/packwiz.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { redactConfigEntries, redactLogText } from "../safety/secretGuard.js";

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

        const cfgPath = path.join(candidateRoot, "instance.cfg");
        if (!fs.existsSync(cfgPath)) continue;

        const id = entry.name;
        if (seenIds.has(id)) continue;

        let configMap: Record<string, string>;
        try {
          configMap = getIniMap(parseIni(fs.readFileSync(cfgPath, "utf8")), "General");
        } catch {
          continue;
        }

        const instType = configMap.InstanceType ?? "";
        if (instType !== "" && instType !== "OneSix") {
          continue;
        }

        let components: MmcComponent[] = [];
        let versions = { mcVersion: null as string | null, loader: "none" as KnownModLoader, loaderVersion: null as string | null };
        const packPath = path.join(candidateRoot, "mmc-pack.json");
        if (fs.existsSync(packPath)) {
          try {
            const pack = parseMmcPack(fs.readFileSync(packPath, "utf8"));
            components = pack.components;
            versions = extractInstanceVersions(pack);
          } catch {
            // Keep instance discoverable even if mmc-pack.json is missing/malformed
          }
        }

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

      if (logType === "launcher") {
        const stripped = cleanReq.replace(/^(?:launcher|logs)[\\/]+/i, "");
        const candidate = assertWithinRoots(path.resolve(appLogsDir, stripped), [appLogsDir]);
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
        const stripped = cleanReq.replace(/^crash-reports[\\/]+/i, "");
        const isHsErr = /^hs_err_pid.*\.(?:log|txt)$/i.test(stripped);
        const candidate = isHsErr
          ? assertWithinRoots(path.resolve(inst.gameRoot, stripped), [inst.gameRoot])
          : assertWithinRoots(path.resolve(crashDir, stripped), [crashDir]);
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

      // logType === "latest": allow logs/*, crash-reports/*, or hs_err_pid*.log
      const normalized = cleanReq.replace(/\\/g, "/");
      let candidate: string;
      let displayPath: string;
      if (normalized.startsWith("crash-reports/")) {
        candidate = assertWithinRoots(path.resolve(inst.gameRoot, normalized), [crashDir]);
        displayPath = normalized;
      } else if (normalized.startsWith("logs/")) {
        candidate = assertWithinRoots(path.resolve(inst.gameRoot, normalized), [logsDir]);
        displayPath = normalized;
      } else if (/^hs_err_pid.*\.(?:log|txt)$/i.test(normalized)) {
        candidate = assertWithinRoots(path.resolve(inst.gameRoot, normalized), [inst.gameRoot]);
        displayPath = normalized;
      } else {
        candidate = assertWithinRoots(path.resolve(logsDir, normalized), [logsDir]);
        displayPath = `logs/${normalized}`;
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

  private async listPackFolder(
    instanceId: string,
    folder: "resourcepacks" | "shaderpacks",
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ResourcePackEntry[]> {
    const inst = this.resolveInstance(instanceId);
    const packDir = path.join(inst.gameRoot, folder);
    this.assertReadPath(packDir);
    if (!fs.existsSync(packDir)) return [];

    // Shaderpacks store *.pw.toml directly in shaderpacks/; resourcepacks use .index/
    const indexDir = folder === "shaderpacks" ? packDir : path.join(packDir, ".index");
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

          const mcmeta = folder === "resourcepacks" ? await readPackMcmeta(fullPath, isDir) : null;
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

  private renameIntoTrash(sourcePath: string, trashDestPath: string): void {
    this.assertWritePath(sourcePath);
    this.assertWritePath(trashDestPath);
    fs.mkdirSync(path.dirname(trashDestPath), { recursive: true });
    try {
      fs.renameSync(sourcePath, trashDestPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EXDEV") {
        throw new PrismMcpError(
          "CROSS_FILESYSTEM_TRASH",
          `Cannot move '${sourcePath}' to trash '${trashDestPath}' across filesystems (EXDEV).`,
          "Keep InstanceDir on the same filesystem as PRISM_DATA_DIR or pass permanent=true with confirm_name."
        );
      }
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        throw new PrismMcpError(
          "FILE_LOCKED",
          `Failed to move '${sourcePath}' to trash (${code}): file or folder may be locked by a running game or Prism process.`,
          "Close Minecraft / Prism Launcher and retry."
        );
      }
      throw new PrismMcpError(
        "FILESYSTEM_ERROR",
        `Failed moving '${sourcePath}' to '${trashDestPath}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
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
    folder: "mods" | "coremods" | "nilmods" | "resourcepacks" | "shaderpacks" = "mods"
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
    const targetDir = path.join(inst.gameRoot, folder);
    this.assertWritePath(targetDir);

    const oldPath = this.assertWritePath(path.join(targetDir, cleanName));
    if (!fs.existsSync(oldPath)) {
      const altName = cleanName.endsWith(".disabled") ? cleanName.slice(0, -9) : `${cleanName}.disabled`;
      const altExists = fs.existsSync(path.join(targetDir, altName));
      throw new PrismMcpError(
        "FILE_NOT_FOUND",
        `File '${cleanName}' not found in '${targetDir}'.`,
        altExists ? `Did you mean '${altName}'?` : `Call list_${folder === "resourcepacks" ? "resourcepacks" : folder === "shaderpacks" ? "shaderpacks" : "mods"} to inspect filenames.`
      );
    }

    const currentlyDisabled = cleanName.endsWith(".disabled");
    const wantEnabled =
      action === "enable" ? true : action === "disable" ? false : currentlyDisabled;

    if ((wantEnabled && !currentlyDisabled) || (!wantEnabled && currentlyDisabled)) {
      return {
        instance_id: inst.summary.id,
        folder,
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
      folder,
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
    folder: "mods" | "coremods" | "nilmods" | "resourcepacks" | "shaderpacks"
  ): string {
    return folder === "shaderpacks" ? targetDir : path.join(targetDir, ".index");
  }

  writePackwizModrinthMetadata(options: {
    targetDir: string;
    folder: "mods" | "coremods" | "nilmods" | "resourcepacks" | "shaderpacks";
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

  private findAssociatedPackwizFiles(
    targetDir: string,
    folder: "mods" | "coremods" | "nilmods" | "resourcepacks" | "shaderpacks",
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
      folder?: "mods" | "coremods" | "nilmods" | "resourcepacks" | "shaderpacks";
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
    const targetDir = path.join(inst.gameRoot, folder);
    this.assertWritePath(targetDir);

    const sourcePath = this.assertWritePath(path.join(targetDir, cleanName));
    if (!fs.existsSync(sourcePath)) {
      throw new PrismMcpError(
        "FILE_NOT_FOUND",
        `File '${cleanName}' not found in '${targetDir}'.`,
        "Call list_mods / list_resourcepacks / list_shaderpacks to see exact filenames."
      );
    }
    const stat = fs.statSync(sourcePath);
    if (folder !== "resourcepacks" && folder !== "shaderpacks" && !stat.isFile()) {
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
        folder,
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
        folder,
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
      folder,
      original_path: sourcePath,
      trash_path: trashTarget,
      deleted_metadata: movedMeta,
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
