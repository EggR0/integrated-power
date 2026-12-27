/**
 * Cross-program quota settings shared by the VSIX webview and the
 * control-center desktop UI. Holds the schema + defaults + a merge helper.
 *
 * Persistence is intentionally NOT here: the webview stores via VSIX
 * configuration, the control-center via localStorage. Each program reads
 * its own store and runs it through `mergeQuotaSettings` so the two stay
 * behavior-identical for the keys they share.
 */

import { type PrewarmMode, normalizePrewarmMode } from "./prewarm";

export interface AccountPrewarmModes {
  antigravity?: PrewarmMode;
  argon?: PrewarmMode;
  opus?: PrewarmMode;
}

export interface WeeklyPrewarmModes {
  antigravity: PrewarmMode;
  opus: PrewarmMode;
  codex: PrewarmMode;
}

export interface AccountWeeklyPrewarmModes {
  antigravity?: PrewarmMode;
  opus?: PrewarmMode;
}

export interface QuotaSettings {
  /** Background poll interval in milliseconds. */
  pollIntervalMs: number;
  /** Emit a one-time "100% full" notification + chime when all pools refill. */
  notifyOnFull: boolean;
  /** 5-hour quota pre-warm automation mode: click (manual), once (arm once), or always (continuous). */
  prewarmMode: PrewarmMode;
  /** Per-target extension used by the canonical broker settings API (5-hour window). */
  prewarmModes: { antigravity: PrewarmMode; argon?: PrewarmMode; opus: PrewarmMode; codex: PrewarmMode };
  /** Per-account Antigravity 5-hour pre-warm overrides configured from IPCC (keyed by lowercase email). */
  accountPrewarmModes?: Record<string, AccountPrewarmModes>;
  /** Per-target weekly pre-warm automation mode (168-hour window). */
  weeklyPrewarmModes?: WeeklyPrewarmModes;
  /** Per-account Antigravity weekly pre-warm overrides configured from IPCC (keyed by lowercase email). */
  accountWeeklyPrewarmModes?: Record<string, AccountWeeklyPrewarmModes>;
  /** Existing per-target/per-window notification switches, keyed without the `notifications.` prefix. */
  notifications: Record<string, boolean>;
}

export const QUOTA_NOTIFICATION_DEFAULTS: Readonly<Record<string, boolean>> = Object.freeze({
  antigravityGemini5h: true,
  antigravityGeminiWeekly: true,
  antigravityClaude5h: true,
  antigravityClaudeWeekly: true,
  chatgpt5h: true,
  chatgptWeekly: true,
  claude5h: true,
  claudeWeekly: true,
});

export const MIN_POLL_INTERVAL_MS = 1000;
export const MAX_POLL_INTERVAL_MS = 60000;
export const DEFAULT_POLL_INTERVAL_MS = 5000;

export const QUOTA_SETTINGS_DEFAULTS: Readonly<QuotaSettings> = Object.freeze({
  pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  notifyOnFull: true,
  prewarmMode: "click",
  prewarmModes: Object.freeze({ antigravity: "click", argon: "click", opus: "click", codex: "click" }),
  accountPrewarmModes: Object.freeze({}),
  weeklyPrewarmModes: Object.freeze({ antigravity: "click", opus: "click", codex: "click" }),
  accountWeeklyPrewarmModes: Object.freeze({}),
  notifications: QUOTA_NOTIFICATION_DEFAULTS,
});

export function clampPollInterval(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_POLL_INTERVAL_MS;
  return Math.min(Math.max(Math.round(number), MIN_POLL_INTERVAL_MS), MAX_POLL_INTERVAL_MS);
}

/**
 * Normalizes per-account pre-warm overrides into lowercase-email keyed objects,
 * keeping only valid recognized target keys and omitting empty entries.
 */
