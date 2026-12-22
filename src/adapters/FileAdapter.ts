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
import { listWorlds as listWorldsImpl } from "./file/worlds.js";
import {
  derivePackwizSlug,
  ModrinthPackwizWriteInput,
  PackwizIndexMeta,
  parsePackwizToml,
  serializeModrinthPackwizToml,
  setPackwizTomlLockUpdate,
} from "../parsers/packwiz.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import {
  deleteMod as deleteModImpl,
  installLocalDatapack as installLocalDatapackImpl,
  listDataPacks as listDataPacksImpl,
  listHintForFolder as listHintForFolderImpl,
  listMods as listModsImpl,
  listResourcePacks as listResourcePacksImpl,
  listShaderPacks as listShaderPacksImpl,
  ModsContext,
  resolveDatapackTarget as resolveDatapackTargetImpl,
  resolveFolderTarget as resolveFolderTargetImpl,
  toggleMod as toggleModImpl,
} from "./file/mods.js";
import {
  listModConfigs as listModConfigsImpl,
  ModConfigsContext,
  readModConfig as readModConfigImpl,
  writeModConfig as writeModConfigImpl,
} from "./file/modConfigs.js";
import {
  findAssociatedPackwizFiles as findAssociatedPackwizFilesImpl,
  findInstalledFilesForProject as findInstalledFilesForProjectImpl,
  getPackwizIndexDir as getPackwizIndexDirImpl,
  listPackwizEntries as listPackwizEntriesImpl,
  loadPackwizIndexMap as loadPackwizIndexMapImpl,
  PackwizContext,
  resetPackwizMetadata as resetPackwizMetadataImpl,
  setPackwizLockUpdate as setPackwizLockUpdateImpl,
  writePackwizModrinthMetadata as writePackwizModrinthMetadataImpl,
} from "./file/packwiz.js";
import { exportModList as exportModListImpl, exportModpack as exportModpackImpl } from "./file/export.js";
import { listJavaInstalls as listJavaInstallsImpl } from "./file/java.js";
import { listInstanceLogs as listInstanceLogsImpl, tailInstanceLog as tailInstanceLogImpl } from "./file/logs.js";
import { redactConfigEntries, redactLogText } from "../safety/secretGuard.js";
import {
  allocateTrashDir as allocateTrashDirImpl,
  deleteInstance as deleteInstanceImpl,
  listTrashedInstances as listTrashedInstancesImpl,
  movePathSafely as movePathSafelyImpl,
  renameIntoTrash as renameIntoTrashImpl,
  restoreInstance as restoreInstanceImpl,
  TrashContext,
} from "./file/trash.js";
import type {
  DiscoveredInstance,
  DownloadableFolderKind,
  InstanceDetail,
  InstanceDirEntry,
  InstanceGroupEntry,
  InstanceSummary,
  JavaInstallRecord,
  JavaInstallsSummary,
  LogCategory,
  LogFileEntry,
  ModConfigFileEntry,
  ModEntry,
  ModFolderKind,
  PackwizEntryRecord,
  ResourcePackEntry,
  ShaderPackEntry,
  TailLogResult,
  TrashedInstanceEntry,
  WorldEntry,
} from "./file/types.js";
export type {
  DiscoveredInstance,
  DownloadableFolderKind,
  InstanceDetail,
  InstanceDirEntry,
  InstanceGroupEntry,
  InstanceSummary,
  JavaInstallRecord,
  JavaInstallsSummary,
  LogCategory,
  LogFileEntry,
  ModConfigFileEntry,
  ModEntry,
  ModFolderKind,
  PackwizEntryRecord,
  ResourcePackEntry,
  ShaderPackEntry,
  TailLogResult,
  TrashedInstanceEntry,
  WorldEntry,
} from "./file/types.js";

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

  private getPackwizContext(): PackwizContext {
    return {
      dataDir: this.config.dataDir,
      assertReadPath: (p) => this.assertReadPath(p),
      assertWritePath: (p) => this.assertWritePath(p),
      assertSafeSingleSegment: (n, l) => this.assertSafeSingleSegment(n, l),
      resolveInstance: (id) => this.resolveInstance(id),
      assertInstanceWritable: (inst) => this.assertInstanceWritable(inst),
      resolveFolderTarget: (inst, folder, world) => this.resolveFolderTarget(inst, folder, world),
      listHintForFolder: (folder) => this.listHintForFolder(folder),
      allocateTrashDir: (label) => this.allocateTrashDir(label),
      renameIntoTrash: (src, dst) => this.renameIntoTrash(src, dst),
    };
  }

  private loadPackwizIndexMap(indexDir: string): Map<string, PackwizIndexMeta> {
    return loadPackwizIndexMapImpl(this.getPackwizContext(), indexDir);
  }

  private getModsContext(): ModsContext {
    return {
      dataDir: this.config.dataDir,
      assertReadPath: (p) => this.assertReadPath(p),
      assertWritePath: (p) => this.assertWritePath(p),
      assertSafeSingleSegment: (n, l) => this.assertSafeSingleSegment(n, l),
      resolveInstance: (id) => this.resolveInstance(id),
      assertInstanceWritable: (inst) => this.assertInstanceWritable(inst),
      getPackwizIndexDir: (dir, folder) => this.getPackwizIndexDir(dir, folder),
      loadPackwizIndexMap: (indexDir) => this.loadPackwizIndexMap(indexDir),
      findAssociatedPackwizFiles: (dir, folder, fn) => this.findAssociatedPackwizFiles(dir, folder, fn),
      isCountableEntry: (entry, kind) => this.isCountableEntry(entry, kind),
      allocateTrashDir: (label) => this.allocateTrashDir(label),
      renameIntoTrash: (src, dst) => this.renameIntoTrash(src, dst),
      movePathSafely: (src, dst, label) => this.movePathSafely(src, dst, label),
    };
  }

  async listMods(
    instanceId: string,
    folder: "mods" | "coremods" | "nilmods" = "mods",
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ModEntry[]> {
    return listModsImpl(this.getModsContext(), instanceId, folder, options);
  }

  listWorlds(instanceId: string): WorldEntry[] {
    return listWorldsImpl(
      {
        assertReadPath: (p) => this.assertReadPath(p),
        resolveInstance: (id) => this.resolveInstance(id),
      },
      instanceId
    );
  }

  private getLogsContext() {
    return {
      dataDir: this.config.dataDir,
      assertReadPath: (p: string) => this.assertReadPath(p),
      assertSafeSingleSegment: (n: string, l?: string) => this.assertSafeSingleSegment(n, l),
      resolveInstance: (id: string) => this.resolveInstance(id),
    };
  }

  listInstanceLogs(instanceId: string): LogFileEntry[] {
    return listInstanceLogsImpl(this.getLogsContext(), instanceId);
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
    return tailInstanceLogImpl(this.getLogsContext(), instanceId, options);
  }

  private listHintForFolder(folder: ModFolderKind): string {
    return listHintForFolderImpl(folder);
  }

  private resolveFolderTarget(inst: DiscoveredInstance, folder: ModFolderKind, world?: string) {
    return resolveFolderTargetImpl(this.getModsContext(), inst, folder, world);
  }

  resolveDatapackTarget(instanceId: string, world?: string) {
    return resolveDatapackTargetImpl(this.getModsContext(), instanceId, world);
  }

  async listResourcePacks(
    instanceId: string,
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ResourcePackEntry[]> {
    return listResourcePacksImpl(this.getModsContext(), instanceId, options);
  }

  async listShaderPacks(
    instanceId: string,
    options: { enabledOnly?: boolean; search?: string } = {}
  ): Promise<ShaderPackEntry[]> {
    return listShaderPacksImpl(this.getModsContext(), instanceId, options);
  }

  async listDataPacks(
    instanceId: string,
    options: { world?: string; enabledOnly?: boolean; search?: string } = {}
  ) {
    return listDataPacksImpl(this.getModsContext(), instanceId, options);
  }

  listJavaInstalls(instanceId?: string): JavaInstallsSummary {
    return listJavaInstallsImpl(
      {
        dataDir: this.config.dataDir,
        assertReadPath: (p) => this.assertReadPath(p),
        readGlobalConfig: () => this.readGlobalConfig(),
        resolveInstance: (id) => this.resolveInstance(id),
        discoverInstances: () => this.discoverInstances(),
      },
      instanceId
    );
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

  private getTrashContext(): TrashContext {
    return {
      dataDir: this.config.dataDir,
      assertReadPath: (p) => this.assertReadPath(p),
      assertWritePath: (p) => this.assertWritePath(p),
      assertSafeSingleSegment: (n, l) => this.assertSafeSingleSegment(n, l),
      writeFileAtomic: (p, c) => this.writeFileAtomic(p, c),
      resolveInstance: (id) => this.resolveInstance(id),
      assertInstanceWritable: (inst) => this.assertInstanceWritable(inst),
      getInstanceDetail: (id) => this.getInstanceDetail(id),
      readInstanceMetadataDir: (dir) => this.readInstanceMetadataDir(dir),
      deriveSafeInstanceId: (name) => this.deriveSafeInstanceId(name),
      checkInstanceIdCollision: (id) => this.checkInstanceIdCollision(id),
      getPrimaryInstanceDir: () => this.getPrimaryInstanceDir(),
    };
  }

  private movePathSafely(sourcePath: string, destPath: string, actionLabel: string): void {
    movePathSafelyImpl(this.getTrashContext(), sourcePath, destPath, actionLabel);
  }

  private renameIntoTrash(sourcePath: string, trashDestPath: string): void {
    renameIntoTrashImpl(this.getTrashContext(), sourcePath, trashDestPath);
  }

  private allocateTrashDir(labelName: string): string {
    return allocateTrashDirImpl(this.getTrashContext(), labelName);
  }

  toggleMod(
    instanceId: string,
    filename: string,
    action: "enable" | "disable" | "toggle" = "toggle",
    folder: ModFolderKind = "mods",
    world?: string
  ) {
    return toggleModImpl(this.getModsContext(), instanceId, filename, action, folder, world);
  }

  getPackwizIndexDir(targetDir: string, folder: ModFolderKind): string {
    return getPackwizIndexDirImpl(targetDir, folder);
  }

  setPackwizLockUpdate(options: {
    instanceId: string;
    folder: ModFolderKind;
    world?: string;
    filename: string;
    action: "lock" | "unlock" | "toggle";
    dryRun?: boolean;
  }) {
    return setPackwizLockUpdateImpl(this.getPackwizContext(), options);
  }

  resetPackwizMetadata(options: {
    instanceId: string;
    folder: ModFolderKind;
    world?: string;
    filename: string;
    dryRun?: boolean;
  }) {
    return resetPackwizMetadataImpl(this.getPackwizContext(), options);
  }

  writePackwizModrinthMetadata(options: {
    targetDir: string;
    folder: ModFolderKind;
    slug: string;
    entry: ModrinthPackwizWriteInput;
  }): string {
    return writePackwizModrinthMetadataImpl(this.getPackwizContext(), options);
  }

  listPackwizEntries(targetDir: string, folder: ModFolderKind): PackwizEntryRecord[] {
    return listPackwizEntriesImpl(this.getPackwizContext(), targetDir, folder);
  }

  findInstalledFilesForProject(
    targetDir: string,
    folder: ModFolderKind,
    projectId: string,
    targetFilename?: string
  ): string[] {
    return findInstalledFilesForProjectImpl(this.getPackwizContext(), targetDir, folder, projectId, targetFilename);
  }

  private findAssociatedPackwizFiles(targetDir: string, folder: ModFolderKind, targetFilename: string) {
    return findAssociatedPackwizFilesImpl(this.getPackwizContext(), targetDir, folder, targetFilename);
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
  ) {
    return deleteModImpl(this.getModsContext(), instanceId, filename, options);
  }

  async installLocalDatapack(options: {
    instanceId: string;
    world?: string;
    localPath: string;
    replace?: boolean;
    dryRun?: boolean;
  }) {
    return installLocalDatapackImpl(this.getModsContext(), options);
  }

  deleteInstance(
    instanceId: string,
    options: {
      dryRun?: boolean;
      permanent?: boolean;
      confirmName?: string;
    } = {}
  ) {
    return deleteInstanceImpl(this.getTrashContext(), instanceId, options);
  }

  listTrashedInstances(): TrashedInstanceEntry[] {
    return listTrashedInstancesImpl(this.getTrashContext());
  }

  restoreInstance(options: {
    trashId?: string;
    newName?: string;
    dryRun?: boolean;
  } = {}) {
    return restoreInstanceImpl(this.getTrashContext(), options);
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

  private getModConfigsContext(): ModConfigsContext {
    return {
      assertReadPath: (p) => this.assertReadPath(p),
      assertWritePath: (p) => this.assertWritePath(p),
      writeFileAtomic: (p, c) => this.writeFileAtomic(p, c),
      resolveInstance: (id) => this.resolveInstance(id),
      assertInstanceWritable: (inst) => this.assertInstanceWritable(inst),
      assertNoSymlinkInside: (root, target) => this.assertNoSymlinkInside(root, target),
      allocateTrashDir: (label) => this.allocateTrashDir(label),
      renameIntoTrash: (src, dst) => this.renameIntoTrash(src, dst),
    };
  }

  listModConfigs(instanceId: string, options: { search?: string } = {}): ModConfigFileEntry[] {
    return listModConfigsImpl(this.getModConfigsContext(), instanceId, options);
  }

  readModConfig(instanceId: string, relativePath: string, maxBytes = 262144) {
    return readModConfigImpl(this.getModConfigsContext(), instanceId, relativePath, maxBytes);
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
  ) {
    return writeModConfigImpl(this.getModConfigsContext(), instanceId, relativePath, options);
  }

  private getExportContext() {
    return {
      dataDir: this.config.dataDir,
      assertReadPath: (p: string) => this.assertReadPath(p),
      assertWritePath: (p: string) => this.assertWritePath(p),
      assertSafeSingleSegment: (n: string, l?: string) => this.assertSafeSingleSegment(n, l),
      writeFileAtomic: (p: string, c: string | Buffer) => this.writeFileAtomic(p, c),
      resolveInstance: (id: string) => this.resolveInstance(id),
      listMods: (id: string, folder?: "mods" | "coremods" | "nilmods", opts?: { enabledOnly?: boolean; search?: string }) =>
        this.listMods(id, folder, opts),
      listPackwizEntries: (dir: string, folder: ModFolderKind) => this.listPackwizEntries(dir, folder),
      deriveSafeInstanceId: (name: string) => this.deriveSafeInstanceId(name),
      allocateTrashDir: (label: string) => this.allocateTrashDir(label),
      renameIntoTrash: (src: string, dst: string) => this.renameIntoTrash(src, dst),
    };
  }

  async exportModList(
    instanceId: string,
    options: {
      format: "markdown" | "json" | "csv" | "plaintext";
      folder?: "mods" | "coremods" | "nilmods";
      enabledOnly?: boolean;
      includeUrl?: boolean;
      includeVersion?: boolean;
      includeFilename?: boolean;
    }
  ) {
    return exportModListImpl(this.getExportContext(), instanceId, options);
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
  }) {
    return exportModpackImpl(this.getExportContext(), options);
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
