# ADR: Native session monitor for five local AI tools

Status: Accepted for staging implementation

## Context

The monitor must read actual local session stores for Codex Desktop, Antigravity 2.0, Antigravity IDE, agy CLI, and Hermes. It must not use Git hooks, manual exports, network interception, credentials, or writes into the source stores. Its output is a small structured review record for local Qwen and user-owned Obsidian/project notes.

## Decision

Implement `tools/ai-ops` with Python standard library adapters and read-only access to native files/databases. Stable session IDs derive from store identity and native session identity; overlapping Antigravity roots deduplicate on the native conversation ID. Antigravity `extract_session_info()` and the monitor share `read_session_metadata()` and `read_transcript_events()` from the canonical history asset; the monitor additionally uses `read_session_steps()`. Union brain transcript and conversation DB IDs, preserve transcript-first JSONL events, add DB-only steps, and watch DB plus WAL changes. The monitor never calls sync/recovery/migration entrypoints. Codex's existing reader only covers quota events, so the thin JSONL adapter remains necessary. Only an evidenced native terminal identity starts the configurable result-audit grace period (1800 seconds by default); a new task/activity clears an unstarted deadline. Do not infer task completion from an idle timeout or a `DONE`-named tool. Running/approval-waiting broker work is ineligible; unlinked sessions without terminal evidence remain `종료 미확인`. Keep queue rows durable while a verdict is reviewed and destinations are written; cache a valid verdict before note delivery, acknowledge it after durable delivery, then remove only acknowledged IDs from a fresh queue snapshot. IPCC and IDE expose the same sanitized session/review projection and share settings via the installed monitor config. Install/start/pause/remove operations go through an explicit, fixed native action allowlist and the existing scheduler scripts. Keep the review endpoint unset by default; when explicitly configured, use the existing PowerShell selector and invocation runner. No downloads or server restarts.

## Automatic routing contract

The existing explicit `provider` API remains authoritative when supplied. For `auto`, the broker filters provider/model candidates by actual availability, task scope, privacy and spend approvals, budget, context eligibility, and known model capability. The selected local model is an exact selector-verified ID passed into the existing PowerShell runner. Ranking records measured/estimated prompt size, candidate context, fresh quota/usage, task difficulty, and historical model performance where those values exist; unknown values remain unknown. Invalid or empty decisions fail closed and never fall through to an arbitrary provider.

IPCC and IDE management call only the fixed `manage.ps1` action allowlist from an explicit native host gesture. That script delegates register/start/pause/resume/remove to the D-drive `install.ps1`/`uninstall.ps1` and edits only the installed monitor config. The package copier carries the same source assets into both hosts; packaging itself does not install or register anything.

## Reuse and rejected candidates

- Reuse Codex's observed JSONL event envelope because no full conversation reader exists; do not mistake the quota-only TokenManager scan for a turn reader. Reuse `read_session_metadata()` and `read_transcript_events()` in `packages/vscode-extension/assets/antigravity/sync_history.py`, including its `parse_protobuf` and URI handling. Do not invoke sync, recovery, migration, or filesystem mutation functions.
- Use Hermes' native SQLite store rather than installing a profile wrapper or exporting conversations.
- Reject Git hooks and manual exports because they miss work and require user workflow changes.
- Reject network interception because TLS does not expose accurate prompts/tokens and can expose secrets.
- Reject third-party database/model SDKs: Python stdlib provides JSONL, SQLite, HTTP loopback, filesystem locking, hashing, and atomic replacement with no new dependency/licence surface.
- Reject a second model selector or direct GPU/device selection. The existing PowerShell authority preserves Qwen preference, VRAM/compute capability, CPU offload, consent, timeout, metrics, coalescing, GPU identity, and privacy rules.

## Compatibility and privacy

Python 3.10+ stdlib only; UTF-8 JSON/JSONL and SQLite read-only URI. Keep source session stores read-only. The endpoint is unset by default and no network request is made until the user explicitly configures it. Loopback retains existing auto/local selection. A non-loopback endpoint additionally requires an exact configured `local_model` ID present in `/v1/models`; run it through `Select-LocalLLMModel.ps1` with installed-only, `user_default`, vLLM provider, and hardware detection disabled, then pass that exact ID to `Invoke-vLLMJob.ps1` with direct no-proxy curl mode, JSON response format, thinking enabled, and an 8192-token output allowance. For JSON reviews above 2048 tokens, reserve `MaxTokens - 2048` for thinking so at least 2048 remain available for the final JSON. Missing model evidence remains pending instead of selecting a fallback. No secrets or credentials are read. Obsidian writes are append-only to D-drive targets; project `Docs/AI_WORKLOG.md` writes skip non-D-drive projects.

## Regression evidence

`tools/ai-ops/tests/test_monitor.py` specifies queue snapshot/concurrent append and cached-verdict retry behavior, Antigravity transcript/DB merge and DB-only steps, source/model attribution, WAL signature invalidation, transient read retry, stable identifiers, lifecycle timing, and durable per-destination writes. Tests were not run per user instruction.

## Automatic Broker routing contract

The existing explicit provider remains authoritative when supplied. Automatic routing filters candidates by real availability, task privacy/scope, spend consent and budget before ranking. The local candidate/model comes from the existing selector and installed model registry, then the exact validated model is passed to the existing worker runner. Prompt/context size is a labeled estimate when no exact local tokenizer evidence exists; candidate context hints, task-specific selector strength, hardware fit and historical metrics are included when present, while missing quota/performance/context evidence stays unknown. Invalid or empty decisions fail closed and do not fall through to an arbitrary provider.
