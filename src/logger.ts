export type LogLevel = "debug" | "info" | "warn" | "error";

const SECRET_KEY_RE =
  /("(?:token|refresh_token|accessToken|access_token|clientToken|ProxyPass|ModrinthToken|FlameKeyOverride|CFKeyOverride)"\s*:\s*")([^"]+)(")/gi;

export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let out = input.replace(SECRET_KEY_RE, "$1[REDACTED]$3");
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function writeStderr(level: LogLevel, message: string, meta?: unknown): void {
  const ts = new Date().toISOString();
  let line = `[${ts}] [${level.toUpperCase()}] ${redactSecrets(message)}`;
  if (meta !== undefined) {
    try {
      line += ` ${redactSecrets(JSON.stringify(meta))}`;
    } catch {
      line += " [unserializable meta]";
    }
  }
  process.stderr.write(`${line}\n`);
}

export const logger = {
  debug: (msg: string, meta?: unknown) => writeStderr("debug", msg, meta),
  info: (msg: string, meta?: unknown) => writeStderr("info", msg, meta),
  warn: (msg: string, meta?: unknown) => writeStderr("warn", msg, meta),
  error: (msg: string, meta?: unknown) => writeStderr("error", msg, meta),
};
