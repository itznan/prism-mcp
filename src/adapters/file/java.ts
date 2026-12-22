import fs from "node:fs";
import path from "node:path";
import {
  DiscoveredInstance,
  FileAdapterGuardContext,
  JavaInstallRecord,
  JavaInstallsSummary,
} from "./types.js";

export interface JavaContext extends Pick<FileAdapterGuardContext, "dataDir" | "assertReadPath"> {
  readGlobalConfig: () => Record<string, string>;
  resolveInstance: (instanceId: string) => DiscoveredInstance;
  discoverInstances: () => DiscoveredInstance[];
}

function parseJavaReleaseFile(
  ctx: Pick<FileAdapterGuardContext, "assertReadPath">,
  homeDir: string
): { version?: string; implementor?: string; arch?: string } {
  const candidates = [
    path.join(homeDir, "release"),
    path.join(homeDir, "Contents", "Home", "release"),
  ];
  for (const relPath of candidates) {
    if (!fs.existsSync(relPath)) continue;
    ctx.assertReadPath(relPath);
    try {
      const text = fs.readFileSync(relPath, "utf8");
      const props: Record<string, string> = {};
      for (const line of text.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const k = line.slice(0, eq).trim();
        const v = line.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
        props[k] = v;
      }
      return {
        version: props.JAVA_VERSION || props.JAVA_RUNTIME_VERSION,
        implementor: props.IMPLEMENTOR,
        arch: props.OS_ARCH,
      };
    } catch {
      // Ignore unreadable release file
    }
  }
  return {};
}

export function listJavaInstalls(ctx: JavaContext, instanceId?: string): JavaInstallsSummary {
  const globalCfg = ctx.readGlobalConfig();
  const configuredJavaPath = globalCfg.JavaPath?.trim() || null;

  const pinnedJavas: Record<string, string> = {};
  if (globalCfg.PinnedJavaPaths) {
    try {
      const parsed = JSON.parse(globalCfg.PinnedJavaPaths) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim()) {
            pinnedJavas[k] = v.trim();
          }
        }
      }
    } catch {
      // Ignore malformed PinnedJavaPaths
    }
  }

  const installs: JavaInstallRecord[] = [];
  if (configuredJavaPath) {
    installs.push({ path: configuredJavaPath, source: "global_default" });
  }
  for (const [major, javaBin] of Object.entries(pinnedJavas)) {
    installs.push({ path: javaBin, source: "pinned_java", java_major: major });
  }

  const instancesToCheck = instanceId ? [ctx.resolveInstance(instanceId)] : ctx.discoverInstances();
  for (const inst of instancesToCheck) {
    const instJava = inst.configMap.JavaPath?.trim();
    if (instJava && (inst.configMap.OverrideJavaLocation === "true" || instanceId !== undefined)) {
      installs.push({
        path: instJava,
        source: "instance_override",
        instance_id: inst.summary.id,
        version: inst.configMap.JavaVersion?.trim() || undefined,
        implementor: inst.configMap.JavaVendor?.trim() || undefined,
        arch: inst.configMap.JavaArchitecture?.trim() || undefined,
      });
    }
  }

  // Scan managed Java runtimes inside <dataDir>/java/ without running external binaries
  const managedJavaRoot = path.join(ctx.dataDir, "java");
  if (fs.existsSync(managedJavaRoot)) {
    ctx.assertReadPath(managedJavaRoot);
    try {
      for (const entry of fs.readdirSync(managedJavaRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const homeDir = path.join(managedJavaRoot, entry.name);
        const binCandidates = [
          path.join(homeDir, "bin", "javaw.exe"),
          path.join(homeDir, "bin", "java.exe"),
          path.join(homeDir, "bin", "java"),
          path.join(homeDir, "Contents", "Home", "bin", "java"),
        ];
        const foundBin = binCandidates.find((p) => fs.existsSync(p));
        if (!foundBin) continue;
        const releaseInfo = parseJavaReleaseFile(ctx, homeDir);
        installs.push({
          path: foundBin,
          source: "managed_runtime",
          version: releaseInfo.version,
          implementor: releaseInfo.implementor,
          arch: releaseInfo.arch,
          exists: true,
        });
      }
    } catch {
      // Ignore unreadable java dir
    }
  }

  return {
    configured_java_path: configuredJavaPath,
    pinned_javas: pinnedJavas,
    installs,
  };
}
