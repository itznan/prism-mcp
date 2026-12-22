import fs from "node:fs";
import path from "node:path";
import { parseLevelDat } from "../../parsers/nbt.js";
import { DiscoveredInstance, FileAdapterGuardContext, WorldEntry } from "./types.js";

export interface WorldsContext extends Pick<FileAdapterGuardContext, "assertReadPath"> {
  resolveInstance: (instanceId: string) => DiscoveredInstance;
}

export function listWorlds(ctx: WorldsContext, instanceId: string): WorldEntry[] {
  const inst = ctx.resolveInstance(instanceId);
  const savesDir = path.join(inst.gameRoot, "saves");
  ctx.assertReadPath(savesDir);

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