export function normalizeAccountPrewarmModes(raw: unknown): Record<string, AccountPrewarmModes> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, AccountPrewarmModes> = {};
  for (const [rawEmail, rawModes] of Object.entries(raw as Record<string, unknown>)) {
    const email = rawEmail.trim().toLowerCase();
    if (!email || !rawModes || typeof rawModes !== "object" || Array.isArray(rawModes)) continue;
    const modeObj = rawModes as Record<string, unknown>;
    const normalized: AccountPrewarmModes = {};
    if (modeObj.antigravity !== undefined) normalized.antigravity = normalizePrewarmMode(modeObj.antigravity);
    if (modeObj.argon !== undefined) normalized.argon = normalizePrewarmMode(modeObj.argon);
    if (modeObj.opus !== undefined) normalized.opus = normalizePrewarmMode(modeObj.opus);
    if (Object.keys(normalized).length > 0) {
      result[email] = { ...(result[email] || {}), ...normalized };
    }
  }
  return result;
}

/**
 * Normalizes per-account weekly pre-warm overrides into lowercase-email keyed objects,
 * keeping only valid recognized target keys (`antigravity`, `opus`) and omitting empty entries.
 */
export function normalizeAccountWeeklyPrewarmModes(raw: unknown): Record<string, AccountWeeklyPrewarmModes> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, AccountWeeklyPrewarmModes> = {};
  for (const [rawEmail, rawModes] of Object.entries(raw as Record<string, unknown>)) {
    const email = rawEmail.trim().toLowerCase();
    if (!email || !rawModes || typeof rawModes !== "object" || Array.isArray(rawModes)) continue;
    const modeObj = rawModes as Record<string, unknown>;
    const normalized: AccountWeeklyPrewarmModes = {};
    if (modeObj.antigravity !== undefined) normalized.antigravity = normalizePrewarmMode(modeObj.antigravity);
    if (modeObj.opus !== undefined) normalized.opus = normalizePrewarmMode(modeObj.opus);
    if (Object.keys(normalized).length > 0) {
      result[email] = { ...(result[email] || {}), ...normalized };
    }
  }
  return result;
}

/**
 * Merge a partial, possibly-untrusted settings object (from localStorage or
 * a remote payload) over the defaults, coercing each field to its type.
 */
export function mergeQuotaSettings(partial: Partial<QuotaSettings> | null | undefined): QuotaSettings {
  const source = partial && typeof partial === "object" ? partial : {};
  const legacyMode = normalizePrewarmMode((source as Record<string, unknown>).prewarmMode);
  const sourceModes = (source as Record<string, unknown>).prewarmModes;
  const modes = sourceModes && typeof sourceModes === "object" ? sourceModes as Record<string, unknown> : {};
  const sourceWeeklyModes = (source as Record<string, unknown>).weeklyPrewarmModes;
  const weeklyModes = sourceWeeklyModes && typeof sourceWeeklyModes === "object" ? sourceWeeklyModes as Record<string, unknown> : {};
  const sourceNotifications = (source as Record<string, unknown>).notifications;
  const notifications = sourceNotifications && typeof sourceNotifications === "object" ? sourceNotifications as Record<string, unknown> : {};
  const prewarmModes = {
    antigravity: normalizePrewarmMode(modes.antigravity ?? legacyMode),
    argon: normalizePrewarmMode(modes.argon ?? legacyMode),
    opus: normalizePrewarmMode(modes.opus ?? legacyMode),
    codex: normalizePrewarmMode(modes.codex ?? legacyMode),
  };
  const weeklyPrewarmModes: WeeklyPrewarmModes = {
    antigravity: normalizePrewarmMode(weeklyModes.antigravity),
    opus: normalizePrewarmMode(weeklyModes.opus),
    codex: normalizePrewarmMode(weeklyModes.codex),
  };
  return {
    pollIntervalMs: clampPollInterval(source.pollIntervalMs),
    notifyOnFull: typeof source.notifyOnFull === "boolean" ? source.notifyOnFull : QUOTA_SETTINGS_DEFAULTS.notifyOnFull,
    prewarmMode: prewarmModes.antigravity,
    prewarmModes,
    accountPrewarmModes: normalizeAccountPrewarmModes((source as Record<string, unknown>).accountPrewarmModes),
    weeklyPrewarmModes,
    accountWeeklyPrewarmModes: normalizeAccountWeeklyPrewarmModes((source as Record<string, unknown>).accountWeeklyPrewarmModes),
    notifications: Object.fromEntries(Object.entries(QUOTA_NOTIFICATION_DEFAULTS).map(([key, defaultValue]) => [
      key,
      typeof notifications[key] === "boolean" ? notifications[key] as boolean : defaultValue,
    ])),
  };
}
