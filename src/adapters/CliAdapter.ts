import { ChildProcess, spawn, SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PrismConfig } from "../config.js";
import { PrismMcpError } from "../errors.js";
import { logger } from "../logger.js";
import {
  checkPrismRunning,
  LockfileInfo,
  PrismRunningSignal,
  probeOsProcesses,
  ProcessInfo,
  RunningConfidence,
  RunningPrismStatus,
} from "../safety/runningGuard.js";
import { readAccountsAllowlist, redactLogText } from "../safety/secretGuard.js";
import { FileAdapter } from "./FileAdapter.js";

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;

export interface CliAdapterDeps {
  spawnFn?: SpawnLike;
  probeProcessesFn?: () => Promise<ProcessInfo[]>;
  binaryExistsFn?: (p: string) => boolean;
  platform?: NodeJS.Platform;
  tmpDir?: string;
  nowFn?: () => number;
}

export interface LaunchInstanceOptions {
  instance_id: string;
  server?: string;
  world?: string;
  profile?: string;
  offline?: string;
}

export interface LaunchInstanceResult {
  instance_id: string;
  cli_pid: number | null;
  forwarded_to_running_instance: boolean;
  prism_running: boolean | "unknown";
  confidence: RunningConfidence;
  prism_signals: PrismRunningSignal[];
  lockfiles: LockfileInfo[];
  log_paths: {
    game_latest: string;
    launcher_log: string;
  };
  note: string;
}

export type LaunchState = "starting" | "running" | "exited" | "unknown";

export interface LaunchStatusResult {
  instance_id: string;
  state: LaunchState;
  state_reason: string;
  jvm_pid: number | null;
  prism_running: boolean | "unknown";
  confidence: RunningConfidence;
  prism_signals: PrismRunningSignal[];
  lockfiles: LockfileInfo[];
  evidence: string[];
  log_paths: {
    game_latest: string;
    launcher_log: string;
  };
}

interface RecentLaunchRecord {
  instanceId: string;
  cliPid: number | null;
  launchedAtMs: number;
}

const STARTING_WINDOW_MS = 120_000;
const EXITED_RECENT_WINDOW_MS = 600_000;

