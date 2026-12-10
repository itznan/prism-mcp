import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { WebAdapter } from "../src/adapters/WebAdapter.js";
import { resolveConfig } from "../src/config.js";
import { createServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DATA_DIR = path.resolve(__dirname, "fixtures", "prism-data");

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse(first.text ?? "{}") as Record<string, unknown>;
}

async function createClientForDir(dataDir: string) {
  const config = resolveConfig({ env: { PRISM_DATA_DIR: dataDir } });
  const webAdapter = new WebAdapter({
    fetchFn: async () => new Response("{}", { status: 500 }),
  });
  const server = createServer(config, { webAdapter });
  const client = new Client({ name: "logs-test", version: "0.1.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("get_instance_logs tool", () => {
  it("lists log files and reads latest.log, gzipped rotated logs (CRLF->LF), crash reports, and PrismLauncher-0.log", async () => {
    const { client, close } = await createClientForDir(FIXTURE_DATA_DIR);
    try {
      const listed = parseToolJson(
        (await client.callTool({
          name: "get_instance_logs",
          arguments: { instance_id: "fabric-1.21.4", log_type: "list" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      const files = (listed.files as Array<{ relative_path: string }>).map((f) => f.relative_path);
      expect(files).toContain("logs/latest.log");
      expect(files).toContain("logs/2026-12-01-1.log.gz");
      expect(files).toContain("crash-reports/crash-2026-12-01.txt");
      expect(files).toContain("launcher/PrismLauncher-0.log");

      // Gzipped CRLF rotated log normalized cleanly to LF
      const gzRes = parseToolJson(
        (await client.callTool({
          name: "get_instance_logs",
          arguments: { instance_id: "fabric-1.21.4", file: "2026-12-01-1.log.gz" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(gzRes.content).toBe("[10:00:01] [main/INFO]: Rotated log line 1\n[10:00:02] [main/WARN]: Rotated warning line 2");

      // Latest crash report
      const crashRes = parseToolJson(
        (await client.callTool({
          name: "get_instance_logs",
          arguments: { instance_id: "fabric-1.21.4", log_type: "crash_report" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(crashRes.file).toBe("crash-reports/crash-2026-12-01.txt");
      expect(String(crashRes.content)).toContain("Synthetic test crash");

      // Launcher log (PrismLauncher-0.log)
      const launcherRes = parseToolJson(
        (await client.callTool({
          name: "get_instance_logs",
          arguments: { instance_id: "fabric-1.21.4", log_type: "launcher" },
        })) as { content: Array<{ type: string; text?: string }> }
      );
      expect(launcherRes.file).toBe("launcher/PrismLauncher-0.log");
      expect(String(launcherRes.content)).toContain('Instance "fabric-1.21.4" launching');
    } finally {
      await close();
    }
  });

  it("tails huge logs with line & byte caps, normalizes CRLF, and redacts Bearer/JWT/token secrets", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-logs-"));
    try {
      const instLogs = path.join(tmp, "instances", "big", "minecraft", "logs");
      fs.mkdirSync(instLogs, { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "instances", "big", "instance.cfg"),
        "[General]\nConfigVersion=1.3\nInstanceType=OneSix\nname=Big Log Pack\n"
      );

      // Build >1.2 MiB log with CRLF lines and synthetic secrets in the tail
      const chunkLine = `[12:00:00] [main/INFO]: Filler log payload ${"X".repeat(120)}\r\n`;
      const filler = chunkLine.repeat(10_000); // ~1.65 MiB
      const secrets = [
        "FAKE_BEARER_SECRET_999",
        "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
        "FAKE_CLI_ACCESS_TOKEN_888",
        "FAKE_MC_SESSION_TOKEN_777",
        "mrp_fakeModrinthPersonalToken123456",
        "FAKE_REFRESH_SECRET_666",
      ];
      const tailPayload = [
        `Authorization: Bearer ${secrets[0]}`,
        `JWT token: ${secrets[1]}`,
        `Launching with --accessToken ${secrets[2]} --uuid abc`,
        `(Session ID is token:${secrets[3]}:1111222233334444)`,
        `Modrinth pat=${secrets[4]}`,
        `"access_token": "${secrets[5]}"`,
      ].join("\r\n") + "\r\n";

      fs.writeFileSync(path.join(instLogs, "latest.log"), filler + tailPayload);

      const { client, close } = await createClientForDir(tmp);
      try {
        const res = parseToolJson(
          (await client.callTool({
            name: "get_instance_logs",
            arguments: { instance_id: "big", log_type: "latest", lines: 20, max_bytes: 2048 },
          })) as { content: Array<{ type: string; text?: string }> }
        );

        expect(res.truncated).toBe(true);
        expect(Number(res.bytes_returned)).toBeLessThanOrEqual(2048);
        expect(Number(res.lines_returned)).toBeLessThanOrEqual(20);
        expect(Number(res.redactions_applied)).toBeGreaterThanOrEqual(5);

        const content = String(res.content);
        expect(content).not.toContain("\r");
        for (const s of secrets) {
          expect(content).not.toContain(s);
        }
        expect(content).toContain("[REDACTED]");
        expect(content).toContain("[REDACTED_JWT]");
        expect(content).toContain("[REDACTED_TOKEN]");

        // Path traversal escaping logs/ must be blocked even inside dataDir
        const trav = await client.callTool({
          name: "get_instance_logs",
          arguments: { instance_id: "big", file: "../../../instance.cfg" },
        });
        expect(trav.isError).toBe(true);

        // Missing crash reports returns actionable error
        const missingCrash = await client.callTool({
          name: "get_instance_logs",
          arguments: { instance_id: "big", log_type: "crash_report" },
        });
        expect(missingCrash.isError).toBe(true);
        expect(((missingCrash.content as Array<{ text?: string }>)[0]?.text ?? "")).toContain("get_instance_logs");

        // hs_err_pid traversal attempts must be blocked while plain hs_err_pid filename works
        const gameRoot = path.join(tmp, "instances", "big", "minecraft");
        fs.writeFileSync(path.join(gameRoot, "options.txt"), "fov:1.0\n");
        fs.writeFileSync(path.join(gameRoot, "hs_err_pid4242.log"), "# A fatal error has been detected\n");

        for (const badFile of [
          "hs_err_pid/../options.txt",
          "hs_err_pid\\..\\options.txt",
          "hs_err_pid/sub/hs_err_pid1.log",
          "crash-reports/hs_err_pid/../options.txt",
        ]) {
          for (const logType of ["latest", "crash_report"] as const) {
            const badRes = await client.callTool({
              name: "get_instance_logs",
              arguments: { instance_id: "big", log_type: logType, file: badFile },
            });
            expect(badRes.isError).toBe(true);
          }
        }

        const hsLatest = parseToolJson(
          (await client.callTool({
            name: "get_instance_logs",
            arguments: { instance_id: "big", log_type: "latest", file: "hs_err_pid4242.log" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(hsLatest.file).toBe("hs_err_pid4242.log");
        expect(String(hsLatest.content)).toContain("fatal error");

        const hsCrash = parseToolJson(
          (await client.callTool({
            name: "get_instance_logs",
            arguments: { instance_id: "big", log_type: "crash_report", file: "hs_err_pid4242.log" },
          })) as { content: Array<{ type: string; text?: string }> }
        );
        expect(hsCrash.file).toBe("hs_err_pid4242.log");
        expect(String(hsCrash.content)).toContain("fatal error");
      } finally {
        await close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
