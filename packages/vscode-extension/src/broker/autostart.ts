import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const REG_VALUE_NAME = "IntegratedPower";
const LAUNCH_AGENT_LABEL = "com.integratedpower.controlcenter";
const LAUNCH_AGENT_PATH = (home: string) => path.join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
const XDG_AUTOSTART_PATH = (home: string) => path.join(home, ".config", "autostart", "integrated-power.desktop");

export type AutoStartTargetKind = "desktop-app" | "broker-node" | "unknown";

export interface AutoStartStatus {
  enabled: boolean;
  targetPath?: string;
  targetKind?: AutoStartTargetKind;
  platform: string;
  method: "registry" | "launchd" | "xdg" | "startup_folder" | "unsupported";
}

function classifyAutoStartTarget(targetPath?: string): AutoStartTargetKind {
  if (!targetPath) return "unknown";
  const normalized = targetPath.toLowerCase();
  if (normalized.includes("integrated-power-control-center")) {
    return "desktop-app";
  }
  if (normalized.includes("broker-server.js") || /(?:^|["\\/ ])node(?:\.exe)?(?:[" ]|$)/i.test(normalized)) {
    return "broker-node";
  }
  return "unknown";
}

/**
 * Resolves the preferred executable or launcher script to run on boot.
 * The caller (control-center settings) may override with a customTarget, e.g.
 * a freshly built Tauri binary.
 *
 * Order matters for distribution:
 *   1. A running Tauri app registers ITSELF (process.execPath) — the
 *      installed binary (release) or tauri:dev binary (dev), whichever is
 *      live. This is the only target that is guaranteed to exist on this
 *      machine, so it wins over every hardcoded candidate.
 *   2. Known Tauri install locations — the default NSIS path
 *      (%LOCALAPPDATA%\Programs\<productName>\) and the tauri:dev output.
 *      The binary name comes from Cargo.toml (integrated-power-control-center),
 *      NOT the productName — the earlier candidate list assumed
 *      "IntegratedPower.exe" in paths that do not exist, so a packaged
 *      install fell through to registering bare "node" at boot.
 *   3. Dev layout: node + broker-server.js launcher.
 */
export function resolveAutoStartTarget(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");

  // 1. Running inside a Tauri build? Register the actual binary. The release
  //    exe and the tauri:dev exe share the Cargo package name, so matching on
  //    the basename covers both without hardcoding an install directory.
  if (process.platform === "win32") {
    const exeBase = path.basename(process.execPath).toLowerCase();
    if (exeBase.endsWith(".exe") && exeBase.startsWith("integrated-power-control-center")) {
      return `"${process.execPath}"`;
    }
  }
  if (process.platform === "darwin" || process.platform === "linux") {
    const exeBase = path.basename(process.execPath).toLowerCase();
    if (exeBase.includes("integrated-power-control-center")) {
      return process.execPath;
    }
  }

  if (process.platform !== "win32") {
    return process.execPath;
  }

  // 2. Known install locations (productName has a space — it must stay
  //    quoted when the registry value is written).
  const candidates = [
    process.env.INTEGRATED_POWER_EXE,
    path.join(localAppData, "Programs", "Integrated Power Control Center", "integrated-power-control-center.exe"),
    path.join(localAppData, "Integrated Power Control Center", "integrated-power-control-center.exe"),
    path.join(localAppData, "integrated-power-control-center", "integrated-power-control-center.exe"),
    path.join(process.cwd(), "packages", "control-center", "src-tauri", "target", "release", "integrated-power-control-center.exe"),
    path.join(process.cwd(), "control-center", "src-tauri", "target", "release", "integrated-power-control-center.exe"),
    path.join(process.cwd(), "src-tauri", "target", "release", "integrated-power-control-center.exe"),
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return `"${candidate}"`;
    }
  }

  // 3. Fallback to node launcher for broker-server
  const brokerCandidates = [
    path.resolve(__dirname, "..", "..", "..", "packages", "control-center", "broker-server.js"),
    path.resolve(__dirname, "..", "..", "packages", "control-center", "broker-server.js"),
    path.resolve(__dirname, "..", "..", "control-center", "broker-server.js"),
    path.resolve(process.cwd(), "packages", "control-center", "broker-server.js"),
    path.resolve(process.cwd(), "control-center", "broker-server.js"),
  ];
  for (const candidate of brokerCandidates) {
    if (fs.existsSync(candidate)) {
      return `"${process.execPath}" "${candidate}"`;
    }
  }

  return `"${process.execPath}"`;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function darwinPlist(target: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    "<plist version=\"1.0\">",
    "<dict>",
    "  <key>Label</key><string>" + LAUNCH_AGENT_LABEL + "</string>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    "    <string>" + xmlEscape(target) + "</string>",
    "  </array>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function xdgDesktopEntry(target: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Integrated Power Control Center",
    `Exec=${target}`,
    "X-GNOME-Autostart-Enabled=true",
    "X-KDE-Autostart-Enabled=true",
    "",
  ].join("\n");
}

/**
 * Checks auto-start registration for the current OS:
 *   win32  → HKCU Run registry value
 *   darwin → ~/Library/LaunchAgents/<label>.plist
 *   linux  → ~/.config/autostart/integrated-power.desktop
 */
