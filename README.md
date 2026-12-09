# prism-mcp

Local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for [Prism Launcher](https://prismlauncher.org/), built in TypeScript on Node 20+ over **stdio** transport.

Because Prism Launcher exposes no local HTTP API, `prism-mcp` delegates operations across three adapters grounded directly in Prism Launcher's C++/Qt source code (see [`docs/FINDINGS.md`](./docs/FINDINGS.md) and [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)):

- **`FileAdapter`**: Safely reads and writes `prismlauncher.cfg`, `instance.cfg`, `mmc-pack.json`, `mods/`, `resourcepacks/`, `shaderpacks/`, `saves/*/level.dat`, `logs/`, `crash-reports/`, and `accounts.json` (strict non-secret allowlist).
- **`CliAdapter`**: Spawns `prismlauncher -d <dataDir> --launch <id>` detached, detects running Prism processes / Qt lockfiles, and probes live child Minecraft JVM processes via OS process inspection.
- **`WebAdapter`**: Queries Modrinth API v2 and `meta.prismlauncher.org/v1/` with timeouts, `Retry-After` backoff, TTL caching, host allowlists, and SHA-512/SHA-1 digest verification.

---

## Requirements & Installation

- **Node.js >= 20.0.0**
- **Prism Launcher** installed locally (optional `PRISM_BIN` if not in a standard install path)

```bash
cd prism-mcp
npm install
npm run build
npm test
```

Verify interactively or via CLI with the official MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli --method tools/list -- node dist/index.js
```

---

## Client Configuration (Claude Desktop / MCP Clients)

Add `prism-mcp` to your MCP client config (for example, `claude_desktop_config.json`):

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

For local development builds directly from source:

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
  - `prismlauncher.cfg` / `instance.cfg` redact secret keys (`ProxyPass`, `ProxyPassword`, `FlameKeyOverride`, `CFKeyOverride`, `ModrinthToken`) and token patterns.
  - Logs (`get_instance_logs`, `prism://instances/{id}/logs/latest`) and JVM process evidence (`get_launch_status`) pass through `redactLogText` (`Bearer`, JWTs, `mrp_`/`ghp_` tokens, `--accessToken`, legacy `Session ID is token:...`).
- **Path Containment & Zip Protection**: All reads/writes resolve symlinks with `fs.realpathSync` and reject escapes outside `dataDir` / allowed instance roots. Modpack/mod archives stream through `yauzl` with per-entry zip-slip, symlink, entry-count, and uncompressed-byte limits.
- **Dry-Run & Reversible Trash**: `create_instance`, `install_mod`, `import_modpack`, `delete_mod`, and `delete_instance` default to `dry_run: true`. Deletions move targets into `<dataDir>/.prism-mcp-trash/<ISO-timestamp>-<name>/` by atomic rename; `permanent: true` requires BOTH `dry_run: false` and an exact `confirm_name` match.
- **Running-Prism Detection (`runningGuard`)**: Uses OS process checks (`confidence: "confirmed"`, `running: true`) combined with `<tmpdir>/pl*-lockfile` inspection (`lockfile_stale_or_unverified` -> `running: false`, `confidence: "possible"`/`"none"` when no OS process matches). `delete_instance` refuses on `confirmed` running Prism (or live instance JVM) unless `force: true`; existing `instance.cfg` and `instgroups.json` are never overwritten silently.
- **Download Integrity**: `install_mod` and native `.mrpack` imports enforce HTTPS allowed hosts (`cdn.modrinth.com`, `github.com`, `raw.githubusercontent.com`, `gitlab.com`), size limits (default 100 MiB/file), SHA-512/SHA-1 verification before atomic rename, and atomic Prism-compatible Packwiz `.pw.toml` metadata (`mods/.index/<slug>.pw.toml`, `resourcepacks/.index/<slug>.pw.toml`, or `shaderpacks/<slug>.pw.toml`). `delete_mod` trashes or removes matching `.pw.toml` metadata alongside the pack file.

---

## Catalog

### Tools (19)

| Tool | Description | Mode |
|---|---|---|
| `list_instances` | Discover instances in primary & extra dirs (filterable by `group` / `search`, paginated). | Read (`readOnlyHint`, `idempotentHint`) |
| `get_instance` | Detailed config (redacted), `mmc-pack.json` components, paths, and mod/pack/world counts. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_mods` | List jars/files in `mods/`, `coremods/`, or `nilmods/` with `.disabled`, archive, and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_resourcepacks` | List `resourcepacks/` with enabled state, `pack.mcmeta`, and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_shaderpacks` | List `shaderpacks/` with enabled state (ignoring `.zip.txt` sidecars) and `.pw.toml` metadata. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_worlds` | Parse gzipped NBT `level.dat` for `saves/` (folder name, display name, game type, seed, last played). | Read (`readOnlyHint`, `idempotentHint`) |
| `get_instance_logs` | List logs/crash reports or tail `latest.log`, crash reports, rotated `.log.gz`, or `PrismLauncher-0.log` (redacted & capped). | Read (`readOnlyHint`, `idempotentHint`) |
| `list_java_installs` | List configured `JavaPath` / `PinnedJavaPaths` and `<dataDir>/java/*/release` runtimes without executing binaries. | Read (`readOnlyHint`, `idempotentHint`) |
| `list_accounts` | Strict allowlist summary (`name`, `type`, `is_default`) from `accounts.json`. | Read (`readOnlyHint`, `idempotentHint`) |
| `search_mods` | Search Modrinth v2 projects (`mc_version`, `loader`, optional `instance_id` auto-inference). | Read (`readOnlyHint`, `idempotentHint`) |
| `list_game_versions` | List Minecraft or loader (`fabric`, `quilt`, `forge`, `neoforge`) versions from `meta.prismlauncher.org/v1/`. | Read (`readOnlyHint`, `idempotentHint`) |
| `get_launch_status` | Probe OS Java processes (`natives` + `org.prismlauncher.EntryPoint`) and logs for `starting`/`running`/`exited`/`unknown`. | Read (`readOnlyHint`, `idempotentHint`) |
| `launch_instance` | Spawn `prismlauncher -d <dataDir> --launch <id>` (with optional `server`/`world`/`profile`/`offline`) and return immediately. | Write |
| `toggle_mod` | Enable, disable, or toggle `.disabled` suffix on a mod, resource pack, or shader pack. | Write (`idempotentHint`) |
| `install_mod` | Resolve compatible Modrinth mod/pack version, optionally include dependencies, verify SHA-512/SHA-1, write `.pw.toml` metadata, and install (`dry_run: true` default). | Write |
| `create_instance` | Validate MC + loader on Prism Meta and create `instance.cfg` + `mmc-pack.json` atomically (`dry_run: true` default). | Write |
| `import_modpack` | Native streaming `.mrpack` / MultiMC `.zip` import (`dry_run: true` default), or GUI `prismlauncher --import` fallback when `allow_gui_import: true`. | Write |
| `delete_mod` | Move mod/pack (+ `.pw.toml`) to `.prism-mcp-trash/` (`dry_run: true` default), or permanently delete with `permanent: true` + `confirm_name`. | Destructive (`destructiveHint`) |
| `delete_instance` | Move instance directory to `.prism-mcp-trash/` (`dry_run: true` default; refuses when Prism OS process/JVM running unless `force: true`). | Destructive (`destructiveHint`) |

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

- [`docs/FINDINGS.md`](./docs/FINDINGS.md) — Verified C++/Qt behaviors from `./PrismLauncher` (paths, CLI flags, INI quirks, `accounts.json` v3 structure, Qt `LockedFile`, Modrinth/Meta APIs, NBT worlds, `QFileSystemWatcher`).
- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — System context, module breakdown, data flows, safety model, and error contracts.
