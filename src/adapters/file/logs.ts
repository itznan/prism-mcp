import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { PrismMcpError } from "../../errors.js";
import { assertWithinRoots } from "../../safety/pathGuard.js";
import { redactLogText } from "../../safety/secretGuard.js";
import {
  DiscoveredInstance,
  FileAdapterGuardContext,
  LogCategory,
  LogFileEntry,
  TailLogResult,
} from "./types.js";

export interface LogsContext extends Pick<FileAdapterGuardContext, "dataDir" | "assertReadPath" | "assertSafeSingleSegment"> {
  resolveInstance: (instanceId: string) => DiscoveredInstance;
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

function collectLogEntries(
    ctx: LogsContext,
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

export function listInstanceLogs(
    ctx: LogsContext,instanceId: string): LogFileEntry[] {
    const inst = ctx.resolveInstance(instanceId);
    const logsDir = path.join(inst.gameRoot, "logs");
    const crashDir = path.join(inst.gameRoot, "crash-reports");
    const appLogsDir = path.join(ctx.dataDir, "logs");
    ctx.assertReadPath(inst.gameRoot);

    const instanceLogs = collectLogEntries(ctx, logsDir, "logs", "latest");
    const crashReports = collectLogEntries(ctx, crashDir, "crash-reports", "crash_report");
    const launcherLogs = collectLogEntries(ctx, appLogsDir, "launcher", "launcher");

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

function resolveLogFilePath(
    ctx: LogsContext,
    inst: DiscoveredInstance,
    logType: LogCategory,
    requestedFile?: string
  ): { fullPath: string; displayPath: string } {
    const logsDir = path.join(inst.gameRoot, "logs");
    const crashDir = path.join(inst.gameRoot, "crash-reports");
    const appLogsDir = path.join(ctx.dataDir, "logs");

    if (requestedFile !== undefined && requestedFile.trim().length > 0) {
      const cleanReq = requestedFile.trim();
      if (path.isAbsolute(cleanReq) || /^[a-zA-Z]:/.test(cleanReq)) {
        throw new PrismMcpError("PATH_TRAVERSAL", `Log file path '${requestedFile}' must be relative.`);
      }

      if (cleanReq.includes("\0") || cleanReq.split(/[\\/]/).includes("..")) {
        throw new PrismMcpError("PATH_TRAVERSAL", `Log file path '${requestedFile}' must not contain '..' or null bytes.`);
      }

      if (logType === "launcher") {
        const stripped = cleanReq.replace(/^(?:launcher|logs)[\\/]+/i, "");
        const safeName = ctx.assertSafeSingleSegment(stripped, "launcher log filename");
        const candidate = assertWithinRoots(path.resolve(appLogsDir, safeName), [appLogsDir]);
        ctx.assertReadPath(candidate);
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
        const hasCrashPrefix = /^crash-reports[\\/]+/i.test(cleanReq);
        const stripped = hasCrashPrefix ? cleanReq.replace(/^crash-reports[\\/]+/i, "") : cleanReq;
        const isHsErr = !hasCrashPrefix && /^hs_err_pid[^\\/]*\.(?:log|txt)$/i.test(stripped);
        if (!hasCrashPrefix && !isHsErr && /^hs_err_pid/i.test(stripped)) {
          throw new PrismMcpError(
            "PATH_TRAVERSAL",
            `hs_err log '${requestedFile}' must be a plain filename without directory traversal.`
          );
        }
        const safeName = ctx.assertSafeSingleSegment(stripped, "crash report filename");
        const candidate = isHsErr
          ? assertWithinRoots(path.resolve(inst.gameRoot, safeName), [inst.gameRoot])
          : assertWithinRoots(path.resolve(crashDir, safeName), [crashDir]);
        ctx.assertReadPath(candidate);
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

      // logType === "latest": allow logs/*, crash-reports/*, or plain hs_err_pid*.log
      const normalized = cleanReq.replace(/\\/g, "/");
      let candidate: string;
      let displayPath: string;
      if (normalized.startsWith("crash-reports/")) {
        const safeName = ctx.assertSafeSingleSegment(normalized.slice("crash-reports/".length), "crash report filename");
        candidate = assertWithinRoots(path.resolve(crashDir, safeName), [crashDir]);
        displayPath = `crash-reports/${safeName}`;
      } else if (normalized.startsWith("logs/")) {
        const safeName = ctx.assertSafeSingleSegment(normalized.slice("logs/".length), "log filename");
        candidate = assertWithinRoots(path.resolve(logsDir, safeName), [logsDir]);
        displayPath = `logs/${safeName}`;
      } else if (/^hs_err_pid/i.test(normalized)) {
        if (!/^hs_err_pid[^\\/]*\.(?:log|txt)$/i.test(cleanReq)) {
          throw new PrismMcpError(
            "PATH_TRAVERSAL",
            `hs_err log '${requestedFile}' must be a plain filename without directory traversal.`
          );
        }
        const safeName = ctx.assertSafeSingleSegment(cleanReq, "hs_err log filename");
        candidate = assertWithinRoots(path.resolve(inst.gameRoot, safeName), [inst.gameRoot]);
        displayPath = safeName;
      } else {
        const safeName = ctx.assertSafeSingleSegment(cleanReq, "log filename");
        candidate = assertWithinRoots(path.resolve(logsDir, safeName), [logsDir]);
        displayPath = `logs/${safeName}`;
      }
      ctx.assertReadPath(candidate);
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
      ctx.assertReadPath(target);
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
        ...collectLogEntries(ctx, crashDir, "crash-reports", "crash_report"),
        ...listInstanceLogs(ctx, inst.summary.id).filter(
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
      ctx.assertReadPath(target);
      return { fullPath: target, displayPath: chosen.relative_path };
    }

    // logType === "launcher": match PrismLauncher-0.log or prismlauncher-0.log case-insensitively
    const launcherLogs = collectLogEntries(ctx, appLogsDir, "launcher", "launcher");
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
    const target = assertWithinRoots(path.join(ctx.dataDir, "logs", path.basename(zeroLog.relative_path)), [
      appLogsDir,
    ]);
    ctx.assertReadPath(target);
    return { fullPath: target, displayPath: zeroLog.relative_path };
  }

export function tailInstanceLog(
    ctx: LogsContext,
    instanceId: string,
    options: {
      logType?: LogCategory;
      file?: string;
      lines?: number;
      maxBytes?: number;
    } = {}
  ): TailLogResult {
    const inst = ctx.resolveInstance(instanceId);
    const logType: LogCategory = options.logType ?? "latest";
    const linesRequested = Math.min(Math.max(options.lines ?? 200, 1), 1000);
    const maxBytes = Math.min(Math.max(options.maxBytes ?? 65536, 256), 131072);

    const { fullPath, displayPath } = resolveLogFilePath(ctx, inst, logType, options.file);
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

