import fs from "node:fs";
import path from "node:path";
import { PrismMcpError } from "../../errors.js";
import { DiscoveredInstance, FileAdapterGuardContext, InstanceGroupEntry } from "./types.js";

export interface InstanceGroupsContext
  extends Pick<FileAdapterGuardContext, "dataDir" | "assertReadPath" | "assertWritePath" | "writeFileAtomic"> {
  getPrimaryInstanceDir: () => string;
  discoverInstances: () => DiscoveredInstance[];
  resolveInstance: (instanceId: string) => DiscoveredInstance;
}

function getInstgroupsPaths(
    ctx: InstanceGroupsContext): { readPath: string | null; writePath: string } {
    const primaryDir = ctx.getPrimaryInstanceDir();
    const mainGroups = path.join(ctx.dataDir, "instgroups.json");
    const legacyGroups = path.join(primaryDir, "instgroups.json");
    const readPath = fs.existsSync(mainGroups) ? mainGroups : fs.existsSync(legacyGroups) ? legacyGroups : null;
    return { readPath, writePath: ctx.assertWritePath(mainGroups) };
  }

function readInstgroupsDoc(
    ctx: InstanceGroupsContext): {
    root: Record<string, unknown>;
    groups: Record<string, { hidden: boolean; icon: string; instances: string[] }>;
    writePath: string;
  } {
    const { readPath, writePath } = getInstgroupsPaths(ctx);
    if (!readPath) {
      return { root: { formatVersion: "1", groups: {} }, groups: {}, writePath };
    }
    ctx.assertReadPath(readPath);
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

export function listInstanceGroups(
    ctx: InstanceGroupsContext): {
    groups_file: string;
    total_groups: number;
    groups: InstanceGroupEntry[];
    ungrouped_instances: string[];
  } {
    const { groups, writePath } = readInstgroupsDoc(ctx);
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

    const ungrouped = ctx.discoverInstances()
      .map((d) => d.summary.id)
      .filter((id) => !assigned.has(id));

    return {
      groups_file: writePath,
      total_groups: groupEntries.length,
      groups: groupEntries,
      ungrouped_instances: ungrouped,
    };
  }

export function manageInstanceGroups(
    ctx: InstanceGroupsContext,options: {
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
    const { root, groups, writePath } = readInstgroupsDoc(ctx);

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
      const inst = ctx.resolveInstance(options.instanceId);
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
      const inst = ctx.resolveInstance(options.instanceId);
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
      ctx.writeFileAtomic(writePath, JSON.stringify(nextDoc, null, 4) + "\n");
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

export function replaceInstanceIdInGroups(
    ctx: InstanceGroupsContext,oldId: string, newId: string): boolean {
    if (oldId === newId) return false;
    const primaryDir = ctx.getPrimaryInstanceDir();
    const mainGroups = path.join(ctx.dataDir, "instgroups.json");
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
      ctx.writeFileAtomic(filePath, JSON.stringify(raw, null, 4) + "\n");
    }
    return changed;
  }

