import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import {
  MetaLoaderType,
  MODRINTH_CDN_HOSTS,
  MRPACK_ALLOWED_HOSTS,
  WebAdapter,
} from "../adapters/WebAdapter.js";
import { PrismMcpError } from "../errors.js";
import { getIniMap, IniDocument, parseIni, removeIniKeys, serializeIni, setIniValue } from "../parsers/ini.js";
import { extractInstanceVersions, MmcComponent, parseMmcPack, serializeMmcPack } from "../parsers/mmcPack.js";
import { extractZipEntries, inspectZipArchive } from "../parsers/modArchive.js";
import { derivePackwizSlug, mapModrinthSide, parseModrinthCdnUrl } from "../parsers/packwiz.js";
import { assertSafeZipEntryPath, assertWithinRoots } from "../safety/pathGuard.js";
import { redactLogText } from "../safety/secretGuard.js";
import {
  DEFAULT_MAX_DOWNLOAD_BYTES,
  hashFileStream,
  ParsedMrpackPlan,
  resolveMetaComponents,
} from "../services/platform.js";
import { buildRunningWarnings, runTool } from "./helpers.js";

const UNSAFE_IMPORT_CFG_KEYS = [
  "PreLaunchCommand",
  "WrapperCommand",
  "PostExitCommand",
  "JavaPath",
  "JvmArgs",
  "Env",
] as const;

const UNSAFE_IMPORT_CFG_LOWER = new Set(UNSAFE_IMPORT_CFG_KEYS.map((k) => k.toLowerCase()));

const UNSAFE_PAIRED_OVERRIDES: Record<string, string> = {
  prelaunchcommand: "OverrideCommands",
  wrappercommand: "OverrideCommands",
  postexitcommand: "OverrideCommands",
  javapath: "OverrideJavaLocation",
  jvmargs: "OverrideJavaArgs",
  env: "OverrideEnv",
};

function collectUnsafeImportConfig(doc: IniDocument): {
  entries: Record<string, string>;
  keys: string[];
  pairedOverrides: string[];
} {
  const entries: Record<string, string> = {};
  const keys: string[] = [];
  const paired = new Set<string>();
  for (const line of doc.lines) {
    if (line.kind !== "entry") continue;
    const lower = line.key.toLowerCase();
    if (!UNSAFE_IMPORT_CFG_LOWER.has(lower)) continue;
    entries[line.key] = redactLogText(line.value).text;
    if (!keys.includes(line.key)) keys.push(line.key);
    const pairedKey = UNSAFE_PAIRED_OVERRIDES[lower];
    if (pairedKey) paired.add(pairedKey);
  }
  return { entries, keys, pairedOverrides: Array.from(paired) };
}

