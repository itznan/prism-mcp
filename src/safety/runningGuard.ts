import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type PrismRunningSignal =
  | "os_process"
  | "lockfile"
  | "lockfile_stale_or_unverified"
  | "process_probe_failed";
export type RunningConfidence = "confirmed" | "possible" | "none" | "unknown";

export interface ProcessInfo {
  pid: number;
  name: string;
  commandLine: string;
}

export interface LockfileInfo {
  path: string;
  size_bytes: number;
  format: "qt_lockedfile_empty" | "qt_qlockfile" | "other";
  pid: number | null;
  pid_alive: boolean | null;
}

export interface RunningPrismStatus {
  running: boolean | "unknown";
  confidence: RunningConfidence;
  signals: PrismRunningSignal[];
  prism_pids: number[];
  lockfiles: LockfileInfo[];
  note: string;
}

export interface RunningGuardDeps {
  platform?: NodeJS.Platform;
  probeProcessesFn?: () => Promise<ProcessInfo[]>;
  tmpDir?: string;
}

export function parseWindowsCimJson(stdout: string): ProcessInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const out: ProcessInfo[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const pid = Number(rec.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    out.push({
      pid,
      name: typeof rec.Name === "string" ? rec.Name : "",
      commandLine: typeof rec.CommandLine === "string" ? rec.CommandLine : "",
    });
  }
  return out;
}

function extractExecutableName(commandLine: string, pathMod: typeof path.posix | typeof path.win32): string {
  const trimmed = commandLine.trim();
  const exeMatch =
    trimmed.match(/^"([^"]+)"/) ??
    trimmed.match(/^(.+?\.app\/Contents\/MacOS\/[^\s]+)/) ??
    trimmed.match(/^(.+?\.exe)(?=\s|$)/i) ??
    trimmed.match(/^(\S+)/);
  return pathMod.basename(exeMatch?.[1] ?? "");
}

export function parseMacPsOutput(stdout: string): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const commandLine = match[2].trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    out.push({ pid, name: extractExecutableName(commandLine, path.posix), commandLine });
  }
  return out;
}

export function parseProcCmdlineBuffer(buf: Buffer): string {
  // Linux /proc/<pid>/cmdline separates argv elements with NUL bytes
  return buf.toString("utf8").replace(/\0+/g, " ").trim();
}

export function readLinuxProcProcesses(procRoot = "/proc"): ProcessInfo[] {
  if (!fs.existsSync(procRoot)) {
    throw new Error(`Linux proc filesystem not found at '${procRoot}'.`);
  }
  const entries = fs.readdirSync(procRoot, { withFileTypes: true });

  const out: ProcessInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const buf = fs.readFileSync(path.posix.join(procRoot, entry.name, "cmdline"));
      const commandLine = parseProcCmdlineBuffer(buf);
      if (!commandLine) continue;
      const firstArg = commandLine.split(/\s+/)[0] ?? "";
      out.push({
        pid,
        name: path.posix.basename(firstArg),
        commandLine,
      });
    } catch {
      // Process may have exited or cmdline unreadable
    }
  }
  return out;
}

function execFileText(file: string, args: string[], timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}

