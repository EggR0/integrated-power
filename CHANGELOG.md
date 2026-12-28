# Changelog

## [0.17.1] - 2026-12-28

### Fixed & Hardened

- **Protected Antigravity Credential Vault & Permanent Argon 4 Removal (`packages/vscode-extension`, `packages/control-center`)**:
  - Isolated IP-verified Antigravity OAuth credentials under `integrated-power:agy:<email>` so Antigravity 2.0 (`gemini:antigravity-unified`) / IDE updates and legacy `oauthToken` rows cannot overwrite or cross-contaminate quota tokens; permanently removed retired Argon 4 UI blocks.
- **Real-Time IDE & Antigravity 2.0 Login-Switch Tracking (`packages/vscode-extension`, `packages/control-center`)**:
  - Added `gemini:antigravity-unified` and `gemini:antigravity-ide` credential tracking, `state.vscdb-wal` / `app_storage.json` mtime fingerprinting, and 5s-throttled focus/visibility refresh in IPCC UI.
- **Isolated `agy.exe 1.6.4` Prewarm & Fail-Stop (`packages/vscode-extension/src/broker`)**:
  - Isolated `agy.exe 1.6.4` multi-account prewarm (`integrated-power:agy:<email>`, `antigravity-oauth-token-unified`, `AGY_UNIFIED_LOGINS=0`, `AGY_ENABLE_SHARED_SERVER=0`, `--no-server`), added `invalid model selection` single refresh retry, and stopped failed automatic prewarm for the current quota window without exponential backoff.
- **Codex CLI `0.180+` Prewarm Compatibility (`packages/vscode-extension/src/broker`)**:
  - Removed deprecated `--disable skills` and `-c` overrides in favor of `--effort` / `--color never`, removed 500ms/8s false-positive timers (45s timeout), added one-shot unknown-flag & invalid-model fallbacks, and sorted `OpenAI\Codex\bin` binaries by newest `mtimeMs`.
- **IPCC Tauri v2 Auto-Updater & Enhanced System Tray (`packages/control-center`, `integrated-power-control-center`)**:
  - Enabled signed GitHub Releases `latest.json` auto-update (`tauri-plugin-updater`), Settings check/install UI, and tray menu actions.

## [0.17.0] - 2026-12-27

### Added & Changed

- **Free-Placement & Resizable Snap-to-Grid Token Card Canvas (`packages/control-center`)**:
  - Enabled always-active direct drag-to-move (5px threshold) and right/bottom/corner resize handles on `#view-tokens` (desktop `> 520px`) with a theme-aware 12-column × 24px snap-to-grid background, live snap preview, collision push-down, `배치 초기화` reset button when custom layout exists, `localStorage["ip_token_grid_layout"]` persistence, `@container provider-card` responsive internals, and hidden scrollbars / zero drag-scroll overflow.
- **Top-Priority Quota View, Hide/Restore Controls & Independent 5h/Weekly Pre-warm (`packages/control-center`, `packages/shared/quota`, `packages/vscode-extension`)**:
  - Promoted `쿼터 상세 보기` to the top of `#view-tokens`, added card & per-section `숨기기` / `#hidden-panels-bar` restore chips, separated `5시간` and `주간` automatic pre-warm settings (removing Argon 4 pre-warm), and aligned Weekly manual `Pre-warm` triggers on `.quota-window-footer`.
- **Quota-Scheduled Hub Todo Auto-Dispatch & Mid-Execution Resume (`packages/shared/hub`, `packages/vscode-extension/src/broker`)**:
  - Added quota-scheduled todo execution (`next_5h_reset`, `next_weekly_reset`, `when_quota_available`) and mid-execution quota-exhaustion detection with automatic reschedule and Codex `thread/resume` / git worktree continuation.
- **In-Webview Broker Self-Restart & Stale Build Detection (`packages/control-center`, `packages/vscode-extension/src/broker`)**:
  - Added `POST /v1/broker/restart`, offline-only top badge restart trigger, Settings manual restart, and `/health` `staleBuild` build-fingerprint detection.

### Fixed

- Fixed 13 IPCC & broker wiring/environment issues: CORS `PUT`/`DELETE` support, Hub `approveTodo()` handling, Playbook `+ 규칙 추가` modal, `#btn-open-token-detail`, manual task external-approval & prompt lookup, `#openai-status-tag` live status sync, browser/Tauri taskbar guard, autostart `targetKind` transparency, honest `AgyCliAdapter` reporting, Settings ring cleanup, and `test-hub-core.js` test alignment.

## [0.16.0] - 2026-12-10

### Changed

- IP and IPCC identify the 5-hour or weekly quota window in prewarm status messages, including the result of checking whether that window's timer started.
- IP disables automatic Antigravity conversation recovery notifications by default. The `integratedPower.antigravity.autoRecoveryNotifications` setting enables them. The manual recovery commands remain available.

## [0.15.3] - 2026-12-05

### Fixed & Changed

- **IDE-Active vs Account-Centric Pre-warm Isolation (`packages/shared/quota/settings.ts`, `src/broker/quotaSettingsStore.ts`, `src/broker/server.ts`, `src/DashboardController.ts`, `packages/control-center/src/main.js`)**:
  - Scoped Antigravity IDE (`ip`) automatic pre-warm (`prewarmModes`) and IDE popup notifications strictly to the currently active IDE logged-in account (`isIdeActive` / `activeIdeAccountEmail`), preventing unlogged/secondary accounts from firing automatically when IDE `Always` is enabled.
  - Added additive `accountPrewarmModes` keyed by lowercase email so Control Center (`ipcc`) can configure automatic pre-warm independently per account card without affecting IDE settings or other accounts.

