import { formatToolError, PrismMcpError } from "../errors.js";
import { RunningPrismStatus } from "../safety/runningGuard.js";

export function paginate<T>(items: readonly T[], limit: number, offset: number): {
  total: number;
  offset: number;
  limit: number;
  items: T[];
} {
  return {
    total: items.length,
    offset,
    limit,
    items: items.slice(offset, offset + limit),
  };
}

export function buildRunningWarnings(status: RunningPrismStatus, jvmPid: number | null = null): string[] {
  const warnings: string[] = [];
  if (jvmPid !== null) {
    warnings.push(`Instance Minecraft JVM (PID ${jvmPid}) is currently running.`);
  }
  if (status.confidence === "confirmed") {
    warnings.push(
      `Prism Launcher OS process is running (PIDs: ${status.prism_pids.join(", ")}); instance.cfg writes could be overwritten on exit.`
    );
  } else if (status.confidence === "possible") {
    const paths = status.lockfiles.map((l) => l.path).join(", ");
    warnings.push(
      `Unverified or possibly stale Prism lockfile detected (${paths}); no Prism OS process confirmed.`
    );
  } else if (status.confidence === "unknown" || status.running === "unknown") {
    warnings.push(status.note);
  }
  return warnings;
}

export function assertInstanceNotRunning(
  action: string,
  instanceId: string,
  runningStatus: RunningPrismStatus,
  jvmPid: number | null,
  dryRun: boolean,
  force: boolean
): void {
  if (dryRun || force) return;
  if (jvmPid !== null) {
    throw new PrismMcpError(
      "INSTANCE_RUNNING",
      `Refusing to ${action} because instance '${instanceId}' Minecraft JVM (PID ${jvmPid}) is currently running.`,
      "Stop the Minecraft instance first or pass force=true to override."
    );
  }
  if (runningStatus.running === "unknown" || runningStatus.confidence === "unknown") {
    throw new PrismMcpError(
      "RUNNING_STATUS_UNKNOWN",
      `Refusing to ${action} because running status for instance '${instanceId}' could not be checked (${runningStatus.note}).`,
      "Ensure Prism Launcher and Minecraft are closed and pass force=true to override."
    );
  }
}

export function toolSuccess<T extends Record<string, unknown>>(payload: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

export async function runTool<TArgs, TRes extends Record<string, unknown>>(
  args: TArgs,
  handler: (a: TArgs) => Promise<TRes> | TRes
) {
  try {
    const data = await handler(args);
    return toolSuccess(data);
  } catch (err) {
    return formatToolError(err);
  }
}
