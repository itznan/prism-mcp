# prism-mcp

Local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for [Prism Launcher](https://prismlauncher.org/), built in TypeScript on Node 20+ over **stdio** transport.

Because Prism Launcher exposes no local HTTP API, `prism-mcp` delegates operations across three adapters grounded directly in Prism Launcher's C++/Qt source code (see [`docs/FINDINGS.md`](./docs/FINDINGS.md), [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md), and [`docs/FEATURES.md`](./docs/FEATURES.md)):

- **`FileAdapter`**: Facade backed by focused modules under `src/adapters/file/` that safely reads and writes `prismlauncher.cfg`, `instgroups.json`, `instance.cfg`, `mmc-pack.json`, `notes.txt`, `mods/`, `resourcepacks/`, `shaderpacks/`, `datapacks/`, `config/`, `saves/*/level.dat`, `logs/`, `crash-reports/`, `.mrpack` exports, `.prism-mcp-trash/` restores, and `accounts.json` (strict non-secret allowlist).
- **`CliAdapter`**: Spawns `prismlauncher -d <dataDir> --launch <id>` detached, detects running Prism processes / Qt lockfiles, and probes live child Minecraft JVM processes via OS process inspection.
- **`WebAdapter`**: Queries Modrinth API v2 and `meta.prismlauncher.org/v1/` with timeouts, `Retry-After` backoff, TTL caching, redirect/host allowlists, and SHA-512/SHA-1 digest verification.

---

## Install Automatically Using an AI Agent

Paste this prompt into an AI coding agent with terminal/file access (Claude Code, Codex, Gemini CLI, Cursor, Windsurf, VS Code Copilot, Antigravity, etc.) to install `prism-mcp` from Git and configure it for your OS and MCP client:

````markdown
Install and configure the `prism-mcp` MCP server from https://github.com/itznan/prism-mcp.git for my system:

1. **Check prerequisites**: Verify `git`, `node` (>= 20.0.0), and `npm` are installed. Ask me before installing missing system runtimes if any are absent.
2. **Clone and build**: Clone `https://github.com/itznan/prism-mcp.git` into a clean local directory (or pull & update if I already have it cloned), then run inside the repo:
   - `npm install`
   - `npm run build`
   - `npm test` (runs strictly against bundled fixture data; confirm all tests pass)
3. **Detect my Prism Launcher installation (read-only checks only)**:
   - NEVER read or print `accounts.json`, tokens, or API keys, and NEVER run mutating MCP tools on my real Prism data.
   - Check if my Prism Launcher binary and data directory exist at standard locations for my OS:
     - Windows: `%APPDATA%\PrismLauncher` (data) and `%LOCALAPPDATA%\Programs\PrismLauncher\prismlauncher.exe` or `C:\Program Files\PrismLauncher\prismlauncher.exe` (binary)
     - macOS: `~/Library/Application Support/PrismLauncher` (data) and `/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher` (binary)
     - Linux: `$XDG_DATA_HOME/PrismLauncher` / `~/.local/share/PrismLauncher` / Flatpak `~/.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher` / Snap `$SNAP_USER_COMMON` (data) and `prismlauncher` on `PATH` or Flatpak exports (binary)
   - If I use a portable build (`UserData/` or `portable.txt`) or custom paths, ask me to confirm the paths and set `PRISM_DATA_DIR` / `PRISM_BIN` in the MCP `env` block; otherwise omit unnecessary overrides so built-in OS auto-detection works automatically.
4. **Register the MCP server in my MCP client**:
   - Inspect which MCP client(s) I have configured on this machine (e.g. Claude Desktop `claude_desktop_config.json`, Claude Code CLI, Cursor `~/.cursor/mcp.json`, Windsurf, VS Code, Codex, or Antigravity) and add/merge an entry named `"prism"` without removing existing servers:
     - `command`: `"node"`
     - `args`: `["<ABSOLUTE_PATH_TO>/prism-mcp/dist/index.js"]`
     - Optional `env`: `{ "PRISM_DATA_DIR": "...", "PRISM_BIN": "..." }` only if non-standard paths are needed
   - Note: Keep `PRISM_ALLOW_EXTRA_DIRS` unset unless I explicitly ask to allow writes to `AdditionalInstanceDirs`.
5. **Verify**: Run `npx @modelcontextprotocol/inspector --cli --method tools/list -- node "<ABSOLUTE_PATH_TO>/prism-mcp/dist/index.js"` (and restart/reload your MCP client) to confirm the 64 tools are registered cleanly.
````

---

## Manual Installation (From Git)

**Requirements:**
- **Node.js >= 20.0.0** and **npm**
- **Git**
- **Prism Launcher** installed locally (optional `PRISM_BIN` if installed outside standard paths)

```bash
git clone https://github.com/itznan/prism-mcp.git
cd prism-mcp
npm install
npm run build
npm test
```

Verify tool discovery over stdio with the official MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli --method tools/list -- node dist/index.js
```

---

## Client Configuration

Add `prism-mcp` to your MCP client configuration (for example, Claude Desktop's `claude_desktop_config.json`, Cursor's `~/.cursor/mcp.json`, or VS Code's `mcp.json`):

```json
{
  "mcpServers": {
    "prism": {
      "command": "node",
      "args": ["/absolute/path/to/prism-mcp/dist/index.js"],
      "env": {
        "PRISM_DATA_DIR": "/path/to/PrismLauncher"
      }
    }
  }
}
```

On Windows, use an escaped path (or forward slashes), for example:

```json
{
  "mcpServers": {
    "prism": {
      "command": "node",
      "args": ["C:/tools/prism-mcp/dist/index.js"]
    }
  }
}
```

For Claude Code CLI:

```bash
claude mcp add --transport stdio prism -- node /absolute/path/to/prism-mcp/dist/index.js
```

> **Tip:** If your Prism Launcher data directory and executable are in standard OS locations, you can omit `"env"` and let `prism-mcp` auto-detect them.
>
> **Important:** After running `npm run build` (or pulling updates), **restart your MCP client** so it unloads the old Node process and loads the rebuilt `dist/index.js`.

### Environment Variables

| Variable | Default / Auto-Detection | Purpose |
|---|---|---|
| `PRISM_DATA_DIR` | Auto-detected: Snap `$SNAP_USER_COMMON`, portable `UserData/` or `portable.txt`, Windows `%APPDATA%\PrismLauncher`, macOS `~/Library/Application Support/PrismLauncher`, Linux `$XDG_DATA_HOME/PrismLauncher` (with Flatpak fallback `~/.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher`). | Root Prism Launcher data directory containing `prismlauncher.cfg`, `instances/`, and `accounts.json`. |
| `PRISM_BIN` | Auto-detected from OS standard install paths or `PATH`. | Path (or command) for the `prismlauncher` executable used by `launch_instance` and GUI `import_modpack` fallback. |
| `PRISM_ALLOW_EXTRA_DIRS` | Unset / disabled (`false`). | Set to `1` to allow write operations inside `AdditionalInstanceDirs` configured in `prismlauncher.cfg`; otherwise extra instance dirs are strictly read-only. |

---

## Safety Model Summary

- **Stdio Stream Hygiene**: `stdout` carries MCP JSON-RPC frames only; all diagnostic logs go to `stderr` (`console.log` is redirected to `stderr`).
- **Zero-Secret Guarantee**:
  - `accounts.json` is parsed only via an explicit field allowlist (`name`, `type`, `is_default`). Access tokens, refresh tokens, client IDs, and UUIDs are never returned or logged.
  - `prismlauncher.cfg`, `instance.cfg`, and `read_mod_config` redact secret keys/patterns (`ProxyPass`, `ProxyPassword`, `FlameKeyOverride`, `CFKeyOverride`, `ModrinthToken`, `Bearer`, JWTs, API keys).
  - Logs (`get_instance_logs`, `prism://instances/{id}/logs/latest`) and JVM process evidence (`get_launch_status`) pass through `redactLogText` (`Bearer`, JWTs, `mrp_`/`ghp_` tokens, `--accessToken`, legacy `Session ID is token:...`).
- **Path Containment & Zip Protection**: All reads/writes resolve symlinks with `fs.realpathSync` and reject escapes outside `dataDir` / allowed instance roots. Modpack/datapack archives stream through `yauzl` with per-entry zip-slip, symlink, entry-count, and uncompressed-byte limits. `read_mod_config` / `write_mod_config` restrict edits to text config extensions (`.toml`, `.json`, `.json5`, `.cfg`, `.properties`, `.yaml`, `.yml`) inside `minecraft/config/` with syntax validation (`.json`, `.toml`) and backup-to-trash on overwrite. `get_instance_logs` restricts `hs_err_pid*` reads to single plain filenames.
- **Unsafe Import Key Stripping**: `import_modpack` strips `PreLaunchCommand`, `WrapperCommand`, `PostExitCommand`, `JavaPath`, `JvmArgs`, `Env`, and paired `Override*` keys by default, surfaces them in `dry_run` output, and requires `keep_unsafe_config: true` to preserve them.
- **Dry-Run & Reversible Trash**: Mutating tools default to `dry_run: true`. Deletions move targets into `<dataDir>/.prism-mcp-trash/<ISO-timestamp>-<name>/` by atomic rename and can be undone via `list_trashed_instances` + `restore_instance`; `permanent: true` on deletions requires both `dry_run: false` and an exact `confirm_name` match.
- **Running-Prism & Running-JVM Detection (`runningGuard` + `assertInstanceNotRunning`)**: Uses OS process checks combined with `<tmpdir>/pl*-lockfile` inspection (one process probe per guarded tool call via `probeInstanceGuard`).
  - **Refuse on running instance JVM or unknown status (unless `dry_run=true` or `force=true`)**: `toggle_mod`, `delete_mod`, `install_loader`, `delete_world`, `rename_world`, `copy_world`, `export_world`, `install_mod`, `update_mod`, `write_game_options`, and `manage_servers` throw `INSTANCE_RUNNING` when the target instance's Minecraft JVM is confirmed running, and `RUNNING_STATUS_UNKNOWN` when the OS process probe fails. When **only Prism Launcher** is running (no instance JVM), `toggle_mod`, `delete_mod`, `copy_world`, `export_world`, `install_mod`, `update_mod`, `write_game_options`, and `manage_servers` warn and proceed.
  - **Also refuse on confirmed running Prism Launcher (unless `dry_run=true` or `force=true`)**: `install_loader`, `delete_world`, `rename_world`, `delete_instance`, `rename_instance`, `restore_instance`, `update_instance_settings`, `manage_components`, `update_global_settings`, `manage_instance_groups` (`delete_group`), `manage_mod_metadata` (`reset`), `install_datapack` (`replace=true`), and `export_modpack` (`overwrite=true`).
- **Download Integrity**: `install_mod`, `update_mod`, `install_datapack`, and `.mrpack` imports enforce HTTPS allowed hosts (`cdn.modrinth.com`, `github.com`, `raw.githubusercontent.com`, `gitlab.com`, `edge.forgecdn.net`, `mediafilez.forgecdn.net` for `.mrpack`), re-validate redirect `Location` targets (up to 5 hops), enforce size limits (default 100 MiB/file), verify SHA-512/SHA-1 hashes before atomic rename, clean up temp streams on error, and manage Packwiz `.pw.toml` metadata atomically.

---

## Catalog

### Tools (64)

#### Instances, Groups, Notes, Config, Components & Recovery

| Tool | Description | Mode |
|---|---|---|
| `list_instances` | Discover instances in primary & extra dirs (filterable by `group` / `search`, paginated). | Read (`readOnlyHint`, `idempotentHint`) |
| `get_instance` | Detailed config (redacted), `mmc-pack.json` components, paths, and mod/pack/world counts. | Read (`readOnlyHint`, `idempotentHint`) |
| `create_instance` | Validate MC + loader on Prism Meta and create `instance.cfg` + `mmc-pack.json` atomically (`dry_run: true` default). | Write |
| `copy_instance` | Clone an instance with a fresh UUID and optional `include_saves`, `include_screenshots`, `include_logs`, `keep_playtime` (`dry_run: true` default). | Write |
| `rename_instance` | Rename instance display name and folder ID atomically while syncing `instgroups.json` (`dry_run: true` default). | Write |
| `delete_instance` | Move instance directory to `.prism-mcp-trash/` (`dry_run: true` default; `permanent: true` requires `confirm_name`). | Destructive (`destructiveHint`) |
| `list_trashed_instances` | List trashed instances in `<dataDir>/.prism-mcp-trash/` newest-first with metadata and deletion timestamps. | Read (`readOnlyHint`, `idempotentHint`) |
| `restore_instance` | Undo last (or named) instance deletion from `.prism-mcp-trash/`, refusing overwrites unless `new_name` is given (`dry_run: true` default). | Write |
| `list_instance_groups` | List groups in `instgroups.json` along with assigned instances and ungrouped instances. | Read (`readOnlyHint`, `idempotentHint`) |
| `manage_instance_groups` | Create, rename, or delete groups and assign/unassign instances in `instgroups.json` atomically (`dry_run: true` default). | Write |
| `get_instance_notes` | Read instance notes from `instance.cfg` (`notes` key) and `notes.txt`. | Read (`readOnlyHint`, `idempotentHint`) |
| `update_instance_notes` | Update instance notes in `instance.cfg` and/or `notes.txt` atomically (`dry_run: true` default). | Write (`idempotentHint`) |
| `update_instance_settings` | Update `instance.cfg` keys (forbids secret keys; gates command/`Env` keys behind `allow_commands: true`; `dry_run: true` default). | Write (`idempotentHint`) |
| `manage_components` | Inspect or edit `mmc-pack.json` components (`list`, `set_version`, `add`, `remove`, `toggle_disabled`, `reorder`; `dry_run: true` default). | Write |
| `install_loader` | Install or switch mod loader (`fabric`, `quilt`, `forge`, `neoforge`) on an existing instance with Prism Meta validation (`on_conflict`: `refuse`\|`disable`\|`remove`, default `refuse`; keeps `net.fabricmc.intermediary` between Fabric/Quilt; copies `mmc-pack.json` backup before atomic write; `dry_run: true` default; warns about mod incompatibility when switching; no-op if already installed). | Write |
| `set_instance_icon` | Set `iconKey` in `instance.cfg`, optionally copying an image from `<dataDir>` into `<dataDir>/icons/` (`dry_run: true` default). | Write (`idempotentHint`) |
| `create_shortcut` | Create a launch shortcut script inside `<dataDir>/shortcuts/` (`dry_run: true` default). | Write (`idempotentHint`) |
| `get_global_settings` | Read secret-redacted settings from `<dataDir>/prismlauncher.cfg`. | Read (`readOnlyHint`, `idempotentHint`) |
| `update_global_settings` | Update non-secret settings in `prismlauncher.cfg` (command/external-tool keys require `allow_commands: true`; `dry_run: true` default). | Write (`idempotentHint`) |
| `list_accounts` | Strict allowlist summary (`name`, `type`, `is_default`) from `accounts.json`. | Read (`readOnlyHint`, `idempotentHint`) |

#### Mods, Resource Packs, Shaders, Texture Packs, Datapacks & Configs

| Tool | Description | Mode |
|---|---|---|
| `list_mods` | List jars/files in `mods/`, `coremods/`, or `nilmods/` with `.disabled`, archive, `lock_update`, and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_resourcepacks` | List `resourcepacks/` with enabled state, `pack.mcmeta`, `lock_update`, and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_shaderpacks` | List `shaderpacks/` with enabled state (ignoring `.zip.txt` sidecars), `lock_update`, and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_texturepacks` | List legacy texture packs in `texturepacks/` with enabled state. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_datapacks` | List global (`datapacks/`) or per-world (`saves/<world>/datapacks/`) datapacks with `pack.mcmeta` and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `search_mods` | Search Modrinth v2 projects (`mod`, `resourcepack`, `shader`, `datapack`, `modpack`) with optional `instance_id` auto-inference. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_game_versions` | List Minecraft or loader (`fabric`, `quilt`, `forge`, `neoforge`) versions from `meta.prismlauncher.org/v1/`. | Read (`readOnlyHint`, `idempotentHint`) |
| `install_mod` | Resolve compatible Modrinth mod/resourcepack/shaderpack, optionally include dependencies, verify hashes, write `.pw.toml`, and install (`dry_run: true` default; `force: true` overrides running/unknown checks). | Write |
| `install_datapack` | Install a global or per-world datapack from Modrinth or a validated local `.zip` inside `dataDir` (`dry_run: true` default). | Write |
| `import_resource` | Copy a local `.jar`/`.zip`/`.litemod`/`.nilmod` from `<dataDir>` into `mods/`, `resourcepacks/`, `shaderpacks/`, `texturepacks/`, or `datapacks/` (`dry_run: true` default). | Write |
| `check_mod_updates` | Check `.pw.toml`-tracked Modrinth mods/packs/datapacks for newer versions respecting `x-prismlauncher-lock-update`. | Read (`readOnlyHint`, `idempotentHint`) |
| `update_mod` | Update unlocked Modrinth mods/packs/datapacks or switch to an explicit `version_id` (`dry_run: true` default; `force: true` overrides running/unknown checks). | Write |
| `set_mod_update_lock` | Lock, unlock, or toggle `x-prismlauncher-lock-update` in `.pw.toml` metadata (`dry_run: true` default). | Write (`idempotentHint`) |
| `manage_mod_metadata` | Reset (trash `.pw.toml`) or relink local mods/packs/datapacks to Modrinth by SHA-512/SHA-1 (`dry_run: true` default). | Write |
| `toggle_mod` | Enable, disable, or toggle `.disabled` suffix on mods, resource packs, shader packs, texture packs, or global/world datapacks (`force: true` overrides running JVM / unknown status). | Write (`idempotentHint`) |
| `delete_mod` | Move mod, resource pack, shader pack, texture pack, or datapack (+ matching `.pw.toml`) to `.prism-mcp-trash/` (`dry_run: true` default; `permanent: true` requires `confirm_name`; `force: true` overrides running JVM / unknown status). | Destructive (`destructiveHint`) |
| `list_mod_configs` | List text config files (`.toml`, `.json`, `.json5`, `.cfg`, `.properties`, `.yaml`, `.yml`) in `minecraft/config/`. | Read (`readOnlyHint`, `idempotentHint`) |
| `read_mod_config` | Read a text config file inside `minecraft/config/` with strict containment checks and secret redaction. | Read (`readOnlyHint`, `idempotentHint`) |
| `write_mod_config` | Safely create/update a config file in `minecraft/config/` with syntax validation (`.json`/`.toml`), trash backup, and atomic write (`dry_run: true` default). | Write (`idempotentHint`) |
| `read_game_options` | Read `<gameRoot>/options.txt` with optional key/prefix filtering. | Read (`readOnlyHint`, `idempotentHint`) |
| `write_game_options` | Update or remove keys in `<gameRoot>/options.txt` with trash backup and atomic write (`dry_run: true` default; `force: true` overrides running/unknown checks). | Write (`idempotentHint`) |

#### Import / Export, Worlds, Servers, Screenshots, Logs & Launches

| Tool | Description | Mode |
|---|---|---|
| `import_modpack` | Streaming `.mrpack` / MultiMC `.zip` import (strips unsafe command/Java/Env keys by default; `dry_run: true`), or GUI `--import` fallback with `allow_gui_import: true`. | Write |
| `export_modpack` | Export instance to `.mrpack` (`modrinth.index.json` + `overrides/`, atomic write, `dry_run: true` default). | Write |
| `export_instance` | Export instance as a MultiMC/Prism `.zip` archive inside `<dataDir>` (`dry_run: true` default). | Write |
| `export_mod_list` | Export installed mod list formatted as `markdown`, `json`, `csv`, or `plaintext`. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_worlds` | Parse gzipped NBT `level.dat` for `saves/` (folder name, display name, game type, seed, last played). | Read (`readOnlyHint`, `idempotentHint`) |
| `copy_world` | Duplicate a singleplayer world folder inside `saves/` (`dry_run: true` default; `force: true` overrides running/unknown checks). | Write |
| `rename_world` | Rename a world's `LevelName` and/or folder (`dry_run: true` default; refuses on running JVM, unknown status, or confirmed Prism unless `force: true`). | Write |
| `delete_world` | Trash or permanently delete a singleplayer world (`dry_run: true` default; `permanent: true` requires `confirm_name`; refuses on running JVM, unknown status, or confirmed Prism unless `force: true`). | Destructive (`destructiveHint`) |
| `reset_world_icon` | Move a world's `icon.png` to trash (`dry_run: true` default). | Write (`idempotentHint`) |
| `export_world` | Export a world folder to a `.zip` archive inside `<dataDir>` (`dry_run: true` default; `force: true` overrides running/unknown checks). | Write |
| `import_world` | Import a validated world `.zip` from `<dataDir>` into `saves/` (`dry_run: true` default). | Write |
| `list_servers` | List multiplayer servers from `<gameRoot>/servers.dat`. | Read (`readOnlyHint`, `idempotentHint`) |
| `manage_servers` | Add, update, remove, or reorder entries in `servers.dat` with trash backup (`dry_run: true` default; `force: true` overrides running/unknown checks). | Write |
| `ping_server` | Send a read-only TCP Minecraft Server List Ping (status, latency, version, players, MOTD). | Read (`readOnlyHint`, `idempotentHint`) |
| `list_screenshots` | List screenshots in `<gameRoot>/screenshots/` newest-first. | Read (`readOnlyHint`, `idempotentHint`) |
| `rename_screenshot` | Rename a screenshot in `<gameRoot>/screenshots/` (`dry_run: true` default). | Write |
| `delete_screenshot` | Trash or permanently delete a screenshot (`dry_run: true` default; `permanent: true` requires `confirm_name`). | Destructive (`destructiveHint`) |
| `get_instance_logs` | List logs/crash reports or tail `latest.log`, crash reports, plain-filename `hs_err_pid*`, `.log.gz`, or launcher log (redacted & capped). | Read (`readOnlyHint`, `idempotentHint`) |
| `clean_logs` | Move rotated `*.log.gz`, crash reports, and `hs_err_pid*.log` to trash (`dry_run: true` default). | Destructive (`destructiveHint`) |
| `list_java_installs` | List configured `JavaPath` / `PinnedJavaPaths` and `<dataDir>/java/*/release` runtimes without executing binaries. | Read (`readOnlyHint`, `idempotentHint`) |
| `get_launch_status` | Probe OS Java processes (`natives` + `org.prismlauncher.EntryPoint`) and logs for `starting`/`running`/`exited`/`unknown`. | Read (`readOnlyHint`, `idempotentHint`) |
| `launch_instance` | Spawn `prismlauncher -d <dataDir> --launch <id>` (with optional `server`/`world`/`profile`/`offline`) and return immediately. | Write |
| `stop_instance` | Signal a running instance's JVM PID (`SIGTERM`, or `SIGKILL` with `force: true`; `dry_run: true` default). | Destructive (`destructiveHint`) |

### Resources & Resource Templates (5)

| URI / Template | MIME Type | Contents |
|---|---|---|
| `prism://instances` | `application/json` | Paginated-safe summary list of discovered instances (`total`, `returned`, `instances`). |
| `prism://instances/{id}` | `application/json` | Detailed `get_instance` payload (redacted config, components, paths, resource counts). |
| `prism://instances/{id}/mods` | `application/json` | Installed `mods/` entries with enabled state and metadata (capped at 250 entries). |
| `prism://instances/{id}/logs/latest` | `text/plain` | Tailed `logs/latest.log` redacted via `redactLogText` (capped at 200 lines / 64 KiB). |
| `prism://config` | `application/json` | Resolved paths and secret-filtered `prismlauncher.cfg` settings (never exposes `accounts.json`). |

### Prompts (3)

| Prompt | Arguments | Workflow |
|---|---|---|
| `diagnose-crash` | `instance_id` (required) | Collects instance metadata, installed mods, and redacted tails of the newest crash report and `latest.log` (or `PrismLauncher-0.log`) for crash triage. |
| `setup-modded-instance` | `mc_version` (required), `loader` (required), `mods` (optional comma-separated slugs/IDs) | Validates versions against `meta.prismlauncher.org/v1/` and generates a `dry_run=true`-first `create_instance` + `install_mod` setup plan. |
| `update-mods-check` | `instance_id` (required) | Uses the same `checkModUpdatesForInstance` logic as `check_mod_updates`: skips locked mods (`x-prismlauncher-lock-update`) in a separate section without querying or recommending updates, reports unlocked Modrinth updates, and outlines `dry_run=true`-first `update_mod` steps. |

---

## Architecture & Source Research

- [`docs/FINDINGS.md`](./docs/FINDINGS.md) — Verified C++/Qt behaviors from `PrismLauncher` (paths, CLI flags, INI quirks, `accounts.json` v3 structure, Qt `LockedFile`, Modrinth/Meta APIs, NBT worlds, `QFileSystemWatcher`).
- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — System context, module breakdown, data flows, safety model, and error contracts.
- [`docs/FEATURES.md`](./docs/FEATURES.md) — Feature comparison matrix between Prism Launcher and `prism-mcp`.
