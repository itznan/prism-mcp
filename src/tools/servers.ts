import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { PrismMcpError } from "../errors.js";
import { parseServersDat, serializeServersDat, ServerDatEntry } from "../parsers/nbt.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { moveToTrash, writeFileAtomic } from "./fsHelpers.js";
import { assertInstanceNotRunning, buildRunningWarnings, runTool } from "./helpers.js";

function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function readVarInt(buf: Buffer, offset: number): { value: number; next: number } | null {
  let numRead = 0;
  let result = 0;
  while (true) {
    if (offset + numRead >= buf.length) return null;
    const read = buf[offset + numRead];
    result |= (read & 0x7f) << (7 * numRead);
    numRead += 1;
    if (numRead > 5) {
      throw new PrismMcpError("PING_ERROR", "VarInt is too big in server status response.");
    }
    if ((read & 0x80) === 0) {
      return { value: result, next: offset + numRead };
    }
  }
}

function parseServerAddress(address: string): { host: string; port: number } {
  const trimmed = address.trim();
  if (!trimmed) {
    throw new PrismMcpError("INVALID_INPUT", "Server address cannot be empty.");
  }
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close === -1) throw new PrismMcpError("INVALID_INPUT", `Invalid IPv6 server address: ${address}`);
    const host = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    if (!rest) return { host, port: 25565 };
    if (!rest.startsWith(":")) throw new PrismMcpError("INVALID_INPUT", `Invalid IPv6 server address: ${address}`);
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new PrismMcpError("INVALID_INPUT", `Invalid port in server address: ${address}`);
    }
    return { host, port };
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon !== -1 && trimmed.indexOf(":") === lastColon) {
    const host = trimmed.slice(0, lastColon);
    const port = Number(trimmed.slice(lastColon + 1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new PrismMcpError("INVALID_INPUT", `Invalid server address: ${address}`);
    }
    return { host, port };
  }
  return { host: trimmed, port: 25565 };
}

