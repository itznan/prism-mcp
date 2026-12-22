# Changelog

## 0.4.0 — 2026-12-22

### Refactored (no behavior changes)
- Split `src/adapters/FileAdapter.ts` (3,729 lines → 777-line facade) into focused one-way modules under `src/adapters/file/`:
  - `types.ts`, `trash.ts`
  - `worlds.ts`, `logs.ts`, `java.ts`
  - `export.ts`
  - `packwiz.ts`, `modConfigs.ts`, `mods.ts`
  - `instanceDiscovery.ts`, `instanceGroups.ts`, `instanceLifecycle.ts`
- Kept all `FileAdapter` public methods, exported types, path/secret guards, running-instance checks, and copy/rename/create rollback behavior unchanged.

## 0.3.0 — 2026-12-22

### Breaking / Behavior Changes
- **Stricter running-instance guard (`assertInstanceNotRunning`):** Calls that previously succeeded with a warning while the target instance's Minecraft JVM is confirmed running—or when the OS process probe fails (`unknown` status)—now refuse with `INSTANCE_RUNNING` or `RUNNING_STATUS_UNKNOWN` unless `dry_run=true` or `force=true`.
  - Applies to: `toggle_mod`, `delete_mod`, `install_loader`, `delete_world`, `rename_world`, `copy_world`, `export_world`, `install_mod`, `update_mod`, `write_game_options`, and `manage_servers`.
  - When **only Prism Launcher** is running (no target JVM), `toggle_mod`, `delete_mod`, `copy_world`, `export_world`, `install_mod`, `update_mod`, `write_game_options`, and `manage_servers` continue to warn and proceed; `install_loader`, `delete_world`, and `rename_world` also refuse with `PRISM_RUNNING` unless `force=true`.
- **Restart required after rebuilding:** MCP clients keep the old Node process loaded until restarted; restart/reload the client after `npm run build` so `dist/index.js` takes effect.

### Added (64 tools total, up from 38)
- **`install_loader`**: Install or switch mod loaders (`fabric`, `quilt`, `forge`, `neoforge`) on an existing instance using Prism Meta dependency resolution, `on_conflict` (`refuse` / `disable` / `remove`, default `refuse`), copy-before-write backup of `mmc-pack.json`, `dry_run: true` preview, shared `net.fabricmc.intermediary` preservation between Fabric and Quilt, same-loader version change support, loader-switch mod incompatibility warning, and already-installed no-op.
- **Worlds**: `copy_world`, `rename_world`, `delete_world`, `reset_world_icon`, `export_world`, `import_world` (plus lossless `updateLevelDatName` in `nbt.ts`).
- **Multiplayer servers**: `list_servers`, `manage_servers`, `ping_server` (plus `parseServersDat` / `serializeServersDat` in `nbt.ts`).
- **Game options & screenshots**: `read_game_options`, `write_game_options`, `list_screenshots`, `rename_screenshot`, `delete_screenshot`.
- **Instance & global settings**: `update_instance_settings`, `manage_components`, `set_instance_icon`, `create_shortcut`, `get_global_settings`, `update_global_settings`.
- **Lifecycle, logs & extras**: `stop_instance`, `clean_logs`, `export_instance`, `import_resource`, `list_texturepacks`.
- **Legacy `texturepacks/` support** in `toggle_mod` and `delete_mod` (with `force` parameter).

### Fixed & Refactored
- `update-mods-check` prompt now shares `checkModUpdatesForInstance` with `check_mod_updates`, never queries or recommends updating mods with `x-prismlauncher-lock-update`, and lists locked mods in a dedicated skipped section.
- `CliAdapter.probeInstanceGuard()` reuses a single OS process probe per guarded tool call.
- `sanitizeCmdlineEvidence` no longer truncates quoted or unquoted `-Djava.library.path=` arguments containing spaces (while preserving token redaction).
- Split `src/tools/platform.ts` into `src/services/platform.ts`, `src/tools/platformSearch.ts`, `src/tools/platformInstall.ts`, and `src/tools/platformModpacks.ts`.
