# Prism Launcher MCP Server (`prism-mcp`) — Architecture

> **v0.3.0 Current-State Note:** The sections below preserve the original v1 (19-tool) architecture design as historical context. As of **v0.3.0**, `prism-mcp` registers **64 tools**, **5 resources/templates**, and **3 prompts**, adds `src/services/platform.ts` (shared `resolveMetaComponents`, `checkModUpdatesForInstance`, and Modrinth install helpers), splits `src/tools/platform.ts` into `platformSearch.ts`, `platformInstall.ts`, and `platformModpacks.ts`, adds `worlds.ts`, `servers.ts`, `options.ts`, `screenshots.ts`, `instanceConfig.ts` (including `install_loader`), `globalSettings.ts`, `extras.ts`, and `fsHelpers.ts`, and uses `cliAdapter.probeInstanceGuard()` + shared `assertInstanceNotRunning()` (single process probe per call; refuses on running JVM or unknown probe status unless `dry_run=true` or `force=true`). See [README.md](../README.md) and [FEATURES.md](./FEATURES.md) for the full current catalog.

## 1. Overview

`prism-mcp` is a local Model Context Protocol (MCP) server written in TypeScript (Node 20+) that enables AI agents to inspect, configure, diagnose, and launch Minecraft instances managed by [Prism Launcher](https://prismlauncher.org/).

Because Prism Launcher exposes no local HTTP API, `prism-mcp` operates over **stdio** only (`@modelcontextprotocol/sdk` + `zod`) and mediates all operations through three explicit adapters derived directly from Prism Launcher's C++/Qt source code (see [FINDINGS.md](./FINDINGS.md)):

1. **`FileAdapter`**: Reads and safely writes files inside the Prism Launcher data directory (`prismlauncher.cfg`, `instance.cfg`, `mmc-pack.json`, `instgroups.json`, `accounts.json` via strict allowlist, `mods/`, `resourcepacks/`, `shaderpacks/`, `saves/*/level.dat`, `logs/`, `crash-reports/`).
2. **`CliAdapter`**: Discovers and spawns the `prismlauncher` binary for `--launch` (and GUI-fallback `--import`), detects running Prism instances, and probes running Java/Minecraft child processes.
3. **`WebAdapter`**: Queries the Modrinth v2 API (`https://api.modrinth.com/v2`) and Prism Metadata server (`https://meta.prismlauncher.org/v1/`) with `User-Agent` identification, response caching, and SHA-512 integrity verification.

### Design Constraints
- **Transport**: `stdio` only. No HTTP server, no remote exposure, no auth layer.
- **Stream hygiene**: `stdout` is strictly reserved for JSON-RPC MCP frames. All diagnostics and warnings go to `stderr` only.
- **No C++ modifications**: `./PrismLauncher` remains untouched reference source; all code lives in `./prism-mcp`.
- **Zero-secret guarantee**: Tokens and credentials from `accounts.json` and `prismlauncher.cfg` are never returned or logged.

---

## 2. System Context Diagram

```mermaid
flowchart LR
    Agent["MCP Client / AI Agent"] <-- "MCP JSON-RPC over stdio" --> Server["prism-mcp Server (Node 20+ / TS)"]

    subgraph Core["prism-mcp"]
        Server --> Safety["Safety Guards (Path / Running / Secret / Caps)"]
        Safety --> FileA["FileAdapter"]
        Safety --> CliA["CliAdapter"]
        Safety --> WebA["WebAdapter"]
    end

    FileA <-- "Read/Write INI, JSON, NBT, Logs, Archives" --> DataDir["Prism Data Directory (PRISM_DATA_DIR)"]
    CliA -- "Spawn --launch / --import" --> Bin["prismlauncher binary (PRISM_BIN)"]
    CliA -. "Inspect OS processes & temp lockfiles" .-> Proc["OS Process Table & tmpdir/pl*-lockfile"]
    WebA <-- "HTTPS GET/Download" --> Modrinth["Modrinth API v2 (api.modrinth.com)"]
    WebA <-- "HTTPS GET" --> Meta["Prism Meta Server (meta.prismlauncher.org/v1)"]
```

---

## 3. Components & Module Layout

```text
prism-mcp/
├── package.json              # ESM, "bin": { "prism-mcp": "./dist/index.js" }
├── tsconfig.json             # Node20 / NodeNext strict TypeScript
├── README.md
├── docs/
│   ├── FINDINGS.md           # Phase 1 source investigation
│   └── ARCHITECTURE.md       # This document
├── src/
│   ├── index.ts              # CLI entrypoint, stdio transport, McpServer wiring
│   ├── config.ts             # Env vars + OS data dir & binary auto-detection
│   ├── logger.ts             # stderr-only structured logger + secret redaction
│   ├── errors.ts             # Actionable PrismMcpError types & formatting
│   ├── safety/
│   │   ├── pathGuard.ts      # Realpath containment, AdditionalInstanceDirs guard, zip-slip check
│   │   ├── runningGuard.ts   # OS process + tmpdir/pl*-lockfile detection
│   │   └── secretGuard.ts    # Strict accounts.json allowlist + cfg key redaction
│   ├── parsers/
│   │   ├── ini.ts            # QSettings::IniFormat parser/serializer (ConfigVersion=1.3)
│   │   ├── mmcPack.ts        # mmc-pack.json schema & loader UID mapping
│   │   ├── nbt.ts            # Gzipped NBT reader for level.dat & world_gen_settings.dat
│   │   ├── modArchive.ts     # Embedded mod metadata reader (fabric/quilt/forge/neoforge/litemod)
│   │   └── packwiz.ts        # .pw.toml index parser/writer
│   ├── adapters/
│   │   ├── FileAdapter.ts    # Instance/mod/pack/world/log/config filesystem operations
│   │   ├── CliAdapter.ts     # prismlauncher spawn, launch status JVM probe, Java probe
│   │   └── WebAdapter.ts     # Modrinth API v2 + Prism Meta v1 client + SHA-512 verify
│   ├── tools/                # 19 MCP tools grouped by domain
│   │   ├── instances.ts
│   │   ├── resources.ts      # mods, resourcepacks, shaderpacks
│   │   ├── worlds.ts
│   │   ├── logs.ts
│   │   ├── launch.ts
│   │   ├── platform.ts       # search_mods, list_game_versions, install_mod, import_modpack
│   │   └── system.ts         # list_java_installs, list_accounts
│   ├── resources/
│   │   └── index.ts          # 5 MCP resources (instances, instance detail, mods, latest log, config)
│   └── prompts/
│       └── index.ts          # 3 MCP prompts (diagnose-crash, setup-modded-instance, update-mods-check)
└── tests/
    ├── fixtures/             # Sample instances, fake-token accounts.json, level.dat, .jar, .mrpack
    └── ...                   # Unit + integration tests
```

### Key Module Responsibilities

- **`config.ts`**:
  - Resolves `dataDir`: `PRISM_DATA_DIR` → Snap (`$SNAP_USER_COMMON`) → portable check (`UserData/` or `portable.txt` next to `PRISM_BIN` on non-macOS) → OS standard path (`%APPDATA%\PrismLauncher`, `~/Library/Application Support/PrismLauncher`, `$XDG_DATA_HOME/PrismLauncher` with Flatpak `~/.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher` fallback).
  - Resolves `prismBin`: `PRISM_BIN` → OS standard locations / `PATH` (`prismlauncher.exe`, `prismlauncher`, `/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher`, `flatpak run org.prismlauncher.PrismLauncher`).
  - Reads `PRISM_ALLOW_EXTRA_DIRS` (`"1"` enables writes to `AdditionalInstanceDirs`; otherwise extra dirs are strictly read-only).

- **`parsers/ini.ts`**:
  - Implements `QSettings::IniFormat` semantics observed in `INIFile.cpp` and `tests/INIFile_test.cpp`: handles `[General]` / ungrouped keys, `ConfigVersion=1.3`, backslash escapes (`\n`, `\t`, `\\`, `\"`), double-quoted values containing `;`, `=`, `,`, and preserves unknown sections/keys (`@ByteArray(...)`, `UI/...`) during edits.

- **`safety/runningGuard.ts`**:
  - Checks two signals:
    1. **OS process check**: platform process listing matching `prismlauncher` executable name (excluding `prism-mcp` itself).
    2. **Lockfile check**: `<os.tmpdir()>/pl*-lockfile`. Because Prism uses `QtLockedFile` (empty 0-byte files not unlinked on exit), lockfiles without an OS process emit `lockfile_stale_or_unverified` (inspecting any Qt `QLockFile` PID line against live OS PIDs) with `running: false`.
  - Returns `{ running: boolean, confidence: "confirmed" | "possible" | "none", signals: ("os_process" | "lockfile" | "lockfile_stale_or_unverified")[], prism_pids: number[], lockfiles: LockfileInfo[], note: string }`. (`running` is `true` strictly on `"confirmed"` / `os_process`.)

- **`safety/secretGuard.ts`**:
  - `readAccountsAllowlist(accountsJsonPath)` parses `accounts.json`, validates `formatVersion === 3`, and constructs output objects **solely from an explicit allowlist** (`name`, `type`, `is_default`). Token sub-objects (`msa`, `utoken`, `xrp-mc`, `ygg`, `msa-client-id`) are never copied into any intermediate DTO or log line.
  - Redacts `ProxyPass`, `FlameKeyOverride`, `CFKeyOverride`, and `ModrinthToken` whenever reading/returning `prismlauncher.cfg`.

---

## 4. Tool Catalog (19 Tools)

All tool inputs use flat Zod schemas with sensible defaults, and all outputs are concise JSON payloads with explicit IDs.

| # | Tool Name | Description (When to use & What it returns) | Inputs (Zod Schema) | Outputs (Structured) | Mode & Annotations |
|---|---|---|---|---|---|
| 1 | `list_instances` | Discover all Minecraft instances in `InstanceDir` and `AdditionalInstanceDirs`. Returns paginated instance summaries with IDs, MC/loader versions, group, and read-only status. | `group?: string`, `search?: string`, `limit?: number (25, max 100)`, `offset?: number (0)` | `{ total, offset, limit, instances: [{ id, uuid, name, mc_version, loader, loader_version, group, managed_pack, last_launch_ms, total_played_sec, root_type, readonly }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 2 | `get_instance` | Inspect detailed configuration, components (`mmc-pack.json`), directory paths, and mod/pack/world counts for one instance. Use after `list_instances`. | `instance_id: string` | `{ id, uuid, name, instance_root, game_root, readonly, config, components: [{ uid, version, disabled, cached_name }], counts: { mods, enabled_mods, resourcepacks, shaderpacks, worlds }, managed_pack? }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 3 | `list_mods` | List mods in an instance's `mods/` (or `coremods`/`nilmods`) folder with enabled state, embedded jar metadata, and Packwiz `.index/*.pw.toml` info. | `instance_id: string`, `folder?: "mods"\|"coremods"\|"nilmods" ("mods")`, `enabled_only?: boolean`, `search?: string`, `limit?: number (50, max 200)`, `offset?: number (0)` | `{ total, offset, limit, mods: [{ filename, base_name, enabled, type, size_bytes, mod_id?, name?, version?, loader?, platform?, project_id?, version_id? }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 4 | `list_resourcepacks` | List resource packs in `<gameRoot>/resourcepacks/` with enabled state, `pack.mcmeta` pack format/description, and `.index/*.pw.toml` info. | `instance_id: string`, `enabled_only?: boolean`, `search?: string`, `limit?: number (50, max 200)`, `offset?: number (0)` | `{ instance_id, total, offset, limit, resourcepacks: [{ filename, name, enabled, is_dir, pack_format?, description?, size_bytes, platform?, project_id? }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 5 | `list_shaderpacks` | List shader packs in `<gameRoot>/shaderpacks/` with enabled state (ignoring `.zip.txt` config sidecars) and Packwiz `.pw.toml` metadata. | `instance_id: string`, `enabled_only?: boolean`, `search?: string`, `limit?: number (50, max 200)`, `offset?: number (0)` | `{ instance_id, total, offset, limit, shaderpacks: [{ filename, name, enabled, is_dir, size_bytes, platform?, project_id? }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 6 | `list_worlds` | List singleplayer worlds in `<gameRoot>/saves/` by parsing gzipped NBT `level.dat`. Returns folder names (for `--world`), display names, game mode, seed, and last played time. | `instance_id: string`, `limit?: number (50, max 100)`, `offset?: number (0)` | `{ instance_id, total, offset, limit, worlds: [{ folder_name, level_name, game_type, seed, last_played_ms, has_icon }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 7 | `get_instance_logs` | Inspect available log/crash files or tail a specific log (`.log`, `.log.gz`, `.txt` in `logs/`, `crash-reports/`, or `PrismLauncher-0.log`). Automatically redacts tokens and caps lines/bytes. | `instance_id: string`, `log_type?: "latest"\|"crash_report"\|"launcher"\|"list" ("latest")`, `file?: string`, `lines?: number (200, max 1000)`, `max_bytes?: number (65536, max 131072)` | `{ instance_id, total?, files? }` or `{ instance_id, log_type, file, lines_returned, bytes_returned, truncated, redactions_applied, content }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 8 | `list_java_installs` | List configured Java paths (`JavaPath`, `PinnedJavaPaths`, instance overrides) and Prism-managed runtimes under `<dataDir>/java/*/release` without executing binaries. | `instance_id?: string`, `limit?: number (50, max 100)`, `offset?: number (0)` | `{ configured_java_path, pinned_javas, total, offset, limit, installs: [{ path, source, instance_id?, java_major?, version?, implementor?, arch?, exists? }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 9 | `list_accounts` | List configured Minecraft account profile names, types, and default marker from `accounts.json` via strict allowlist. Never returns tokens, client IDs, or UUIDs. | `(none)` | `{ total, accounts: [{ name, type: "MSA" \| "Offline", is_default: boolean }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 10 | `search_mods` | Search Modrinth v2 projects (`mod`, `resourcepack`, `shader`, `datapack`, `modpack`) filtered by Minecraft version, loader, optional `instance_id`, and sort order. | `query?: string ("")`, `project_type?: "mod"\|"resourcepack"\|"shader"\|"datapack"\|"modpack" ("mod")`, `mc_version?: string`, `loader?: string`, `instance_id?: string`, `sort?: "relevance"\|"downloads"\|"follows"\|"newest"\|"updated" ("relevance")`, `limit?: number (10, max 25)`, `offset?: number (0)` | `{ query, mc_version, loader, total_hits, offset, limit, hits: [{ project_id, slug, title, description, downloads, supported_versions, loaders, project_type, url }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 11 | `list_game_versions` | Fetch available Minecraft or mod loader versions (`fabric`, `quilt`, `forge`, `neoforge`) from `meta.prismlauncher.org/v1/`. | `loader?: "fabric"\|"quilt"\|"forge"\|"neoforge"`, `mc_version?: string`, `type?: "release"\|"snapshot"\|"all" ("release")`, `limit?: number (25, max 100)`, `offset?: number (0)` | `{ uid, mc_version, type, total, offset, limit, versions: [{ version, type, release_time, recommended }] }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 12 | `get_launch_status` | On-demand check for whether an instance's Minecraft JVM is currently `starting`, `running`, `exited`, or `unknown` by probing OS Java processes (`natives` / `EntryPoint`), logs, and `runningGuard`. | `instance_id: string` | `{ instance_id, state, state_reason, jvm_pid, prism_running, confidence, prism_signals, lockfiles, evidence, log_paths: { game_latest, launcher_log } }` | `read` (`readOnlyHint: true`, `idempotentHint: true`) |
| 13 | `launch_instance` | Spawn `prismlauncher -d <dataDir> --launch <id>` detached and return immediately without tailing logs. Call `get_launch_status` afterwards to inspect JVM startup. | `instance_id: string`, `server?: string`, `world?: string`, `profile?: string`, `offline?: string` | `{ instance_id, cli_pid, forwarded_to_running_instance, prism_running, confidence, prism_signals, lockfiles, log_paths: { game_latest, launcher_log }, warnings }` | `write` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`) |
| 14 | `toggle_mod` | Enable, disable, or toggle a mod, resource pack, or shader pack by adding/removing `.disabled`. Idempotent for `enable`/`disable`. Warns when Prism/JVM is active. | `instance_id: string`, `filename: string`, `action?: "enable"\|"disable"\|"toggle" ("toggle")`, `folder?: "mods"\|"coremods"\|"nilmods"\|"resourcepacks"\|"shaderpacks" ("mods")` | `{ instance_id, folder, old_filename, new_filename, old_path, new_path, enabled, changed, warnings }` | `write` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true`) |
| 15 | `install_mod` | Download and install a Modrinth project into an instance after checking MC/loader compatibility, verifying SHA-512/SHA-1 hashes atomically, and writing Packwiz `.pw.toml` metadata. Defaults to `dry_run=true`. | `instance_id: string`, `project_id: string`, `version_id?: string`, `folder?: "mods"\|"resourcepacks"\|"shaderpacks" ("mods")`, `dependencies?: boolean (false)`, `replace?: boolean (false)`, `force_incompatible?: boolean (false)`, `max_download_bytes?: number (100 MiB)`, `dry_run?: boolean (true)` | `{ dry_run, installed, instance_id, folder, dependencies_included, files?\|installed_files?, required_dependencies?, warnings }` | `write` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`) |
| 16 | `create_instance` | Create a new Prism instance (`instance.cfg` + `mmc-pack.json`) validated against `meta.prismlauncher.org/v1/`. Defaults to `dry_run=true`. Stages in `.tmp/` and renames atomically; never overwrites or edits `instgroups.json`. | `name: string`, `mc_version: string`, `loader?: "none"\|"fabric"\|"quilt"\|"forge"\|"neoforge" ("none")`, `loader_version?: string`, `dry_run?: boolean (true)` | `{ dry_run, created, instance_id, instance_root, uuid?, mc_version, loader, loader_version, components, planned_files?\|changed_paths?, warnings }` | `write` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`) |
| 17 | `import_modpack` | Import a modpack natively (streaming `yauzl` `.mrpack` / Modrinth ID or MultiMC `.zip` with zip-slip/zip-bomb & hash checks) OR fall back to GUI `prismlauncher --import` (requires `dry_run=false` AND `allow_gui_import=true`). | `source: string`, `name?: string`, `dry_run?: boolean (true)`, `allow_gui_import?: boolean (false)` | `{ dry_run, imported, mode, requires_user_interaction, pack_name?, mc_version?, loader?, loader_version?, file_count?, total_download_bytes?, target_instance_id?, cli_pid?, warnings }` | `write` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`) |
| 18 | `delete_mod` | Safely trash a mod/resource/shader pack (and `.pw.toml` metadata) to `<dataDir>/.prism-mcp-trash/<ISO-timestamp>-<name>/` via rename. Defaults to `dry_run=true`; `permanent=true` requires `dry_run=false` + exact `confirm_name`. | `instance_id: string`, `filename: string`, `folder?: "mods"\|"coremods"\|"nilmods"\|"resourcepacks"\|"shaderpacks" ("mods")`, `dry_run?: boolean (true)`, `permanent?: boolean (false)`, `confirm_name?: string` | `{ dry_run, deleted, permanent, instance_id, folder, original_path, trash_path?, deleted_metadata, warnings }` | `destructive` (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`) |
| 19 | `delete_instance` | Safely trash an instance directory to `<dataDir>/.prism-mcp-trash/<ISO-timestamp>-<name>/` (or permanently delete with `permanent=true`, `dry_run=false`, exact `confirm_name`). Refuses if Prism OS process or instance JVM is running unless `force=true`. | `instance_id: string`, `dry_run?: boolean (true)`, `permanent?: boolean (false)`, `confirm_name?: string`, `force?: boolean (false)` | `{ dry_run, deleted, permanent, instance_id, instance_root, trash_path?, mod_count, world_count, warnings }` | `destructive` (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`) |

*Tool count: **19** (12 read, 5 write, 2 destructive — within the 15–25 target).*

### Resources (5 URIs / Templates) & Prompts (3)

- **Resource `prism://instances`** (`application/json`): Safe summary list of discovered instances (capped at 100 entries).
- **Resource Template `prism://instances/{id}`** (`application/json`): Full `get_instance` payload (redacted `instance.cfg`, components, paths, counts); listed per instance in `resources/list`.
- **Resource Template `prism://instances/{id}/mods`** (`application/json`): Installed `mods/` list with enabled status and archive/Packwiz metadata (capped at 250 entries); listed per instance in `resources/list`.
- **Resource Template `prism://instances/{id}/logs/latest`** (`text/plain`): Tailed `logs/latest.log` redacted via `redactLogText` (up to 200 lines / 64 KiB); listed for instances with `latest.log`.
- **Resource `prism://config`** (`application/json`): Resolved paths and secret-filtered `prismlauncher.cfg` settings (redacts `CONFIG_SECRET_KEYS` and token patterns; never reads or exposes `accounts.json`).
- **Prompt `diagnose-crash` (`instance_id`)**: Gathers instance metadata, installed mods, and redacted tails of the newest crash report and `latest.log` (or `PrismLauncher-0.log`) for crash triage.
- **Prompt `setup-modded-instance` (`mc_version`, `loader`, `mods?`)**: Validates versions against `meta.prismlauncher.org/v1/` and outlines a `dry_run=true`-first `create_instance` + `install_mod` workflow.
- **Prompt `update-mods-check` (`instance_id`)**: Compares Modrinth-tracked `.pw.toml` mods against latest compatible versions on Modrinth and flags untracked jars for manual lookup via `search_mods`.

---

## 5. Data Flow

### A. Instance Discovery & Lookup
1. `FileAdapter` reads `<dataDir>/prismlauncher.cfg` (`InstanceDir` defaulting to `"instances"`, `AdditionalInstanceDirs` defaulting to `"[]"`).
2. Scans immediate subdirectories containing `instance.cfg` (skipping symlinks escaping or looping into instance roots, matching `InstanceList::discoverInstances`).
3. Loads `<dataDir>/instgroups.json` (with legacy fallback `<InstanceDir>/instgroups.json`) to attach `group`.
4. Marks any instance living under `AdditionalInstanceDirs` as `readonly: true` unless `PRISM_ALLOW_EXTRA_DIRS=1`.
5. Lookups by `instance_id` match directory basename (`id`) or `uuid` from `instance.cfg`.

### B. `install_mod` Compatibility & Integrity Flow
1. `FileAdapter.getInstance(instance_id)` reads `mmc-pack.json` to extract `mc_version` (`net.minecraft`) and active loader (`net.fabricmc.fabric-loader` → `fabric`, `org.quiltmc.quilt-loader` → `quilt`, `net.minecraftforge` → `forge`, `net.neoforged` → `neoforge`).
2. `WebAdapter.getModrinthProjectVersions(project_id, mc_version, loader)` fetches compatible versions (`GET /project/{id}/version?game_versions=[...]&loaders=[...]`), or verifies a specific `version_id` (`GET /version/{version_id}`).
3. If no version matches `mc_version` + `loader` (unless `force_incompatible=true`), fail fast with an actionable error showing supported versions/loaders.
4. Select primary file (must be hosted on allowed host / HTTPS), stream download into a staging temp file inside the target folder (cleaning up partial temps on abort or hash mismatch), verify SHA-512 (and SHA-1 if provided), atomically rename into `<gameRoot>/<folder>/<filename>`, and atomically write Prism-compatible Packwiz `.pw.toml` metadata (`mods/.index/<slug>.pw.toml`, `resourcepacks/.index/<slug>.pw.toml`, or `shaderpacks/<slug>.pw.toml`, matching `ResourceFolderModel` / `ShaderPackFolderModel`).

### C. `launch_instance` & `get_launch_status` Flow
1. **`launch_instance`**:
   - Validates `instance_id` exists; checks `runningGuard` before spawn (`forwarded_to_running_instance = runningGuard.confidence === "confirmed"`).
   - Validates optional `profile` exists via `secretGuard.readAccountsAllowlist()` (never passing tokens—only the profile name string to `--profile`).
   - Spawns `prismlauncher` with `["-d", dataDir, "--launch", instance_id, ...flags]` (`detached: true`, `stdio: "ignore"`), calls `child.unref()`, records `{ cli_pid, launched_at }` in an in-memory session map, and returns immediately with `{ cli_pid, forwarded_to_running_instance, prism_running, confidence, prism_signals, lockfiles, log_paths }`.
2. **`get_launch_status`**:
   - Runs `runningGuard` to check whether Prism Launcher is running.
   - Scans OS processes for Java (`java`/`javaw`) whose command line contains `<instanceRoot>/natives` (case-insensitive on Windows, checking normalized and short paths if applicable) and `org.prismlauncher.EntryPoint`.
   - Checks `<gameRoot>/logs/latest.log` and `<dataDir>/logs/prismlauncher-0.log` timestamps/recent launch lines (`"<> Instance <id> launching"`).
   - Maps evidence to `state`:
     - `running`: matching child JVM PID is alive.
     - `starting`: Prism process or session launch is active within recent window without a live JVM PID yet.
     - `exited`: recent launch evidence exists with no live JVM PID (and `latest.log` or `lastTimePlayed` finalized).
     - `unknown`: no running JVM and insufficient launch evidence.

### D. `import_modpack` Flow
1. Detect source type:
   - Modrinth slug/URL/project ID (`modrinth://modpack/...` or Modrinth project ID) → resolve latest `.mrpack` download URL via `WebAdapter`.
   - Local `.mrpack` or `.zip`: inspect central directory **before extracting** and reject any entry whose normalized path escapes root (`..`, leading `/`, drive letters, or symlink entry targets).
2. If `modrinth.index.json` is present (`headless_mrpack`):
   - Parse `formatVersion === 1`, `game === "minecraft"`, `dependencies` (`minecraft` + loader), and `files[]` (`env.client !== "unsupported"`).
   - Validate download URLs (`https:` + `MODRINTH_MRPACK_HOSTS` check) and target paths under `<gameRoot>`.
   - On `dry_run=true`, return a full plan: `pack_name`, `mc_version`, `loader`, `loader_version`, `file_count`, `total_download_bytes`, `target_instance_id`, and `warnings`.
   - On `dry_run=false`, stage inside `<InstanceDir>/.tmp/<rand>/`, verify `net.minecraft` + loader against `meta.prismlauncher.org/v1/`, download files with SHA-512 verification (and write Packwiz `.pw.toml` metadata for Modrinth CDN resources), copy `overrides/` + `client-overrides/`, write `instance.cfg` (`ManagedPack=true`, `ManagedPackType=modrinth`), `mmc-pack.json`, and `mrpack/modrinth.index.json`, then rename atomically into `<InstanceDir>/<target_instance_id>` (never editing `instgroups.json`).
3. If MultiMC/Prism `instance.cfg` is found (`headless_multimc`):
   - Stream entries with `yauzl`, validate zip entries for zip-slip and zip-bomb limits (max entry count / uncompressed bytes), extract to staging dir, regenerate `uuid`, reset playtime (`lastLaunchTime`, `totalTimePlayed`, `lastTimePlayed`), rename atomically.
4. Otherwise (`manifest.json` CurseForge or unrecognized URL):
   - Return `mode: "cli_gui_fallback"` with `requires_user_interaction: true`; on `dry_run=false`, spawn `prismlauncher -d <dataDir> --import <source>` detached and warn clearly in the response that Prism's GUI `NewInstanceDialog` was opened for manual user confirmation.

---

## 6. Safety Model

1. **Zero-Secret Handling**:
   - `accounts.json`: Read strictly through `secretGuard.readAccountsAllowlist()`. Never expose `msa`, `utoken`, `xrp-mc`, `ygg`, `msa-client-id`, or raw `profile.id`. Unit-tested with fake-token fixtures asserting zero token substrings or non-allowlisted keys in tool outputs or stderr logs.
   - `prismlauncher.cfg`: Redact `ProxyPass`, `FlameKeyOverride`, `CFKeyOverride`, and `ModrinthToken`.
   - Error sanitizer strips any accidental token-like strings from stderr logs.
2. **Path Containment, Zip-Slip & Zip-Bomb Protection**:
   - All file accesses resolve `path.resolve` + `fs.realpathSync` (for existing paths, or parent dir realpath for new files) and assert containment inside `dataDir` (or `AdditionalInstanceDirs` only for reads, or writes when `PRISM_ALLOW_EXTRA_DIRS=1`).
   - Archive extraction uses streaming `yauzl` (never loading full `.mrpack`/`.zip` buffers into RAM), validates every entry against `..`, absolute paths, Windows drive prefixes, null bytes, and symlinks pointing outside the staging root, and enforces max entry count and max uncompressed byte limits to defeat zip bombs.
3. **Concurrent Prism Write Protection (`runningGuard`)**:
   - `runningGuard` sets `running = true` (`confidence: "confirmed"`) only when `os_process` matches a running Prism executable. A lockfile without an `os_process` reports `lockfile_stale_or_unverified`, `running: false`, and `confidence: "possible"` (or `"none"` if a `QLockFile` PID is dead).
   - Write policy by `confidence`:
     - `delete_instance`: **refused** on `confirmed` unless `force: true` (always refused if target JVM PID is running); warns and proceeds on `possible`.
     - `create_instance` / `import_modpack`: **warn and proceed** on `confirmed` or `possible` (staging inside `<InstanceDir>/.tmp/` and renaming atomically so Prism's `QFileSystemWatcher` in `InstanceList` discovers the completed instance folder cleanly at runtime); never write `instgroups.json`.
     - Any `instance.cfg` edit: requires `force: true` on `confirmed`; warns on `possible`.
     - Mod/world file operations (`toggle_mod`, `install_mod`, `delete_mod`): **allowed** while running, with a warning.
4. **Reversible Deletion, Permanent Guard & Collision Prevention**:
   - `create_instance` and `import_modpack` never overwrite an existing instance directory (using Prism's `DirNameFromString` sanitization and failing/disambiguating cleanly).
   - `create_instance`, `import_modpack`, `delete_mod`, and `delete_instance` default to `dry_run: true`, returning exact planned changes before any disk mutation.
   - `delete_mod` and `delete_instance` move targets by default into `<dataDir>/.prism-mcp-trash/<ISO-timestamp>-<name>/` via same-filesystem rename (outside `instances/` so Prism never scans it) and return `trash_path` for manual recovery. `pathGuard` validates both source and trash destination.
   - `permanent: true` requires BOTH `dry_run: false` AND `confirm_name` matching the target instance/mod name exactly.
5. **Resource & Output Caps**:
   - List tools default to 25–50 items (`max 100–200`), `get_instance_logs` caps at `tail_lines <= 1000` and `max_bytes <= 131072` (128 KiB), and HTTP requests enforce timeouts (15s metadata/search, 60s file downloads) and response size bounds.

---

## 7. Error Handling

Every failure returns a structured MCP tool error (`isError: true`) with an actionable next step and never crashes the stdio server:

- **Not found**: `"Instance 'skyblock' not found. Call list_instances to see available instance IDs."`
- **Read-only extra dir**: `"Instance 'ext-pack' is in an AdditionalInstanceDirs location and is read-only. Set PRISM_ALLOW_EXTRA_DIRS=1 to allow writes."`
- **Incompatible mod**: `"No compatible Modrinth version found for 'sodium' targeting Minecraft 1.20.1 (forge). Supported loaders: fabric, neoforge. Pass force_incompatible=true to override."`
- **Collision**: `"Instance folder 'My Pack' already exists at '...'. Choose a different name."`
- **Binary missing**: `"Prism Launcher binary not found. Set PRISM_BIN to the prismlauncher executable path."`
- **Zip-slip / path traversal**: `"Unsafe archive entry '../evil.jar' rejected (path traversal)."`
- **Running JVM conflict**: `"Cannot delete instance 'atm9' while its Minecraft JVM (PID 12345) is running."`

---

## 8. Testing Strategy

- **Runner**: `vitest run` (`vitest` ^3.0.0) on Node 20+.
- **Fixtures (`tests/fixtures/`)**:
  - Sample `dataDir` with `prismlauncher.cfg`, `instgroups.json`, `accounts.json` (containing clearly fake dummy tokens like `"FAKE_MSA_ACCESS_TOKEN_XYZ"`), two instances (one using `minecraft/`, one using `.minecraft/`), `mmc-pack.json`, `.jar` mod with `fabric.mod.json`, `.jar.disabled` mod, `.index/*.pw.toml`, `resourcepacks/TestDirPack/pack.mcmeta`, `shaderpacks/*.pw.toml`, `java/temurin-21/release`, gzipped `level.dat`, `crash-reports/crash-2026-12-01.txt`, and `latest.log` + `2026-12-01-1.log.gz`.
  - Real trimmed JSON responses in `tests/fixtures/web/` (`modrinth-search.json`, `meta-*.json`) and malicious `zipslip.zip` fixture for traversal rejection tests.
- **Test Suites (8 files)**:
  1. `config.test.ts`: data dir & binary auto-detection (`PRISM_DATA_DIR`, Snap, portable, Flatpak, OS defaults, `PRISM_ALLOW_EXTRA_DIRS`).
  2. `parsers.test.ts`: `ini.ts`, `mmcPack.ts`, `nbt.ts`, `modArchive.ts`, `packwiz.ts`, large-jar regression (>10k zip entries).
  3. `tools_readonly.test.ts`: all 19 tool annotations, read-only tools, `accounts.json` strict allowlist + secret non-leak checks, zip-slip rejection, compiled stdio transport cleanliness.
  4. `web_adapter.test.ts`: Modrinth v2 + Prism Meta v1 retry/backoff, TTL cache, real trimmed response fixtures, `search_mods`, `list_game_versions`.
  5. `logs.test.ts`: log listing, large-file tailing, `.log.gz` decompression, token redaction, byte cap enforcement.
  6. `launch.test.ts`: `launch_instance` arg validation + `spawn` mocking, `runningGuard` stale/live/OS-process cases, OS process probe parsers (Win32 11k-char cmdline, macOS `ps`, Linux `/proc`), token redaction.
  7. `write_tools.test.ts`: `toggle_mod`, soft/permanent `delete_mod` & `delete_instance`, `create_instance`, `install_mod`, `import_modpack` (using temp fixture copies).
  8. `resources_prompts.test.ts`: `resources/list`, `resources/read` (redaction + unknown URI errors), `prompts/list`, `prompts/get`.
- **Protocol Verification**: End-to-end stdio verification via MCP Inspector CLI (`npx @modelcontextprotocol/inspector --cli ... -- node dist/index.js`).

---

## 9. Distribution

- **Package**: `./prism-mcp/package.json` with `"type": "module"`, `"bin": { "prism-mcp": "./dist/index.js" }`, `"files": ["dist", "README.md"]`.
- **Build**: `npm run build` compiles TypeScript (`tsc`) to `dist/` (with executable shebang `#!/usr/bin/env node` on `dist/index.js`).
- **Runtime dependencies** (minimal pure-JS/Node built-ins, zero native compilation):
  - `@modelcontextprotocol/sdk`, `zod`
  - `yauzl` (streaming zip reading with zip-slip/zip-bomb checks), `smol-toml` (`.pw.toml` & `mods.toml`); `ini.ts` and `nbt.ts` (with `node:zlib`) are implemented in-house. Dev/test runner: `vitest`.
- **Client configuration snippet** (documented in `README.md`):
  ```json
  {
    "mcpServers": {
      "prism": {
        "command": "npx",
        "args": ["-y", "prism-mcp"],
        "env": {
          "PRISM_DATA_DIR": "..."
        }
      }
    }
  }
  ```

---

## 10. Roadmap

### Phase 3 (Completed)
1. **Step 1**: Project scaffold (`package.json`, `tsconfig.json`, `src/index.ts`, `src/config.ts`, `src/logger.ts`) + config/detection tests.
2. **Step 2**: `parsers/` (`ini.ts`, `mmcPack.ts`, `nbt.ts`, `modArchive.ts`, `packwiz.ts`) + `FileAdapter` + parser unit tests.
3. **Step 3–4**: Read-only core tools (`list_instances`, `get_instance`, `list_mods`, `list_worlds`) + fixture suite (`tests/fixtures/`) + MCP Inspector stdio verification.
4. **Step 5**: `WebAdapter` + `search_mods`, `list_game_versions`, `get_instance_logs` + live TLS schema verification.
5. **Step 6**: `CliAdapter` + `runningGuard` (`confidence` model for Qt `LockedFile`) + `launch_instance` + `get_launch_status` + live launch verification.
6. **Step 7**: `list_resourcepacks`, `list_shaderpacks`, `list_java_installs`, `list_accounts` + 6 write/destructive tools (`toggle_mod`, `install_mod`, `create_instance`, `import_modpack`, `delete_mod`, `delete_instance`) + controlled round-trip smoke test.
7. **Step 8**: 5 MCP resources/templates (`prism://instances`, `prism://instances/{id}`, `prism://instances/{id}/mods`, `prism://instances/{id}/logs/latest`, `prism://config`), 3 MCP prompts (`diagnose-crash`, `setup-modded-instance`, `update-mods-check`), `README.md`, full build/test + Inspector verification.

### Post-v1 Enhancements
- **Phase 4 (Packwiz Metadata & Packaging)**: Implemented Prism-compatible `.pw.toml` atomic writes on `install_mod` & `.mrpack` `import_modpack`, matching cleanup/trashing on `delete_mod`, and `npm pack --dry-run` verification.
- Batch mod upgrade tool using Modrinth `POST /version_files/update` + `.mrpack` export.
- World backup / zip export and per-world datapack management (`saves/<world>/datapacks/`).
- Optional CurseForge API support if the user provides an API key (`FlameKeyOverride`).