function pingMinecraftServer(address: string, timeoutMs: number, protocolVersion = 767): Promise<Record<string, unknown>> {
  const { host, port } = parseServerAddress(address);
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = net.createConnection({ host, port });
    let chunks: Buffer[] = [];
    let settled = false;

    const finish = (payload: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(payload);
    };

    socket.setTimeout(timeoutMs);
    socket.on("timeout", () => finish({ online: false, host, port, error: "timeout" }));
    socket.on("error", (err) => finish({ online: false, host, port, error: err.message }));

    socket.on("connect", () => {
      const hostBuf = Buffer.from(host, "utf8");
      const portBuf = Buffer.allocUnsafe(2);
      portBuf.writeUInt16BE(port, 0);
      const handshakeData = Buffer.concat([
        encodeVarInt(0x00),
        encodeVarInt(protocolVersion),
        encodeVarInt(hostBuf.length),
        hostBuf,
        portBuf,
        encodeVarInt(0x01),
      ]);
      const handshakePacket = Buffer.concat([encodeVarInt(handshakeData.length), handshakeData]);
      const statusRequest = Buffer.from([0x01, 0x00]);
      socket.write(Buffer.concat([handshakePacket, statusRequest]));
    });

    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (buf.length > 2 * 1024 * 1024) {
        finish({ online: false, host, port, error: "response_too_large" });
        return;
      }
      try {
        const pktLen = readVarInt(buf, 0);
        if (!pktLen || buf.length < pktLen.next + pktLen.value) return;
        const pktId = readVarInt(buf, pktLen.next);
        if (!pktId || pktId.value !== 0x00) {
          finish({ online: false, host, port, error: "unexpected_packet_id" });
          return;
        }
        const strLen = readVarInt(buf, pktId.next);
        if (!strLen || buf.length < strLen.next + strLen.value) return;
        const jsonText = buf.toString("utf8", strLen.next, strLen.next + strLen.value);
        const parsed = JSON.parse(jsonText) as Record<string, unknown>;
        finish({
          online: true,
          host,
          port,
          latency_ms: Date.now() - start,
          version: parsed.version ?? null,
          players: parsed.players ?? null,
          description: parsed.description ?? null,
        });
      } catch (err) {
        finish({ online: false, host, port, error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
}

function getServersDatPath(fileAdapter: FileAdapter, instanceId: string) {
  const inst = fileAdapter.resolveInstance(instanceId);
  const filePath = path.join(inst.gameRoot, "servers.dat");
  assertWithinRoots(filePath, [inst.gameRoot]);
  return { inst, filePath };
}

export function registerServerTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  cliAdapter?: CliAdapter
): void {
  server.registerTool(
    "list_servers",
    {
      description: "List multiplayer servers saved in an instance's servers.dat NBT file.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const { inst, filePath } = getServersDatPath(fileAdapter, a.instance_id);
        if (!fs.existsSync(filePath)) {
          return { instance_id: inst.summary.id, exists: false, total: 0, servers: [] };
        }
        const servers = parseServersDat(fs.readFileSync(filePath)).map((s, index) => ({
          index,
          name: s.name,
          ip: s.ip,
          hidden: s.hidden ?? false,
          accept_textures: s.acceptTextures ?? null,
          has_icon: Boolean(s.icon),
        }));
        return { instance_id: inst.summary.id, exists: true, total: servers.length, servers };
      })
  );

  server.registerTool(
    "manage_servers",
    {
      description:
        "Add, update, remove, or reorder multiplayer servers in an instance's servers.dat file. Backs up existing servers.dat to trash before overwriting. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        action: z.enum(["add", "update", "remove", "reorder"]).describe("Server list mutation action"),
        index: z.number().int().min(0).optional().describe("Target 0-based index for update/remove/reorder"),
        new_index: z.number().int().min(0).optional().describe("Destination 0-based index for reorder"),
        name: z.string().min(1).optional().describe("Server display name (required for add)"),
        ip: z.string().min(1).optional().describe("Server address/host[:port] (required for add)"),
        hidden: z.boolean().optional().describe("Whether to hide IP in client UI"),
        accept_textures: z.boolean().optional().describe("Resource pack prompt policy"),
        dry_run: z.boolean().default(true).describe("Preview changes without writing servers.dat"),
        force: z.boolean().default(false).describe("Allow writing even if the instance JVM is confirmed running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const { inst, filePath } = getServersDatPath(fileAdapter, a.instance_id);
        fileAdapter.assertInstanceWritable(inst);

        const warnings: string[] = [];
        if (cliAdapter) {
          const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(inst.summary.id);
          warnings.push(...buildRunningWarnings(runningStatus, launchStatus.jvm_pid));
          assertInstanceNotRunning(
            `modify servers.dat (${a.action})`,
            inst.summary.id,
            runningStatus,
            launchStatus.jvm_pid,
            a.dry_run,
            a.force
          );
        }

        const exists = fs.existsSync(filePath);
        const servers: ServerDatEntry[] = exists ? parseServersDat(fs.readFileSync(filePath)) : [];

        if (a.action === "add") {
          if (!a.name || !a.ip) {
            throw new PrismMcpError("INVALID_INPUT", "add requires both name and ip.");
          }
          const entry: ServerDatEntry = { name: a.name, ip: a.ip };
          if (a.hidden !== undefined) entry.hidden = a.hidden;
          if (a.accept_textures !== undefined) entry.acceptTextures = a.accept_textures;
          servers.push(entry);
        } else if (a.action === "update") {
          if (a.index === undefined || a.index >= servers.length) {
            throw new PrismMcpError("INVALID_INPUT", `Invalid server index: ${String(a.index)}`);
          }
          const cur = { ...servers[a.index] };
          if (a.name !== undefined) cur.name = a.name;
          if (a.ip !== undefined) cur.ip = a.ip;
          if (a.hidden !== undefined) cur.hidden = a.hidden;
          if (a.accept_textures !== undefined) cur.acceptTextures = a.accept_textures;
          servers[a.index] = cur;
        } else if (a.action === "remove") {
          if (a.index === undefined || a.index >= servers.length) {
            throw new PrismMcpError("INVALID_INPUT", `Invalid server index: ${String(a.index)}`);
          }
          servers.splice(a.index, 1);
        } else if (a.action === "reorder") {
          if (a.index === undefined || a.new_index === undefined || a.index >= servers.length || a.new_index >= servers.length) {
            throw new PrismMcpError("INVALID_INPUT", "reorder requires valid index and new_index within server list.");
          }
          const [moved] = servers.splice(a.index, 1);
          servers.splice(a.new_index, 0, moved);
        }

        const summary = servers.map((s, idx) => ({
          index: idx,
          name: s.name,
          ip: s.ip,
          hidden: s.hidden ?? false,
          accept_textures: s.acceptTextures ?? null,
        }));

        if (a.dry_run) {
          return { dry_run: true, instance_id: inst.summary.id, action: a.action, total: summary.length, servers: summary };
        }

        let backupPath: string | null = null;
        if (exists) {
          backupPath = moveToTrash(fileAdapter.getDataDir(), filePath, `servers-${inst.summary.id}.dat`);
        }
        writeFileAtomic(filePath, serializeServersDat(servers));
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          action: a.action,
          total: summary.length,
          backup_path: backupPath,
          servers: summary,
        };
      })
  );

  server.registerTool(
    "ping_server",
    {
      description:
        "Send a read-only Minecraft Server List Ping (TCP status handshake) to check if a server is online, its latency, version, player count, and MOTD.",
      inputSchema: {
        address: z.string().min(1).describe("Server address (host, host:port, or [ipv6]:port)"),
        timeout_ms: z.number().int().min(500).max(15000).default(4000).describe("Connection timeout in ms (500-15000)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) => runTool(args, (a) => pingMinecraftServer(a.address, a.timeout_ms))
  );
}