function parseMrpackManifest(rawBuf: Buffer, gameRootForCheck: string): ParsedMrpackPlan {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
  } catch (err) {
    throw new PrismMcpError(
      "INVALID_MODPACK",
      `Failed to parse modrinth.index.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (obj.formatVersion !== 1 || obj.game !== "minecraft") {
    throw new PrismMcpError(
      "INVALID_MODPACK",
      `Unsupported modrinth.index.json formatVersion (${String(obj.formatVersion)}) or game (${String(obj.game)}).`
    );
  }

  const deps = (obj.dependencies && typeof obj.dependencies === "object"
    ? obj.dependencies
    : {}) as Record<string, unknown>;
  const mcVersion = typeof deps.minecraft === "string" ? deps.minecraft : "";
  if (!mcVersion) {
    throw new PrismMcpError("INVALID_MODPACK", "modrinth.index.json missing dependencies.minecraft.");
  }

  let loader: "none" | MetaLoaderType = "none";
  let loaderVersion: string | undefined;
  const loaderKeyMap: Array<[string, MetaLoaderType]> = [
    ["fabric-loader", "fabric"],
    ["fabric", "fabric"],
    ["quilt-loader", "quilt"],
    ["quilt", "quilt"],
    ["neoforge", "neoforge"],
    ["forge", "forge"],
  ];
  for (const [k, l] of loaderKeyMap) {
    if (typeof deps[k] === "string" && deps[k]) {
      loader = l;
      loaderVersion = String(deps[k]);
      break;
    }
  }

  const rawFiles = Array.isArray(obj.files) ? obj.files : [];
  const files: ParsedMrpackPlan["files"] = [];
  let totalDownloadBytes = 0;

  for (const item of rawFiles) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const env = (rec.env && typeof rec.env === "object" ? rec.env : null) as Record<string, unknown> | null;
    if (env && env.client === "unsupported") continue;

    const rawPath = typeof rec.path === "string" ? rec.path : "";
    const safeRel = assertSafeZipEntryPath(rawPath);
    assertWithinRoots(path.resolve(gameRootForCheck, safeRel), [gameRootForCheck]);

    const downloads = Array.isArray(rec.downloads)
      ? rec.downloads.filter((u): u is string => typeof u === "string" && u.length > 0)
      : [];
    const allowedUrls = downloads.filter((u) => {
      try {
        const parsed = new URL(u);
        return parsed.protocol === "https:" && MRPACK_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
      } catch {
        return false;
      }
    });
    if (downloads.length === 0 || allowedUrls.length === 0) {
      throw new PrismMcpError(
        "UNSAFE_DOWNLOAD_HOST",
        `Modpack entry '${safeRel}' has no HTTPS URL on allowed .mrpack hosts (${Array.from(MRPACK_ALLOWED_HOSTS).join(", ")}).`
      );
    }

    const hashes = (rec.hashes && typeof rec.hashes === "object" ? rec.hashes : {}) as Record<string, unknown>;
    const sha512 = typeof hashes.sha512 === "string" ? hashes.sha512.toLowerCase() : undefined;
    const sha1 = typeof hashes.sha1 === "string" ? hashes.sha1.toLowerCase() : undefined;
    if (!sha512 && !sha1) {
      throw new PrismMcpError("INVALID_MODPACK", `Modpack entry '${safeRel}' is missing sha512/sha1 hashes.`);
    }

    const fileSize = typeof rec.fileSize === "number" && rec.fileSize >= 0 ? rec.fileSize : 0;
    totalDownloadBytes += fileSize;
    files.push({
      path: safeRel,
      downloads: allowedUrls,
      fileSize,
      sha512,
      sha1,
      env: env
        ? {
            client: typeof env.client === "string" ? env.client : undefined,
            server: typeof env.server === "string" ? env.server : undefined,
          }
        : undefined,
    });
  }

  return {
    packName: typeof obj.name === "string" && obj.name ? obj.name : "Modrinth Modpack",
    versionId: typeof obj.versionId === "string" ? obj.versionId : "",
    mcVersion,
    loader,
    loaderVersion,
    files,
    totalDownloadBytes,
  };
}


export function registerPlatformModpackTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  webAdapter: WebAdapter,
  cliAdapter: CliAdapter
): void {
  server.registerTool(
    "import_modpack",
    {
      description:
        "Import a modpack natively (.mrpack Modrinth pack / Modrinth project ID, or MultiMC .zip via streaming yauzl with zip-slip/zip-bomb & hash checks), or fall back to 'prismlauncher --import' for CurseForge/other formats. WARNING: CLI fallback opens a GUI modal dialog requiring user interaction and only runs when dry_run=false AND allow_gui_import=true.",
      inputSchema: {
        source: z
          .string()
          .min(1)
          .describe("Local .mrpack/.zip path inside Prism dataDir, or Modrinth project ID/slug or modrinth://modpack/<id>"),
        name: z.string().min(1).optional().describe("Optional display name override for the created instance"),
        dry_run: z.boolean().default(true).describe("Preview import plan without modifying disk (default true)"),
        keep_unsafe_config: z
          .boolean()
          .default(false)
          .describe(
            "Explicit opt-in to keep PreLaunchCommand, WrapperCommand, PostExitCommand, JavaPath, JvmArgs, and Env from an imported instance.cfg (stripped by default)"
          ),
        allow_gui_import: z
          .boolean()
          .default(false)
          .describe("Required (along with dry_run=false) to spawn interactive GUI 'prismlauncher --import' fallback"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const dataDir = fileAdapter.getDataDir();
        const primaryDir = fileAdapter.getPrimaryInstanceDir();
        fileAdapter.assertWritePath(primaryDir);

        const runningStatus = await cliAdapter.checkRunningStatus();
        const warnings = buildRunningWarnings(runningStatus, null);

        const srcTrimmed = a.source.trim();
        let archivePath: string | null = null;
        let downloadedTempArchive: string | null = null;
        let managedUrl: string | undefined;
        let managedProjectId: string | undefined;
        let managedVersionId: string | undefined;

        const modrinthUrlMatch = srcTrimmed.match(/^(?:modrinth:\/\/modpack\/|https:\/\/modrinth\.com\/modpack\/)([^/?#]+)/i);
        const isDirectRemoteArchive = /^https?:\/\//i.test(srcTrimmed) && !modrinthUrlMatch;
        const looksLikeLocalPath =
          /[\\/]/.test(srcTrimmed) || /\.(?:mrpack|zip)$/i.test(srcTrimmed) || srcTrimmed.startsWith(".");

        try {
          if (modrinthUrlMatch || (!isDirectRemoteArchive && !/^[a-z]+:\/\//i.test(srcTrimmed) && !looksLikeLocalPath)) {
            const slugOrId = modrinthUrlMatch ? modrinthUrlMatch[1] : srcTrimmed;
            const proj = await webAdapter.getModrinthProject(slugOrId);
            const versions = await webAdapter.getModrinthProjectVersions(proj.id);
            if (versions.length === 0) {
              throw new PrismMcpError("WEB_NOT_FOUND", `No versions found on Modrinth for modpack '${slugOrId}'.`);
            }
            const ver = versions[0];
            const mrFile = webAdapter.pickPrimaryVersionFile(ver);
            const tmpBase = fileAdapter.assertWritePath(path.join(primaryDir, ".tmp"));
            downloadedTempArchive = fileAdapter.assertWritePath(
              path.join(tmpBase, `prism-mcp-import-${crypto.randomUUID()}.mrpack`)
            );
            await webAdapter.downloadFileVerified(mrFile.url, downloadedTempArchive, {
              expectedSha512: mrFile.hashes.sha512,
              expectedSha1: mrFile.hashes.sha1,
              maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
              allowedHosts: MODRINTH_CDN_HOSTS,
            });
            archivePath = downloadedTempArchive;
            managedProjectId = proj.id;
            managedVersionId = ver.id;
            managedUrl = `https://modrinth.com/modpack/${proj.slug}`;
          } else if (isDirectRemoteArchive) {
            webAdapter.validateDownloadUrl(srcTrimmed, MRPACK_ALLOWED_HOSTS);
            const tmpBase = fileAdapter.assertWritePath(path.join(primaryDir, ".tmp"));
            downloadedTempArchive = fileAdapter.assertWritePath(
              path.join(tmpBase, `prism-mcp-remote-${crypto.randomUUID()}.mrpack`)
            );
            await webAdapter.downloadFileVerified(srcTrimmed, downloadedTempArchive, {
              maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
              allowedHosts: MRPACK_ALLOWED_HOSTS,
            });
            archivePath = downloadedTempArchive;
          } else if (/^[a-z]+:\/\//i.test(srcTrimmed)) {
            // Non-Modrinth URI schemes (e.g. curseforge://install?...) require Prism GUI --import
            archivePath = null;
          } else {
            const resolvedLocal = path.isAbsolute(srcTrimmed)
              ? path.resolve(srcTrimmed)
              : path.resolve(dataDir, srcTrimmed);
            archivePath = fileAdapter.assertReadPath(resolvedLocal);
            if (!fs.existsSync(archivePath) || !fs.statSync(archivePath).isFile()) {
              throw new PrismMcpError("FILE_NOT_FOUND", `Modpack archive '${archivePath}' not found.`);
            }
          }

          if (!archivePath) {
            warnings.push(
              "GUI DIALOG WARNING: CurseForge and external URI schemes use 'prismlauncher --import', which opens a GUI modal requiring user interaction."
            );
            if (a.dry_run) {
              return {
                dry_run: true,
                mode: "cli_gui_fallback",
                requires_user_interaction: true,
                source: srcTrimmed,
                warnings,
              };
            }
            if (!a.allow_gui_import) {
              throw new PrismMcpError(
                "GUI_IMPORT_REQUIRES_OPT_IN",
                "CLI '--import' opens a GUI modal window requiring user interaction. Pass allow_gui_import=true alongside dry_run=false to spawn it.",
                "Use dry_run=true to preview, or confirm with allow_gui_import=true."
              );
            }
            const spawned = await cliAdapter.spawnGuiImport(srcTrimmed);
            return {
              dry_run: false,
              mode: "cli_gui_fallback",
              requires_user_interaction: true,
              cli_pid: spawned.cli_pid,
              forwarded_to_running_instance: spawned.forwarded_to_running_instance,
              warnings,
            };
          }

          // Inspect archive via streaming yauzl (enforces zip-slip, symlinks, and zip-bomb caps)
          const inspection = await inspectZipArchive(archivePath, (safePath) => {
            return (
              safePath === "modrinth.index.json" ||
              safePath === "manifest.json" ||
              safePath === "instance.cfg" ||
              safePath === "mmc-pack.json" ||
              /^[^/]+\/(?:instance\.cfg|mmc-pack\.json)$/.test(safePath)
            );
          });

          const mrIndexBuf = inspection.matchedFiles.get("modrinth.index.json");
          if (mrIndexBuf) {
            const dummyGameRoot = path.join(primaryDir, "__plan_check__", "minecraft");
            const mrPlan = parseMrpackManifest(mrIndexBuf, dummyGameRoot);
            const displayName = (a.name ?? mrPlan.packName).trim();
            const targetId = fileAdapter.deriveSafeInstanceId(displayName);
            const targetRoot = fileAdapter.assertWritePath(path.join(primaryDir, targetId));
            fileAdapter.checkInstanceIdCollision(targetId);

            const metaResolved = await resolveMetaComponents(
              webAdapter,
              mrPlan.mcVersion,
              mrPlan.loader,
              mrPlan.loaderVersion
            );

            if (a.dry_run) {
              return {
                dry_run: true,
                mode: "headless_mrpack",
                requires_user_interaction: false,
                pack_name: mrPlan.packName,
                mc_version: mrPlan.mcVersion,
                loader: mrPlan.loader,
                loader_version: metaResolved.loaderVersion,
                file_count: mrPlan.files.length,
                total_download_bytes: mrPlan.totalDownloadBytes,
                target_instance_id: targetId,
                target_instance_root: targetRoot,
                components: metaResolved.components,
                warnings,
              };
            }

            const tmpBase = fileAdapter.assertWritePath(path.join(primaryDir, ".tmp"));
            const stagingDir = fileAdapter.assertWritePath(path.join(tmpBase, `prism-mcp-${crypto.randomUUID()}`));
            const uuid = crypto.randomUUID().replace(/-/g, "");
            const stagingGameRoot = path.join(stagingDir, "minecraft");
            fs.mkdirSync(stagingGameRoot, { recursive: true });

            try {
              // Extract overrides/ then client-overrides/
              for (const overridePrefix of ["overrides/", "client-overrides/"]) {
                await extractZipEntries(
                  archivePath,
                  (safeEntry) =>
                    safeEntry.startsWith(overridePrefix) ? safeEntry.slice(overridePrefix.length) : null,
                  stagingGameRoot
                );
              }

              // Download every manifest file safely with hash verification & write Packwiz metadata when applicable
              for (const f of mrPlan.files) {
                const finalFilePath = assertWithinRoots(path.resolve(stagingGameRoot, f.path), [stagingGameRoot]);
                const tmpDlPath = assertWithinRoots(
                  path.resolve(stagingDir, `.dl-${crypto.randomUUID()}.tmp`),
                  [stagingDir]
                );
                let succeededUrl: string | null = null;
                let dlResult: { bytesWritten: number; sha512: string; sha1: string } | null = null;
                let lastErr: unknown;
                for (const url of f.downloads) {
                  try {
                    dlResult = await webAdapter.downloadFileVerified(url, tmpDlPath, {
                      expectedSha512: f.sha512,
                      expectedSha1: f.sha1,
                      maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
                      allowedHosts: MRPACK_ALLOWED_HOSTS,
                    });
                    fs.mkdirSync(path.dirname(finalFilePath), { recursive: true });
                    fs.renameSync(tmpDlPath, finalFilePath);
                    succeededUrl = url;
                    break;
                  } catch (e) {
                    lastErr = e;
                  }
                }
                if (!succeededUrl || !dlResult) throw lastErr;

                const pathParts = f.path.split("/");
                const folderName = pathParts[0];
                const baseFilename = pathParts[1];
                if (
                  pathParts.length === 2 &&
                  baseFilename &&
                  (folderName === "mods" || folderName === "resourcepacks" || folderName === "shaderpacks")
                ) {
                  const cdnIds = parseModrinthCdnUrl(succeededUrl);
                  if (cdnIds) {
                    const slug = derivePackwizSlug(baseFilename);
                    fileAdapter.writePackwizModrinthMetadata({
                      targetDir: path.join(stagingGameRoot, folderName),
                      folder: folderName,
                      slug,
                      entry: {
                        name: slug,
                        filename: baseFilename,
                        side: mapModrinthSide(f.env?.client, f.env?.server),
                        loaders: folderName === "mods" && mrPlan.loader !== "none" ? [mrPlan.loader] : [],
                        mcVersions: [mrPlan.mcVersion],
                        releaseType: "release",
                        versionNumber: cdnIds.versionId,
                        dependencies: [],
                        lockUpdate: true,
                        downloadUrl: succeededUrl,
                        hashFormat: f.sha512 ? "sha512" : "sha1",
                        hash: f.sha512 ?? dlResult.sha1,
                        projectId: cdnIds.projectId,
                        versionId: cdnIds.versionId,
                      },
                    });
                  }
                }
              }

              const doc = parseIni("[General]\n");
              setIniValue(doc, "ConfigVersion", "1.3", "General");
              setIniValue(doc, "InstanceType", "OneSix", "General");
              setIniValue(doc, "name", displayName, "General");
              setIniValue(doc, "uuid", uuid, "General");
              setIniValue(doc, "ManagedPack", "true", "General");
              setIniValue(doc, "ManagedPackType", "modrinth", "General");
              setIniValue(doc, "ManagedPackName", mrPlan.packName, "General");
              if (managedProjectId) setIniValue(doc, "ManagedPackID", managedProjectId, "General");
              if (managedVersionId ?? mrPlan.versionId) {
                setIniValue(doc, "ManagedPackVersionID", managedVersionId ?? mrPlan.versionId, "General");
              }
              if (managedUrl) setIniValue(doc, "ManagedPackURL", managedUrl, "General");

              fs.writeFileSync(path.join(stagingDir, "instance.cfg"), serializeIni(doc, true), "utf8");
              fs.writeFileSync(
                path.join(stagingDir, "mmc-pack.json"),
                serializeMmcPack({ formatVersion: 1, components: metaResolved.components }),
                "utf8"
              );
              const mrDir = path.join(stagingDir, "mrpack");
              fs.mkdirSync(mrDir, { recursive: true });
              fs.writeFileSync(path.join(mrDir, "modrinth.index.json"), mrIndexBuf);

              fileAdapter.checkInstanceIdCollision(targetId);
              fs.renameSync(stagingDir, targetRoot);

              return {
                dry_run: false,
                mode: "headless_mrpack",
                requires_user_interaction: false,
                pack_name: mrPlan.packName,
                mc_version: mrPlan.mcVersion,
                loader: mrPlan.loader,
                loader_version: metaResolved.loaderVersion,
                file_count: mrPlan.files.length,
                total_download_bytes: mrPlan.totalDownloadBytes,
                target_instance_id: targetId,
                target_instance_root: targetRoot,
                uuid,
                warnings,
              };
            } catch (err) {
              try {
                if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
              } catch {
                // ignore
              }
              throw err;
            }
          }

          // MultiMC/Prism instance zip check (root instance.cfg or single <dir>/instance.cfg)
          let mmcPrefix = "";
          let cfgBuf = inspection.matchedFiles.get("instance.cfg");
          let packBuf = inspection.matchedFiles.get("mmc-pack.json");
          if (!cfgBuf) {
            const nestedCfgKey = Array.from(inspection.matchedFiles.keys()).find((k) =>
              /^[^/]+\/instance\.cfg$/.test(k)
            );
            if (nestedCfgKey) {
              mmcPrefix = nestedCfgKey.slice(0, nestedCfgKey.indexOf("/") + 1);
              cfgBuf = inspection.matchedFiles.get(nestedCfgKey);
              packBuf = inspection.matchedFiles.get(`${mmcPrefix}mmc-pack.json`);
            }
          }

          if (cfgBuf) {
            const parsedIni = parseIni(cfgBuf.toString("utf8"));
            const iniMap = getIniMap(parsedIni, "General");
            const unsafeCfg = collectUnsafeImportConfig(parsedIni);
            if (unsafeCfg.keys.length > 0) {
              if (a.keep_unsafe_config) {
                warnings.push(
                  `Keeping unsafe imported instance.cfg settings (${unsafeCfg.keys.join(", ")}) via keep_unsafe_config=true.`
                );
              } else {
                warnings.push(
                  `Imported instance.cfg contains unsafe settings (${unsafeCfg.keys.join(", ")}). ${
                    a.dry_run ? "They will be stripped by default" : "Stripped by default"
                  }; pass keep_unsafe_config=true to keep them.`
                );
              }
            }
            let mcVersion: string | null = null;
            let loader: string = "none";
            let loaderVersion: string | null = null;
            if (packBuf) {
              try {
                const extracted = extractInstanceVersions(parseMmcPack(packBuf.toString("utf8")));
                mcVersion = extracted.mcVersion;
                loader = extracted.loader;
                loaderVersion = extracted.loaderVersion;
              } catch {
                // ignore optional pack info errors
              }
            }

            const defaultPackName =
              iniMap.name ||
              (mmcPrefix ? mmcPrefix.slice(0, -1) : path.basename(archivePath, path.extname(archivePath)));
            const displayName = (a.name ?? defaultPackName).trim();
            const targetId = fileAdapter.deriveSafeInstanceId(displayName);
            const targetRoot = fileAdapter.assertWritePath(path.join(primaryDir, targetId));
            fileAdapter.checkInstanceIdCollision(targetId);

            if (a.dry_run) {
              return {
                dry_run: true,
                mode: "headless_multimc",
                requires_user_interaction: false,
                pack_name: defaultPackName,
                mc_version: mcVersion,
                loader,
                loader_version: loaderVersion,
                file_count: inspection.entryNames.filter((e) => !e.endsWith("/")).length,
                total_download_bytes: 0,
                target_instance_id: targetId,
                target_instance_root: targetRoot,
                unsafe_config_entries: unsafeCfg.entries,
                stripped_config_keys: a.keep_unsafe_config ? [] : unsafeCfg.keys,
                kept_unsafe_config: a.keep_unsafe_config,
                warnings,
              };
            }

            const tmpBase = fileAdapter.assertWritePath(path.join(primaryDir, ".tmp"));
            const stagingDir = fileAdapter.assertWritePath(path.join(tmpBase, `prism-mcp-${crypto.randomUUID()}`));
            const uuid = crypto.randomUUID().replace(/-/g, "");
            fs.mkdirSync(stagingDir, { recursive: true });

            try {
              const extracted = await extractZipEntries(
                archivePath,
                (safeEntry) => {
                  if (mmcPrefix) {
                    return safeEntry.startsWith(mmcPrefix) ? safeEntry.slice(mmcPrefix.length) : null;
                  }
                  return safeEntry;
                },
                stagingDir
              );

              const stagedCfgPath = path.join(stagingDir, "instance.cfg");
              const finalDoc = parseIni(fs.readFileSync(stagedCfgPath, "utf8"));
              const stagedUnsafe = collectUnsafeImportConfig(finalDoc);
              let strippedKeys: string[] = [];
              if (!a.keep_unsafe_config && stagedUnsafe.keys.length > 0) {
                removeIniKeys(finalDoc, new Set([...stagedUnsafe.keys, ...stagedUnsafe.pairedOverrides]));
                strippedKeys = stagedUnsafe.keys;
              }
              setIniValue(finalDoc, "name", displayName, "General");
              setIniValue(finalDoc, "uuid", uuid, "General");
              setIniValue(finalDoc, "lastLaunchTime", "0", "General");
              setIniValue(finalDoc, "totalTimePlayed", "0", "General");
              setIniValue(finalDoc, "lastTimePlayed", "0", "General");
              fs.writeFileSync(stagedCfgPath, serializeIni(finalDoc, true), "utf8");

              fileAdapter.checkInstanceIdCollision(targetId);
              fs.renameSync(stagingDir, targetRoot);

              return {
                dry_run: false,
                mode: "headless_multimc",
                requires_user_interaction: false,
                pack_name: defaultPackName,
                mc_version: mcVersion,
                loader,
                loader_version: loaderVersion,
                file_count: extracted.extractedFiles.length,
                total_download_bytes: 0,
                target_instance_id: targetId,
                target_instance_root: targetRoot,
                uuid,
                unsafe_config_entries: stagedUnsafe.entries,
                stripped_config_keys: strippedKeys,
                kept_unsafe_config: a.keep_unsafe_config,
                warnings,
              };
            } catch (err) {
              try {
                if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
              } catch {
                // ignore
              }
              throw err;
            }
          }

          // CurseForge manifest.json or unrecognized archive -> CLI GUI fallback
          const isCurseForge = inspection.matchedFiles.has("manifest.json");
          warnings.push(
            `GUI DIALOG WARNING: ${isCurseForge ? "CurseForge modpack (manifest.json)" : "Unrecognized archive format"} falls back to 'prismlauncher --import', which opens a GUI modal requiring user interaction.`
          );
          if (a.dry_run) {
            return {
              dry_run: true,
              mode: "cli_gui_fallback",
              requires_user_interaction: true,
              source: archivePath,
              file_count: inspection.entryNames.filter((e) => !e.endsWith("/")).length,
              total_download_bytes: 0,
              warnings,
            };
          }
          if (!a.allow_gui_import) {
            throw new PrismMcpError(
              "GUI_IMPORT_REQUIRES_OPT_IN",
              "CurseForge/fallback import via 'prismlauncher --import' opens a GUI modal requiring user interaction. Pass allow_gui_import=true with dry_run=false to spawn it.",
              "Use dry_run=true to inspect or convert to .mrpack for headless import."
            );
          }

          const spawned = await cliAdapter.spawnGuiImport(archivePath);
          return {
            dry_run: false,
            mode: "cli_gui_fallback",
            requires_user_interaction: true,
            cli_pid: spawned.cli_pid,
            forwarded_to_running_instance: spawned.forwarded_to_running_instance,
            source: archivePath,
            warnings,
          };
        } finally {
          if (downloadedTempArchive) {
            try {
              if (fs.existsSync(downloadedTempArchive)) fs.rmSync(downloadedTempArchive, { force: true });
            } catch {
              // ignore cleanup failure
            }
          }
        }
      })
  );

  server.registerTool(
    "export_mod_list",
    {
      description:
        "Export an instance's installed mods list formatted as Markdown, JSON, CSV, or Plaintext (using embedded JAR/TOML metadata and Packwiz .pw.toml Modrinth URLs).",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        format: z
          .enum(["markdown", "json", "csv", "plaintext"])
          .default("markdown")
          .describe("Export output format"),
        folder: z.enum(["mods", "coremods", "nilmods"]).default("mods").describe("Target mod folder"),
        enabled_only: z.boolean().default(false).describe("Include only enabled mods (default false)"),
        include_url: z.boolean().default(true).describe("Include Modrinth project URL when known"),
        include_version: z.boolean().default(true).describe("Include mod version when known"),
        include_filename: z.boolean().default(true).describe("Include JAR/zip filename"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        return fileAdapter.exportModList(a.instance_id, {
          format: a.format,
          folder: a.folder,
          enabledOnly: a.enabled_only,
          includeUrl: a.include_url,
          includeVersion: a.include_version,
          includeFilename: a.include_filename,
        });
      })
  );

  server.registerTool(
    "export_modpack",
    {
      description:
        "Export an instance as a Modrinth modpack (.mrpack), building modrinth.index.json from Packwiz .pw.toml CDN metadata/hashes and packaging remaining game files under overrides/ (excluding logs, caches, saves by default, .index/, and symlinks). Defaults to dry_run=true; writes into <dataDir>/exports/ or a validated output_path inside dataDir.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        output_path: z
          .string()
          .min(1)
          .optional()
          .describe("Optional .mrpack path inside Prism dataDir (defaults to <dataDir>/exports/<id>-<version>.mrpack)"),
        name: z.string().min(1).optional().describe("Modpack display name override (defaults to instance name)"),
        version: z.string().min(1).default("1.0.0").describe("Modpack versionId (default '1.0.0')"),
        summary: z.string().optional().describe("Optional modpack summary string"),
        optional_files: z
          .boolean()
          .default(true)
          .describe("Include disabled indexed mods/packs as env=optional (default true)"),
        include_saves: z.boolean().default(false).describe("Include minecraft/saves/ in overrides/ (default false)"),
        overwrite: z
          .boolean()
          .default(false)
          .describe("Move existing destination .mrpack to .prism-mcp-trash/ and replace it (default false)"),
        force: z
          .boolean()
          .default(false)
          .describe("Allow overwriting existing archive even if Prism Launcher running status is unknown"),
        dry_run: z.boolean().default(true).describe("Preview export plan without creating archive (default true)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const inst = fileAdapter.resolveInstance(a.instance_id);
        const runningStatus = await cliAdapter.checkRunningStatus();
        const launchStatus = await cliAdapter.getLaunchStatus(inst.summary.id);
        const warnings = buildRunningWarnings(runningStatus, launchStatus.jvm_pid);

        if (
          !a.dry_run &&
          a.overwrite &&
          !a.force &&
          (runningStatus.running === "unknown" || runningStatus.confidence === "unknown")
        ) {
          throw new PrismMcpError(
            "RUNNING_STATUS_UNKNOWN",
            `Refusing to overwrite export archive while Prism Launcher running status is unknown (${runningStatus.note}).`,
            "Ensure Prism Launcher is closed and pass force=true to override."
          );
        }

        const res = fileAdapter.exportModpack({
          instanceId: inst.summary.id,
          outputPath: a.output_path,
          name: a.name,
          version: a.version,
          summary: a.summary,
          optionalFiles: a.optional_files,
          includeSaves: a.include_saves,
          overwrite: a.overwrite,
          allowedDownloadHosts: MRPACK_ALLOWED_HOSTS,
          dryRun: a.dry_run,
        });
        if (a.dry_run && res.existing_output_exists && !a.overwrite) {
          warnings.push(
            `Export path '${res.output_path}' already exists; pass overwrite=true when executing to trash and replace it.`
          );
        }
        return {
          ...res,
          warnings,
        };
      })
  );
}
