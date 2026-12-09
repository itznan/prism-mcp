# Prism Launcher Source Investigation (`FINDINGS.md`)

Source repository investigated: `./PrismLauncher` (commit `f5b80913c`, `Launcher_VERSION_NAME` `12.0.0` in [CMakeLists.txt](../../PrismLauncher/CMakeLists.txt#L187-L191)).

---

## 1. Data Directory Locations per OS & Mode

Build-time constants in [program_info/CMakeLists.txt](../../PrismLauncher/program_info/CMakeLists.txt#L11-L28) and [buildconfig/BuildConfig.cpp.in](../../PrismLauncher/buildconfig/BuildConfig.cpp.in#L44-L53):
- `LAUNCHER_NAME`: `"PrismLauncher"`
- `LAUNCHER_APP_BINARY_NAME`: `"prismlauncher"` ([CMakeLists.txt](../../PrismLauncher/CMakeLists.txt#L385))
- `LAUNCHER_CONFIGFILE`: `"prismlauncher.cfg"`
- `LAUNCHER_APPID`: `"org.prismlauncher.PrismLauncher"`
- `LAUNCHER_ENVNAME`: `"PRISMLAUNCHER"`

`Application::Application` sets both `organizationName` and `applicationName` to `"PrismLauncher"` ([launcher/Application.cpp](../../PrismLauncher/launcher/Application.cpp#L302-L304)).

### Resolution Precedence ([launcher/Application.cpp](../../PrismLauncher/launcher/Application.cpp#L367-L420))

First, `m_rootPath` is computed from `binPath = QApplication::applicationDirPath()`:
- **Linux / FreeBSD / OpenBSD**: `binPath/..` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L371-L373))
- **Windows**: `binPath` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L374-L375))
- **macOS**: `binPath/../..` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L376-L378))

Then `dataPath` is chosen in this exact order:

1. **CLI `-d` / `--dir <directory>`**: `QDir(dirParam).absolutePath()` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L388-L393)).
2. **Environment variable `PRISMLAUNCHER_DATA_DIR`**: `<LAUNCHER_NAME.toUpper()>_DATA_DIR` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L394-L397)).
3. **Snap** (Linux): if `getenv("SNAP")` is truthy (`DesktopServices::isSnap()` in [DesktopServices.cpp](../../PrismLauncher/launcher/DesktopServices.cpp#L79-L86)), uses `$SNAP_USER_COMMON` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L400-L401)).
4. **Portable mode** (`#ifndef Q_OS_MACOS`, [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L409-L419)):
   - If `<m_rootPath>/UserData` directory exists: `dataPath = <m_rootPath>/UserData` (`m_portable = true`).
   - Else if `<m_rootPath>/portable.txt` exists ([program_info/portable.txt](../../PrismLauncher/program_info/portable.txt#L1-L4)): `dataPath = <m_rootPath>` (`m_portable = true`).
   - Note: the Unix portable runner script [launcher/Launcher.in](../../PrismLauncher/launcher/Launcher.in#L35-L37) also passes `-d "${LAUNCHER_DIR}"` when `portable.txt` is present in `LAUNCHER_DIR`.
   - Portable mode is disabled on macOS (`#ifndef Q_OS_MACOS`).
5. **Persistent OS default** ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L403)):
   ```cpp
   FS::PathCombine(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation), "..")
   ```
   With `organizationName == "PrismLauncher"` and `applicationName == "PrismLauncher"`, Qt's `AppDataLocation` appends `<Org>/<App>`, so `..` strips one segment, yielding:
   - **Windows**: `%APPDATA%\PrismLauncher` (e.g. `C:\Users\<user>\AppData\Roaming\PrismLauncher`).
   - **macOS**: `~/Library/Application Support/PrismLauncher` (macOS also stores security-scoped bookmarks in settings at [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L706-L715)).
   - **Linux**: `$XDG_DATA_HOME/PrismLauncher` (defaults to `~/.local/share/PrismLauncher`). *(Verified structurally by [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L588), which uses `../../PolyMC` relative to `AppDataLocation` to locate sibling app folders.)*
   - **Flatpak** (Linux, **inferred**): `DesktopServices::isFlatpak()` checks `/.flatpak-info` ([DesktopServices.cpp](../../PrismLauncher/launcher/DesktopServices.cpp#L70-L77)), and `Application.cpp` has no separate Flatpak `dataPath` branch—it uses the standard `QStandardPaths::AppDataLocation` branch. Inside a Flatpak sandbox for `org.prismlauncher.PrismLauncher` ([program_info/CMakeLists.txt](../../PrismLauncher/program_info/CMakeLists.txt#L13)), `XDG_DATA_HOME` is `~/.var/app/org.prismlauncher.PrismLauncher/data`, so the host-side data directory is **inferred** to be `~/.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher` (not hardcoded in C++ source).

After resolving `dataPath`, Prism calls `QDir::setCurrent(dataPath)` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L434)), so relative paths in `prismlauncher.cfg` resolve relative to `dataPath`.

---

## 2. CLI Arguments & Process/IPC Behavior

Parsed via `QCommandLineParser` in [launcher/Application.cpp](../../PrismLauncher/launcher/Application.cpp#L314-L364) (partially documented in [program_info/prismlauncher.6.scd.in](../../PrismLauncher/program_info/prismlauncher.6.scd.in#L21-L43)):

| Flag(s) | Value | Behavior & Constraints | Source |
|---|---|---|---|
| `-d`, `--dir` | `directory` | Custom data directory (`.` for cwd) | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L318) |
| `-l`, `--launch` | `instance` | Launch instance by directory ID or `uuid` | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L319), [InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L648-L659) |
| `-s`, `--server` | `address` | Join server (`host`, `host:port`, `[ipv6]:port`); requires `--launch` | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L320), [MinecraftTarget.cpp](../../PrismLauncher/launcher/minecraft/launch/MinecraftTarget.cpp#L21-L65) |
| `-w`, `--world` | `world` | Join singleplayer world; requires `--launch`; ignored if `--server` also set; needs trait `feature:is_quick_play_singleplayer` | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L321), [MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L776-L778) |
| `-a`, `--profile` | `profile` | Account matched by exact `profileName()`; requires `--launch` | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L322), [AccountList.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountList.cpp#L82-L91) |
| `-o`, `--offline` | `offline` | Launch in offline mode with given player name; requires `--launch` | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L323) |
| `--alive` | — | Writes `live.check` in `dataPath` containing `appID` | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L324) |
| `--show-window` | — | Show main launcher window even when `--launch` is set | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L325) |
| `-I`, `--import` | `url` | Import local file or URL (`.mrpack`, `.zip`, `modrinth://modpack/<id>`, `curseforge://install?...`, `prismlauncher://import?url=...`, `http(s)://...`) | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L326) |
| `[URL...]` | positional | Same as `-I` / `--import` | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L329) |
| `--show` | `show` | Open instance configuration window for instance ID/UUID | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L327) |
| `-h`/`--help`, `-v`/`--version` | — | Print help or version (`printableVersionString()` + `GIT_COMMIT`) and exit | [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L306) |

