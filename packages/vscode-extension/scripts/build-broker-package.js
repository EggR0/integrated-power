const path = require("path");
const fs = require("fs");
const esbuild = require("esbuild");

const extensionRoot = path.resolve(__dirname, "..");
const workspaceRoot = path.resolve(extensionRoot, "..", "..");

// The shared package builder runs for both the VSIX and desktop distributions.
// Keep AI Ops beside the canonical reader and PowerShell authorities in assets.
const aiOpsSource = path.join(workspaceRoot, "tools", "ai-ops");
const aiOpsTarget = path.join(extensionRoot, "assets", "ai-ops");
const aiOpsFiles = [
  "config.json", "daemon.py", "parsers.py", "qwen_judge.py", "writer.py",
  "install.ps1", "uninstall.ps1", "manage.ps1",
];
fs.mkdirSync(aiOpsTarget, { recursive: true });
for (const file of aiOpsFiles) {
  const source = path.join(aiOpsSource, file);
  if (!fs.existsSync(source)) throw new Error(`Missing AI Ops package source: ${source}`);
  fs.copyFileSync(source, path.join(aiOpsTarget, file));
}

const brokerRoot = path.join(extensionRoot, "out", "broker");

Promise.all([
  esbuild.build({
    absWorkingDir: extensionRoot,
    entryPoints: [path.join(extensionRoot, "src", "broker", "index.ts")],
    outfile: path.join(brokerRoot, "index.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    external: ["vscode", "better-sqlite3-multiple-ciphers", "@a2a-js/sdk/*"],
    sourcemap: false,
  }),
  esbuild.build({
    absWorkingDir: path.resolve(extensionRoot, ".."),
    entryPoints: [path.resolve(extensionRoot, "..", "shared", "quota", "index.ts")],
    outfile: path.join(brokerRoot, "shared-quota.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    sourcemap: false,
  }),
  esbuild.build({
    absWorkingDir: path.resolve(extensionRoot, ".."),
    entryPoints: [path.resolve(extensionRoot, "..", "shared", "quota", "index.ts")],
    outfile: path.join(brokerRoot, "shared-quota-browser.js"),
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2020",
    sourcemap: false,
  }),
  esbuild.build({
    absWorkingDir: path.resolve(extensionRoot, ".."),
    entryPoints: [path.resolve(extensionRoot, "..", "shared", "hub", "index.ts")],
    outfile: path.join(brokerRoot, "shared-hub.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    sourcemap: false,
  }),
  esbuild.build({
    absWorkingDir: path.resolve(extensionRoot, ".."),
    entryPoints: [path.resolve(extensionRoot, "..", "shared", "hub", "index.ts")],
    outfile: path.join(brokerRoot, "shared-hub-browser.js"),
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2020",
    sourcemap: false,
  }),
]).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