## [0.15.2] - 2026-12-05

### Fixed

- **CSP-Compliant 5h / 7d Gauge Segment Ticks in IDE Webview (`webview/styles.css`, `webview/main.js`, `scripts/test-compact-ui.js`)**:
  - Replaced CSP-blocked inline `style="background-image:..."` attributes on `.progress-ticks` (and inline `style="width:..."` on `.progress-fill`) with external stylesheet rules (`[data-segments="5"]`, `[data-segments="7"]`) and post-render CSSOM updates, and enforced strict `style-src 'self' file:;` CSP in `test-compact-ui.js`.

## [0.15.1] - 2026-12-05

### Fixed & Hardened

- **HTTPS AGY Model Catalog Caching & Zero Unisolated CLI Spawns (`src/broker/agyModelResolver.ts`, `src/AgyQuotaClient.ts`)**:
  - Replaced unisolated `agy.exe models` `spawnSync` calls (which booted user MCP servers and flashed Windows CMD windows) with in-memory + disk caching (`agy-models-cache.json`) populated directly from Cloud Code `v1internal:fetchAvailableModels` HTTPS responses.
- **Gemini 4 / Claude 5.5 Prewarm Resolution & Smart `--effort` Handling (`src/broker/agyModelResolver.ts`, `src/broker/server.ts`, `src/DashboardController.ts`)**:
  - Updated lowest-tier resolution and fallbacks to Gemini 4 (`gemini-4-carbon-low`, `hydrogen`, `neon`, `gemini-pro-orchestrator-argon`) and Claude 5.5 (`claude-sonnet-5-5-low`), omitted `--effort` for effort-suffixed/orchestrator model IDs with automatic fallback retry, and isolated `DashboardController` local prewarm fallback with temp home token storage.
- **Quota Classification, Failure Backoff & Windows Log Trim Cleanup (`src/AgyQuotaClient.ts`, `src/TokenManager.ts`, `src/broker/server.ts`)**:
  - Added `classifyQuotaGroup` (`bucketId` + `displayName`), `normalizeResetTime` (filtering `1970-01-01T00:00:00Z` placeholders), `fetchAvailableModels` 5h quota fallback, exponential backoff on auto-prewarm failures, and `.tmp` cleanup when `broker.log` is locked on Windows.

## [0.15.0] - 2026-12-03

### Added & Changed

- **Control Center & IDE UI Overhaul + AI Ops Native Session Monitor (`tools/ai-ops`, `packages/control-center`, `packages/vscode-extension`)**:
  - Redesigned Control Center & IDE token/task UI with AI Ops native session monitoring across Antigravity, Codex, and Hermes, exposing sanitized session/review summaries, reviewed-outcome cards at the top of Tokens, active/history task filters, and native host lifecycle controls (`status`/`register`/`start`/`pause`/`resume`/`configure`/`remove`).
- **Hub Remote Qwen Triage & Automatic Local/Codex Routing (`packages/shared/hub`, `packages/vscode-extension/src/broker/`)**:
  - Added Hub new-todo judgment via explicitly opted-in remote Qwen transport (`test-hub-llm-transport.js`) and automatic broker model selection across verified local LLM models and explicitly authorized Codex candidates.

### Fixed & Hardened

- **Active-Countdown `99.99%` Display Capping (`packages/shared/quota/format.ts`, `metric.ts`, UIs)**:
  - Added `isResetCountdownActive` and `TokenMetric.isActiveCountdown` so any quota window whose reset timer is actively ticking down caps display at `99.99%` / `99.9%` / `99%` even when the provider API returns exact `100`.
- **Isolated File-Token Pre-warm & Multi-Account Opus Isolation (`src/broker/server.ts`, `src/AgyQuotaClient.ts`, `read-all-credentials.ps1`)**:
  - Eliminated global `gemini:antigravity` credential overwrites during pre-warm and token refreshes by running `agy.exe` pre-warm inside an isolated temporary home with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, and removed primary-account `quotaPools` fallback leakage so dormant 100% secondary Opus accounts dispatch independently.
- **Broker Self-Heal, Bounded Logs & Windowless Startup (`src/broker/server.ts`, `src/AgyQuotaClient.ts`, `ensure-broker.ps1`)**:
  - Self-healed corrupt `quota-notification-state.json` (one-time `.corrupt-*.bak` quarantine + `fsync` writes + 60s route-error deduplication), fixed Windows `fd` close-before-rename log trimming (`broker.log` & `quota_discrepancy.log`), cached `brokerVersion()` at startup, raised `agy.exe` pre-warm timeout to `60s`, and switched `ensure-broker.ps1` to windowless `ProcessStartInfo` (`CreateNoWindow`).

## [0.14.2] - 2026-11-26

### Fixed & Hardened

- **Generalized Unreported Model-Group Auto-Hiding & `[QUOTA]` Logging (`packages/control-center`, `packages/vscode-extension/webview`, `src/broker/server.ts`)**:
  - Automatically hide any unreported model block (`Gemini`, `Argon 4`, `Claude`) across Control Center cards, Home Activity Rings, and IDE Webview when the API returns other groups without it (restoring automatically if reported later).
  - Log unreported model groups once per state change to `broker.log` (`[QUOTA] Unreported model groups hidden...`) and Control Center's token activity list.
