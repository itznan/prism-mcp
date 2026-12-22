import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CliAdapter } from "../adapters/CliAdapter.js";
import { FileAdapter } from "../adapters/FileAdapter.js";
import { PrismMcpError } from "../errors.js";
import { buildZipBuffer, extractZipEntries, inspectZipArchive } from "../parsers/modArchive.js";
import { updateLevelDatName } from "../parsers/nbt.js";
import { assertWithinRoots } from "../safety/pathGuard.js";
import { collectFilesForZip, moveToTrash, writeFileAtomic } from "./fsHelpers.js";
import { assertInstanceNotRunning, buildRunningWarnings, paginate, runTool } from "./helpers.js";

function resolveWorldDir(fileAdapter: FileAdapter, instanceId: string, worldFolder: string) {
  const inst = fileAdapter.resolveInstance(instanceId);
  const safeFolder = fileAdapter.assertSafeSingleSegment(worldFolder, "world folder");
  const savesDir = path.join(inst.gameRoot, "saves");
  const worldDir = path.join(savesDir, safeFolder);
  assertWithinRoots(worldDir, [savesDir]);
  if (!fs.existsSync(worldDir) || !fs.statSync(worldDir).isDirectory()) {
    throw new PrismMcpError("WORLD_NOT_FOUND", `World '${safeFolder}' not found in instance '${inst.summary.id}'.`);
  }
  return { inst, savesDir, safeFolder, worldDir };
}

