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
  copyInstance as copyInstanceImpl,
  createInstanceAtomic as createInstanceAtomicImpl,
  getInstanceNotes as getInstanceNotesImpl,
  InstanceLifecycleContext,
  renameInstance as renameInstanceImpl,
  updateInstanceNotes as updateInstanceNotesImpl,
} from "./file/instanceLifecycle.js";
import {
  InstanceGroupsContext,
  listInstanceGroups as listInstanceGroupsImpl,
  manageInstanceGroups as manageInstanceGroupsImpl,
  replaceInstanceIdInGroups as replaceInstanceIdInGroupsImpl,
} from "./file/instanceGroups.js";
import {
  checkInstanceIdCollision as checkInstanceIdCollisionImpl,
  countEntries as countEntriesImpl,
  countWorlds as countWorldsImpl,
  deriveSafeInstanceId as deriveSafeInstanceIdImpl,
  discoverInstances as discoverInstancesImpl,
  getInstanceDetail as getInstanceDetailImpl,
  InstanceDiscoveryContext,
  isCountableEntry as isCountableEntryImpl,
  readInstanceMetadataDir as readInstanceMetadataDirImpl,
  resolveInstance as resolveInstanceImpl,
} from "./file/instanceDiscovery.js";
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

  private getInstanceDiscoveryContext(): InstanceDiscoveryContext {
    return {
      dataDir: this.config.dataDir,
      allowExtraDirs: this.config.allowExtraDirs,
      assertReadPath: (p) => this.assertReadPath(p),
      getInstanceDirs: () => this.getInstanceDirs(),
      getPrimaryInstanceDir: () => this.getPrimaryInstanceDir(),
      resolveGameRoot: (root) => this.resolveGameRoot(root),
    };
  }

  private readInstanceMetadataDir(dirPath: string) {
    return readInstanceMetadataDirImpl(this.getInstanceDiscoveryContext(), dirPath);
  }

  discoverInstances(): DiscoveredInstance[] {
    return discoverInstancesImpl(this.getInstanceDiscoveryContext());
  }

  resolveInstance(instanceId: string): DiscoveredInstance {
    return resolveInstanceImpl(this.getInstanceDiscoveryContext(), instanceId);
  }

  private isCountableEntry(entry: fs.Dirent, kind: "mods" | "packs"): boolean {
    return isCountableEntryImpl(entry, kind);
  }

  getInstanceDetail(instanceId: string): InstanceDetail {
    return getInstanceDetailImpl(this.getInstanceDiscoveryContext(), instanceId);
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
    return deriveSafeInstanceIdImpl(displayName);
  }

  checkInstanceIdCollision(folderId: string): void {
    checkInstanceIdCollisionImpl(this.getInstanceDiscoveryContext(), folderId);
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

  private getInstanceGroupsContext(): InstanceGroupsContext {
    return {
      dataDir: this.config.dataDir,
      assertReadPath: (p) => this.assertReadPath(p),
      assertWritePath: (p) => this.assertWritePath(p),
      writeFileAtomic: (p, c) => this.writeFileAtomic(p, c),
      getPrimaryInstanceDir: () => this.getPrimaryInstanceDir(),
      discoverInstances: () => this.discoverInstances(),
      resolveInstance: (id) => this.resolveInstance(id),
    };
  }

  listInstanceGroups() {
    return listInstanceGroupsImpl(this.getInstanceGroupsContext());
  }

  manageInstanceGroups(options: {
    action: "create_group" | "rename_group" | "delete_group" | "assign_instance" | "unassign_instance";
    group?: string;
    newGroup?: string;
    instanceId?: string;
    hidden?: boolean;
    icon?: string;
    dryRun?: boolean;
  }) {
    return manageInstanceGroupsImpl(this.getInstanceGroupsContext(), options);
  }

  private replaceInstanceIdInGroups(oldId: string, newId: string): boolean {
    return replaceInstanceIdInGroupsImpl(this.getInstanceGroupsContext(), oldId, newId);
  }

  private getInstanceLifecycleContext(): InstanceLifecycleContext {
    return {
      dataDir: this.config.dataDir,
      assertReadPath: (p) => this.assertReadPath(p),
      assertWritePath: (p) => this.assertWritePath(p),
      writeFileAtomic: (p, c) => this.writeFileAtomic(p, c),
      getInstanceDirs: () => this.getInstanceDirs(),
      getPrimaryInstanceDir: () => this.getPrimaryInstanceDir(),
      resolveInstance: (id) => this.resolveInstance(id),
      assertInstanceWritable: (inst) => this.assertInstanceWritable(inst),
      deriveSafeInstanceId: (name) => this.deriveSafeInstanceId(name),
      checkInstanceIdCollision: (id) => this.checkInstanceIdCollision(id),
      movePathSafely: (src, dst, label) => this.movePathSafely(src, dst, label),
      replaceInstanceIdInGroups: (oldId, newId) => this.replaceInstanceIdInGroups(oldId, newId),
    };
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
  ) {
    return copyInstanceImpl(this.getInstanceLifecycleContext(), sourceInstanceId, options);
  }

  renameInstance(
    instanceId: string,
    options: {
      newName: string;
      renameFolder?: boolean;
      dryRun?: boolean;
    }
  ) {
    return renameInstanceImpl(this.getInstanceLifecycleContext(), instanceId, options);
  }

  getInstanceNotes(instanceId: string) {
    return getInstanceNotesImpl(this.getInstanceLifecycleContext(), instanceId);
  }

  updateInstanceNotes(
    instanceId: string,
    options: {
      notes: string;
      storage?: "both" | "instance_cfg" | "notes_txt";
      dryRun?: boolean;
    }
  ) {
    return updateInstanceNotesImpl(this.getInstanceLifecycleContext(), instanceId, options);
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
    extraConfig?: Record<string, string>;
    postStage?: (stagingDir: string) => void;
  }) {
    return createInstanceAtomicImpl(this.getInstanceLifecycleContext(), params);
  }

}
