import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../../errors.js";
import { getIniMap, parseIni } from "../../parsers/ini.js";
import { extractInstanceVersions, KnownModLoader, MmcComponent, parseMmcPack } from "../../parsers/mmcPack.js";
import { redactConfigEntries } from "../../safety/secretGuard.js";
import {
  DiscoveredInstance,
  FileAdapterGuardContext,
  InstanceDetail,
  InstanceDirEntry,
  InstanceSummary,
} from "./types.js";

export interface InstanceDiscoveryContext extends Pick<FileAdapterGuardContext, "dataDir" | "assertReadPath"> {
  allowExtraDirs: boolean;
  getInstanceDirs: () => InstanceDirEntry[];
  getPrimaryInstanceDir: () => string;
  resolveGameRoot: (instanceRoot: string) => string;
}

export function loadInstanceGroups(
    ctx: InstanceDiscoveryContext,primaryDir: string): Map<string, string> {
    const map = new Map<string, string>();
    const mainGroups = path.join(ctx.dataDir, "instgroups.json");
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

export function readInstanceMetadataDir(
    ctx: InstanceDiscoveryContext,dirPath: string): {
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

export function discoverInstances(
    ctx: InstanceDiscoveryContext): DiscoveredInstance[] {
    const instDirs = ctx.getInstanceDirs();
    const primaryDir = instDirs[0].dir;
    const groupMap = loadInstanceGroups(ctx, primaryDir);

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

        const parsed = readInstanceMetadataDir(ctx, candidateRoot);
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
          readonly: rootEntry.rootType === "extra_dir" && !ctx.allowExtraDirs,
        };

        const item: DiscoveredInstance = {
          summary,
          instanceRoot: candidateRoot,
          gameRoot: ctx.resolveGameRoot(candidateRoot),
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

export function resolveInstance(
    ctx: InstanceDiscoveryContext,instanceId: string): DiscoveredInstance {
    const all = discoverInstances(ctx);
    const match = all.find((i) => i.summary.id === instanceId || (i.summary.uuid !== null && i.summary.uuid === instanceId));
    if (!match) {
      throw new PrismMcpError(
        "INSTANCE_NOT_FOUND",
        `Instance '${instanceId}' not found.`,
        "Call list_instances to see valid instance IDs."
      );
    }
    ctx.assertReadPath(match.instanceRoot);
    return match;
  }

export function isCountableEntry(entry: fs.Dirent, kind: "mods" | "packs"): boolean {
    if (entry.name.startsWith(".") || entry.name.endsWith(".pw.toml")) return false;
    if (kind === "mods") return entry.isFile();
    if (entry.isDirectory()) return true;
    if (!entry.isFile()) return false;
    // Ignore shader/resource config sidecars such as Iris/OptiFine *.zip.txt
    const lower = entry.name.toLowerCase();
    const base = lower.endsWith(".disabled") ? lower.slice(0, -9) : lower;
    return base.endsWith(".zip") || base.endsWith(".jar");
  }

export function countEntries(dir: string, kind: "mods" | "packs"): { total: number; enabled: number } {
    if (!fs.existsSync(dir)) return { total: 0, enabled: 0 };
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      let total = 0;
      let enabled = 0;
      for (const e of entries) {
        if (!isCountableEntry(e, kind)) continue;
        total++;
        if (!e.name.endsWith(".disabled")) enabled++;
      }
      return { total, enabled };
    } catch {
      return { total: 0, enabled: 0 };
    }
  }

export function countWorlds(savesDir: string): number {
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

export function getInstanceDetail(
    ctx: InstanceDiscoveryContext,instanceId: string): InstanceDetail {
    const inst = resolveInstance(ctx, instanceId);
    const modCounts = countEntries(path.join(inst.gameRoot, "mods"), "mods");
    const rpCounts = countEntries(path.join(inst.gameRoot, "resourcepacks"), "packs");
    const spCounts = countEntries(path.join(inst.gameRoot, "shaderpacks"), "packs");
    const worldCount = countWorlds(path.join(inst.gameRoot, "saves"));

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


export function deriveSafeInstanceId(displayName: string): string {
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

export function checkInstanceIdCollision(
    ctx: InstanceDiscoveryContext,folderId: string): void {
    const dirs = ctx.getInstanceDirs();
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