- **Prevent `100.00%` Rounding Illusion (`packages/shared/quota/format.ts`, `metric.ts`, `packages/control-center/src/main.js`)**:
  - Added `formatQuotaPercentage` so sub-100 values (e.g., `99.99833%`) format as `99.99%` instead of rounding up to `100.00%`.
- **PII Scrubbing & VSIX Packaging Hygiene (`.vscodeignore`, scripts, changelogs)**:
  - Removed hardcoded personal emails, local usernames, and GCP project IDs across repository scripts, docs, and changelogs, and excluded `.integrated-power/**` worktrees and test scripts from VSIX packaging.

## [0.14.1] - 2026-11-26

### Fixed & Improved

- **Weekly & 5-Hour Micro-Usage Countdown Precision (`packages/shared/quota/metric.ts`, `src/broker/server.ts`, `src/DashboardController.ts`)**:
  - Tightened dormant 100% threshold from `99.995` to `99.9999` and weekly active countdown slack from 4h to 1h so real micro-usage (e.g., `99.99833%` weekly remaining after a minimal ping) immediately shows its live countdown instead of being overwritten with `· Refreshes in 168h 0m`.
- **Bounded Broker/Discrepancy Logging & Tail Reader (`src/broker/server.ts`, `src/AgyQuotaClient.ts`, `packages/control-center/src/main.js`)**:
  - Added automatic size-bounded tail trimming for `broker.log` (2 MB → 1 MB) and `quota_discrepancy.log` (1 MB → 256 KB) using atomic temp-file replacement.
  - Optimized `GET /v1/logs` to read only the tail chunk (256 KB), added startup/active-account-change/route-error logging, and surfaced recent pre-warm events in Control Center's token activity list.

## [0.14.0] - 2026-11-26

### Added & Changed

- **Account-Centric Antigravity Banners (`packages/control-center`, `packages/vscode-extension/webview`)**:
  - Updated Control Center provider cards and Antigravity IDE sidebar sections to display the logged-in account email as the primary banner pill/header instead of hardcoded `Antigravity IDE` / `Antigravity 2.0` labels.
  - Added deduplicated account slot ordering (`Active IDE` → `Active 2.0` → remaining saved accounts) and hid unused secondary slots when fewer than two distinct accounts are present.
  - Updated pre-warm settings modal headers to display the selected account email.
- **Dynamic `Active IDE` / `Active 2.0` Status Badges & Narrow-Width Hardening**:
  - Dynamically render `Active IDE`, `Active 2.0`, `Active IDE · 2.0`, `연결됨`, or `오류` badges based on each account's live login state across Antigravity IDE and Antigravity 2.0.
  - Hardened grid column containment (`minmax(0, 1fr)`) in the IDE sidebar webview so long account emails never cause horizontal overflow at `199px`, `160px`, or `120px`.

## [0.13.0] - 2026-11-22

### Added & Fixed

- **Dynamic Antigravity IDE & Antigravity 2.0 Account Detection & Cache Invalidation**:
  - Replaced fragile regex base64 extraction in `extract-ide-auth.py` with a protobuf wire-format + recursive base64 parser and added Antigravity 2.0 `app_storage.json` / `credential-user-scope` detection (`activeIdeAccountEmail`, `activeAgy2AccountEmail`, `isIdeActive`, `isAgy2Active`).
  - Added auth-fingerprint cache invalidation across `AgyQuotaClient`, `TokenManager`, and `tokenScanner` plus `LastWritten` freshness precedence in `read-all-credentials.ps1`.
- **Dynamic Dual-Card IPCC UI & Serialized Account-Accurate Pre-warm**:
  - Removed all hardcoded email fallbacks in `control-center/src/main.js`, `DashboardController.ts`, and `broker/server.ts` while preserving both `Antigravity IDE` and `Antigravity 2.0` cards.
  - Serialized `agy.exe` pre-warms with `withAgyCredentialLock`, live `gemini:antigravity` baseline verification/restoration, and fail-closed error handling when no account is specified.
- **Antigravity 2.0 Automatic Broker Startup**:
  - Updated `packages/control-center/mcp-server.js` to launch the canonical loopback HTTP broker (`127.0.0.1:37241`) in-process when not already running, keeping MCP stdio `stdout` strictly clean.

## [0.11.5] - 2026-10-19

### Fixed & Enhanced

- **Resilient Pre-warm Quota Sourcing & Stale Timestamp Desync Fix (`src/DashboardController.ts`, `src/broker/tokenScanner.ts`, `src/broker/server.ts`)**:
  - Fixed false "requires reported quota data" skip caused by stale `lastSync` timestamps in `token_status.json` invalidating cache files even when pool measurements were completely fresh.
  - Updated `persistTokenStatusCache` to always derive `lastSync` from the latest pool measurement timestamp instead of reusing stale status properties.
  - Enhanced `cachedStatusIsFresh` and `mapCachedTokenStatus` to take the maximum timestamp across all pools and top-level fields, preventing stale cache rejections.
  - Added robust fallback in `executePrewarmRequest` to read quota percentages and reset times directly from `fivePool`/`weeklyPool` objects when top-level status properties are missing.

## [0.11.4] - 2026-10-19

### Fixed & Enhanced