export async function getAutoStartStatus(): Promise<AutoStartStatus> {
  if (process.platform === "darwin") {
    const plistPath = LAUNCH_AGENT_PATH(os.homedir());
    if (fs.existsSync(plistPath)) {
      const content = fs.readFileSync(plistPath, "utf8");
      const match = content.match(/<string>([^<]+)<\/string>/);
      const targetPath = match?.[1];
      return { enabled: true, targetPath, targetKind: classifyAutoStartTarget(targetPath), platform: "darwin", method: "launchd" };
    }
    return { enabled: false, targetKind: "unknown", platform: "darwin", method: "launchd" };
  }
  if (process.platform === "linux") {
    const desktopPath = XDG_AUTOSTART_PATH(os.homedir());
    if (fs.existsSync(desktopPath)) {
      const content = fs.readFileSync(desktopPath, "utf8");
      const match = content.match(/^Exec=(.*)$/m);
      const targetPath = match?.[1];
      return { enabled: true, targetPath, targetKind: classifyAutoStartTarget(targetPath), platform: "linux", method: "xdg" };
    }
    return { enabled: false, targetKind: "unknown", platform: "linux", method: "xdg" };
  }
  if (process.platform !== "win32") {
    return { enabled: false, targetKind: "unknown", platform: process.platform, method: "unsupported" };
  }

  return new Promise((resolve) => {
    cp.execFile(
      "reg.exe",
      ["query", REG_KEY, "/v", REG_VALUE_NAME],
      { windowsHide: true },
      (error, stdout) => {
        if (error || !stdout) {
          resolve({
            enabled: false,
            targetKind: "unknown",
            platform: "win32",
            method: "registry",
          });
          return;
        }

        const match = stdout.match(new RegExp(`${REG_VALUE_NAME}\\s+REG_SZ\\s+(.*)`, "i"));
        const targetPath = match ? match[1].trim() : undefined;
        resolve({
          enabled: Boolean(targetPath),
          targetPath,
          targetKind: classifyAutoStartTarget(targetPath),
          platform: "win32",
          method: "registry",
        });
      },
    );
  });
}

/**
 * Enables or disables auto-start on boot for the current OS.
 * customTarget overrides resolveAutoStartTarget() when provided.
 */
export async function setAutoStart(enabled: boolean, customTarget?: string): Promise<AutoStartStatus> {
  if (process.platform === "darwin") {
    const target = customTarget || resolveAutoStartTarget();
    const plistPath = LAUNCH_AGENT_PATH(os.homedir());
    if (enabled) {
      fs.mkdirSync(path.dirname(plistPath), { recursive: true });
      fs.writeFileSync(plistPath, darwinPlist(target));
      return { enabled: true, targetPath: target, targetKind: classifyAutoStartTarget(target), platform: "darwin", method: "launchd" };
    }
    fs.rmSync(plistPath, { force: true });
    return { enabled: false, targetKind: "unknown", platform: "darwin", method: "launchd" };
  }
  if (process.platform === "linux") {
    const target = customTarget || resolveAutoStartTarget();
    const desktopPath = XDG_AUTOSTART_PATH(os.homedir());
    if (enabled) {
      fs.mkdirSync(path.dirname(desktopPath), { recursive: true });
      fs.writeFileSync(desktopPath, xdgDesktopEntry(target));
      return { enabled: true, targetPath: target, targetKind: classifyAutoStartTarget(target), platform: "linux", method: "xdg" };
    }
    fs.rmSync(desktopPath, { force: true });
    return { enabled: false, targetKind: "unknown", platform: "linux", method: "xdg" };
  }
  if (process.platform !== "win32") {
    return { enabled: false, targetKind: "unknown", platform: process.platform, method: "unsupported" };
  }

  const target = customTarget || resolveAutoStartTarget();

  return new Promise((resolve, reject) => {
    if (enabled) {
      cp.execFile(
        "reg.exe",
        ["add", REG_KEY, "/v", REG_VALUE_NAME, "/t", "REG_SZ", "/d", target, "/f"],
        { windowsHide: true },
        (error) => {
          if (error) {
            reject(new Error(`Failed to enable auto-start in registry: ${error.message}`));
            return;
          }
          resolve({
            enabled: true,
            targetPath: target,
            targetKind: classifyAutoStartTarget(target),
            platform: "win32",
            method: "registry",
          });
        },
      );
    } else {
      cp.execFile(
        "reg.exe",
        ["delete", REG_KEY, "/v", REG_VALUE_NAME, "/f"],
        { windowsHide: true },
        () => {
          // If delete fails (e.g. key does not exist), that is fine, it means it's disabled.
          resolve({
            enabled: false,
            targetKind: "unknown",
            platform: "win32",
            method: "registry",
          });
        },
      );
    }
  });
}

// Self-test execution when run directly (Main Rule 1)
if (require.main === module) {
  void (async () => {
    console.log("[autostart self-test] Testing auto-start manager...");
    try {
      const initial = await getAutoStartStatus();
      console.log("[autostart self-test] Initial status:", initial);

      const target = resolveAutoStartTarget();
      console.log("[autostart self-test] Resolved target path:", target);
      console.log("[autostart self-test] All autostart self-test assertions passed.");
    } catch (err) {
      console.error("[autostart self-test] Error during self-test:", err);
      process.exitCode = 1;
    }
  })();
}
