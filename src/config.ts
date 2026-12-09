import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type DataDirSource =
  | "env"
  | "snap"
  | "portable_userdata"
  | "portable_txt"
  | "flatpak"
  | "os_default";

export interface PrismConfig {
  dataDir: string;
  dataDirSource: DataDirSource;
  prismBin: string | null;
  prismBinSource: "env" | "auto" | "none";
  allowExtraDirs: boolean;
}

export interface ResolveConfigDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  pathExists?: (p: string) => boolean;
  isDir?: (p: string) => boolean;
  isFile?: (p: string) => boolean;
}

function defaultIsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function defaultIsFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findInPath(
  names: string[],
  envPath: string | undefined,
  delimiter: string,
  isFile: (p: string) => boolean,
  p: typeof path.posix | typeof path.win32
): string | null {
  if (!envPath) return null;
  for (const dir of envPath.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = p.join(trimmed, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

export function resolvePrismBinary(deps: ResolveConfigDeps = {}): {
  prismBin: string | null;
  prismBinSource: "env" | "auto" | "none";
} {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? os.homedir();
  const isFile = deps.isFile ?? defaultIsFile;
  const p = platform === "win32" ? path.win32 : path.posix;

  const envBin = env.PRISM_BIN?.trim();
  if (envBin) {
    return { prismBin: p.resolve(envBin), prismBinSource: "env" };
  }

  const candidates: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || p.join(homeDir, "AppData", "Local");
    const progFiles = env.ProgramFiles || "C:\\Program Files";
    const progFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    candidates.push(
      p.join(localAppData, "Programs", "PrismLauncher", "prismlauncher.exe"),
      p.join(progFiles, "PrismLauncher", "prismlauncher.exe"),
      p.join(progFilesX86, "PrismLauncher", "prismlauncher.exe")
    );
    const inPath = findInPath(["prismlauncher.exe", "prismlauncher.cmd"], env.PATH, ";", isFile, p);
    if (inPath) candidates.unshift(inPath);
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher",
      p.join(homeDir, "Applications", "Prism Launcher.app", "Contents", "MacOS", "prismlauncher")
    );
    const inPath = findInPath(["prismlauncher"], env.PATH, ":", isFile, p);
    if (inPath) candidates.unshift(inPath);
  } else {
    const inPath = findInPath(["prismlauncher"], env.PATH, ":", isFile, p);
    if (inPath) candidates.push(inPath);
    candidates.push(
      "/usr/bin/prismlauncher",
      "/usr/local/bin/prismlauncher",
      p.join(homeDir, ".local", "share", "flatpak", "exports", "bin", "org.prismlauncher.PrismLauncher"),
      "/var/lib/flatpak/exports/bin/org.prismlauncher.PrismLauncher"
    );
  }

  for (const candidate of candidates) {
    if (isFile(candidate)) {
      return { prismBin: candidate, prismBinSource: "auto" };
    }
  }
  return { prismBin: null, prismBinSource: "none" };
}

export function resolveConfig(deps: ResolveConfigDeps = {}): PrismConfig {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? os.homedir();
  const isDir = deps.isDir ?? defaultIsDir;
  const isFile = deps.isFile ?? defaultIsFile;
  const p = platform === "win32" ? path.win32 : path.posix;

  const allowExtraDirs = env.PRISM_ALLOW_EXTRA_DIRS === "1";
  const { prismBin, prismBinSource } = resolvePrismBinary(deps);

  // Precedence mirrors Application.cpp:388-420
  const envDataDir = env.PRISM_DATA_DIR?.trim();
  if (envDataDir) {
    return {
      dataDir: p.resolve(envDataDir),
      dataDirSource: "env",
      prismBin,
      prismBinSource,
      allowExtraDirs,
    };
  }

  if (platform === "linux" && env.SNAP && env.SNAP_USER_COMMON?.trim()) {
    return {
      dataDir: p.resolve(env.SNAP_USER_COMMON.trim()),
      dataDirSource: "snap",
      prismBin,
      prismBinSource,
      allowExtraDirs,
    };
  }

  // Portable mode on non-macOS (Application.cpp:409-419)
  if (platform !== "darwin" && prismBin) {
    const binDir = p.dirname(prismBin);
    const rootPath = platform === "win32" ? binDir : p.dirname(binDir);
    const userDataDir = p.join(rootPath, "UserData");
    if (isDir(userDataDir)) {
      return {
        dataDir: userDataDir,
        dataDirSource: "portable_userdata",
        prismBin,
        prismBinSource,
        allowExtraDirs,
      };
    }
    if (isFile(p.join(rootPath, "portable.txt"))) {
      return {
        dataDir: rootPath,
        dataDirSource: "portable_txt",
        prismBin,
        prismBinSource,
        allowExtraDirs,
      };
    }
  }

  // Persistent platform default
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || p.join(homeDir, "AppData", "Roaming");
    return {
      dataDir: p.join(appData, "PrismLauncher"),
      dataDirSource: "os_default",
      prismBin,
      prismBinSource,
      allowExtraDirs,
    };
  }

  if (platform === "darwin") {
    return {
      dataDir: p.join(homeDir, "Library", "Application Support", "PrismLauncher"),
      dataDirSource: "os_default",
      prismBin,
      prismBinSource,
      allowExtraDirs,
    };
  }

  // Linux / BSD: check standard XDG_DATA_HOME, then Flatpak inferred path if XDG path doesn't exist
  const xdgBase = env.XDG_DATA_HOME?.trim() || p.join(homeDir, ".local", "share");
  const xdgPrism = p.join(xdgBase, "PrismLauncher");
  const flatpakPrism = p.join(
    homeDir,
    ".var",
    "app",
    "org.prismlauncher.PrismLauncher",
    "data",
    "PrismLauncher"
  );
  if (!env.XDG_DATA_HOME?.trim() && !isDir(xdgPrism) && isDir(flatpakPrism)) {
    return {
      dataDir: flatpakPrism,
      dataDirSource: "flatpak",
      prismBin,
      prismBinSource,
      allowExtraDirs,
    };
  }

  return {
    dataDir: xdgPrism,
    dataDirSource: "os_default",
    prismBin,
    prismBinSource,
    allowExtraDirs,
  };
}