export async function probeOsProcesses(platform: NodeJS.Platform = process.platform): Promise<ProcessInfo[]> {
  if (platform === "win32") {
    const script =
      "Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress";
    const stdout = await execFileText("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
    if (!stdout.trim()) {
      throw new Error("Windows CIM process query returned empty output.");
    }
    return parseWindowsCimJson(stdout);
  }

  if (platform === "linux") {
    return readLinuxProcProcesses("/proc");
  }

  if (platform === "darwin") {
    const stdout = await execFileText("ps", ["-axo", "pid=,command="]);
    if (!stdout.trim()) {
      throw new Error("macOS ps process query returned empty output.");
    }
    return parseMacPsOutput(stdout);
  }

  throw new Error(`OS process probing is not supported on platform '${platform}'.`);
}

function isPrismProcess(proc: ProcessInfo): boolean {
  if (proc.commandLine.toLowerCase().includes("prism-mcp")) {
    return false;
  }

  const lowerName = proc.name.toLowerCase();
  if (lowerName === "prismlauncher" || lowerName === "prismlauncher.exe") {
    return true;
  }

  const exeName = extractExecutableName(proc.commandLine, path.posix).toLowerCase();
  return exeName === "prismlauncher" || exeName === "prismlauncher.exe";
}

function inspectLockfiles(
  tmpDir: string,
  processes: readonly ProcessInfo[],
  probeFailed = false
): LockfileInfo[] {
  if (!fs.existsSync(tmpDir)) return [];
  let names: string[];
  try {
    names = fs.readdirSync(tmpDir).filter((name) => /^pl[a-z0-9_-]*-lockfile$/i.test(name));
  } catch {
    return [];
  }

  const pidSet = new Set(processes.map((p) => p.pid));
  const out: LockfileInfo[] = [];

  for (const name of names) {
    const fullPath = path.join(tmpDir, name);
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) continue;
      if (st.size === 0) {
        // QtLockedFile (libraries/LocalPeer/src/LockedFile_*.cpp) writes 0-byte lockfiles never unlinked on exit
        out.push({
          path: fullPath,
          size_bytes: 0,
          format: "qt_lockedfile_empty",
          pid: null,
          pid_alive: null,
        });
        continue;
      }

      const fd = fs.openSync(fullPath, "r");
      let head = "";
      try {
        const buf = Buffer.allocUnsafe(Math.min(st.size, 256));
        const read = fs.readSync(fd, buf, 0, buf.length, 0);
        head = buf.subarray(0, read).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }

      const firstLine = head.split(/\r?\n/)[0]?.trim() ?? "";
      if (/^\d+$/.test(firstLine)) {
        const pid = Number(firstLine);
        if (Number.isInteger(pid) && pid > 0) {
          out.push({
            path: fullPath,
            size_bytes: st.size,
            format: "qt_qlockfile",
            pid,
            pid_alive: probeFailed ? null : pidSet.has(pid),
          });
          continue;
        }
      }

      out.push({
        path: fullPath,
        size_bytes: st.size,
        format: "other",
        pid: null,
        pid_alive: null,
      });
    } catch {
      // Ignore vanished/unreadable lockfile
    }
  }

  return out;
}

export async function checkPrismRunning(deps: RunningGuardDeps = {}): Promise<RunningPrismStatus> {
  const platform = deps.platform ?? process.platform;
  const tmpDir = deps.tmpDir ?? os.tmpdir();
  let processes: ProcessInfo[] = [];
  let probeErrorMessage: string | null = null;
  try {
    processes = deps.probeProcessesFn
      ? await deps.probeProcessesFn()
      : await probeOsProcesses(platform);
  } catch (err) {
    probeErrorMessage = err instanceof Error ? err.message : String(err);
  }

  if (probeErrorMessage !== null) {
    const lockfiles = inspectLockfiles(tmpDir, [], true);
    const signals: PrismRunningSignal[] = ["process_probe_failed"];
    if (lockfiles.length > 0) {
      signals.push("lockfile_stale_or_unverified");
    }
    return {
      running: "unknown",
      confidence: "unknown",
      signals,
      prism_pids: [],
      lockfiles,
      note: `OS process probe failed (${probeErrorMessage}); Prism Launcher running status is unknown.`,
    };
  }

  const prismPids = processes.filter(isPrismProcess).map((p) => p.pid);
  const lockfiles = inspectLockfiles(tmpDir, processes, false);

  const signals: PrismRunningSignal[] = [];

  if (prismPids.length > 0) {
    signals.push("os_process");
    if (lockfiles.length > 0) {
      signals.push("lockfile");
    }
    return {
      running: true,
      confidence: "confirmed",
      signals,
      prism_pids: prismPids,
      lockfiles,
      note: "Prism Launcher OS process confirmed running; instance.cfg writes can be overwritten on exit.",
    };
  }

  if (lockfiles.length > 0) {
    signals.push("lockfile_stale_or_unverified");
    const hasDeadPidOnly = lockfiles.every((lf) => lf.pid !== null && lf.pid_alive === false);
    const hasLivePid = lockfiles.some((lf) => lf.pid_alive === true);
    const confidence: RunningConfidence = hasDeadPidOnly ? "none" : "possible";

    const note = hasLivePid
      ? "Found lockfile whose PID is alive, but no prismlauncher executable matched OS processes."
      : hasDeadPidOnly
        ? "Found stale lockfile referencing a dead PID and no Prism OS process."
        : "Found empty/unverified pl*-lockfile with no Prism OS process (QtLockedFile leaves 0-byte lockfiles after exit).";

    return {
      running: false,
      confidence,
      signals,
      prism_pids: [],
      lockfiles,
      note,
    };
  }

  return {
    running: false,
    confidence: "none",
    signals: [],
    prism_pids: [],
    lockfiles: [],
    note: "Prism Launcher is not running (no OS process or lockfile detected).",
  };
}
