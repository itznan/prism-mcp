# prism-mcp

Local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for [Prism Launcher](https://prismlauncher.org/), built in TypeScript on Node 20+ over **stdio** transport.

Because Prism Launcher exposes no local HTTP API, `prism-mcp` delegates operations across three adapters grounded directly in Prism Launcher's C++/Qt source code (see [`docs/FINDINGS.md`](./docs/FINDINGS.md), [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md), and [`docs/FEATURES.md`](./docs/FEATURES.md)):

- **`FileAdapter`**: Safely reads and writes `prismlauncher.cfg`, `instgroups.json`, `instance.cfg`, `mmc-pack.json`, `notes.txt`, `mods/`, `resourcepacks/`, `shaderpacks/`, `datapacks/`, `config/`, `saves/*/level.dat`, `logs/`, `crash-reports/`, `.mrpack` exports, `.prism-mcp-trash/` restores, and `accounts.json` (strict non-secret allowlist).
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
5. **Verify**: Run `npx @modelcontextprotocol/inspector --cli --method tools/list -- node "<ABSOLUTE_PATH_TO>/prism-mcp/dist/index.js"` (and reload/tell me how to reload my MCP client) to confirm the 38 tools are registered cleanly.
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
- **Running-Prism Detection (`runningGuard`)**: Uses OS process checks combined with `<tmpdir>/pl*-lockfile` inspection. Destructive and structural actions (`delete_instance`, `delete_mod`, `rename_instance`, `restore_instance`, `manage_instance_groups` `delete_group`, `manage_mod_metadata` `reset`, `install_datapack` with `replace=true`, `export_modpack` with `overwrite=true`) refuse execution when Prism is confirmed running, live JVM conflicts exist, or process probing fails (`running: "unknown"`) unless `force: true` is passed.
- **Download Integrity**: `install_mod`, `update_mod`, `install_datapack`, and `.mrpack` imports enforce HTTPS allowed hosts (`cdn.modrinth.com`, `github.com`, `raw.githubusercontent.com`, `gitlab.com`, `edge.forgecdn.net`, `mediafilez.forgecdn.net` for `.mrpack`), re-validate redirect `Location` targets (up to 5 hops), enforce size limits (default 100 MiB/file), verify SHA-512/SHA-1 hashes before atomic rename, clean up temp streams on error, and manage Packwiz `.pw.toml` metadata atomically.

---

## Catalog

### Tools (38)

#### Instances, Groups, Notes & Recovery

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
| `list_accounts` | Strict allowlist summary (`name`, `type`, `is_default`) from `accounts.json`. | Read (`readOnlyHint`, `idempotentHint`) |

#### Mods, Resource Packs, Shaders, Datapacks & Configs

| Tool | Description | Mode |
|---|---|---|
| `list_mods` | List jars/files in `mods/`, `coremods/`, or `nilmods/` with `.disabled`, archive, `lock_update`, and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_resourcepacks` | List `resourcepacks/` with enabled state, `pack.mcmeta`, `lock_update`, and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_shaderpacks` | List `shaderpacks/` with enabled state (ignoring `.zip.txt` sidecars), `lock_update`, and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_datapacks` | List global (`datapacks/`) or per-world (`saves/<world>/datapacks/`) datapacks with `pack.mcmeta` and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `search_mods` | Search Modrinth v2 projects (`mod`, `resourcepack`, `shader`, `datapack`, `modpack`) with optional `instance_id` auto-inference. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_game_versions` | List Minecraft or loader (`fabric`, `quilt`, `forge`, `neoforge`) versions from `meta.prismlauncher.org/v1/`. | Read (`readOnlyHint`, `idempotentHint`) |
| `install_mod` | Resolve compatible Modrinth mod/resourcepack/shaderpack, optionally include dependencies, verify hashes, write `.pw.toml`, and install (`dry_run: true` default). | Write |
| `install_datapack` | Install a global or per-world datapack from Modrinth or a validated local `.zip` inside `dataDir` (`dry_run: true` default). | Write |
| `check_mod_updates` | Check `.pw.toml`-tracked Modrinth mods/packs/datapacks for newer versions respecting `x-prismlauncher-lock-update`. | Read (`readOnlyHint`, `idempotentHint`) |
| `update_mod` | Update unlocked Modrinth mods/packs/datapacks or switch to an explicit `version_id` (`dry_run: true` default). | Write |
| `set_mod_update_lock` | Lock, unlock, or toggle `x-prismlauncher-lock-update` in `.pw.toml` metadata (`dry_run: true` default). | Write (`idempotentHint`) |
| `manage_mod_metadata` | Reset (trash `.pw.toml`) or relink local mods/packs/datapacks to Modrinth by SHA-512/SHA-1 (`dry_run: true` default). | Write |
| `toggle_mod` | Enable, disable, or toggle `.disabled` suffix on mods, resource packs, shader packs, or global/world datapacks. | Write (`idempotentHint`) |
| `delete_mod` | Move mod, pack, or datapack (+ matching `.pw.toml`) to `.prism-mcp-trash/` (`dry_run: true` default; `permanent: true` requires `confirm_name`). | Destructive (`destructiveHint`) |
| `list_mod_configs` | List text config files (`.toml`, `.json`, `.json5`, `.cfg`, `.properties`, `.yaml`, `.yml`) in `minecraft/config/`. | Read (`readOnlyHint`, `idempotentHint`) |
| `read_mod_config` | Read a text config file inside `minecraft/config/` with strict containment checks and secret redaction. | Read (`readOnlyHint`, `idempotentHint`) |
| `write_mod_config` | Safely create/update a config file in `minecraft/config/` with syntax validation (`.json`/`.toml`), trash backup, and atomic write (`dry_run: true` default). | Write (`idempotentHint`) |

#### Import / Export, Worlds, Logs & Launches

| Tool | Description | Mode |
|---|---|---|
| `import_modpack` | Streaming `.mrpack` / MultiMC `.zip` import (strips unsafe command/Java/Env keys by default; `dry_run: true`), or GUI `--import` fallback with `allow_gui_import: true`. | Write |
| `export_modpack` | Export instance to `.mrpack` (`modrinth.index.json` + `overrides/`, atomic write, `dry_run: true` default). | Write |
| `export_mod_list` | Export installed mod list formatted as `markdown`, `json`, `csv`, or `plaintext`. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_worlds` | Parse gzipped NBT `level.dat` for `saves/` (folder name, display name, game type, seed, last played). | Read (`readOnlyHint`, `idempotentHint`) |
| `get_instance_logs` | List logs/crash reports or tail `latest.log`, crash reports, plain-filename `hs_err_pid*`, `.log.gz`, or launcher log (redacted & capped). | Read (`readOnlyHint`, `idempotentHint`) |
| `list_java_installs` | List configured `JavaPath` / `PinnedJavaPaths` and `<dataDir>/java/*/release` runtimes without executing binaries. | Read (`readOnlyHint`, `idempotentHint`) |
| `get_launch_status` | Probe OS Java processes (`natives` + `org.prismlauncher.EntryPoint`) and logs for `starting`/`running`/`exited`/`unknown`. | Read (`readOnlyHint`, `idempotentHint`) |
| `launch_instance` | Spawn `prismlauncher -d <dataDir> --launch <id>` (with optional `server`/`world`/`profile`/`offline`) and return immediately. | Write |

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
| `update-mods-check` | `instance_id` (required) | Inspects installed mods, queries Modrinth for newer compatible versions of `.pw.toml`-tracked mods, and outlines safe preview/upgrade steps. |

---

## Architecture & Source Research

- [`docs/FINDINGS.md`](./docs/FINDINGS.md) — Verified C++/Qt behaviors from `PrismLauncher` (paths, CLI flags, INI quirks, `accounts.json` v3 structure, Qt `LockedFile`, Modrinth/Meta APIs, NBT worlds, `QFileSystemWatcher`).
- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — System context, module breakdown, data flows, safety model, and error contracts.
- [`docs/FEATURES.md`](./docs/FEATURES.md) — Feature comparison matrix between Prism Launcher and `prism-mcp`.
