import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";
import { redactSecrets } from "../src/logger.js";

describe("resolveConfig", () => {
  it("prioritizes PRISM_DATA_DIR and PRISM_BIN over OS defaults", () => {
    const cfg = resolveConfig({
      platform: "linux",
      homeDir: "/home/alice",
      env: {
        PRISM_DATA_DIR: "/custom/prism",
        PRISM_BIN: "/custom/bin/prismlauncher",
        PRISM_ALLOW_EXTRA_DIRS: "1",
      },
      isDir: () => false,
      isFile: () => false,
    });
    expect(cfg).toEqual({
      dataDir: "/custom/prism",
      dataDirSource: "env",
      prismBin: "/custom/bin/prismlauncher",
      prismBinSource: "env",
      allowExtraDirs: true,
    });
  });

  it("detects Windows default %APPDATA%\\PrismLauncher", () => {
    const cfg = resolveConfig({
      platform: "win32",
      homeDir: "C:\\Users\\Alice",
      env: { APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
      isDir: () => false,
      isFile: () => false,
    });
    expect(cfg.dataDir).toBe("C:\\Users\\Alice\\AppData\\Roaming\\PrismLauncher");
    expect(cfg.dataDirSource).toBe("os_default");
    expect(cfg.allowExtraDirs).toBe(false);
  });

  it("detects macOS default ~/Library/Application Support/PrismLauncher and ignores portable.txt", () => {
    const cfg = resolveConfig({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { PRISM_BIN: "/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher" },
      isDir: () => true,
      isFile: () => true,
    });
    expect(cfg.dataDir).toBe("/Users/alice/Library/Application Support/PrismLauncher");
    expect(cfg.dataDirSource).toBe("os_default");
  });

  it("detects Linux portable UserData before portable.txt", () => {
    const cfg = resolveConfig({
      platform: "linux",
      homeDir: "/home/alice",
      env: { PRISM_BIN: "/opt/prism/bin/prismlauncher" },
      isDir: (p) => p === "/opt/prism/UserData",
      isFile: (p) => p === "/opt/prism/portable.txt",
    });
    expect(cfg.dataDir).toBe("/opt/prism/UserData");
    expect(cfg.dataDirSource).toBe("portable_userdata");
  });

  it("detects Linux Flatpak directory when standard XDG dir is absent", () => {
    const flatpakDir = "/home/alice/.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher";
    const cfg = resolveConfig({
      platform: "linux",
      homeDir: "/home/alice",
      env: {},
      isDir: (p) => p === flatpakDir,
      isFile: () => false,
    });
    expect(cfg.dataDir).toBe(flatpakDir);
    expect(cfg.dataDirSource).toBe("flatpak");
  });
});

describe("redactSecrets", () => {
  it("redacts known token fields and explicit secrets", () => {
    const raw = '{"token":"SECRET_XYZ","refresh_token":"REF_123"} explicitSecret';
    const out = redactSecrets(raw, ["explicitSecret"]);
    expect(out).not.toContain("SECRET_XYZ");
    expect(out).not.toContain("REF_123");
    expect(out).not.toContain("explicitSecret");
    expect(out).toContain("[REDACTED]");
  });
});