- **Pre-warm Transport Timeout Fix & Non-blocking Process Dispatch (`src/broker/client.ts`, `src/broker/server.ts`)**:
  - Resolved false "timed out" UI error where the background pre-warm CLI ping actually executed successfully while the client timed out waiting for process completion.
  - Implemented early spawn acknowledgement (300ms) in `spawnPrewarm`: once the process starts cleanly with an active PID, the broker immediately confirms dispatch to the client while the ping runs to completion in the background.
  - Extended client HTTP request timeout from 5s to 15s for pre-warm and task classification requests.
  - Added `stdio: ["ignore", "ignore", "ignore"]` to AGY CLI process spawning to prevent pipe buffering and hanging on Windows.

## [0.11.3] - 2026-10-19

### Fixed & Enhanced

- **Always Express Time & Complete Removal of '· Ready' (`shared/quota/metric.ts`, `vscode-extension/webview/`, `control-center/`)**:
  - Completely replaced the ambiguous `· Ready` wording across the sidebar and control-center with clear time expressions.
  - When a window is fully charged and dormant, it now shows the full duration time (`· Refreshes in 5h 0m` / `· 5:00` for 5-hour, `· Refreshes in 168h 0m` / `· 168:00` for Weekly).
  - Maintained underlying `canPrewarm` and `isReady` boolean arbitration logic without UI string dependencies.
- **Harden Telemetry Cache Freshness & Pre-warm Availability (`src/broker/tokenScanner.ts`, `src/broker/server.ts`)**:
  - Replaced brittle `pools.every` check with `pools.some` in `cachedStatusIsFresh` to prevent a single lagging provider from discarding valid, fresh quota telemetry for all providers.
  - Preserved independent per-target freshness verification (`fiveMeasuredAt > 5m`) in `executePrewarmRequest` so stale models are cleanly skipped while fresh 100% models (such as Claude Opus and Gemini) trigger pre-warm without false "missing reported data" skips.
- **State Cache Normalization (`src/DashboardController.ts`)**:
  - Guaranteed `lastSync` and `updatedAt` timestamps are always injected into `token_status.json` on disk to ensure reliable synchronization between the IDE and background broker daemon.
- **Pre-warm Transport Timeout Fix (`src/broker/client.ts`, `src/broker/server.ts`)**:
  - Extended client HTTP request timeout from 5s to 15s for pre-warm and task classification endpoints to prevent false timeouts while the CLI dispatches.
  - Added `stdio: ["ignore", "ignore", "ignore"]` to AGY CLI process spawning to prevent pipe buffering and hanging on Windows.

## [0.11.2] - 2026-10-17

### Fixed & Enhanced

- **Independent 5-Hour & Weekly Pre-warm Operations (`shared/quota/`, `src/DashboardController.ts`, `src/broker/server.ts`, `webview/`)**:
  - Separated 5-Hour (`⚡ Pre-warm`) and Weekly (`⚡ Pre-warm (168h)`) trigger paths into dedicated UI buttons and protocol requests.
  - Required each quota window to independently satisfy 100% remaining quota and a full time window (idle state) before dispatch.
- **Fixed 4:59h Idle Recognition & Pre-warm Deadlock (`shared/quota/metric.ts`, `src/DashboardController.ts`, `src/broker/server.ts`)**:
  - Addressed provider API behavior where idle 100% quota returns `resetTime = measuredAt + 5h`, resulting in ~4:59h remaining due to telemetry polling intervals.
  - Replaced narrow 30s threshold with a 15-minute margin for 5-hour windows (`diffMs < 5h - 15m`) and a 4-hour margin for weekly windows (`diffMs < 168h - 4h`).
  - Resolved deadlock where Always prewarm mode and manual clicks were falsely blocked by recognizing idle full windows as active countdowns.
- **Dynamic Model-Agnostic Resolution Contracts (`src/broker/agyModelResolver.ts`, `src/broker/codexAppServer.ts`)**:
  - Implemented future-proof model resolution dynamically discovering active models without brittle hardcoded version strings.

## [0.11.1] - 2026-10-16

### Fixed & Enhanced

- **Dynamic AGY Model Resolution & Universal Family Fallback (`src/broker/agyModelResolver.ts`, `src/broker/server.ts`)**:
  - Dynamically discovers live models via `agy models` CLI with in-memory caching instead of hardcoding static model slugs.
  - Automatically matches family keywords (`gemini`, `claude`) and resolves lowest-resource / flash tiers, with generic model-name fallback.
  - Updated static fallbacks to active versions (`gemini-3.8-flash-low`, `claude-sonnet-5-5-low`).
  - Fixed prewarm process spawning by removing premature 250ms process kills and adopting `--print-timeout 3s` with clean exit-code handling.
- **Cross-Provider Weekly Quota Exhaustion Lock (`shared/quota/metric.ts`, `webview/main.js`, `control-center/src/main.js`)**:
  - Enforced weekly quota constraints across Gemini, Claude, and Codex/ChatGPT 5-hour windows.
  - When weekly quota reaches 0%, 5-hour window display locks to `0.00% remaining (Weekly exhausted)` with `critical` tone, disabling prewarm.
  - Updated `calculateCapacitySummary` to rank 5-hour windows by their effective ceiling, preventing 0% weekly models from erroneously winning the Best recommendation.
- **Primary Model Group Parsing (`src/TokenManager.ts`)**:
  - Prioritizes canonical model groups (`Gemini Models`) over separate preview tiers (`Gemini 4 Argon`), preventing conflicting weekly quotas from falsely causing `W Waiting`.

## [0.11.0] - 2026-10-15

