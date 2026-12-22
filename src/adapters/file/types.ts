import { KnownModLoader, MmcComponent } from "../../parsers/mmcPack.js";
import { WorldGameType } from "../../parsers/nbt.js";
import { PackwizIndexMeta } from "../../parsers/packwiz.js";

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

export type ModFolderKind =
  | "mods"
  | "coremods"
  | "nilmods"
  | "resourcepacks"
  | "shaderpacks"
  | "datapacks"
  | "texturepacks";
export type DownloadableFolderKind = "mods" | "resourcepacks" | "shaderpacks" | "datapacks";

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

export interface FileAdapterGuardContext {
  dataDir: string;
  assertReadPath: (targetPath: string) => string;
  assertWritePath: (targetPath: string) => string;
  assertSafeSingleSegment: (name: string, label?: string) => string;
  writeFileAtomic: (filePath: string, content: string | Buffer) => void;
}