Passing `--server`, `--world`, `--profile`, or `--offline` without `--launch` fails immediately with exit code `1` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L359-L364)).

### Critical Operational Findings (Important for `CliAdapter`)

1. **Single-Instance IPC (`LocalPeer`)**:
   - Prism computes `appID = "pl" + sha1(dataPath + "-" + printableVersionString).hex().left(12)` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L452), [LocalPeer.cpp](../../PrismLauncher/libraries/LocalPeer/src/LocalPeer.cpp#L97-L103)).
   - It opens a 0-byte `<QDir::tempPath()>/<appID>-lockfile` using `QtLP_Private::LockedFile` (NOT `QLockFile`), taking a Win32 named mutex (`LockedFile_win.cpp:45-74`) or Unix `fcntl(F_WRLCK)` lock (`LockedFile_unix.cpp:64-79`), and listens on `QLocalServer` `<appID>` ([LocalPeer.cpp](../../PrismLauncher/libraries/LocalPeer/src/LocalPeer.cpp#L118-L151)). Crucially, Prism never deletes `pl*-lockfile` on clean exit, so its mere presence is not proof Prism is running.
   - If another Prism instance using the same `dataPath` and version is already running, the newly spawned CLI process sends a JSON `ApplicationMessage` (`{"command": "launch"|"import"|"activate", "args": {...}}`, [ApplicationMessage.cpp](../../PrismLauncher/launcher/ApplicationMessage.cpp#L42-L67)) and **exits immediately with exit code `0`** ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L457-L500)).
   - Therefore, the OS PID returned by `child_process.spawn("prismlauncher", ["--launch", id])` is the Prism CLI PID (which exits immediately if Prism GUI is already running, or stays alive managing Minecraft if Prism was not running), **not** Minecraft's JVM PID.
   - Note also: `--show`, `--alive`, and `--show-window` are **not** forwarded over `LocalPeer` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L461-L492)).
2. **Interactive GUI blocking on `--import` and first-run `SetupWizard`**:
   - `--import` invokes `MainWindow::processURLs` -> `MainWindow::addInstance` -> `NewInstanceDialog::exec()` ([MainWindow.cpp](../../PrismLauncher/launcher/ui/MainWindow.cpp#L903-L934), [MainWindow.cpp](../../PrismLauncher/launcher/ui/MainWindow.cpp#L941-L1160)), which opens a **modal GUI dialog** requiring user confirmation; Prism has no headless non-interactive import CLI mode.
   - If Java, theme, language, or a valid Minecraft account is missing/unconfigured, `Application::createSetupWizard()` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L1236-L1319)) blocks startup on a GUI `SetupWizard`.
   - `LaunchController::decideAccount()` ([LaunchController.cpp](../../PrismLauncher/launcher/LaunchController.cpp#L80-L129)) also opens GUI dialogs if no account exists or no default account is set (unless `-a` or `-o` is passed, or `UseAccountForInstance` + `InstanceAccountId` is configured).
3. **Launcher & Instance Logs**:
   - Prism launcher logs are written to `<dataPath>/logs/prismlauncher-0.log` (rotated `0`..`4` on startup at [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L505-L520)) via `appDebugOutput` (`qDebug`/`qInfo`/`qWarning`/`qCritical`).
   - **Important**: [LauncherPartLaunch.cpp](../../PrismLauncher/launcher/minecraft/launch/LauncherPartLaunch.cpp#L199) emits `"Minecraft process ID: <pid>"` to `LaunchTask::getLogModel()` ([LaunchTask.cpp](../../PrismLauncher/launcher/launch/LaunchTask.cpp#L204-L290)), which is an **in-memory** UI model ([LogPage.cpp](../../PrismLauncher/launcher/ui/pages/instance/LogPage.cpp#L210)) and is **not** written to `prismlauncher-0.log`. However, [LauncherPartLaunch.cpp](../../PrismLauncher/launcher/minecraft/launch/LauncherPartLaunch.cpp#L117-L131) spawns `java`/`javaw.exe` with `-Djava.library.path=<instanceRoot>/natives` and `org.prismlauncher.EntryPoint` (and logs `qDebug() << args.join(' ')` to `prismlauncher-0.log`), while Minecraft itself writes game logs to `<gameRoot>/logs/latest.log` and crash reports to `<gameRoot>/crash-reports/` ([MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L1086-L1089)).

---

## 3. Instance On-Disk Format

### Discovery, Runtime Watching & Groups ([launcher/InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L70-L1178))
- Global `InstanceDir` defaults to `"instances"` (relative to `dataPath`), plus optional JSON array `AdditionalInstanceDirs` (default `"[]"`) ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L694-L695), [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L984-L1002)).
- `InstanceList::discoverInstances()` scans immediate subdirectories of each configured root (following symlinks unless they point back into a configured root) for `instance.cfg` ([InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L520-L547)).
- **Runtime folder pickup (`QFileSystemWatcher`)**: `InstanceList` watches each configured instance root (`m_watcher->addPath(canonical)` at [InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L73-L85)), triggering `instanceDirContentsChanged` → `instancesChanged` → `loadList()` ([InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L905-L909)). **Crucial**: `loadList()` picks up **new** instance folders at runtime, *provided* `instance.cfg` already exists when `directoryChanged` fires—Prism itself avoids races by staging in `<InstanceDir>/.tmp/<id>/` (which has no `instance.cfg` at `.tmp/`) and atomically renaming into `<InstanceDir>/<id>` ([InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L1087-L1178)). Existing instances are *not* reloaded from disk by `loadList()` ([InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L566-L568)), and Prism writes `instgroups.json` from memory ([InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L750-L800)).
- **Instance ID**: directory basename (`QFileInfo(instanceRoot()).fileName()` in [BaseInstance.cpp](../../PrismLauncher/launcher/BaseInstance.cpp#L270-L273)). `InstanceList::getInstanceById()` matches either directory `id()` or `uuid` ([InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L648-L659)).
- `InstanceType` in `instance.cfg` must be empty or `"OneSix"` ([InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L712-L716)).
- **Groups**: `<dataPath>/instgroups.json` (with legacy migration from `<InstanceDir>/instgroups.json`) ([InstanceList.cpp](../../PrismLauncher/launcher/InstanceList.cpp#L758-L823)):
  ```json
  {
    "formatVersion": "1",
    "groups": {
      "Group Name": {
        "hidden": false,
        "icon": "",
        "instances": ["InstanceId1", "InstanceId2"]
      }
    },
    "ungrouped": { "hidden": true }
  }
  ```

### `instance.cfg` Format & Keys
Saved via `INIFile` ([launcher/settings/INIFile.cpp](../../PrismLauncher/launcher/settings/INIFile.cpp#L54-L254)) using Qt's `QSettings::IniFormat` (`ConfigVersion=1.3` added automatically if absent).
- **INI Syntax details** ([INIFile.cpp](../../PrismLauncher/launcher/settings/INIFile.cpp#L85-L227), [tests/INIFile_test.cpp](../../PrismLauncher/tests/INIFile_test.cpp#L57-L219)):
  - `QSettings::IniFormat` places top-level keys under `[General]` when saved by Qt (and accepts ungrouped root keys or `[General]` on load).
  - Values containing `;`, `=`, `,`, or leading/trailing whitespace are double-quoted; `\n`, `\t`, `\\`, `\"` are backslash-escaped; unescaped `#` or `;` starts comments in older formats.
  - Keys storing structured data (`linkedInstances`, `Env`, `shortcuts`, `ModDownloadLoaders`) are stored as JSON-encoded strings (e.g., `Env="{}"`, `linkedInstances="[]"`).

Key `BaseInstance` settings ([launcher/BaseInstance.cpp](../../PrismLauncher/launcher/BaseInstance.cpp#L76-L137)):
- Identity & UI: `ConfigVersion` (`"1.3"`), `InstanceType` (`"OneSix"`), `name`, `iconKey`, `notes`, `uuid` (32-char hex UUID without braces, auto-generated if empty at [BaseInstance.cpp](../../PrismLauncher/launcher/BaseInstance.cpp#L91-L96), [BaseInstance.cpp](../../PrismLauncher/launcher/BaseInstance.cpp#L277)), `linkedInstances` (`"[]"`), `shortcuts`.
- Playtime: `lastLaunchTime` (epoch ms), `totalTimePlayed` (seconds), `lastTimePlayed` (seconds), `OverrideGameTime`, `ShowGameTime`, `RecordGameTime`, `CountGameTime`.
- Commands & Console: `OverrideCommands` (synonym `OverrideLaunchCmd`), `PreLoadCommand`, `PreLaunchCommand`, `WrapperCommand`, `PostExitCommand`, `OverrideConsole`, `ShowConsole`, `AutoCloseConsole`, `ShowConsoleOnError`, `LogPrePostOutput`, `Profiler`.
- Managed Modpacks: `ManagedPack` (bool), `ManagedPackType` (e.g. `"modrinth"`, `"flame"`), `ManagedPackID`, `ManagedPackName`, `ManagedPackVersionID`, `ManagedPackVersionName`, `ManagedPackURL`.

Key `MinecraftInstance` settings ([launcher/minecraft/MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L192-L280)):
- Java: `OverrideJavaLocation`, `JavaPath`, `OverrideJavaArgs`, `JvmArgs`, `IgnoreJavaCompatibility`, `AutomaticJava`, `UseLatestMinecraftVersion`, `UseLatestMinecraftVersionType` (`"release"`).
- Memory & Window: `OverrideMemory`, `MinMemAlloc`, `MaxMemAlloc`, `LowMemWarning`, `OverrideWindow`, `LaunchMaximized`, `MinecraftWinWidth`, `MinecraftWinHeight`.
- Quick Join & Account: `JoinServerOnLaunch`, `JoinServerOnLaunchAddress`, `JoinWorldOnLaunch`, `UseAccountForInstance`, `InstanceAccountId`.
- Datapacks & Env: `GlobalDataPacksEnabled`, `GlobalDataPacksPath`, `OverrideEnv`, `Env`, `OverrideModDownloadLoaders`, `ModDownloadLoaders`, `OverridePerformance` (`EnableFeralGamemode`, `EnableMangoHud`, `UseDiscreteGpu`, `UseZink`), `OverrideNativeWorkarounds` (`UseNativeOpenAL`/`GLFW`/`SDL`, custom paths), `OverrideMiscellaneous` (`CloseAfterLaunch`, `QuitAfterGameStop`), `OverrideLegacySettings` (`OnlineFixes`).

### `mmc-pack.json` Structure ([launcher/minecraft/PackProfile.cpp](../../PrismLauncher/launcher/minecraft/PackProfile.cpp#L104-L230))
Located at `<instanceRoot>/mmc-pack.json` ([PackProfile.cpp](../../PrismLauncher/launcher/minecraft/PackProfile.cpp#L272-L275)):
```json
{
  "formatVersion": 1,
  "components": [
    {
      "uid": "net.minecraft",
      "version": "1.21.4",
      "important": true,
      "dependencyOnly": false,
      "disabled": false,
      "cachedName": "Minecraft",
      "cachedVersion": "1.21.4",
      "cachedRequires": [{ "uid": "org.lwjgl3", "suggests": "3.3.3" }],
      "cachedConflicts": [],
      "cachedVolatile": true
    }
  ]
}
```
- **Quirk observed in source**: `componentToJsonV1` writes `"cachedVolatile": true` ([PackProfile.cpp](../../PrismLauncher/launcher/minecraft/PackProfile.cpp#L133-L135)), whereas `componentFromJsonV1` reads `obj.value("volatile")` ([PackProfile.cpp](../../PrismLauncher/launcher/minecraft/PackProfile.cpp#L154)).
- Known component `uid`s ([ModLoaderType.cpp](../../PrismLauncher/launcher/minecraft/ModLoaderType.cpp#L17-L62), [MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L402), [MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L625)):
  - `net.minecraft` (Minecraft)
  - `net.fabricmc.fabric-loader` (Fabric), `net.fabricmc.intermediary` (Fabric Intermediary)
  - `org.quiltmc.quilt-loader` (Quilt)
  - `net.minecraftforge` (Forge)
  - `net.neoforged` (NeoForge)
  - `com.mumfrey.liteloader` (LiteLoader)
  - `org.lwjgl` / `org.lwjgl3` (LWJGL)
- Custom/customized component patches live in `<instanceRoot>/patches/<uid>.json` ([PackProfile.cpp](../../PrismLauncher/launcher/minecraft/PackProfile.cpp#L277-L285)).

### Instance Directory Layout ([launcher/minecraft/MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L372-L472))
- Under `<instanceRoot>`:
  - `instance.cfg`, `mmc-pack.json`
  - `patches/`, `jarmods/`, `natives/`, `libraries/`, `mrpack/` (Modrinth pack state)
  - Game root (`gameRoot()`, [MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L372-L381)): `<instanceRoot>/minecraft` **unless** `<instanceRoot>/.minecraft` exists and `<instanceRoot>/minecraft` does not, in which case `.minecraft` is used.
- Under `<gameRoot>`:
  - `mods/` (+ `mods/.index/*.pw.toml`), `coremods/`, `nilmods/`
  - `resourcepacks/` (+ `resourcepacks/.index/*.pw.toml`), `texturepacks/`
  - `shaderpacks/` (+ `.pw.toml` directly in `shaderpacks/`, see §6)
  - `saves/` (worlds; world-specific datapacks live in `saves/<world>/datapacks/`, while global datapacks live in `<gameRoot>/datapacks/` or `GlobalDataPacksPath` when `GlobalDataPacksEnabled=true` at [MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L429-L437))
  - `config/`
  - `logs/` (`latest.log`, `*.log`, `*.log.gz`, `*.txt`), `crash-reports/` (`*.txt`, `*.log`, `*.log.gz`), and `<gameRoot>/*.log` / `*.log.gz` ([MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L1086-L1089), [OtherLogsPage.cpp](../../PrismLauncher/launcher/ui/pages/instance/OtherLogsPage.cpp#L510-L531)).

---

## 4. Global Settings (`prismlauncher.cfg`)

Loaded from `<dataPath>/prismlauncher.cfg` via `INISettingsObject({ BuildConfig.LAUNCHER_CONFIGFILE, "polymc.cfg", "multimc.cfg" })` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L645), [INISettingsObject.cpp](../../PrismLauncher/launcher/settings/INISettingsObject.cpp#L22-L39)). If `prismlauncher.cfg` doesn't exist, it copies `polymc.cfg` or `multimc.cfg` if present.

Key registered settings ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L647-L918)):

- **Paths**: `InstanceDir` (`"instances"`), `AdditionalInstanceDirs` (`"[]"`), `CentralModsDir` / `ModsDir` (`"mods"`), `IconsDir` (`"icons"`), `JavaDir` (`"java"`), `SkinsDir` (`"skins"`), `TemplateDir` (`"instance-template"`), `DownloadsDir`.
- **Java**: `JavaPath`, `JavaVersion`, `JavaArchitecture`, `JavaRealArchitecture`, `JavaVendor`, `JavaSignature`, `PinnedJavaPaths` (`"{}"`), `JvmArgs`, `IgnoreJavaCompatibility` (`false`), `IgnoreJavaWizard` (`false`), `AutomaticJavaSwitch`, `AutomaticJavaDownload`, `AutomaticJavaUpdate`, `AutomaticJavaHashes` (`"{}"`).
  - Note: Prism probes candidate Java paths on disk via `JavaUtils::FindJavaPaths()` ([JavaUtils.cpp](../../PrismLauncher/launcher/java/JavaUtils.cpp#L251-L594)) and `<JavaDir>` (`getPrismJavaBundle()`), plus `PRISMLAUNCHER_JAVA_PATHS` env var ([JavaUtils.cpp](../../PrismLauncher/launcher/java/JavaUtils.cpp#L165)), rather than storing a persistent list of all detected Javas in `prismlauncher.cfg` (only the selected `JavaPath` + `PinnedJavaPaths` + `AutomaticJavaHashes` are saved in `prismlauncher.cfg`).
- **Memory**: `MinMemAlloc` / `MinMemoryAlloc` (`512` MiB), `MaxMemAlloc` / `MaxMemoryAlloc` (`SysInfo::defaultMaxJvmMem()`), `LowMemWarning` (`true`).
- **Window & Console**: `LaunchMaximized`, `MinecraftWinWidth` (`854`), `MinecraftWinHeight` (`480`), `ShowConsole`, `AutoCloseConsole`, `ShowConsoleOnError`, `ConsoleMaxLines` (`100000`), `ConsoleOverflowStop` (`true`), `CloseAfterLaunch`, `QuitAfterGameStop`.
- **Network / API / Overrides**: `MetaURLOverride`, `ResourceURLOverride`, `LegacyFMLLibsURLOverride`, `UserAgentOverride`, `MSAClientIDOverride`, `ProxyType`, `ProxyAddr`, `ProxyPort`, `ProxyUser`, `ModMetadataDisabled`, `ModDependenciesDisabled`, `ModUpdateReleaseTypes`.
- **Sensitive keys in `prismlauncher.cfg`** (treat as secrets): `ProxyPass` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L740)), `FlameKeyOverride` / `CFKeyOverride` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L906)), `ModrinthToken` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L909)).
- **Wrappers & Env**: `WrapperCommand`, `PreLoadCommand`, `PreLaunchCommand`, `PostExitCommand`, `Env` (`"{}"`).

---

## 5. Accounts Storage (`accounts.json`) & Secrets

Stored at `<dataPath>/accounts.json` with owner-only file permissions (`0600` equivalent via `QFile::ReadOwner | QFile::WriteOwner`) ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L1015), [AccountList.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountList.cpp#L429-L564)).

### Structure ([AccountList.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountList.cpp#L57), [AccountList.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountList.cpp#L472-L540), [AccountData.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountData.cpp#L44-L344), [MinecraftAccount.cpp](../../PrismLauncher/launcher/minecraft/auth/MinecraftAccount.cpp#L77-L90))

```json
{
  "formatVersion": 3,
  "accounts": [
    {
      "type": "MSA",
      "active": true,
      "msa-client-id": "...",
      "msa": { "iat": 0, "exp": 0, "token": "SECRET", "refresh_token": "SECRET", "extra": {} },
      "utoken": { "iat": 0, "exp": 0, "token": "SECRET", "refresh_token": "SECRET", "extra": {} },
      "xrp-mc": { "iat": 0, "exp": 0, "token": "SECRET", "refresh_token": "SECRET", "extra": {} },
      "ygg": { "iat": 0, "exp": 0, "token": "SECRET", "extra": {} },
      "profile": {
        "id": "<uuid-without-dashes>",
        "name": "<PlayerName>",
        "cape": "<capeId>",
        "skin": { "id": "...", "url": "https://textures.minecraft.net/...", "variant": "CLASSIC", "data": "<base64>" },
        "capes": [{ "id": "...", "url": "...", "alias": "...", "data": "<base64>" }]
      },
      "entitlement": {
        "ownsMinecraft": true,
        "canPlayMinecraft": true
      }
    }
  ]
}
```
- `type` is `"MSA"` or `"Offline"` ([AccountData.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountData.cpp#L290-L294)).
- `active: true` marks the default account ([AccountList.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountList.cpp#L489), [AccountList.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountList.cpp#L531-L533)).
- For `"Offline"` accounts, `ygg.token` is `"0"` and `ygg.extra` contains `userName` and `clientToken` ([MinecraftAccount.cpp](../../PrismLauncher/launcher/minecraft/auth/MinecraftAccount.cpp#L77-L90)).

### Secret Fields (NEVER log or return to MCP clients)
- `msa.token`, `msa.refresh_token`, `msa.extra` (Microsoft OAuth tokens)
- `utoken.token`, `utoken.refresh_token`, `utoken.extra` (Xbox Live user token)
- `xrp-mc.token`, `xrp-mc.refresh_token`, `xrp-mc.extra` (Xbox XSTS / Minecraft services token)
- `ygg.token`, `ygg.refresh_token`, `ygg.extra` (Minecraft session access token & `clientToken`—this is `auth_access_token` censored by [MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L1034-L1055))
- `msa-client-id` (keep internal)
- **Rule**: `list_accounts` must read only `profile.name` (and never serialize/log raw `accounts.json` or any token field). Note that if `profile.name` is empty, Prism displays `"No Minecraft profile"` ([AccountData.cpp](../../PrismLauncher/launcher/minecraft/auth/AccountData.cpp#L356-L362)).

---

## 6. Mods, Resource Packs, Shader Packs & Metadata

### Enabling / Disabling & Extensions ([Resource.cpp](../../PrismLauncher/launcher/minecraft/mod/Resource.cpp#L47-L83), [Resource.cpp](../../PrismLauncher/launcher/minecraft/mod/Resource.cpp#L260-L308), [Mod.cpp](../../PrismLauncher/launcher/minecraft/mod/Mod.cpp#L79-L83))
- **Disabled state**: Filename ends with `.disabled` (9 characters).
  - Enabling strips the trailing `.disabled` ([Resource.cpp](../../PrismLauncher/launcher/minecraft/mod/Resource.cpp#L287-L294)).
  - Disabling appends `.disabled` (using `FS::getUniqueResourceName` if target already exists, [Resource.cpp](../../PrismLauncher/launcher/minecraft/mod/Resource.cpp#L295-L299)).
  - Folders (`ResourceType::FOLDER`) cannot be toggled via `Resource::enable()` ([Resource.cpp](../../PrismLauncher/launcher/minecraft/mod/Resource.cpp#L262-L264)).
- **File extensions recognized** (after stripping `.disabled`, [Resource.cpp](../../PrismLauncher/launcher/minecraft/mod/Resource.cpp#L66-L78)):
  - `.jar`, `.zip` -> `ResourceType::ZIPFILE`
  - `.nilmod` -> `ResourceType::ZIPFILE`
  - `.litemod` -> `ResourceType::LITEMOD`
  - Other files -> `ResourceType::SINGLEFILE`
  - Directories -> `ResourceType::FOLDER`
- **Folder scan differences**:
  - `ModFolderModel` sets `QDir::Files` only (ignores directories in `mods/`, [ModFolderModel.cpp](../../PrismLauncher/launcher/minecraft/mod/ModFolderModel.cpp#L78)).
  - `ResourceFolderModel` (used by `ResourcePackFolderModel`, `ShaderPackFolderModel`, `DataPackFolderModel`, `TexturePackFolderModel`) includes both `QDir::Files | QDir::Dirs` ([ResourceFolderModel.cpp](../../PrismLauncher/launcher/minecraft/mod/ResourceFolderModel.cpp#L41)).

### Embedded Mod Archive Metadata ([LocalModParseTask.cpp](../../PrismLauncher/launcher/minecraft/mod/tasks/LocalModParseTask.cpp#L27-L697))
- `META-INF/neoforge.mods.toml` -> NeoForge TOML (`[[mods]]` array: `modId`, `version`, `displayName`, `description`, `dependencies`)
- `META-INF/mods.toml` -> Forge TOML (substitutes `${file.jarVersion}` from `META-INF/MANIFEST.MF` `Implementation-Version`)
- `mcmod.info` -> Legacy Forge JSON
- `forgeversion.properties` -> Very old Forge INI
- `fabric.mod.json` -> Fabric JSON (`schemaVersion`, `id`, `version`, `name`, `description`, `authors`, `depends`)
- `quilt.mod.json` -> Quilt JSON (`schema_version == 1`, `quilt_loader.id`, `version`, `metadata`)
- `META-INF/nil/mappings.json` + `*.nilmod.css` -> NilLoader
- `litemod.json` (in `.litemod`) -> LiteLoader JSON (`name`, `version`/`revision`, `mcversion`)

### Packwiz Index Metadata (`.pw.toml`) ([ResourceFolderModel.h](../../PrismLauncher/launcher/minecraft/mod/ResourceFolderModel.h#L83), [Packwiz.cpp](../../PrismLauncher/launcher/modplatform/packwiz/Packwiz.cpp#L66-L250))
- Stored as `<slug>.pw.toml` with `name`, `filename`, `side`, `x-prismlauncher-loaders`, `x-prismlauncher-mc-versions`, `x-prismlauncher-release-type`, `x-prismlauncher-version-number`, `x-prismlauncher-dependencies`, `x-prismlauncher-lock-update`, `[download]` (`mode`, `url`, `hash-format`, `hash`), and `[update.modrinth]` (`mod-id`, `version`) or `[update.curseforge]` (`project-id`, `file-id`).
- **Location differs for shaderpacks**:
  - `mods/.index/`, `resourcepacks/.index/`, `texturepacks/.index/`, `datapacks/.index/` (`ResourceFolderModel::indexDir()` at [ResourceFolderModel.h](../../PrismLauncher/launcher/minecraft/mod/ResourceFolderModel.h#L83)).
  - `shaderpacks/` directly (NO `.index/` subdirectory! `ShaderPackFolderModel::indexDir()` overrides to `m_dir` and migrates old `.index/*.pw.toml` files up at [ShaderPackFolderModel.h](../../PrismLauncher/launcher/minecraft/mod/ShaderPackFolderModel.h#L24), [ShaderPackFolderModel.cpp](../../PrismLauncher/launcher/minecraft/mod/ShaderPackFolderModel.cpp#L5-L54)).

---

## 7. Metadata Index & Mod Platforms

### Prism Metadata Server ([CMakeLists.txt](../../PrismLauncher/CMakeLists.txt#L205), [BaseEntity.cpp](../../PrismLauncher/launcher/meta/BaseEntity.cpp#L58-L99), [JsonFormat.cpp](../../PrismLauncher/launcher/meta/JsonFormat.cpp#L32-L198))
- Default URL: `https://meta.prismlauncher.org/v1/` (overridable via `MetaURLOverride` in `prismlauncher.cfg`, [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L886)); locally cached in `<dataPath>/meta/`.
- Three levels:
  1. **Root index**: `GET <META_URL>index.json` ([Index.h](../../PrismLauncher/launcher/meta/Index.h#L44)):
     `{ "formatVersion": 1, "packages": [ { "uid": "net.minecraft", "name": "...", "sha256": "..." }, ... ] }`
  2. **Package version list**: `GET <META_URL><uid>/index.json` ([VersionList.cpp](../../PrismLauncher/launcher/meta/VersionList.cpp#L137-L140)):
     `{ "formatVersion": 1, "uid": "net.minecraft", "name": "...", "versions": [ { "version": "1.21.4", "releaseTime": "ISO8601", "type": "release"|"snapshot"|..., "recommended"?: bool, "volatile"?: bool, "sha256"?: "...", "requires"?: [{ "uid": "...", "equals"?: "...", "suggests"?: "..." }], "conflicts"?: [...] } ] }`
  3. **Version detail**: `GET <META_URL><uid>/<version>.json` ([Version.cpp](../../PrismLauncher/launcher/meta/Version.cpp#L85-L88)):
     Contains `mainClass`, `libraries`, `minecraftArguments`/`arguments`, `assetIndex`, `compatibleJavaMajors`, etc.

### Modrinth API v2 ([BuildConfig.h](../../PrismLauncher/buildconfig/BuildConfig.h#L195-L198), [ModrinthAPI.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthAPI.cpp#L31-L407), [ModrinthPackIndex.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthPackIndex.cpp#L91-L245))
- Base URL: `https://api.modrinth.com/v2` (`MODRINTH_PROD_URL`); download CDN: `cdn.modrinth.com`.
- Key endpoints:
  - Search: `GET /search?offset=<n>&limit=25&query=<q>&index=<relevance|downloads|follows|newest|updated>&facets=<json>` ([ResourceAPI.h](../../PrismLauncher/launcher/modplatform/ResourceAPI.h#L60), [ModrinthAPI.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthAPI.cpp#L355-L369)).
  - `facets` array uses AND-of-ORs: `[["categories:<loader>"],["versions:<mcVersion>"],["project_type:<mod|resourcepack|shader|datapack|modpack>"]]` ([ModrinthAPI.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthAPI.cpp#L105-L144)).
  - Project: `GET /project/<id>` and `GET /projects?ids=[...]` ([ModrinthAPI.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthAPI.cpp#L256-L332)).
  - Versions: `GET /project/<id>/version?game_versions=["..."]&loaders=["..."]&include_changelog=false` ([ModrinthAPI.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthAPI.cpp#L296-L309)).
  - Hash lookup: `GET /version_file/<sha1|sha512>?algorithm=...`, `POST /version_files`, `POST /version_files/update` ([ModrinthAPI.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthAPI.cpp#L147-L254)).
- Loader identifiers ([ModLoaderType.h](../../PrismLauncher/launcher/minecraft/ModLoaderType.h#L32-L47), [ModrinthAPI.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthAPI.cpp#L276-L294)): `neoforge`, `forge`, `liteloader`, `fabric`, `quilt`, `babric`, `bta-babric`, `legacy-fabric`, `ornithe`, `rift`, `datapack`.
- MC version normalization: `" Pre-Release "` -> `"-pre"`, `" "` -> `"-"` ([ModrinthAPI.cpp](../../PrismLauncher/launcher/modplatform/modrinth/ModrinthAPI.cpp#L53-L63)).
- **CurseForge (Flame)**: `https://api.curseforge.com/v1`, requires `x-api-key`, loader IDs `1`=Forge, `4`=Fabric, `5`=Quilt, `6`=NeoForge ([FlameAPI.cpp](../../PrismLauncher/launcher/modplatform/flame/FlameAPI.cpp#L140-L190)). (Not used by `WebAdapter` per prompt constraints.)

---

## 8. World Detection & `level.dat` Parsing

Implemented in [launcher/minecraft/WorldList.cpp](../../PrismLauncher/launcher/minecraft/WorldList.cpp#L87-L112) and [launcher/minecraft/World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L61-L519):
- Worlds directory: `<gameRoot>/saves/` ([MinecraftInstance.cpp](../../PrismLauncher/launcher/minecraft/MinecraftInstance.cpp#L464-L467)).
- `WorldList::update()` scans direct subdirectories of `saves/` (`if (!entry.isDir()) continue`) and marks a directory valid iff `<worldDir>/level.dat` exists ([World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L231-L239)). (Note: `World` also supports `.zip` worlds for import via `World::readFromZip`, but `WorldList::update()` ignores files in `saves/`.)
- `level.dat` is gzip-compressed NBT (`GZip::unzip` + root empty-named compound -> child `"Data"` compound, [World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L124-L145), [World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L471-L519)).
- Fields extracted from `Data`:
  - `LevelName` (String; fallback to folder name)
  - `LastPlayed` (Long, epoch ms; fallback to directory/file mtime)
  - `GameType` (Int: `0`=Survival, `1`=Creative, `2`=Adventure, `3`=Spectator; [World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L61-L82))
  - Seed: `Data.WorldGenSettings.seed` (Long) -> fallback `Data.RandomSeed` (Long) -> if still `0`, reads gzipped NBT `<worldDir>/data/minecraft/world_gen_settings.dat` `data.seed` ([World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L192-L195), [World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L278-L283), [World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L449-L469), [World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L501-L510)).
  - Icon: `<worldDir>/icon.png` if present ([World.cpp](../../PrismLauncher/launcher/minecraft/World.cpp#L232-L235)).

---

## Uncertain / Needs Runtime Verification

1. **Host-side Flatpak data path (inferred)**: `~/.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher` is inferred from `QStandardPaths::AppDataLocation` + `LAUNCHER_APPID` + Flatpak's standard `XDG_DATA_HOME`; verify against an actual Flatpak installation if targeting Flatpak users.
2. **`QStandardPaths::AppDataLocation` across OSes**: Verified structurally via `PathCombine(AppDataLocation, "..")` and `../../PolyMC` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L403), [Application.cpp](../../PrismLauncher/launcher/Application.cpp#L588)), not executed at runtime on Linux/macOS/Windows Qt 6.8 binaries.
3. **Child JVM PID detection for `get_launch_status`**: Because `"Minecraft process ID: <pid>"` ([LauncherPartLaunch.cpp](../../PrismLauncher/launcher/minecraft/launch/LauncherPartLaunch.cpp#L199)) goes only to the in-memory `LogModel` and not to `prismlauncher-0.log`, `get_launch_status` must correlate OS Java processes (`-Djava.library.path=<natPath>` and `org.prismlauncher.EntryPoint`) with `prismlauncher-0.log` and `<gameRoot>/logs/latest.log`. On Windows, `FS::getPathNameInLocal8bit` ([LauncherPartLaunch.cpp](../../PrismLauncher/launcher/minecraft/launch/LauncherPartLaunch.cpp#L115)) can affect non-ASCII/8.3 paths on the command line—needs runtime verification with real launches.
4. **GUI blocking conditions on `--launch`**: First-run `SetupWizard` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L1236-L1319)) and `LaunchController::decideAccount()` ([LaunchController.cpp](../../PrismLauncher/launcher/LaunchController.cpp#L80-L129)) open modal dialogs if Java or a valid account is missing; behavior of non-interactive `--launch` under real installed profiles needs runtime verification.
5. **Snap & macOS security-scoped bookmarks**: `$SNAP_USER_COMMON` ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L401)) and macOS security-scoped bookmarks ([Application.cpp](../../PrismLauncher/launcher/Application.cpp#L706-L715)) were inspected in source only.

---

## Resolved Decisions

1. **`launch_instance` & `get_launch_status`**: Spawn CLI and return immediately with `cli_pid`, `forwarded_to_running_instance`, and expected log paths (`<gameRoot>/logs/latest.log`, `<dataPath>/logs/prismlauncher-0.log`). Do not tail logs during launch. Separate read-only `get_launch_status(instance_id)` checks child JVM PID on demand (`starting | running | exited | unknown`).
2. **`import_modpack`**: Native headless import for `.mrpack` (Modrinth) and MultiMC zips via `FileAdapter` + `WebAdapter` using streaming `yauzl` with per-entry zip-slip checks and zip-bomb size/entry-count limits; fall back to `prismlauncher --import` (explicitly marked as opening an interactive GUI dialog) for CurseForge and other formats. `dry_run` defaults to `true`, returning a full plan (`pack_name`, `mc_version`, `loader`, `loader_version`, `file_count`, `total_download_bytes`, `target_instance_id`, `warnings`).
3. **`create_instance`**: Write `instance.cfg` + `mmc-pack.json` directly on disk (staged in `<InstanceDir>/.tmp/` and atomically renamed so `QFileSystemWatcher` detects the completed instance cleanly at runtime, verified in `InstanceList.cpp:73-85, 1087-1178`) after validating MC and loader (`fabric`/`quilt`/`forge`/`neoforge`) versions against `https://meta.prismlauncher.org/v1/`. Never overwrite existing folders; `dry_run` defaults to `true`.
4. **`list_accounts`**: Return allowlist-constructed `{ name, type, is_default }` only—never parse-and-filter raw `accounts.json` objects into outputs; enforce via unit tests against fake-token fixtures.
5. **Running-Prism detection & write policy**: `runningGuard` sets `running = true` (`confidence: "confirmed"`) **only** when `os_process` matches a `prismlauncher` executable. If `<tmpdir>/pl*-lockfile` exists without an `os_process`, `running = false`, signal is reported as `lockfile_stale_or_unverified` (inspecting path + Qt `QLockFile` PID liveness if present; note Prism's native `QtLockedFile` leaves empty 0-byte lockfiles), and confidence is `"possible"` (or `"none"` if a `QLockFile` PID is provably dead). `launch_instance` sets `forwarded_to_running_instance = true` only on `confirmed`. `delete_instance` refuses if `confirmed` running unless `force: true` (warns on `possible`); `create_instance` / `import_modpack` warn and proceed (never touching `instgroups.json`); `instance.cfg` edits require `force: true` on `confirmed` and warn on `possible`; mod/world file operations are allowed while running with a warning. `AdditionalInstanceDirs` are read-only unless `PRISM_ALLOW_EXTRA_DIRS=1`.
6. **Deletion (`delete_mod`, `delete_instance`)**: Default to reversible rename into `<dataDir>/.prism-mcp-trash/<ISO-timestamp>-<name>/` (same filesystem, outside `instances/`, pathGuard-checked on both source and trash path, `trash_path` returned). `permanent` defaults to `false`; `permanent=true` requires `dry_run=false` AND exact `confirm_name`.
7. **Dependencies & In-House Parsers**: Use `yauzl` (streaming zip), `smol-toml`, `vitest`, `@modelcontextprotocol/sdk`, and `zod`; keep `ini.ts` (round-tripping Qt `@ByteArray` and unknown keys) and `nbt.ts` in-house on `node:zlib`.