### Added & Enhanced

- **First-Time User Onboarding & VSIX Integrity Verification (`GATES.md`, `scripts/test-first-run-onboarding.js`, `.vscodeignore`)**:
  - **Fixed VSIX Bundle Closure**: Resolved critical `.vscodeignore` bug where `out/broker/**` was omitted, ensuring the 1.48MB production VSIX completely packages all broker daemon runtime assets.
  - **Clean-Slate Isolation Gates**: Established 5 acceptance gates (G1~G5) verifying clean activation, automatic broker cold-start, 4 configuration center tabs, zero-CLI webview resilience, and full E2E user workflows in an isolated test environment.
  - **Permanent CI Regression**: Registered `test:onboarding` script in `package.json` and integrated into the primary `npm test` suite.
- **Configuration Center Modern Redesign (`src/ConfigurationCenter.ts`)**:
  - **Token Telemetry Guide Banner**: Added a modern glassmorphic guide card detailing exact prerequisites for real-time quota retrieval across Google Antigravity, OpenAI Codex, Anthropic Claude, and Local LLMs.
  - **Categorized Section Dividers**: Reorganized settings into clean semantic groups (*Providers & Quota*, *Agent Panels*, *Broker & System*, *Storage & Maintenance*) with pill badges.
  - **Refined Typography & Captions**: Replaced cluttered text with polished, concise single-line setting descriptions and hover transitions.
- **Unified Task Queue with Quick Add & AI Tag Classification (`src/broker/`, `webview/broker-controls.js`)**:
  - **Quick Add Task Queue**: Top-bar quick input field in the sidebar webview and global command `Integrated Power: Add Task to Queue` (`integratedPower.addTaskToQueue`), allowing users to jot down raw notes and tasks that are instantly recorded in the durable broker ledger.
  - **AI Tag Pool Matching & Generation (`POST /v1/tasks/:id/classify`, `GET /v1/tags`)**: Compares new task memos against existing historical tag pools, assigning existing tags or generating new semantic tags (`tags: [...]`) via user-chosen agent platform with robust offline heuristic fallbacks.
  - **One-Click Execution & Multi-Platform Switch Chips**: Added one-click run buttons (`[▶ Run on Codex]`) targeting AI-recommended platforms alongside instant switch chips (`[Local | Codex | Agy]`) for direct execution without extra navigation.
  - **Compact UI Strict Overflow Prevention**: Verified zero-overflow and zero dynamic `innerHTML` rendering down to 120px narrow sidebar widths.
- **Repository Architecture Cleanup & Standalone Daemon Fix (`scripts/standalone-broker.js`, `src/storagePath.ts`)**:
  - **Fixed Standalone Broker Daemon**: Fixed `TypeError: EncryptedFileLedger is not a constructor` and directory key path issues by adopting canonical `createPreferredEventLedger` and key loading with live E2E process lifecycle verification.
  - **Retired Zombie Code**: Safely retired ~96KB of unused modules (`DeadCodeManager`, `RefTransactionCoordinator`, `SerenaWasmIndexer`, `test-visual-graph-safety-guard`) and streamlined CI test chains.
  - **SSOT Path Consolidation**: Aligned `storagePath.ts` with cross-platform `platformPaths.ts` and replaced duplicate `sync_history.py` with a forwarding wrapper to the canonical extension asset.

## [0.10.1] - 2026-10-15

### Enhanced & Docs

- **Complete Overhaul of Documentation & READMEs**:
  - Overhauled repository root `README.md` and extension `README.md` with modern 4-tier system architecture diagrams, cross-platform OS path standards (Windows, macOS, Linux XDG), and clear multi-tier storage guides.
  - Published comprehensive end-user storage setup manuals: [Google Drive MCP Setup Guide](docs/guides/google-drive-mcp-setup.ko.md) and [Multi-Tier Storage Architecture Guide](docs/guides/storage-backends.ko.md).
- **Automated Open VSX CI/CD Pipeline on Tag Push**:
  - Updated `.github/workflows/publish-openvsx.yml` to trigger on both GitHub release publish events and direct Git version tags (`v*`), ensuring reliable and immediate marketplace synchronization.

## [0.10.0] - 2026-10-15

### Added & Major Features

- **Google Drive 5TB Secondary Storage Broker Integration (`src/broker/gdriveStorage.ts`, `docs/reference/google-drive-storage-broker.ko.md`)**:
  - Connected 5TB Google One Cloud Storage (user Google account) as a Tier 2 secondary cloud storage tier for the Integrated POWER broker.
  - **Option B (Drive Ingestion Service)**: Scans Google Drive `IntegratedPower/Inbox` for mobile/web Gemini notes and documents, automatically ingesting them into broker `TaskEnvelope` queues with full idempotency (`idempotencyKey: gdrive_inbox_{fileId}`) and atomic moving to `Inbox/processed`.
  - **Option C (Artifact Offloader)**: Background multi-part offloading of large local artifacts (.vsix bundles, browser QA WebP/MP4 recordings, heavy logs) to `IntegratedPower/Artifacts/{taskId}/`, preserving permanent `webViewLink` references in the broker `EventLedger` while protecting local SSD disk space.