function validateServerAddress(server: string): string {
  const trimmed = server.trim();
  // Match host[:port] or [ipv6][:port] without whitespace or shell metacharacters
  const match = trimmed.match(/^(?:\[([0-9a-fA-F:]+)\]|([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*))(?::(\d{1,5}))?$/);
  if (!match) {
    throw new PrismMcpError(
      "INVALID_SERVER_ADDRESS",
      `Invalid server address '${server}'. Expected host or host:port (e.g. 'play.example.com' or '127.0.0.1:25565').`
    );
  }
  if (match[3] !== undefined) {
    const port = Number(match[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new PrismMcpError(
        "INVALID_SERVER_ADDRESS",
        `Invalid server port '${match[3]}'. Port must be between 1 and 65535.`
      );
    }
  }
  return trimmed;
}

function isJavaProcess(proc: ProcessInfo): boolean {
  const lowerName = proc.name.toLowerCase();
  if (lowerName === "java" || lowerName === "javaw" || lowerName === "java.exe" || lowerName === "javaw.exe") {
    return true;
  }
  return /(?:^|[\\/"])java(?:w)?(?:\.exe)?(?:"|\s|$)/i.test(proc.commandLine.trim());
}

function normalizePathVariants(targetPath: string): string[] {
  const resolved = path.resolve(targetPath);
  const variants = new Set<string>([resolved, resolved.replace(/\\/g, "/"), resolved.replace(/\//g, "\\")]);
  try {
    const real = fs.realpathSync(resolved);
    variants.add(real);
    variants.add(real.replace(/\\/g, "/"));
    variants.add(real.replace(/\//g, "\\"));
  } catch {
    // Ignore if natives dir has not been created yet
  }
  return Array.from(variants);
}

function matchesInstanceJvm(proc: ProcessInfo, instanceRoot: string, platform: NodeJS.Platform): boolean {
  if (!isJavaProcess(proc)) return false;
  const cmd = proc.commandLine;
  if (!cmd.includes("org.prismlauncher.EntryPoint")) return false;

  const nativesPath = path.join(instanceRoot, "natives");
  const candidates = normalizePathVariants(nativesPath);
  if (platform === "win32") {
    const cmdLower = cmd.toLowerCase();
    return candidates.some((c) => cmdLower.includes(c.toLowerCase()));
  }
  return candidates.some((c) => cmd.includes(c));
}

function sanitizeCmdlineEvidence(proc: ProcessInfo): string {
  const { text: redacted } = redactLogText(proc.commandLine);
  const libMatch = redacted.match(
    /"-Djava\.library\.path=[^"]+"|-Djava\.library\.path="[^"]+"|-Djava\.library\.path=.*?(?=\s+-|\s+org\.prismlauncher\.EntryPoint|$)/i
  );
  const entryIdx = redacted.indexOf("org.prismlauncher.EntryPoint");
  let entrySegment = "org.prismlauncher.EntryPoint";
  if (entryIdx !== -1) {
    const afterEntry = redacted.slice(entryIdx).trim();
    entrySegment = afterEntry.length > 180 ? afterEntry.slice(0, 177) + "..." : afterEntry;
  }

  const parts = [libMatch?.[0], entrySegment].filter((s): s is string => Boolean(s));
  return `Matched JVM PID ${proc.pid} (${proc.name || "java"}) [${parts.join("; ")}]`;
}

function readTailLinesSafe(filePath: string, maxLines = 80): string[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const readSize = Math.min(st.size, 64 * 1024);
    const buf = Buffer.allocUnsafe(readSize);
    const fd = fs.openSync(filePath, "r");
    try {
      fs.readSync(fd, buf, 0, readSize, st.size - readSize);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

export class CliAdapter {
  private readonly spawnFn: SpawnLike;
  private readonly probeProcessesFn: () => Promise<ProcessInfo[]>;
  private readonly binaryExistsFn: (p: string) => boolean;
  private readonly platform: NodeJS.Platform;
  private readonly tmpDir?: string;
  private readonly nowFn: () => number;
  private readonly launchHistory = new Map<string, RecentLaunchRecord>();

  constructor(
    private readonly config: PrismConfig,
    private readonly fileAdapter: FileAdapter,
    deps: CliAdapterDeps = {}
  ) {
    this.platform = deps.platform ?? process.platform;
    this.spawnFn = deps.spawnFn ?? (spawn as unknown as SpawnLike);
    this.probeProcessesFn = deps.probeProcessesFn ?? (() => probeOsProcesses(this.platform));
    this.binaryExistsFn = deps.binaryExistsFn ?? ((p) => fs.existsSync(p));
    this.tmpDir = deps.tmpDir;
    this.nowFn = deps.nowFn ?? Date.now;
  }

  resolveLauncherLogPath(): string {
    const pascal = path.join(this.config.dataDir, "logs", "PrismLauncher-0.log");
    const lower = path.join(this.config.dataDir, "logs", "prismlauncher-0.log");
    if (!fs.existsSync(pascal) && fs.existsSync(lower)) {
      return lower;
    }
    return pascal;
  }

  async checkRunningStatus() {
    return checkPrismRunning({
      platform: this.platform,
      probeProcessesFn: this.probeProcessesFn,
      tmpDir: this.tmpDir,
    });
  }

  async spawnGuiImport(source: string): Promise<{ cli_pid: number | null; forwarded_to_running_instance: boolean }> {
    if (!this.config.prismBin || !this.binaryExistsFn(this.config.prismBin)) {
      throw new PrismMcpError(
        "PRISM_BINARY_NOT_FOUND",
        `Prism Launcher binary not found${this.config.prismBin ? ` at '${this.config.prismBin}'` : ""}.`,
        "Set PRISM_BIN to the prismlauncher executable path."
      );
    }

    const runningStatus = await this.checkRunningStatus();
    const forwarded = runningStatus.confidence === "confirmed";
    const child = this.spawnFn(this.config.prismBin, ["-d", this.config.dataDir, "--import", source], {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: false,
    });
    child.on("error", (err) => {
      logger.error("Detached Prism CLI --import child emitted error", { error: err.message });
    });
    if (typeof child.unref === "function") child.unref();
    return {
      cli_pid: typeof child.pid === "number" ? child.pid : null,
      forwarded_to_running_instance: forwarded,
    };
  }

  async launchInstance(opts: LaunchInstanceOptions): Promise<LaunchInstanceResult> {
    if (!this.config.prismBin || !this.binaryExistsFn(this.config.prismBin)) {
      throw new PrismMcpError(
        "PRISM_BINARY_NOT_FOUND",
        `Prism Launcher binary not found${this.config.prismBin ? ` at '${this.config.prismBin}'` : ""}.`,
        "Set PRISM_BIN to the prismlauncher executable path."
      );
    }

    const inst = this.fileAdapter.resolveInstance(opts.instance_id);

    if (opts.server !== undefined && opts.world !== undefined) {
      throw new PrismMcpError(
        "INVALID_LAUNCH_ARGS",
        "Options 'server' and 'world' are mutually exclusive; provide only one."
      );
    }

    const args: string[] = ["-d", this.config.dataDir, "--launch", inst.summary.id];

    if (opts.server !== undefined) {
      const cleanServer = validateServerAddress(opts.server);
      args.push("--server", cleanServer);
    } else if (opts.world !== undefined) {
      const worldName = opts.world.trim();
      const worlds = this.fileAdapter.listWorlds(inst.summary.id);
      const matchedWorld = worlds.find((w) => w.folder_name === worldName);
      if (!matchedWorld) {
        const available = worlds.map((w) => w.folder_name).slice(0, 10);
        throw new PrismMcpError(
          "WORLD_NOT_FOUND",
          `World '${opts.world}' not found in instance '${inst.summary.id}'.`,
          available.length > 0
            ? `Available world folder names: ${available.join(", ")}. Call list_worlds for details.`
            : "This instance has no saved worlds. Call list_worlds to inspect saves/."
        );
      }
      args.push("--world", matchedWorld.folder_name);
    }

    if (opts.profile !== undefined) {
      const profileName = opts.profile.trim();
      const accounts = readAccountsAllowlist(path.join(this.config.dataDir, "accounts.json"));
      const matched = accounts.find((a) => a.name === profileName);
      if (!matched) {
        throw new PrismMcpError(
          "ACCOUNT_NOT_FOUND",
          `Account profile '${opts.profile}' not found in accounts.json.`,
          accounts.length > 0
            ? `Configured profiles: ${accounts.map((a) => a.name).join(", ")}.`
            : "No configured accounts found in accounts.json; pass 'offline' player name instead."
        );
      }
      args.push("--profile", matched.name);
    }

    if (opts.offline !== undefined) {
      const offlineName = opts.offline.trim();
      if (!offlineName || /[\r\n\0]/.test(offlineName)) {
        throw new PrismMcpError("INVALID_LAUNCH_ARGS", "Offline player name must be a non-empty single-line string.");
      }
      args.push("--offline", offlineName);
    }

    const runningStatus = await checkPrismRunning({
      platform: this.platform,
      probeProcessesFn: this.probeProcessesFn,
      tmpDir: this.tmpDir,
    });
    const forwarded = runningStatus.confidence === "confirmed";

    const child = this.spawnFn(this.config.prismBin, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: false,
    });

    child.on("error", (err) => {
      logger.error("Detached Prism CLI child emitted error", {
        instanceId: inst.summary.id,
        error: err.message,
      });
    });

    if (typeof child.unref === "function") {
      child.unref();
    }

    const cliPid = typeof child.pid === "number" ? child.pid : null;
    this.launchHistory.set(inst.summary.id, {
      instanceId: inst.summary.id,
      cliPid,
      launchedAtMs: this.nowFn(),
    });

    const launcherLog = this.resolveLauncherLogPath();
    const gameLatest = path.join(inst.gameRoot, "logs", "latest.log");

    const note = forwarded
      ? "Prism Launcher is already running; CLI forwarded the launch command and will exit immediately."
      : "Spawned detached Prism Launcher process; call get_launch_status to check JVM startup.";

    return {
      instance_id: inst.summary.id,
      cli_pid: cliPid,
      forwarded_to_running_instance: forwarded,
      prism_running: runningStatus.running,
      confidence: runningStatus.confidence,
      prism_signals: runningStatus.signals,
      lockfiles: runningStatus.lockfiles,
      log_paths: {
        game_latest: gameLatest,
        launcher_log: launcherLog,
      },
      note,
    };
  }

  async probeInstanceGuard(
    instanceId: string
  ): Promise<{ runningStatus: RunningPrismStatus; launchStatus: LaunchStatusResult }> {
    let processes: ProcessInfo[] = [];
    let probeError: unknown = null;
    try {
      processes = await this.probeProcessesFn();
    } catch (err) {
      probeError = err;
    }
    const cachedProbe = probeError
      ? async () => {
          throw probeError;
        }
      : async () => processes;
    const runningStatus = await checkPrismRunning({
      platform: this.platform,
      probeProcessesFn: cachedProbe,
      tmpDir: this.tmpDir,
    });
    const launchStatus = await this.getLaunchStatusWithProbe(instanceId, processes, probeError, runningStatus);
    return { runningStatus, launchStatus };
  }

  async getLaunchStatus(instanceId: string): Promise<LaunchStatusResult> {
    const { launchStatus } = await this.probeInstanceGuard(instanceId);
    return launchStatus;
  }

  private async getLaunchStatusWithProbe(
    instanceId: string,
    processes: ProcessInfo[],
    probeError: unknown,
    runningStatus: RunningPrismStatus
  ): Promise<LaunchStatusResult> {
    const inst = this.fileAdapter.resolveInstance(instanceId);

    const gameLatest = path.join(inst.gameRoot, "logs", "latest.log");
    const launcherLog = this.resolveLauncherLogPath();
    const logPaths = {
      game_latest: gameLatest,
      launcher_log: launcherLog,
    };

    const matchedJvm = processes.find((p) => matchesInstanceJvm(p, inst.instanceRoot, this.platform));
    const evidence: string[] = [];

    if (matchedJvm) {
      evidence.push(sanitizeCmdlineEvidence(matchedJvm));
      return {
        instance_id: inst.summary.id,
        state: "running",
        state_reason: `Minecraft JVM process (PID ${matchedJvm.pid}) is active for instance '${inst.summary.id}'.`,
        jvm_pid: matchedJvm.pid,
        prism_running: runningStatus.running,
        confidence: runningStatus.confidence,
        prism_signals: runningStatus.signals,
        lockfiles: runningStatus.lockfiles,
        evidence,
        log_paths: logPaths,
      };
    }

    const now = this.nowFn();
    const recentSession = this.launchHistory.get(inst.summary.id);
    const sessionAgeMs = recentSession ? now - recentSession.launchedAtMs : null;

    // Inspect recent launcher log lines passively (sanitized) for launch/exit clues,
    // ignoring stale logs from before the current launch_instance call.
    const launcherStat = fs.existsSync(launcherLog) ? fs.statSync(launcherLog) : null;
    const launcherIsFresh = !recentSession || (launcherStat !== null && launcherStat.mtimeMs >= recentSession.launchedAtMs);
    const launcherLines = launcherIsFresh ? readTailLinesSafe(launcherLog, 250) : [];
    let lastLauncherEvent: "launching" | "exited" | null = null;
    let lastLauncherLine: string | null = null;
    for (const rawLine of launcherLines) {
      const line = redactLogText(rawLine).text.trim();
      if (!line) continue;
      if (line.includes(`Instance "${inst.summary.id}"`) || line.includes(`--launch ${inst.summary.id}`)) {
        lastLauncherEvent = "launching";
        lastLauncherLine = line;
      } else if (
        lastLauncherEvent === "launching" &&
        (line.includes("Process exited with") || line.includes("Minecraft process exited"))
      ) {
        lastLauncherEvent = "exited";
        lastLauncherLine = line;
      }
    }

    // Check latest.log tail + mtime
    const latestExists = fs.existsSync(gameLatest);
    const latestStat = latestExists ? fs.statSync(gameLatest) : null;
    const latestIsFresh = !recentSession || (latestStat !== null && latestStat.mtimeMs >= recentSession.launchedAtMs);
    const latestTail = latestIsFresh ? readTailLinesSafe(gameLatest, 25).map((l) => redactLogText(l).text) : [];
    const latestHasStopping = latestTail.some((l) => l.includes("Stopping!") || l.includes("Exit code"));

    if (lastLauncherEvent === "exited") {
      if (lastLauncherLine) evidence.push(`Launcher log: ${lastLauncherLine}`);
      if (latestStat) evidence.push(`latest.log last modified at ${new Date(latestStat.mtimeMs).toISOString()}`);
      return {
        instance_id: inst.summary.id,
        state: "exited",
        state_reason: "No active Minecraft JVM found and PrismLauncher-0.log recorded process exit.",
        jvm_pid: null,
        prism_running: runningStatus.running,
        confidence: runningStatus.confidence,
        prism_signals: runningStatus.signals,
        lockfiles: runningStatus.lockfiles,
        evidence,
        log_paths: logPaths,
      };
    }

    const withinGraceWindow = sessionAgeMs !== null && sessionAgeMs >= 0 && sessionAgeMs <= 15_000;
    const activelyLaunching =
      runningStatus.confidence === "confirmed" &&
      ((sessionAgeMs !== null && sessionAgeMs >= 0 && sessionAgeMs <= STARTING_WINDOW_MS) ||
        lastLauncherEvent === "launching");

    if (withinGraceWindow || activelyLaunching) {
      if (recentSession) {
        evidence.push(
          `launch_instance spawned CLI PID ${recentSession.cliPid ?? "unknown"} ${Math.round((sessionAgeMs ?? 0) / 1000)}s ago`
        );
      }
      if (lastLauncherLine) evidence.push(`Launcher log: ${lastLauncherLine}`);
      return {
        instance_id: inst.summary.id,
        state: "starting",
        state_reason:
          "Launch was triggered recently or Prism Launcher is initializing this instance, and no child JVM PID has appeared yet.",
        jvm_pid: null,
        prism_running: runningStatus.running,
        confidence: runningStatus.confidence,
        prism_signals: runningStatus.signals,
        lockfiles: runningStatus.lockfiles,
        evidence,
        log_paths: logPaths,
      };
    }

    if (!probeError && lastLauncherEvent === "launching" && runningStatus.confidence !== "confirmed") {
      if (lastLauncherLine) evidence.push(`Launcher log: ${lastLauncherLine}`);
      if (latestStat) evidence.push(`latest.log last modified at ${new Date(latestStat.mtimeMs).toISOString()}`);
      evidence.push("No active Prism Launcher or instance JVM process remains running.");
      return {
        instance_id: inst.summary.id,
        state: "exited",
        state_reason:
          "PrismLauncher-0.log recorded launching this instance, and neither Prism Launcher nor its child JVM is running now.",
        jvm_pid: null,
        prism_running: runningStatus.running,
        confidence: runningStatus.confidence,
        prism_signals: runningStatus.signals,
        lockfiles: runningStatus.lockfiles,
        evidence,
        log_paths: logPaths,
      };
    }

    if (
      latestStat &&
      (latestHasStopping ||
        (recentSession && latestStat.mtimeMs >= recentSession.launchedAtMs && now - latestStat.mtimeMs <= EXITED_RECENT_WINDOW_MS))
    ) {
      evidence.push(`No live JVM matching '${inst.instanceRoot}/natives' + 'org.prismlauncher.EntryPoint'`);
      evidence.push(`latest.log (${latestStat.size} bytes) indicates a previous session that has ended`);
      return {
        instance_id: inst.summary.id,
        state: "exited",
        state_reason: "No active Minecraft JVM process was found, and logs/latest.log indicates a previous run has ended.",
        jvm_pid: null,
        prism_running: runningStatus.running,
        confidence: runningStatus.confidence,
        prism_signals: runningStatus.signals,
        lockfiles: runningStatus.lockfiles,
        evidence,
        log_paths: logPaths,
      };
    }

    if (probeError) {
      evidence.push(
        `OS process probe failed (${probeError instanceof Error ? probeError.message : String(probeError)}); running JVM/Prism state is unknown`
      );
    } else {
      evidence.push(
        `Checked ${processes.length} OS processes for java/javaw containing '${inst.instanceRoot}/natives' and 'org.prismlauncher.EntryPoint': none matched`
      );
    }
    if (!latestExists) {
      evidence.push("logs/latest.log does not exist");
    } else if (latestStat) {
      evidence.push(`logs/latest.log exists (mtime ${new Date(latestStat.mtimeMs).toISOString()}) without clear stop/launch marker`);
    }

    return {
      instance_id: inst.summary.id,
      state: "unknown",
      state_reason: probeError
        ? "OS process probe failed, so active Minecraft JVM / Prism Launcher processes could not be verified."
        : "No active Minecraft JVM matched this instance, and there is no recent launch session or clear stop/exit marker in logs.",
      jvm_pid: null,
      prism_running: runningStatus.running,
      confidence: runningStatus.confidence,
      prism_signals: runningStatus.signals,
      lockfiles: runningStatus.lockfiles,
      evidence,
      log_paths: logPaths,
    };
  }
}