export function registerWorldTools(
  server: McpServer,
  fileAdapter: FileAdapter,
  cliAdapter?: CliAdapter
): void {
  server.registerTool(
    "list_worlds",
    {
      description:
        "List singleplayer worlds in a Prism instance's saves/ directory by parsing gzipped NBT level.dat files. Use to obtain world folder names, display names, game mode, seed, and last-played timestamps.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max worlds to return (1-100)"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const worlds = fileAdapter.listWorlds(a.instance_id);
        const page = paginate(worlds, a.limit, a.offset);
        return {
          instance_id: a.instance_id,
          total: page.total,
          offset: page.offset,
          limit: page.limit,
          worlds: page.items,
        };
      })
  );

  server.registerTool(
    "copy_world",
    {
      description:
        "Duplicate a singleplayer world folder inside an instance's saves/ directory. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        world: z.string().min(1).describe("Source world folder name inside saves/"),
        new_folder: z.string().min(1).describe("Destination world folder name inside saves/"),
        new_name: z.string().min(1).optional().describe("Optional new display LevelName to write into level.dat"),
        dry_run: z.boolean().default(true).describe("Preview the copy without writing files"),
        force: z.boolean().default(false).describe("Allow proceeding even if the instance JVM is confirmed running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const { inst, savesDir, safeFolder, worldDir } = resolveWorldDir(fileAdapter, a.instance_id, a.world);
        fileAdapter.assertInstanceWritable(inst);
        const destFolder = fileAdapter.assertSafeSingleSegment(a.new_folder, "destination world folder");
        const destDir = path.join(savesDir, destFolder);
        assertWithinRoots(destDir, [savesDir]);
        if (fs.existsSync(destDir)) {
          throw new PrismMcpError("WORLD_EXISTS", `Destination world '${destFolder}' already exists.`);
        }

        const warnings: string[] = [];
        if (cliAdapter) {
          const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(inst.summary.id);
          warnings.push(...buildRunningWarnings(runningStatus, launchStatus.jvm_pid));
          assertInstanceNotRunning(
            `copy world '${safeFolder}'`,
            inst.summary.id,
            runningStatus,
            launchStatus.jvm_pid,
            a.dry_run,
            a.force
          );
        }

        if (a.dry_run) {
          return {
            dry_run: true,
            instance_id: inst.summary.id,
            source_folder: safeFolder,
            dest_folder: destFolder,
            new_name: a.new_name ?? null,
            warnings,
          };
        }

        fs.cpSync(worldDir, destDir, { recursive: true, preserveTimestamps: true });
        if (a.new_name) {
          const levelDat = path.join(destDir, "level.dat");
          if (fs.existsSync(levelDat)) {
            writeFileAtomic(levelDat, updateLevelDatName(fs.readFileSync(levelDat), a.new_name));
          }
        }
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          source_folder: safeFolder,
          dest_folder: destFolder,
          dest_path: destDir,
          new_name: a.new_name ?? null,
        };
      })
  );

  server.registerTool(
    "rename_world",
    {
      description:
        "Rename a singleplayer world's display LevelName in level.dat and/or its folder name in saves/. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        world: z.string().min(1).describe("Current world folder name inside saves/"),
        new_name: z.string().min(1).optional().describe("New LevelName to write into level.dat"),
        new_folder: z.string().min(1).optional().describe("Optional new folder name inside saves/"),
        dry_run: z.boolean().default(true).describe("Preview without modifying files"),
        force: z.boolean().default(false).describe("Allow proceeding even if Prism or JVM is detected running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        if (!a.new_name && !a.new_folder) {
          throw new PrismMcpError("INVALID_INPUT", "Provide at least one of new_name or new_folder.");
        }
        const { inst, savesDir, safeFolder, worldDir } = resolveWorldDir(fileAdapter, a.instance_id, a.world);
        fileAdapter.assertInstanceWritable(inst);

        const targetFolder = a.new_folder
          ? fileAdapter.assertSafeSingleSegment(a.new_folder, "new world folder")
          : safeFolder;
        const targetDir = path.join(savesDir, targetFolder);
        assertWithinRoots(targetDir, [savesDir]);
        if (targetFolder !== safeFolder && fs.existsSync(targetDir)) {
          throw new PrismMcpError("WORLD_EXISTS", `World folder '${targetFolder}' already exists.`);
        }

        const warnings: string[] = [];
        if (cliAdapter) {
          const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(inst.summary.id);
          warnings.push(...buildRunningWarnings(runningStatus, launchStatus.jvm_pid));
          assertInstanceNotRunning(
            `rename world '${safeFolder}'`,
            inst.summary.id,
            runningStatus,
            launchStatus.jvm_pid,
            a.dry_run,
            a.force
          );
          if (runningStatus.confidence === "confirmed" && !a.force && !a.dry_run) {
            throw new PrismMcpError("PRISM_RUNNING", warnings.join(" ") || "Prism Launcher is running; pass force=true.");
          }
        }

        if (a.dry_run) {
          return {
            dry_run: true,
            instance_id: inst.summary.id,
            old_folder: safeFolder,
            new_folder: targetFolder,
            new_name: a.new_name ?? null,
            warnings,
          };
        }

        if (a.new_name) {
          const levelDat = path.join(worldDir, "level.dat");
          if (!fs.existsSync(levelDat)) {
            throw new PrismMcpError("WORLD_INVALID", `Missing level.dat in '${safeFolder}'.`);
          }
          writeFileAtomic(levelDat, updateLevelDatName(fs.readFileSync(levelDat), a.new_name));
        }

        if (targetFolder !== safeFolder) {
          fs.renameSync(worldDir, targetDir);
        }

        return {
          dry_run: false,
          instance_id: inst.summary.id,
          old_folder: safeFolder,
          new_folder: targetFolder,
          new_name: a.new_name ?? null,
          warnings,
        };
      })
  );

  server.registerTool(
    "delete_world",
    {
      description:
        "Move a singleplayer world to .prism-mcp-trash/ (or permanently delete if permanent=true with dry_run=false and exact confirm_name). Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        world: z.string().min(1).describe("World folder name inside saves/"),
        permanent: z.boolean().default(false).describe("Permanently delete instead of moving to trash"),
        confirm_name: z.string().optional().describe("Exact world folder name required when permanent=true"),
        dry_run: z.boolean().default(true).describe("Preview without deleting"),
        force: z.boolean().default(false).describe("Allow proceeding even if Prism is confirmed running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const { inst, safeFolder, worldDir } = resolveWorldDir(fileAdapter, a.instance_id, a.world);
        fileAdapter.assertInstanceWritable(inst);

        const warnings: string[] = [];
        if (cliAdapter) {
          const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(inst.summary.id);
          warnings.push(...buildRunningWarnings(runningStatus, launchStatus.jvm_pid));
          assertInstanceNotRunning(
            `delete world '${safeFolder}'`,
            inst.summary.id,
            runningStatus,
            launchStatus.jvm_pid,
            a.dry_run,
            a.force
          );
          if (runningStatus.confidence === "confirmed" && !a.force && !a.dry_run) {
            throw new PrismMcpError("PRISM_RUNNING", warnings.join(" ") || "Prism Launcher is running; pass force=true.");
          }
        }

        if (a.permanent && !a.dry_run && a.confirm_name !== safeFolder) {
          throw new PrismMcpError(
            "CONFIRMATION_REQUIRED",
            `permanent=true requires confirm_name to exactly match '${safeFolder}'.`
          );
        }

        if (a.dry_run) {
          return {
            dry_run: true,
            instance_id: inst.summary.id,
            world: safeFolder,
            world_path: worldDir,
            permanent: a.permanent,
            warnings,
          };
        }

        if (a.permanent) {
          fs.rmSync(worldDir, { recursive: true, force: true });
          return {
            dry_run: false,
            instance_id: inst.summary.id,
            world: safeFolder,
            permanent: true,
            trash_path: null,
            warnings,
          };
        }

        const trashPath = moveToTrash(fileAdapter.getDataDir(), worldDir, `world-${inst.summary.id}-${safeFolder}`);
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          world: safeFolder,
          permanent: false,
          trash_path: trashPath,
          warnings,
        };
      })
  );

  server.registerTool(
    "reset_world_icon",
    {
      description: "Move a singleplayer world's icon.png to trash so Minecraft regenerates it. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        world: z.string().min(1).describe("World folder name inside saves/"),
        dry_run: z.boolean().default(true).describe("Preview without removing icon.png"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (args) =>
      runTool(args, (a) => {
        const { inst, safeFolder, worldDir } = resolveWorldDir(fileAdapter, a.instance_id, a.world);
        fileAdapter.assertInstanceWritable(inst);
        const iconPath = path.join(worldDir, "icon.png");
        assertWithinRoots(iconPath, [worldDir]);
        const exists = fs.existsSync(iconPath);
        if (a.dry_run || !exists) {
          return {
            dry_run: a.dry_run,
            instance_id: inst.summary.id,
            world: safeFolder,
            had_icon: exists,
            trash_path: null,
          };
        }
        const trashPath = moveToTrash(fileAdapter.getDataDir(), iconPath, `world-icon-${safeFolder}.png`);
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          world: safeFolder,
          had_icon: true,
          trash_path: trashPath,
        };
      })
  );

  server.registerTool(
    "export_world",
    {
      description:
        "Export a singleplayer world folder to a .zip archive inside <dataDir> (or an allowed relative path). Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        world: z.string().min(1).describe("World folder name inside saves/"),
        output_path: z
          .string()
          .min(1)
          .optional()
          .describe("Output .zip path inside dataDir (defaults to <dataDir>/exports/<instance>-<world>.zip)"),
        overwrite: z.boolean().default(false).describe("Allow overwriting an existing output file"),
        dry_run: z.boolean().default(true).describe("Preview export without writing the .zip"),
        force: z.boolean().default(false).describe("Allow exporting even if the instance JVM is confirmed running"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    (args) =>
      runTool(args, async (a) => {
        const { inst, safeFolder, worldDir } = resolveWorldDir(fileAdapter, a.instance_id, a.world);
        const dataDir = fileAdapter.getDataDir();
        const destPath = a.output_path
          ? path.resolve(dataDir, a.output_path)
          : path.join(dataDir, "exports", `${inst.summary.id}-${safeFolder}.zip`);
        assertWithinRoots(destPath, [dataDir]);
        if (fs.existsSync(destPath) && !a.overwrite) {
          throw new PrismMcpError("FILE_EXISTS", `Output file already exists: ${destPath} (pass overwrite=true).`);
        }

        const warnings: string[] = [];
        if (cliAdapter) {
          const { runningStatus, launchStatus } = await cliAdapter.probeInstanceGuard(inst.summary.id);
          warnings.push(...buildRunningWarnings(runningStatus, launchStatus.jvm_pid));
          assertInstanceNotRunning(
            `export world '${safeFolder}'`,
            inst.summary.id,
            runningStatus,
            launchStatus.jvm_pid,
            a.dry_run,
            a.force
          );
        }

        const files = collectFilesForZip(worldDir, safeFolder);
        const totalBytes = files.reduce((sum, f) => sum + f.content.length, 0);

        if (a.dry_run) {
          return {
            dry_run: true,
            instance_id: inst.summary.id,
            world: safeFolder,
            output_path: destPath,
            file_count: files.length,
            uncompressed_bytes: totalBytes,
            warnings,
          };
        }

        const zipBuf = buildZipBuffer(files);
        writeFileAtomic(destPath, zipBuf);
        return {
          dry_run: false,
          instance_id: inst.summary.id,
          world: safeFolder,
          output_path: destPath,
          file_count: files.length,
          uncompressed_bytes: totalBytes,
          zip_bytes: zipBuf.length,
        };
      })
  );

  server.registerTool(
    "import_world",
    {
      description:
        "Import a singleplayer world from a local .zip archive inside <dataDir> into an instance's saves/ directory. Validates zip entries safely. Defaults to dry_run=true.",
      inputSchema: {
        instance_id: z.string().min(1).describe("Instance directory ID or UUID"),
        zip_path: z.string().min(1).describe("Path to world .zip file inside dataDir"),
        folder_name: z.string().min(1).optional().describe("Target folder name inside saves/ (defaults to zip root or basename)"),
        dry_run: z.boolean().default(true).describe("Preview archive entries without extracting"),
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
        fileAdapter.assertInstanceWritable(inst);
        const dataDir = fileAdapter.getDataDir();
        const absZip = path.resolve(dataDir, a.zip_path);
        assertWithinRoots(absZip, [dataDir]);
        if (!fs.existsSync(absZip) || !fs.statSync(absZip).isFile()) {
          throw new PrismMcpError("FILE_NOT_FOUND", `World zip not found: ${absZip}`);
        }

        const inspected = await inspectZipArchive(absZip, () => false);
        const levelEntry = inspected.entryNames.find((n) => n === "level.dat" || n.endsWith("/level.dat"));
        if (!levelEntry) {
          throw new PrismMcpError("INVALID_WORLD_ARCHIVE", "World zip does not contain level.dat.");
        }
        const stripPrefix = levelEntry === "level.dat" ? "" : levelEntry.slice(0, -"level.dat".length);
        const inferredFolder = stripPrefix
          ? stripPrefix.replace(/\/+$/, "").split("/").pop() ?? "world"
          : path.basename(absZip, path.extname(absZip));
        const targetFolder = fileAdapter.assertSafeSingleSegment(a.folder_name ?? inferredFolder, "world folder");
        const savesDir = path.join(inst.gameRoot, "saves");
        const targetDir = path.join(savesDir, targetFolder);
        assertWithinRoots(targetDir, [savesDir]);
        if (fs.existsSync(targetDir)) {
          throw new PrismMcpError("WORLD_EXISTS", `World folder '${targetFolder}' already exists.`);
        }

        if (a.dry_run) {
          return {
            dry_run: true,
            instance_id: inst.summary.id,
            target_folder: targetFolder,
            entry_count: inspected.entryNames.length,
            total_uncompressed_bytes: inspected.totalUncompressedBytes,
          };
        }

        fs.mkdirSync(targetDir, { recursive: true });
        const extracted = await extractZipEntries(
          absZip,
          (safeEntry) => {
            if (stripPrefix && !safeEntry.startsWith(stripPrefix)) return null;
            const rel = stripPrefix ? safeEntry.slice(stripPrefix.length) : safeEntry;
            return rel && !rel.endsWith("/") ? rel : null;
          },
          targetDir
        );

        return {
          dry_run: false,
          instance_id: inst.summary.id,
          target_folder: targetFolder,
          world_path: targetDir,
          entry_count: extracted.extractedFiles.length,
          total_uncompressed_bytes: extracted.totalBytes,
        };
      })
  );
}