- **Self-Contained Google Drive MCP Authenticator (`scripts/setup-gdrive-mcp.js`, `docs/guides/google-drive-mcp-setup.ko.md`)**:
  - Implemented standalone Node.js OAuth 2.0 authenticator avoiding Windows path normalization bugs (`D:\C:\...`).
  - Generated full-control scope (`https://www.googleapis.com/auth/drive`) tokens with automatic token refresh (`GoogleDriveAuth`).
  - Authored comprehensive, reproducible step-by-step setup and troubleshooting guide for external user deployment.
  - Automatically configured Antigravity IDE global `mcp_config.json` with `gdrive` MCP server entry.
- **Standalone Headless Broker & Cross-Platform Path Resolution (`src/broker/platformPaths.ts`, `scripts/standalone-broker.js`, `docs/reference/cross-platform-broker-ipcc.ko.md`)**:
  - Decoupled broker service from Antigravity IDE/VS Code into an independent daemon bound to loopback `127.0.0.1:37241`.
  - Added OS-neutral path and config resolution supporting Windows 11, macOS, and Linux (XDG Base Directory Specification).
  - Aligned with Integrated Power Control Center (IPCC, Tauri) for seamless multi-platform desktop orchestration.
- **Durable Agent-Broker Protocol & Knowledge Distillation Bridge (`src/broker/gdriveStorage.ts`, `docs/reference/durable-agent-broker-protocol.ko.md`)**:
  - Formalized durable task lifecycle accounting for agent non-autonomy, ephemeral sessions, and token exhaustion.
  - Implemented `DriveKnowledgeDistillationBridge` connecting Google Drive 5TB heavy binary offloading with GitHub/Obsidian curated text knowledge (`eggr-knowledge`) via markdown pointer links.
  - Enforced strict human-in-the-loop approval discipline and blocked autonomous agent self-approval.
- **Unlazy Completion Discipline**: Formulated and passed all acceptance gates (`GATES.md`) with live E2E Google Drive API verification (verified 5120.0 GB quota) and 5 cross-platform/durable protocol acceptance gates.

## [0.9.27] - 2026-10-14

### Fixed & Enhanced

- **5-Hour Quota Active Countdown Display at Full Capacity (`shared/quota/metric.ts`, `webview/quota-core.js`)**:
  - Resolved issue where 100% full 5-hour quota windows unconditionally displayed `· Ready` instead of showing active reset countdown times (such as `4h 35m` or `· 4:35`).
  - Updated display logic so that if an active reset time is strictly less than 5 hours (`diffMs < 5h`), the live countdown time is displayed while preserving `canPrewarm = true` and `isReady = true` for pre-warm automation.
  - Full dormant `· Ready` is now displayed only when the reset timestamp is missing, expired, or represents a full 5-hour resting state.

## [0.9.26] - 2026-10-14

### Fixed & Enhanced

- **Broker Approval Reject Route Implementation (`broker/server.ts`, `broker/broker.ts`)**:
  - Implemented missing `POST /v1/approvals/:id/reject` HTTP route in the broker server (`server.ts`), resolving the `404: not_found` error when clicking the "Reject" button on approvals (such as `budget-overage` or `external-send`).
  - Added `reject` method to `IntegratedPowerBroker` (`broker.ts`) with user decision auditing, atomic task cancellation, and approval queue removal.
  - Added `task.rejected` event replay handling in the broker ledger state recovery loop.
  - Added end-to-end regression test for approval rejection in `test-dashboard-approval-revision.js`.

## [0.9.25] - 2026-10-14

### Fixed & Enhanced

- **Webview Message ReferenceError & Broker Startup Synchronization (`webview/main.js`, `DashboardController.ts`, `DashboardProvider.ts`, `extension.ts`)**:
  - Fixed critical `ReferenceError: optionalNumber is not defined` inside `normalizeUsageSummary` in `webview/main.js` which caused the webview's `state` message listener to crash upon receiving `claudeDirectUsage`, leaving the UI permanently frozen in a `05:17 PM` skeleton state.
  - Promoted `optionalNumber` helper to outer scope and wrapped the entire webview message listener with try/catch to ensure resilient state handling.
  - Handled broker startup grace period in `DashboardController.refreshBrokerControls()`: suppressed premature red `Integrated Power broker is not started` error when the background broker server is still starting up.
  - Linked `brokerController.start()` completion in `extension.ts` to automatically refresh broker controls, quota settings, and dashboard state once the broker port becomes available.

## [0.9.24] - 2026-10-14

### Fixed & Enhanced

- **Webview Infinite Loading & Refresh Hang Resolution (`DashboardController.ts`, `DashboardProvider.ts`, `webview/main.js`)**:
  - Fixed `DashboardController.mergeTokenStatus` discarding previous token metrics when newly polled partial status had undefined percentages, preventing token status from resetting to empty skeleton state during refresh.
  - Added startup disk cache restoration from `token_status.json` so valid quota capacity and broker tasks display immediately upon webview mount without skeleton flicker.
  - Eliminated deadlock/hang in webview `ready` and `refresh` message handlers by decoupling serial await chains into independent asynchronous pipelines and publishing initial `brokerState` immediately on mount.
  - Added `isTokenRefreshing` mutex and protected against `tokenRefreshGeneration` race conditions where active quota fetches were discarded by rapid background polling ticks.

## [0.9.23] - 2026-10-14

### Fixed & Enhanced

