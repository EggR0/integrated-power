# Support

## Supported environment

Integrated Power supports Antigravity IDE and VS Code (1.80 or later). The
extension ID is `EggR0.integrated-power`. The 0.16.0 source manifest is in
`packages/vscode-extension/package.json`. Download the VSIX from [GitHub Releases](https://github.com/EggR0/integrated-power/releases) or install it from [Open VSX](https://open-vsx.org/extension/EggR0/integrated-power).

## Before requesting help

1. Confirm that the installed product is **Integrated Power** from Publisher
   **EggR0**, with extension ID **`EggR0.integrated-power`**.
2. Run `Developer: Reload Window` in your IDE.
3. Open the Integrated Power Dashboard from the activity bar, then run
   `Integrated Power: Open Configuration Center` and review the three
   setup status for the affected feature.
4. Verify that optional tools needed by the selected feature are installed.
5. Reproduce the issue without modifying `GEMINI.md` or moving a Knowledge
   repository.

## Information to provide

- Integrated Power version
- Antigravity IDE version
- Windows edition, version and architecture
- the affected section: Dashboard, Integrated Orchestrator or Private Git
  Knowledge
- exact steps, expected result and actual result
- relevant extension-host errors after redaction

Do not attach credentials, access or refresh tokens, API keys, private keys,
full user prompts, personal Knowledge content, private Git URLs or unredacted
absolute paths.

General bugs and feature requests may use the repository issue templates.
Commercial licensing requests must use the process in
[COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md). Suspected vulnerabilities
must use the private process in [SECURITY.md](SECURITY.md), never a public issue.

## Dependency support

The Dashboard and Configuration Center are supplied by the VSIX itself; the
separate Tauri Control Center is not required to open either view. Integrated
Power diagnoses but does not automatically install Antigravity IDE,
Git, Codex CLI, Agy, Ollama, vLLM, GPU drivers or models. Installation,
authentication and service failures inside those products remain under their
respective support channels.

IPCC is a separate desktop app. Its Windows x64 installer is published in the
[Control Center releases](https://github.com/EggR0/integrated-power-control-center/releases).

Agy users can inspect their own usage through the official TUI `/usage`
command. On Windows, Integrated Power also reads the signed-in user's local Agy
credential through a local process and queries the usage API for the Dashboard.
Actual access-token and refresh-token values are not stored in Integrated Power
settings or logs.

If Agy usage is unavailable, confirm that Agy is installed, the user is signed
in and `/usage` works in the Agy TUI before collecting a redacted Integrated
Power extension-host log.
