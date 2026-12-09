import fs from "node:fs";
import { PrismMcpError } from "../errors.js";

export const CONFIG_SECRET_KEYS = new Set([
  "ProxyPass",
  "ProxyPassword",
  "FlameKeyOverride",
  "CFKeyOverride",
  "ModrinthToken",
]);

export function redactConfigEntries(entries: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(entries)) {
    out[k] = CONFIG_SECRET_KEYS.has(k) && v !== "" ? "[REDACTED]" : v;
  }
  return out;
}

export interface SafeAccountSummary {
  name: string;
  type: "MSA" | "Offline";
  is_default: boolean;
}

/**
 * Reads accounts.json using an explicit field allowlist only.
 * Never returns or logs token objects, client IDs, or profile UUIDs.
 */
export function readAccountsAllowlist(accountsJsonPath: string): SafeAccountSummary[] {
  if (!fs.existsSync(accountsJsonPath)) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(accountsJsonPath, "utf8"));
  } catch (err) {
    throw new PrismMcpError(
      "ACCOUNTS_PARSE_ERROR",
      `Failed to parse accounts.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!parsed || typeof parsed !== "object") {
    throw new PrismMcpError("ACCOUNTS_PARSE_ERROR", "accounts.json root must be a JSON object.");
  }

  const root = parsed as Record<string, unknown>;
  if (root.formatVersion !== 3 || !Array.isArray(root.accounts)) {
    throw new PrismMcpError(
      "ACCOUNTS_UNSUPPORTED_VERSION",
      `Unsupported accounts.json formatVersion: ${String(root.formatVersion)}`
    );
  }

  const results: SafeAccountSummary[] = [];
  for (const rawAccount of root.accounts) {
    if (!rawAccount || typeof rawAccount !== "object") continue;
    const acc = rawAccount as Record<string, unknown>;
    const rawType = acc.type;
    if (rawType !== "MSA" && rawType !== "Offline") continue;

    let profileName = "No Minecraft profile";
    if (acc.profile && typeof acc.profile === "object") {
      const prof = acc.profile as Record<string, unknown>;
      if (typeof prof.name === "string" && prof.name.length > 0) {
        profileName = prof.name;
      }
    }

    // Explicit allowlist construction — never clone/spread acc
    const summary: SafeAccountSummary = {
      name: String(profileName),
      type: rawType,
      is_default: acc.active === true,
    };
    results.push(summary);
  }

  return results;
}

export interface LogRedactionResult {
  text: string;
  redactionsApplied: number;
}

const LOG_SECRET_PATTERNS: Array<{ regex: RegExp; replacer: (...args: string[]) => string }> = [
  // JWTs (header.payload.signature)
  {
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
    replacer: () => "[REDACTED_JWT]",
  },
  // Prefixed Modrinth / Minecraft / GitHub / OAuth tokens
  {
    regex: /\b(?:mrp|mco|ghp|gho|github_pat)_[A-Za-z0-9_-]{10,}\b/g,
    replacer: () => "[REDACTED_TOKEN]",
  },
  // Bearer auth headers/tokens
  {
    regex: /(\bBearer\s+)[A-Za-z0-9\-._~+/]+=*/gi,
    replacer: (_m, prefix) => `${prefix}[REDACTED]`,
  },
  // Minecraft launcher --accessToken CLI argument
  {
    regex: /(--accessToken(?:=|\s+))(?:"[^"]+"|\S+)/gi,
    replacer: (_m, prefix) => `${prefix}[REDACTED]`,
  },
  // Legacy Minecraft "(Session ID is token:<accessToken>:<uuid>)" format
  {
    regex: /\btoken:([^\s:)]+)(?::([0-9a-fA-F-]+))?/g,
    replacer: () => "token:[REDACTED]",
  },
  // Key-value / JSON secret pairs
  {
    regex:
      /(["']?(?:access_?token|refresh_?token|oauth_?token|session_?token|auth_?token|id_?token|client_?secret|utoken|xrp[_-]?mc|modrinthtoken|flamekeyoverride|cfkeyoverride|proxypass|api[_-]?key)["']?\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
    replacer: (_m, prefix) => `${prefix}[REDACTED]`,
  },
];

export function redactLogText(input: string): LogRedactionResult {
  let text = input;
  let redactionsApplied = 0;

  for (const { regex, replacer } of LOG_SECRET_PATTERNS) {
    text = text.replace(regex, (...args) => {
      redactionsApplied++;
      return replacer(...(args as string[]));
    });
  }

  return { text, redactionsApplied };
}