- **Pre-warm 100% Ready Window Activation & Button Fix (`shared/quota/metric.ts`, `DashboardController.ts`, `webview/quota-core.js`)**:
  - Eliminated the erroneous `resetTime > Date.now()` and `hasActiveFutureCountdown` blocker that falsely treated fully refilled 100% quota windows as actively recharging, restoring the `[⚡ Pre-warm]` button to active status when capacity is full.
  - Resolved `once` pre-warm mode failing to trigger and remaining stuck without reverting to `click`: auto-prewarm evaluation cleanly dispatches on 100% Ready windows and automatically reverts target mode to `click` upon dispatch.
  - Added timestamp fallback guards (`updatedAt` / `lastSync`) in `getPrewarmEligibility` and broker prewarm request execution, preventing false rejection when individual quota pool measurement timestamps are coalescing.
  - Preserved `quotaPools` collection through `DashboardController.mergeTokenStatus` to protect telemetry metadata.

## [0.9.22] - 2026-10-13

### Added & Enhanced

- **Antigravity IDE Trajectory & Chat History Auto-Recovery (`AntigravityHistorySync.ts`, `sync_history.py`)**:
  - Automatically recovers and synchronizes missing Antigravity IDE conversation history and session trajectories from local brain logs and checkpoints into VS Code/Antigravity storage.
  - Protobuf Wire Spec compliant reconstruction of `antigravityTrajectorySummaries` in LevelDB storage.
  - Periodic background sync and real-time brain directory watcher with host platform guard (`isAntigravityHost`).
- **Configuration Center Force Sync Button (`ConfigurationCenter.ts`, `configurationModel.ts`)**:
  - Added dedicated "대화 기록 강제 동기화 (Force Sync History)" button to both Overview and Dashboard tabs in the Configuration Center.
  - Host environment guard ensures the sync button and status feedback are exclusively active in Antigravity IDE while cleanly hidden in standard VS Code hosts.

## [0.9.8] - 2026-10-10

### Fixed & Enhanced

- **Compact Sidebar Overflow Prevention & Multi-Line Label Elimination**:
  - Removed overflowing multi-line text label (`⚡ Pre-warm:`) from model section headers, replacing it with an ultra-compact icon and responsive segmented button controls.
  - Implemented 3-stage responsive text tokens (`.text-full`, `.text-medium`, `.text-short`: `Click`/`Once`/`Always` -> `Clk`/`1x`/`Alw`) to ensure zero horizontal clipping even on narrow sidebars (< 160px).
  - Fixed false-positive pre-warm target mapping so non-rolling windows (such as `Claude (API & CLI)` and GPU monitors) never display irrelevant pre-warm controls.
  - Added repository guideline in `AGENTS.md` and detailed reference in `docs/reference/compact-ui-overflow-prevention.ko.md` with automated regression tests in `scripts/test-compact-ui.js`.

## [0.9.7] - 2026-10-10

### Fixed & Enhanced

- **Model-Specific Independent Pre-Warm Modes**: Added independent automation mode controls (`Click`, `Once`, `Always`) for Gemini, Claude, and ChatGPT embedded directly into each model's section header row.
- **Accurate Real-Time Reset Countdown**: Restored real server-calculated refresh countdown display (`Refreshes in Xh Ym`) on 100% quota windows instead of masking it with static `Ready` text.
- **Genuine Provider Probe & Live Telemetry Refresh**: Replaced premature process abortion and hardcoded 5-hour local timestamp injection with genuine CLI probe execution and immediate live provider telemetry synchronization.
- **Gemini Weekly Quota Calculation Fix**: Fixed false-positive weekly quota exhaustion bug where Gemini percentage-only telemetry was incorrectly evaluated as 0% exhausted due to zero absolute token counters.
- **Settings Persistence**: Added `prewarmModeGemini`, `prewarmModeClaude`, and `prewarmModeChatGPT` configuration options.

## [0.9.5] - 2026-10-09

### Changed & Fixed

- Official Open VSX Registry marketplace release of the 3-mode Pre-warm quota optimization (`click`, `once`, `always`).
- Integrated automated GitHub Actions CI/CD pipeline for Open VSX with OIDC Trusted Publishing and PAT authentication fallback.
- Synchronized Control Center and Webview runtime footers and version manifests across both monorepo and standalone repositories.

## [0.9.4] - 2026-10-08

### Added

- **3-Mode Quota Pre-Warm Strategy** (`click`, `once`, `always`):
  - Pre-warm window activation: triggers an instantaneous cancellation ping on idle 100% quota windows to arm the 5-hour recharge cycle early while retaining >99.9% token capacity.
  - Three user-selectable automation modes:
    - `click`: On-demand manual trigger via the UI toolbar.
    - `once`: Automatically arms the 5-hour countdown once on initial ready state, then returns to manual mode.
    - `always`: Continuously monitors and arms fresh 100% quota windows with strict throttle protection.
  - Pre-warm interactive UI toolbar with live state badges (`Ready`, `Armed`, `Prewarming...`, `Success`, `Error`) and mode switcher in both Extension Webview and Control Center.
- Added `integratedPower.quota.prewarmMode` configuration property in `package.json`.

### Changed & Fixed

- **Hardened Lowest / Strongest Capacity Metric**:
  - Filtered out unauthenticated (`unauthenticated`, `offline`, `disabled`) and viewConfig-hidden providers from `calculateCapacitySummary`.
  - Prevents logged-out or disabled services from falsely reporting as 0% "Lowest" remaining quota.
- **Phantom Countdown Elimination**:
  - Quota windows at 100% capacity no longer display active countdown timers prior to user activity, showing `Ready` and arming the Pre-warm trigger instead.
- Cross-app synchronization and DOM XSS verification between VS Code extension and standalone Control Center.

