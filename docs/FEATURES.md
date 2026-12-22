# Prism Launcher Feature Audit (`docs/FEATURES.md`)

Comparison of Prism Launcher features (in `PrismLauncher/launcher/`) against `prism-mcp`. Account login, skin management, and anything handling tokens or API keys are excluded per project rules.

## Feature Matrix

| Feature | Source File | MCP Status | Feasible Without GUI | Risk |
| --- | --- | --- | --- | --- |
| [CLI] Custom data root (`-d` / `--dir`) | `launcher/Application.cpp` | done | yes | low |
| [CLI] Launch instance (`-l` / `--launch`) | `launcher/Application.cpp` | done | yes | low |
| [CLI] Join server on launch (`-s` / `--server`) | `launcher/Application.cpp` | done | yes | low |
| [CLI] Load world on launch (`-w` / `--world`) | `launcher/Application.cpp` | done | yes | low |
| [CLI] Select account profile name on launch (`-a` / `--profile`) | `launcher/Application.cpp` | done | yes | low |
| [CLI] Launch offline with username (`-o` / `--offline`) | `launcher/Application.cpp` | done | yes | low |
| [CLI] Import local file or URI (`-I` / `--import`, positional `[URL...]`) | `launcher/Application.cpp` | partial | no | medium |
| [CLI] Open instance window (`--show <instance>`) | `launcher/Application.cpp` | missing | no | low |
| [CLI] Show main launcher window (`--show-window`) | `launcher/Application.cpp` | missing | no | low |
| [CLI] Write liveness marker file (`--alive`) | `launcher/Application.cpp` | missing | yes | low |
| [CLI] Print CLI help and version (`--help`, `--version`) | `launcher/Application.cpp` | missing | yes | low |
| [CLI] Windows FileLink link helper (`PrismLauncherFileLink -s / -H`) | `launcher/filelink/FileLink.cpp` | missing | no | medium |
| [Instance] Discover & inspect instances (`InstanceDir`, `AdditionalInstanceDirs`) | `launcher/InstanceList.cpp`, `launcher/minecraft/MinecraftInstance.cpp` | done | yes | low |
| [Instance] Create new instance (Vanilla, Fabric, Quilt, Forge, NeoForge) | `launcher/minecraft/VanillaInstanceCreationTask.cpp`, `launcher/ui/dialogs/NewInstanceDialog.cpp` | done | yes | low |
| [Instance] Launch instance & inspect running/JVM status | `launcher/LaunchController.cpp`, `launcher/minecraft/launch/LauncherPartLaunch.cpp` | done | yes | low |
| [Instance] Kill running instance JVM process | `launcher/ui/MainWindow.cpp`, `launcher/Application.cpp` | done | yes | high |
| [Instance] Delete / trash instance | `launcher/InstanceList.cpp`, `launcher/ui/MainWindow.cpp` | done | yes | high |
| [Instance] Undo last instance deletion (restore from trash) | `launcher/InstanceList.cpp` | done | yes | medium |
| [Instance] Copy / clone instance (with selective folder/saves/playtime options) | `launcher/InstanceCopyTask.cpp`, `launcher/ui/dialogs/CopyInstanceDialog.cpp` | done | yes | medium |
| [Instance] Rename instance | `launcher/BaseInstance.cpp`, `launcher/ui/MainWindow.cpp` | done | yes | medium |
| [Instance] Change or install instance icon (`iconKey`, `icons/`) | `launcher/ui/MainWindow.cpp`, `launcher/icons/IconList.cpp` | partial | yes | low |
| [Instance] Manage instance groups (`instgroups.json`: assign, create, rename, delete) | `launcher/InstanceList.cpp` | done | yes | low |
| [Instance] Create desktop / folder launch shortcut | `launcher/minecraft/ShortcutUtils.cpp`, `launcher/ui/dialogs/CreateShortcutDialog.cpp` | done | yes | medium |
| [Instance] Read & edit instance notes (`instance.cfg` `notes` / `notes.txt`) | `launcher/ui/pages/instance/NotesPage.cpp`, `launcher/BaseInstance.cpp` | done | yes | low |
| [Instance] List & tail logs / crash reports (`latest.log`, `.log.gz`, `crash-reports`, `hs_err_pid`, launcher log) | `launcher/ui/pages/instance/LogPage.cpp`, `launcher/ui/pages/instance/OtherLogsPage.cpp` | done | yes | low |
| [Instance] Delete / clean old logs & crash reports | `launcher/ui/pages/instance/OtherLogsPage.cpp` | done | yes | medium |
| [Instance] Upload log to pastebin service (mclo.gs, 0x0.st, paste.gg, hastebin) | `launcher/ui/pages/instance/LogPage.cpp`, `launcher/net/PasteUpload.cpp` | missing | yes | high |
| [Instance] Manage `mmc-pack.json` components (change MC/loader version, add/remove/reorder, customize/revert, jar mods, Java agents) | `launcher/ui/pages/instance/VersionPage.cpp`, `launcher/minecraft/PackProfile.cpp` | partial | yes | medium |
| [Instance] Download all missing libraries / assets (`Download All`) | `launcher/ui/pages/instance/VersionPage.cpp`, `launcher/minecraft/ComponentUpdateTask.cpp` | missing | yes | medium |
| [Instance] List, enable/disable, install & trash mods (`mods/`, `coremods/`, `nilmods/`) | `launcher/ui/pages/instance/ModFolderPage.cpp`, `launcher/ui/pages/instance/ExternalResourcesPage.cpp` | done | yes | low |
| [Instance] Check for updates & change version for mods / packs (Modrinth) | `launcher/ui/pages/instance/ModFolderPage.cpp`, `launcher/modplatform/modrinth/ModrinthCheckUpdate.cpp` | done | yes | medium |
| [Instance] Lock/unlock mod updates (`x-prismlauncher-lock-update`) & reset `.pw.toml` metadata | `launcher/ui/pages/instance/ExternalResourcesPage.cpp`, `launcher/ui/pages/instance/ModFolderPage.cpp` | done | yes | low |
| [Instance] List, enable/disable, install & trash resource packs & shader packs | `launcher/ui/pages/instance/ResourcePackPage.h`, `launcher/ui/pages/instance/ShaderPackPage.h` | done | yes | low |
| [Instance] List, enable/disable, install & delete legacy texture packs (`texturepacks/`) | `launcher/ui/pages/instance/TexturePackPage.h` | done | yes | low |
| [Instance] List, enable/disable, install & delete global or per-world datapacks (`datapacks/`) | `launcher/ui/pages/instance/DataPackPage.cpp`, `launcher/ui/pages/instance/WorldListPage.cpp` | done | yes | low |
| [Instance] List worlds (`saves/*/level.dat`, seed, game mode, icon status) | `launcher/ui/pages/instance/WorldListPage.cpp`, `launcher/minecraft/World.cpp` | done | yes | low |
| [Instance] Manage worlds (copy/duplicate, rename, delete, reset icon) | `launcher/ui/pages/instance/WorldListPage.cpp`, `launcher/minecraft/WorldTasks.cpp` | done | yes | high |
| [Instance] Manage server list (`servers.dat`: list, add, remove, reorder, ping) | `launcher/ui/pages/instance/ServersPage.cpp`, `launcher/ui/pages/instance/ServerPingTask.cpp` | done | yes | medium |
| [Instance] Manage screenshots (list, rename, delete; Imgur upload omitted) | `launcher/ui/pages/instance/ScreenshotsPage.cpp` | done | yes | low |
| [Instance] Read/edit game options (`minecraft/options.txt`) | `launcher/ui/pages/instance/GameOptionsPage.h` | done | yes | low |
| [Instance] Install/switch mod loader on existing instance (`install_loader`) | `launcher/ui/dialogs/InstallLoaderDialog.cpp` | done | yes | medium |
| [Instance] Read/edit mod config files (`minecraft/config/`) | `launcher/ui/MainWindow.cpp` | done | yes | medium |
| [Instance] Update managed modpack instance to newer Modrinth version | `launcher/ui/pages/instance/ManagedPackPage.cpp` | missing | yes | high |
| [Instance] Open instance / game / mods / configs / screenshots folder in OS file browser | `launcher/ui/MainWindow.cpp` | missing | no | low |
| [Settings] Global Launcher general settings (`prismlauncher.cfg`: folders, sorting, console, update checks) | `launcher/ui/pages/global/LauncherPage.cpp` | done | yes | medium |
| [Settings] Global Language settings (`Language`, `UseSystemLocale`) | `launcher/ui/pages/global/LanguagePage.cpp` | missing | yes | low |
| [Settings] Global Appearance settings (`IconTheme`, `ApplicationTheme`, `BackgroundCat`, toolbar/menubar) | `launcher/ui/pages/global/AppearancePage.h` | missing | yes | low |
| [Settings] Global & per-instance Minecraft settings (window size, maximized, close/quit on exit, playtime, legacy online fixes) | `launcher/ui/pages/global/MinecraftPage.h`, `launcher/ui/pages/instance/InstanceSettingsPage.h`, `launcher/ui/widgets/MinecraftSettingsWidget.cpp` | partial | yes | low |
| [Settings] Per-instance custom commands & environment variables (`PreLaunchCommand`, `WrapperCommand`, `PostExitCommand`, `Env`) | `launcher/ui/widgets/MinecraftSettingsWidget.cpp` | partial | yes | high |
| [Settings] Per-instance native library workarounds & performance flags (OpenAL/GLFW/SDL, Gamemode, MangoHud, Discrete GPU, Zink) | `launcher/ui/widgets/MinecraftSettingsWidget.cpp` | partial | yes | low |
| [Settings] Global & per-instance Java settings (`JavaPath`, `PinnedJavaPaths`, `JvmArgs`, `MinMemAlloc`, `MaxMemAlloc`, compatibility flags) | `launcher/ui/pages/global/JavaPage.cpp`, `launcher/ui/widgets/JavaSettingsWidget.cpp` | partial | yes | medium |
| [Settings] Download & remove managed Java runtimes (`<dataDir>/java`) | `launcher/ui/pages/global/JavaPage.cpp`, `launcher/minecraft/launch/AutoInstallJava.cpp`, `launcher/java/JavaInstallList.cpp` | missing | yes | medium |
| [Settings] Global Services / URL overrides (`MetaURLOverride`, `ResourceURLOverride`, `LegacyFMLLibsURLOverride`, `PastebinType`, `UserAgentOverride`) | `launcher/ui/pages/global/APIPage.cpp` | missing | yes | medium |
| [Settings] Global External Tools (`JsonEditor`, `JProfilerPath`, `JVisualVMPath`, `WorldTools`) | `launcher/ui/pages/global/ExternalToolsPage.cpp` | missing | yes | high |
| [Settings] Global Proxy host/type/port settings (`ProxyType`, `ProxyAddr`, `ProxyPort`, `ProxyUser`; password excluded) | `launcher/ui/pages/global/ProxyPage.cpp` | partial | yes | medium |
| [Platform] Modrinth API search, version lookup, dependency install & `.mrpack` download | `launcher/modplatform/modrinth/ModrinthAPI.cpp`, `launcher/modplatform/modrinth/ModrinthInstanceCreationTask.cpp` | done | yes | low |
| [Platform] Prism Meta v1 index (`net.minecraft`, Fabric, Quilt, Forge, NeoForge) | `launcher/meta/Index.cpp`, `launcher/meta/VersionList.cpp` | done | yes | low |
| [Platform] Packwiz `.pw.toml` metadata read/write | `launcher/modplatform/packwiz/Packwiz.cpp` | done | yes | low |
| [Platform] CurseForge / Flame search, mod download & update check | `launcher/modplatform/flame/FlameAPI.cpp`, `launcher/modplatform/flame/FlameCheckUpdate.cpp` | partial | no | medium |
| [Platform] ATLauncher modpack search & install | `launcher/modplatform/atlauncher/ATLPackInstallTask.cpp` | missing | yes | medium |
| [Platform] FTB App API & local FTB App instance import | `launcher/modplatform/ftb/FTBPackInstallTask.cpp`, `launcher/modplatform/import_ftb/PackInstallTask.cpp` | missing | yes | medium |
| [Platform] Legacy FTB pack browse & install | `launcher/modplatform/legacy_ftb/PackInstallTask.cpp` | missing | yes | medium |
| [Platform] Technic (Solder & single-zip) modpack install | `launcher/modplatform/technic/SolderPackInstallTask.cpp`, `launcher/modplatform/technic/SingleZipPackInstallTask.cpp` | missing | yes | medium |
| [Import/Export] Import Modrinth modpack (`.mrpack` local, HTTPS URL, or Modrinth ID) | `launcher/InstanceImportTask.cpp`, `launcher/modplatform/modrinth/ModrinthInstanceCreationTask.cpp` | done | yes | medium |
| [Import/Export] Import MultiMC / Prism instance archive (`.zip`) | `launcher/InstanceImportTask.cpp` | done | yes | medium |
| [Import/Export] Import CurseForge modpack (`manifest.json` `.zip` / `curseforge://`) | `launcher/InstanceImportTask.cpp`, `launcher/modplatform/flame/FlameInstanceCreationTask.cpp` | partial | no | medium |
| [Import/Export] Import Technic single-zip modpack (`bin/modpack.jar` / `bin/version.json`) | `launcher/InstanceImportTask.cpp`, `launcher/modplatform/technic/TechnicPackProcessor.cpp` | missing | yes | medium |
| [Import/Export] Export instance as Prism / MultiMC archive (`.zip`) | `launcher/ui/dialogs/ExportInstanceDialog.cpp`, `launcher/archive/ExportToZipTask.cpp` | done | yes | low |
| [Import/Export] Export instance as Modrinth modpack (`.mrpack`) | `launcher/ui/dialogs/ExportPackDialog.cpp`, `launcher/modplatform/modrinth/ModrinthPackExportTask.cpp` | done | yes | low |
| [Import/Export] Export instance as CurseForge modpack (`.zip`) | `launcher/ui/dialogs/ExportPackDialog.cpp`, `launcher/modplatform/flame/FlamePackExportTask.cpp` | missing | no | medium |
| [Import/Export] Export mod list (HTML, Markdown, Plaintext, JSON, CSV, custom template) | `launcher/ui/dialogs/ExportToModListDialog.cpp`, `launcher/modplatform/helpers/ExportToModList.cpp` | done | yes | low |
| [Import/Export] Import / export world archive (`.zip`) | `launcher/minecraft/World.cpp`, `launcher/minecraft/WorldTasks.cpp` | done | yes | medium |
| [Import/Export] Import local mod / resource archive into instance | `launcher/ui/dialogs/ImportResourceDialog.cpp` | done | yes | low |
