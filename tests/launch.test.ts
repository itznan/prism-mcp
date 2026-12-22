import { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { CliAdapter, SpawnLike } from "../src/adapters/CliAdapter.js";
import { FileAdapter } from "../src/adapters/FileAdapter.js";
import { WebAdapter } from "../src/adapters/WebAdapter.js";
import { resolveConfig } from "../src/config.js";
import { createServer } from "../src/index.js";
import {
  checkPrismRunning,
  parseMacPsOutput,
  parseProcCmdlineBuffer,
  parseWindowsCimJson,
  ProcessInfo,
  readLinuxProcProcesses,
} from "../src/safety/runningGuard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DATA_DIR = path.resolve(__dirname, "fixtures", "prism-data");

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0];
  expect(first?.type).toBe("text");
  return JSON.parse(first.text ?? "{}") as Record<string, unknown>;
}

function makeFakeChild(pid = 4242): ChildProcess & { unrefCount: number } {
  const emitter = new EventEmitter() as ChildProcess & { unrefCount: number };
  (emitter as { pid: number }).pid = pid;
  emitter.unrefCount = 0;
  emitter.unref = () => {
    emitter.unrefCount++;
    return emitter;
  };
  return emitter;
}

describe("launch_instance with mocked spawn", () => {
  it("spawns PRISM_BIN with -d dataDir and detached/ignore/unref, without writing to stdout", async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = [];
    const fakeChild = makeFakeChild(5150);
    const spawnFn: SpawnLike = (cmd, args, opts) => {
      calls.push({ cmd, args: [...args], opts });
      return fakeChild;
    };

    const config = resolveConfig({
      env: { PRISM_DATA_DIR: FIXTURE_DATA_DIR, PRISM_BIN: "/mock/bin/prismlauncher" },
    });
    const fileAdapter = new FileAdapter(config);
    const cliAdapter = new CliAdapter(config, fileAdapter, {
      spawnFn,
      binaryExistsFn: () => true,
      probeProcessesFn: async () => [],
      tmpDir: path.join(os.tmpdir(), "nonexistent-prism-tmp-" + Date.now()),
    });
    const webAdapter = new WebAdapter({ fetchFn: async () => new Response("{}", { status: 500 }) });
    const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
    const client = new Client({ name: "launch-test", version: "0.1.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const res = await client.callTool({
        name: "launch_instance",
        arguments: {
          instance_id: "fabric-1.21.4",
          world: "Survival World",
          profile: "BuilderSteve",
        },
      });
      const data = parseToolJson(res as { content: Array<{ type: string; text?: string }> });

      expect(calls).toHaveLength(1);
      expect(calls[0].cmd).toBe(config.prismBin);
      expect(calls[0].args).toEqual([
        "-d",
        FIXTURE_DATA_DIR,
        "--launch",
        "fabric-1.21.4",
        "--world",
        "Survival World",
        "--profile",
        "BuilderSteve",
      ]);
      expect(calls[0].opts.detached).toBe(true);
      expect(calls[0].opts.stdio).toBe("ignore");
      expect(calls[0].opts.shell).toBe(false);
      expect(fakeChild.unrefCount).toBe(1);

      expect(data).toMatchObject({
        instance_id: "fabric-1.21.4",
        cli_pid: 5150,
        forwarded_to_running_instance: false,
        prism_running: false,
        prism_signals: [],
      });
      const logPaths = data.log_paths as { game_latest: string; launcher_log: string };
      expect(logPaths.game_latest).toMatch(/fabric-1\.21\.4[\\/]minecraft[\\/]logs[\\/]latest\.log$/);
      expect(logPaths.launcher_log).toMatch(/logs[\\/]PrismLauncher-0\.log$/);
      expect(stdoutSpy).not.toHaveBeenCalled();
    } finally {
      stdoutSpy.mockRestore();
      await client.close();
      await server.close();
    }
  });

  it("validates server/world exclusivity, server syntax, invalid world, unknown profile, and forwarded flag", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-launch-fwd-"));
    try {
      fs.writeFileSync(path.join(tmp, "pl1234567890ab-lockfile"), "");

      const calls: Array<readonly string[]> = [];
      const spawnFn: SpawnLike = (_cmd, args) => {
        calls.push([...args]);
        return makeFakeChild(9001);
      };

      const config = resolveConfig({
        env: { PRISM_DATA_DIR: FIXTURE_DATA_DIR, PRISM_BIN: "/mock/prismlauncher" },
      });
      const fileAdapter = new FileAdapter(config);
      const cliAdapter = new CliAdapter(config, fileAdapter, {
        spawnFn,
        binaryExistsFn: () => true,
        tmpDir: tmp,
        probeProcessesFn: async () => [
          { pid: 777, name: "prismlauncher.exe", commandLine: "C:\\PrismLauncher\\prismlauncher.exe" },
        ],
      });
      const webAdapter = new WebAdapter({ fetchFn: async () => new Response("{}", { status: 500 }) });
      const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
      const client = new Client({ name: "launch-val-test", version: "0.1.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);

      try {
        // Missing instance
        const badInst = await client.callTool({
          name: "launch_instance",
          arguments: { instance_id: "nope" },
        });
        expect(badInst.isError).toBe(true);
        expect((badInst.content as Array<{ text?: string }>)[0]?.text).toContain("list_instances");

        // Mutually exclusive server & world
        const both = await client.callTool({
          name: "launch_instance",
          arguments: { instance_id: "fabric-1.21.4", server: "play.example.com", world: "Survival World" },
        });
        expect(both.isError).toBe(true);
        expect((both.content as Array<{ text?: string }>)[0]?.text).toContain("mutually exclusive");

        // Bad server format
        const badServer = await client.callTool({
          name: "launch_instance",
          arguments: { instance_id: "fabric-1.21.4", server: "bad host; rm -rf" },
        });
        expect(badServer.isError).toBe(true);

        // Missing world
        const badWorld = await client.callTool({
          name: "launch_instance",
          arguments: { instance_id: "fabric-1.21.4", world: "Missing World" },
        });
        expect(badWorld.isError).toBe(true);
        expect((badWorld.content as Array<{ text?: string }>)[0]?.text).toContain("list_worlds");

        // Invalid profile
        const badProfile = await client.callTool({
          name: "launch_instance",
          arguments: { instance_id: "fabric-1.21.4", profile: "UnknownUser" },
        });
        expect(badProfile.isError).toBe(true);
        expect((badProfile.content as Array<{ text?: string }>)[0]?.text).toContain("accounts.json");

        expect(calls).toHaveLength(0);

        // Valid launch while Prism OS process + lockfile both active -> forwarded=true
        const okRes = await client.callTool({
          name: "launch_instance",
          arguments: {
            instance_id: "fabric-1.21.4",
            server: "mc.example.org:25565",
            offline: "LocalTester",
          },
        });
        const okData = parseToolJson(okRes as { content: Array<{ type: string; text?: string }> });
        expect(okData.forwarded_to_running_instance).toBe(true);
        expect(okData.prism_running).toBe(true);
        expect(okData.prism_signals).toEqual(["os_process", "lockfile"]);
        expect(calls[0]).toEqual([
          "-d",
          FIXTURE_DATA_DIR,
          "--launch",
          "fabric-1.21.4",
          "--server",
          "mc.example.org:25565",
          "--offline",
          "LocalTester",
        ]);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("OS process parsers & get_launch_status", () => {
  it("parses Win32_Process JSON (object and array), macOS ps output, and Linux /proc cmdline", () => {
    const winSingle = parseWindowsCimJson(
      JSON.stringify({
        ProcessId: 1234,
        Name: "javaw.exe",
        CommandLine: 'javaw.exe -Djava.library.path="C:\\inst\\natives" org.prismlauncher.EntryPoint',
      })
    );
    expect(winSingle).toHaveLength(1);
    expect(winSingle[0].pid).toBe(1234);

    const winArray = parseWindowsCimJson(
      JSON.stringify([
        { ProcessId: 100, Name: "prismlauncher.exe", CommandLine: "C:\\Prism\\prismlauncher.exe" },
        { ProcessId: 200, Name: "node.exe", CommandLine: "node prism-mcp/dist/index.js" },
      ])
    );
    expect(winArray).toHaveLength(2);

    const macProcs = parseMacPsOutput(
      [
        "  321 /Applications/Prism Launcher.app/Contents/MacOS/prismlauncher -d /tmp/prism",
        "  654 /Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home/bin/java org.prismlauncher.EntryPoint",
      ].join("\n")
    );
    expect(macProcs.map((p) => [p.pid, p.name])).toEqual([
      [321, "prismlauncher"],
      [654, "java"],
    ]);

    expect(parseProcCmdlineBuffer(Buffer.from("/usr/bin/java\0-Xmx2G\0org.prismlauncher.EntryPoint\0"))).toBe(
      "/usr/bin/java -Xmx2G org.prismlauncher.EntryPoint"
    );

    const fakeProcRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fake-proc-"));
    try {
      fs.mkdirSync(path.join(fakeProcRoot, "8888"));
      fs.writeFileSync(
        path.join(fakeProcRoot, "8888", "cmdline"),
        "/usr/bin/prismlauncher\0--launch\0pack1\0"
      );
      fs.mkdirSync(path.join(fakeProcRoot, "not-a-pid"));
      const linuxProcs = readLinuxProcProcesses(fakeProcRoot);
      expect(linuxProcs).toEqual([
        { pid: 8888, name: "prismlauncher", commandLine: "/usr/bin/prismlauncher --launch pack1" },
      ]);
    } finally {
      fs.rmSync(fakeProcRoot, { recursive: true, force: true });
    }
  });

  it("handles all four runningGuard cases: stale lockfile alone, live-PID lockfile, os_process only, and both", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-guard-cases-"));
    try {
      const lockPath = path.join(tmp, "plabcdef012345-lockfile");

      // 1a. Stale 0-byte QtLockedFile alone (no os_process) -> running: false, possible
      fs.writeFileSync(lockPath, "");
      const emptyLock = await checkPrismRunning({
        tmpDir: tmp,
        probeProcessesFn: async () => [
          { pid: 99, name: "node.exe", commandLine: "node E:\\proj\\prism-mcp\\dist\\index.js" },
        ],
      });
      expect(emptyLock.running).toBe(false);
      expect(emptyLock.confidence).toBe("possible");
      expect(emptyLock.signals).toEqual(["lockfile_stale_or_unverified"]);
      expect(emptyLock.lockfiles[0]).toEqual({
        path: lockPath,
        size_bytes: 0,
        format: "qt_lockedfile_empty",
        pid: null,
        pid_alive: null,
      });

      // 1b. QLockFile with dead PID alone -> running: false, none, pid_alive: false
      fs.writeFileSync(lockPath, "999999\nPrismLauncher\nhost\n");
      const deadPidLock = await checkPrismRunning({
        tmpDir: tmp,
        probeProcessesFn: async () => [{ pid: 99, name: "node.exe", commandLine: "node app.js" }],
      });
      expect(deadPidLock.running).toBe(false);
      expect(deadPidLock.confidence).toBe("none");
      expect(deadPidLock.signals).toEqual(["lockfile_stale_or_unverified"]);
      expect(deadPidLock.lockfiles[0]).toMatchObject({
        path: lockPath,
        format: "qt_qlockfile",
        pid: 999999,
        pid_alive: false,
      });

      // 2. Lockfile with live PID (binary renamed / wrapper not matching prismlauncher) -> running: false, possible, pid_alive: true
      fs.writeFileSync(lockPath, "4321\nPrismLauncher\nhost\n");
      const livePidLock = await checkPrismRunning({
        tmpDir: tmp,
        probeProcessesFn: async () => [
          { pid: 4321, name: "wrapper.exe", commandLine: "wrapper.exe --data ." },
        ],
      });
      expect(livePidLock.running).toBe(false);
      expect(livePidLock.confidence).toBe("possible");
      expect(livePidLock.signals).toEqual(["lockfile_stale_or_unverified"]);
      expect(livePidLock.lockfiles[0]).toMatchObject({
        path: lockPath,
        format: "qt_qlockfile",
        pid: 4321,
        pid_alive: true,
      });

      // 3. os_process only (no lockfile) -> running: true, confirmed
      fs.rmSync(lockPath);
      const osOnly = await checkPrismRunning({
        tmpDir: tmp,
        probeProcessesFn: async () => [
          { pid: 777, name: "prismlauncher.exe", commandLine: "C:\\Prism\\prismlauncher.exe" },
        ],
      });
      expect(osOnly.running).toBe(true);
      expect(osOnly.confidence).toBe("confirmed");
      expect(osOnly.signals).toEqual(["os_process"]);
      expect(osOnly.prism_pids).toEqual([777]);
      expect(osOnly.lockfiles).toEqual([]);

      // 4. Both os_process and lockfile -> running: true, confirmed
      fs.writeFileSync(lockPath, "");
      const both = await checkPrismRunning({
        tmpDir: tmp,
        probeProcessesFn: async () => [
          { pid: 777, name: "prismlauncher.exe", commandLine: "C:\\Prism\\prismlauncher.exe" },
        ],
      });
      expect(both.running).toBe(true);
      expect(both.confidence).toBe("confirmed");
      expect(both.signals).toEqual(["os_process", "lockfile"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("launch_instance does not set forwarded_to_running_instance when only a stale lockfile is present", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-stale-launch-"));
    try {
      fs.writeFileSync(path.join(tmp, "plstale123-lockfile"), "");
      const config = resolveConfig({
        env: { PRISM_DATA_DIR: FIXTURE_DATA_DIR, PRISM_BIN: "/mock/bin/prismlauncher" },
      });
      const fileAdapter = new FileAdapter(config);
      const cliAdapter = new CliAdapter(config, fileAdapter, {
        spawnFn: () => makeFakeChild(8181),
        binaryExistsFn: () => true,
        probeProcessesFn: async () => [],
        tmpDir: tmp,
      });
      const res = await cliAdapter.launchInstance({ instance_id: "fabric-1.21.4" });
      expect(res.forwarded_to_running_instance).toBe(false);
      expect(res.prism_running).toBe(false);
      expect(res.confidence).toBe("possible");
      expect(res.prism_signals).toEqual(["lockfile_stale_or_unverified"]);
      expect(res.lockfiles[0].path).toBe(path.join(tmp, "plstale123-lockfile"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("get_launch_status detects running JVM from Win32_Process/ps output and redacts --accessToken", async () => {
    const fakeToken = "FAKE_MC_ACCESS_TOKEN_SHOULD_NOT_LEAK_99999";
    const nativesPath = path.join(FIXTURE_DATA_DIR, "instances", "fabric-1.21.4", "natives");
    const winCannedStdout = JSON.stringify([
      {
        ProcessId: 44110,
        Name: "javaw.exe",
        CommandLine: `"C:\\Program Files\\Java\\jdk-21\\bin\\javaw.exe" "-Djava.library.path=${nativesPath}" org.prismlauncher.EntryPoint --username BuilderSteve --accessToken ${fakeToken} --uuid 1111`,
      },
    ]);
    const parsedProcs: ProcessInfo[] = parseWindowsCimJson(winCannedStdout);

    const config = resolveConfig({ env: { PRISM_DATA_DIR: FIXTURE_DATA_DIR, PRISM_BIN: "/mock/prism" } });
    const fileAdapter = new FileAdapter(config);
    const cliAdapter = new CliAdapter(config, fileAdapter, {
      probeProcessesFn: async () => parsedProcs,
      binaryExistsFn: () => true,
      tmpDir: path.join(os.tmpdir(), "nonexistent-prism-tmp-" + Date.now()),
    });
    const webAdapter = new WebAdapter({ fetchFn: async () => new Response("{}", { status: 500 }) });
    const server = createServer(config, { fileAdapter, webAdapter, cliAdapter });
    const client = new Client({ name: "status-test", version: "0.1.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const runningRes = await client.callTool({
        name: "get_launch_status",
        arguments: { instance_id: "fabric-1.21.4" },
      });
      const runningData = parseToolJson(runningRes as { content: Array<{ type: string; text?: string }> });
      expect(runningData.state).toBe("running");
      expect(runningData.jvm_pid).toBe(44110);
      const serialized = JSON.stringify(runningData);
      expect(serialized).not.toContain(fakeToken);
      expect(serialized).toContain("--accessToken [REDACTED]");

      // Unmatched instance with no logs -> state "unknown" with explanation
      const unknownRes = await client.callTool({
        name: "get_launch_status",
        arguments: { instance_id: "legacy-dotmc" },
      });
      const unknownData = parseToolJson(unknownRes as { content: Array<{ type: string; text?: string }> });
      expect(unknownData.state).toBe("unknown");
      expect(unknownData.jvm_pid).toBeNull();
      expect(String(unknownData.state_reason)).toContain("No active Minecraft JVM");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("extracts matched -Djava.library.path and EntryPoint from real 11k-char forward-slash Win32_Process cmdline", async () => {
    const nativesForward = path
      .join(FIXTURE_DATA_DIR, "instances", "fabric-1.21.4", "natives")
      .replace(/\\/g, "/");
    const longClasspath = Array.from(
      { length: 120 },
      (_, i) => `C:/Users/demo/AppData/Roaming/PrismLauncher/libraries/org/example/lib-${i}/1.0.${i}/lib-${i}-1.0.${i}.jar`
    ).join(";");
    const realShapeCmd =
      `C:\\Users\\demo\\java\\bin\\javaw.exe -Duser.language=en -XX:+UseZGC -Xms2048m -Xmx4096m ` +
      `-Djava.library.path=${nativesForward} -cp ${longClasspath} org.prismlauncher.EntryPoint`;
    expect(realShapeCmd.length).toBeGreaterThan(10_500);

    const parsedProcs = parseWindowsCimJson(
      JSON.stringify([{ ProcessId: 20740, Name: "javaw.exe", CommandLine: realShapeCmd }])
    );

    const config = resolveConfig({ env: { PRISM_DATA_DIR: FIXTURE_DATA_DIR, PRISM_BIN: "/mock/prism" } });
    const fileAdapter = new FileAdapter(config);
    const cliAdapter = new CliAdapter(config, fileAdapter, {
      probeProcessesFn: async () => parsedProcs,
      binaryExistsFn: () => true,
      tmpDir: path.join(os.tmpdir(), "nonexistent-prism-tmp-" + Date.now()),
    });

    const res = await cliAdapter.getLaunchStatus("fabric-1.21.4");
    expect(res.state).toBe("running");
    expect(res.jvm_pid).toBe(20740);
    expect(res.evidence[0]).toContain(`-Djava.library.path=${nativesForward}`);
    expect(res.evidence[0]).toContain("org.prismlauncher.EntryPoint");
    expect(res.evidence[0].length).toBeLessThan(600);
  });

  it("reports running='unknown' and confidence='unknown' when process probe fails", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-probe-fail-"));
    try {
      const lockPath = path.join(tmp, "pl9999-lockfile");
      fs.writeFileSync(lockPath, "4321\nPrismLauncher\nhost\n");

      const status = await checkPrismRunning({
        tmpDir: tmp,
        probeProcessesFn: async () => {
          throw new Error("Get-CimInstance failed");
        },
      });
      expect(status.running).toBe("unknown");
      expect(status.confidence).toBe("unknown");
      expect(status.signals).toEqual(["process_probe_failed", "lockfile_stale_or_unverified"]);
      expect(status.lockfiles[0].pid_alive).toBeNull();
      expect(status.note).toContain("Get-CimInstance failed");

      expect(() => parseWindowsCimJson("not valid json")).toThrow();
      expect(() => readLinuxProcProcesses(path.join(tmp, "missing-proc"))).toThrow();

      const config = resolveConfig({ env: { PRISM_DATA_DIR: FIXTURE_DATA_DIR, PRISM_BIN: "/mock/prism" } });
      const fileAdapter = new FileAdapter(config);
      const cliAdapter = new CliAdapter(config, fileAdapter, {
        probeProcessesFn: async () => {
          throw new Error("probe boom");
        },
        binaryExistsFn: () => true,
        tmpDir: tmp,
      });
      const launchStatus = await cliAdapter.getLaunchStatus("fabric-1.21.4");
      expect(launchStatus.state).toBe("unknown");
      expect(launchStatus.prism_running).toBe("unknown");
      expect(launchStatus.confidence).toBe("unknown");
      expect(launchStatus.prism_signals).toContain("process_probe_failed");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves full -Djava.library.path with spaces (quoted and unquoted) for '26.3 Fabric' while keeping redaction", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-263-fabric-"));
    try {
      const instRoot = path.join(tmp, "instances", "26.3 Fabric");
      fs.mkdirSync(instRoot, { recursive: true });
      fs.writeFileSync(path.join(instRoot, "instance.cfg"), "[General]\nInstanceType=OneSix\nname=26.3 Fabric\n", "utf8");
      fs.writeFileSync(
        path.join(instRoot, "mmc-pack.json"),
        JSON.stringify({ formatVersion: 1, components: [{ uid: "net.minecraft", version: "26.3" }] }),
        "utf8"
      );
      const nativesPath = path.join(instRoot, "natives");

      const config = resolveConfig({ env: { PRISM_DATA_DIR: tmp, PRISM_BIN: "/mock/prism" } });
      const fileAdapter = new FileAdapter(config);

      // Quoted "-Djava.library.path=..." with spaces + token to verify redaction
      const cliQuoted = new CliAdapter(config, fileAdapter, {
        platform: "win32",
        binaryExistsFn: () => true,
        tmpDir: path.join(tmp, "empty-tmp"),
        probeProcessesFn: async () => [
          {
            pid: 1111,
            name: "javaw.exe",
            commandLine: `javaw.exe "-Djava.library.path=${nativesPath}" -cp foo.jar org.prismlauncher.EntryPoint --accessToken FAKE_SECRET_TOKEN_999`,
          },
        ],
      });
      const quotedStatus = await cliQuoted.getLaunchStatus("26.3 Fabric");
      expect(quotedStatus.jvm_pid).toBe(1111);
      expect(quotedStatus.evidence[0]).toContain(`"-Djava.library.path=${nativesPath}"`);
      expect(quotedStatus.evidence[0]).not.toContain("FAKE_SECRET_TOKEN_999");
      expect(quotedStatus.evidence[0]).toContain("[REDACTED]");

      // Unquoted -Djava.library.path=... with spaces (matching Windows PrismLauncher output)
      const unquotedNatives = nativesPath.replace(/\\/g, "/");
      const cliUnquoted = new CliAdapter(config, fileAdapter, {
        platform: "win32",
        binaryExistsFn: () => true,
        tmpDir: path.join(tmp, "empty-tmp"),
        probeProcessesFn: async () => [
          {
            pid: 2222,
            name: "javaw.exe",
            commandLine: `javaw.exe -Djava.library.path=${unquotedNatives} -cp foo.jar org.prismlauncher.EntryPoint --accessToken FAKE_SECRET_TOKEN_888`,
          },
        ],
      });
      const unquotedStatus = await cliUnquoted.getLaunchStatus("26.3 Fabric");
      expect(unquotedStatus.jvm_pid).toBe(2222);
      expect(unquotedStatus.evidence[0]).toContain(`-Djava.library.path=${unquotedNatives}`);
      expect(unquotedStatus.evidence[0]).not.toContain("FAKE_SECRET_TOKEN_888");
      expect(unquotedStatus.evidence[0]).toContain("[REDACTED]");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