## [0.9.3] - 2026-10-08

### Changed

- Revamped marketplace documentation: placed Quick Start, Open VSX installation instructions, and core real-world use cases at the top of the README.
- Preserved complete deep-dive technical architecture, security boundaries, and runtime specifications in the dedicated reference section.
- Synchronized Open VSX package metadata and release distribution assets.

## [0.9.2] - 2026-10-08

### Added

- Added per-window 100% full recharge notifications for 8 distinct targets:
  - Antigravity IDE Gemini (5-Hour & Weekly)
  - Antigravity IDE Claude (5-Hour & Weekly)
  - ChatGPT / Codex (5-Hour & Weekly)
  - Anthropic Claude Direct (5-Hour & Weekly)
- Configurable notification settings in settings (`integratedPower.notifications.*`) allowing users to toggle notifications per target.

### Changed

- Aligned publisher and extension identity to `EggR0` / `EggR0.integrated-power` for Open VSX verified publisher compatibility.
- Standardized quota model labels under Antigravity IDE: simplified to `Gemini` and `Claude` without version number noise.
- Hardened compact UI layout to prevent line wraps and overflow when reset hours are 2-3 digits (e.g. `151h`).
- Standardized time and minute formatting across full, medium, and compact webview displays.
- Strengthened shared quota calculation logic (`shared/quota`) and verified parity across webview and desktop control-center.
- Hardened local LLM probe stability, GPU caching, and shared capacity summary.

## [0.7.4] - 2026-07-28

### Changed

- Bundled the Win11 Knowledge setup, route, and save tools in the extension so
  Configuration Center no longer requires a separate environment-bootstrap
  installation.
- Added a non-overwriting Obsidian scaffold and deterministic routing policy
  for Inbox, Projects, reusable Knowledge, Areas, and Templates.
- Made user-owned Knowledge `main` the canonical global store and prohibited
  task-named Knowledge branches in the installed rules and save commands.
- Added current Knowledge branch, routing-policy, and remaining agent-branch
  diagnostics to Configuration Center.

## [0.7.3] - 2026-07-28

### Changed

- Changed the managed Antigravity IDE plugin and skill identity to
  `ip-orchestrator-plugin` and `ip-orchestrator`.
- Added exact-path, non-destructive migration from recognized
  `eggr-orchestrator` and `codex-orchestrator` installations.
- Moved the default product state root to
  `%LOCALAPPDATA%\IntegratedPower\state`; legacy state is copied once without
  deleting the old directory.
- Made Configuration Center environment refresh re-read the live Windows
  user/system PATH and standard CLI install locations, so newly installed
  GitHub CLI can be detected without restarting the IDE.
- Added GitHub login/remote detection and an explicit Knowledge `origin`
  reconfiguration action.
- Clarified which dependencies are optional and separated the non-mutating
  Knowledge setup wizard from automatic `save-agent-worklog` synchronization.
- Expanded the Configuration Center and README explanations of why Dashboard,
  Integrated Orchestrator, and Private Git Knowledge are separate.

All notable user-facing changes to Integrated Power are recorded here.

## [0.7.2] - 2026-07-28

### Changed

- Adopted `EggR` as the publisher and `EggR.integrated-power` as the extension
  identity.
- Moved the public repository to `EggR0/integrated-power`.
- Removed release numbers and review-state wording from the packaged README so
  routine GitHub documentation changes do not become stale marketplace text.

## [0.7.1] - 2026-07-28

### Changed

- Adopted `integratedpower.integrated-power` as the canonical extension ID
  before the first marketplace publication.

## [0.7.0] - 2026-07-28

Planned as the first Open VSX public release.

### Changed

- Adopted the Integrated Power product and publisher display name.
- Renamed the user-facing orchestration component to Integrated Orchestrator
  while retaining `eggr-orchestrator` as its compatibility identifier.
- Clarified that Open VSX is a distribution channel and Antigravity IDE on
  Windows 11 is the initial supported runtime.
- Added public licensing, commercial licensing, security, privacy and support
  boundaries.

### Security

- On Windows, the Dashboard continues to read the signed-in user's local Agy
  credential in a local process and query the usage API.
- Actual Agy access-token and refresh-token values are not written to Integrated
  Power settings, logs or the public repository.
- Users may also inspect Agy usage directly with the official TUI `/usage`
  command.
- Public packages contain no user Knowledge data, conversations, credentials,
  private remotes, developer paths or operational records.
- Integrated Power does not create, append to or replace `GEMINI.md`.

## [0.6.0] - 2026-07-27

Internal Windows 11 stabilization release.

### Added

- A safe Configuration Center for Dashboard, Orchestrator and user-owned
  Private Git Knowledge, with independent setup and installation lifecycles.
- Hardware-aware local LLM candidate selection using VRAM, Compute Capability,
  backend constraints, installed model evidence and user override policy.
- Orchestrator installation planning, ownership checks, backup, atomic
  activation, rollback and idempotent reinstall behavior.

### Changed

- Restricted plugin discovery and migration to known Antigravity IDE plugin
  roots instead of searching user directories recursively.
- Preserved `eggr-orchestrator` and `eggr-orchestrator-plugin` as machine
  identifiers.

### Security

- Blocked replacement of unrecognized same-name plugin directories.
- Removed `GEMINI.md` creation and replacement from the extension lifecycle.
- Kept developer Knowledge, credentials, user paths and private remotes out of
  distributable artifacts.
