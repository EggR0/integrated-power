/**
 * Pure quota-schedule evaluation for Hub Todos.
 *
 * Zero Node or DOM dependencies so both the broker and UI can share
 * normalization and schedule evaluation rules.
 */

import type {
  HubTodoItem,
  TodoPreferredProvider,
  TodoSchedulePolicy,
} from "./types";

export type ConcreteDispatchProvider =
  | "openai.codex.app"
  | "google.antigravity.ide"
  | "local.openai-compatible";

export interface ProviderWindowQuotaSnapshot {
  pct?: number;
  resetIso?: string;
  resetMs?: number;
  measuredMs?: number;
  isFresh: boolean;
}

export interface TodoScheduleEvalContext {
  nowMs: number;
  availableProviders: ReadonlySet<string>;
  busyProviders: ReadonlySet<string>;
  autoDispatchEnabled: boolean;
}

export interface TodoScheduleDecision {
  shouldDispatch: boolean;
  resolvedProvider?: ConcreteDispatchProvider;
  reason: string;
  waitUntil?: string;
  pauseSchedule?: boolean;
}

const VALID_POLICIES = new Set<TodoSchedulePolicy>([
  "manual",
  "immediate",
  "next_5h_reset",
  "next_weekly_reset",
  "when_quota_available",
]);

const VALID_PROVIDERS = new Set<TodoPreferredProvider>([
  "auto",
  "openai.codex.app",
  "google.antigravity.ide",
  "local.openai-compatible",
]);

const FRESH_QUOTA_WINDOW_MS = 5 * 60_000;
const RESET_GRACE_MS = 15_000;

export function normalizeTodoSchedulePolicy(raw: unknown): TodoSchedulePolicy {
  const value = typeof raw === "string" ? raw.trim() : "";
  return VALID_POLICIES.has(value as TodoSchedulePolicy)
    ? (value as TodoSchedulePolicy)
    : "manual";
}

export function normalizeTodoPreferredProvider(raw: unknown): TodoPreferredProvider {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "codex") return "openai.codex.app";
  if (value === "antigravity" || value === "agy") return "google.antigravity.ide";
  if (value === "local") return "local.openai-compatible";
  return VALID_PROVIDERS.has(value as TodoPreferredProvider)
    ? (value as TodoPreferredProvider)
    : "auto";
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

function normalizeQuotaPct(raw: unknown): number | undefined {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return undefined;
  if (n < 0 || n > 100) return undefined;
  return n;
}

export function extractProviderWindowQuota(
  tokenSnapshot: any,
  provider: "openai.codex.app" | "google.antigravity.ide",
  windowType: "5h" | "weekly",
  nowMs = Date.now(),
): ProviderWindowQuotaSnapshot {
  if (!tokenSnapshot || typeof tokenSnapshot !== "object") {
    return { isFresh: false };
  }

  const prefix = provider === "openai.codex.app" ? "codex" : "antigravity";
  const pools = Array.isArray(tokenSnapshot.quotaPools) ? tokenSnapshot.quotaPools : [];
  const poolId = windowType === "weekly" ? `${prefix}.weekly` : `${prefix}.5h`;
  const durationMins = windowType === "weekly" ? 10080 : 300;
  const pool = pools.find((p: any) =>
    p?.id === poolId || (windowType === "5h" && p?.id === `${prefix}.default`) || (p?.provider === prefix && p?.windowDurationMins === durationMins)
  );

  const pctKey = windowType === "weekly" ? `${prefix}WeeklyPercentage` : `${prefix}Percentage`;
  const resetKey = windowType === "weekly" ? `${prefix}WeeklyResetTime` : `${prefix}ResetTime`;

  const pct = normalizeQuotaPct(tokenSnapshot[pctKey]) ?? normalizeQuotaPct(pool?.remainingPercentage);
  const resetRaw = tokenSnapshot[resetKey] ?? pool?.resetTime;
  const resetIso = typeof resetRaw === "string" && resetRaw.trim() ? resetRaw.trim() : undefined;
  const resetMs = parseTimestampMs(resetIso);
  const measuredMs = parseTimestampMs(pool?.measuredAt)
    ?? parseTimestampMs(tokenSnapshot.lastSync)
    ?? parseTimestampMs(tokenSnapshot.updatedAt)
    ?? parseTimestampMs(tokenSnapshot.directUsage?.lastMeasuredAt);

  const isFresh = pct !== undefined
    && measuredMs !== undefined
    && measuredMs <= nowMs + 60_000
    && nowMs - measuredMs <= FRESH_QUOTA_WINDOW_MS;

  return { pct, resetIso, resetMs, measuredMs, isFresh };
}

export function captureScheduleBaseline(
  tokenSnapshot: any,
  preferredProvider: TodoPreferredProvider,
  schedulePolicy: TodoSchedulePolicy,
  nowMs = Date.now(),
): { scheduledBaselineResetAt?: string; scheduledBaselinePct?: number } {
  if (schedulePolicy !== "next_5h_reset" && schedulePolicy !== "next_weekly_reset") {
    return {};
  }
  if (preferredProvider === "local.openai-compatible") {
    return {};
  }
  const cloudProvider: "openai.codex.app" | "google.antigravity.ide" =
    preferredProvider === "google.antigravity.ide" ? "google.antigravity.ide" : "openai.codex.app";
  const windowType = schedulePolicy === "next_weekly_reset" ? "weekly" : "5h";
  const snap = extractProviderWindowQuota(tokenSnapshot, cloudProvider, windowType, nowMs);
  return {
    scheduledBaselineResetAt: snap.resetIso,
    scheduledBaselinePct: snap.pct,
  };
}

export function evaluateTodoSchedule(
  todo: HubTodoItem,
  tokenSnapshot: any,
  ctx: TodoScheduleEvalContext,
): TodoScheduleDecision {
  if (!ctx.autoDispatchEnabled) {
    return { shouldDispatch: false, reason: "자동 스케줄이 일시중지되었습니다." };
  }
  if (todo.status !== "ready") {
    return { shouldDispatch: false, reason: "배당 준비 상태가 아닙니다." };
  }
  const policy = normalizeTodoSchedulePolicy(todo.schedulePolicy);
  if (policy === "manual") {
    return { shouldDispatch: false, reason: "수동 배당 모드" };
  }
  if ((todo.dispatchAttempts ?? 0) >= 3) {
    return {
      shouldDispatch: false,
      pauseSchedule: true,
      reason: "실행 실패 3회 초과로 자동 예약을 일시중지했습니다.",
    };
  }
  const nextRetryMs = parseTimestampMs(todo.dispatchNextAttemptAt);
  if (nextRetryMs !== undefined && nextRetryMs > ctx.nowMs) {
    return {
      shouldDispatch: false,
      waitUntil: todo.dispatchNextAttemptAt,
      reason: "실패 후 재시도 백오프 대기 중입니다.",
    };
  }

  // Strictly local privacy firewall: never route to cloud providers.
  if (todo.privacyTier === "strictly_local") {
    if (!ctx.availableProviders.has("local.openai-compatible")) {
      return { shouldDispatch: false, reason: "로컬 전용 작업이지만 로컬 LLM이 오프라인입니다." };
    }
    if (ctx.busyProviders.has("local.openai-compatible")) {
      return { shouldDispatch: false, reason: "로컬 LLM이 다른 작업을 실행 중입니다." };
    }
    return {
      shouldDispatch: true,
      resolvedProvider: "local.openai-compatible",
      reason: policy === "next_5h_reset" || policy === "next_weekly_reset"
        ? "로컬 전용 작업(프라이버시 격리) — 즉시 로컬 실행"
        : "로컬 전용 작업 실행 가능",
    };
  }

  const preferred = normalizeTodoPreferredProvider(todo.preferredProvider);
  let candidates: ConcreteDispatchProvider[] = [];
  if (preferred === "auto") {
    candidates = ["openai.codex.app"];
    if (todo.allowManualCredit) candidates.push("google.antigravity.ide");
    candidates.push("local.openai-compatible");
  } else if (preferred === "google.antigravity.ide") {
    if (!todo.allowManualCredit) {
      return {
        shouldDispatch: false,
        reason: "Antigravity 실행은 수동 크레딧 허용(#agya 또는 옵션)이 필요합니다.",
      };
    }
    candidates = ["google.antigravity.ide"];
  } else if (preferred === "openai.codex.app") {
    candidates = ["openai.codex.app"];
  } else {
    candidates = ["local.openai-compatible"];
  }

  const availableCandidates = candidates.filter((p) => ctx.availableProviders.has(p));
  if (!availableCandidates.length) {
    return { shouldDispatch: false, reason: "사용 가능한 대상 에이전트가 없습니다." };
  }

  let sawBusyCandidate = false;
  let sawUnapprovedCloud = false;
  let lastWaitReason = "";
  let lastWaitUntil: string | undefined;

  for (const candidate of availableCandidates) {
    if (ctx.busyProviders.has(candidate)) {
      sawBusyCandidate = true;
      continue;
    }

    if (candidate === "local.openai-compatible") {
      if ((policy === "next_5h_reset" || policy === "next_weekly_reset") && preferred !== "local.openai-compatible") {
        // User explicitly asked to wait for cloud 5h/weekly reset; do not silently downgrade to local.
        continue;
      }
      return {
        shouldDispatch: true,
        resolvedProvider: "local.openai-compatible",
        reason: preferred === "local.openai-compatible" ? "로컬 LLM 즉시 실행" : "클라우드 쿼터 부족으로 로컬 LLM 폴백 실행",
      };
    }

    if (todo.autoExecuteApproved !== true) {
      sawUnapprovedCloud = true;
      continue;
    }

    const fiveHour = extractProviderWindowQuota(tokenSnapshot, candidate, "5h", ctx.nowMs);
    const weekly = extractProviderWindowQuota(tokenSnapshot, candidate, "weekly", ctx.nowMs);
    const providerLabel = candidate === "openai.codex.app" ? "Codex" : "Antigravity";

    if (policy === "immediate" || policy === "when_quota_available") {
      const minPct = todo.minQuotaPct ?? (policy === "immediate" ? 15 : 20);
      if (!fiveHour.isFresh || fiveHour.pct === undefined) {
        lastWaitReason = `${providerLabel} 최신 5시간 쿼터 확인 대기 중`;
        continue;
      }
      if (weekly.pct !== undefined && weekly.pct <= 5) {
        lastWaitReason = `${providerLabel} 주간 쿼터 부족 (${weekly.pct.toFixed(0)}%)`;
        continue;
      }
      if (fiveHour.pct < minPct) {
        lastWaitReason = `${providerLabel} 5시간 쿼터 ${minPct}% 이상 회복 대기 중 (현재 ${fiveHour.pct.toFixed(0)}%)`;
        lastWaitUntil = fiveHour.resetIso;
        continue;
      }
      return {
        shouldDispatch: true,
        resolvedProvider: candidate,
        reason: `${providerLabel} 쿼터 충족 (${fiveHour.pct.toFixed(0)}%)`,
      };
    }

    // Reset-window scheduled dispatch: next_5h_reset / next_weekly_reset
    const isWeekly = policy === "next_weekly_reset";
    const windowSnap = isWeekly ? weekly : fiveHour;
    const windowLabel = isWeekly ? "주간" : "5시간";
    const minPct = todo.minQuotaPct ?? 80;
    const baselineResetMs = parseTimestampMs(todo.scheduledBaselineResetAt);

    if (baselineResetMs !== undefined) {
      if (ctx.nowMs < baselineResetMs + RESET_GRACE_MS) {
        lastWaitReason = `${providerLabel} 다음 ${windowLabel} 초기화 대기 중`;
        lastWaitUntil = todo.scheduledBaselineResetAt;
        continue;
      }
      if (!windowSnap.isFresh || windowSnap.pct === undefined) {
        lastWaitReason = `${providerLabel} ${windowLabel} 초기화 이후 최신 쿼터 확인 대기 중`;
        continue;
      }
      if (windowSnap.measuredMs !== undefined && windowSnap.measuredMs < baselineResetMs) {
        lastWaitReason = `${providerLabel} ${windowLabel} 초기화 직후 쿼터 재측정 대기 중`;
        continue;
      }
      if (windowSnap.pct < minPct) {
        lastWaitReason = `${providerLabel} ${windowLabel} 쿼터 회복 대기 중 (${windowSnap.pct.toFixed(0)}% < ${minPct}%)`;
        lastWaitUntil = windowSnap.resetIso;
        continue;
      }
      if (!isWeekly && weekly.pct !== undefined && weekly.pct <= 5) {
        lastWaitReason = `${providerLabel} 주간 쿼터 부족 (${weekly.pct.toFixed(0)}%)`;
        continue;
      }
      return {
        shouldDispatch: true,
        resolvedProvider: candidate,
        reason: `${providerLabel} ${windowLabel} 초기화 완료 (${windowSnap.pct.toFixed(0)}%)`,
      };
    }

    // No baseline reset captured: dispatch once fresh quota meets threshold and isn't mid-countdown below threshold.
    if (!windowSnap.isFresh || windowSnap.pct === undefined) {
      lastWaitReason = `${providerLabel} ${windowLabel} 쿼터 확인 대기 중`;
      continue;
    }
    if (windowSnap.pct < minPct) {
      lastWaitReason = `${providerLabel} ${windowLabel} 초기화 대기 중 (${windowSnap.pct.toFixed(0)}% < ${minPct}%)`;
      lastWaitUntil = windowSnap.resetIso;
      continue;
    }
    if (!isWeekly && weekly.pct !== undefined && weekly.pct <= 5) {
      lastWaitReason = `${providerLabel} 주간 쿼터 부족 (${weekly.pct.toFixed(0)}%)`;
      continue;
    }
    return {
      shouldDispatch: true,
      resolvedProvider: candidate,
      reason: `${providerLabel} ${windowLabel} 쿼터 충족 (${windowSnap.pct.toFixed(0)}%)`,
    };
  }

  if (sawUnapprovedCloud && !lastWaitReason) {
    return { shouldDispatch: false, reason: "외부 모델 자동 실행 허용이 필요합니다." };
  }
  if (sawBusyCandidate && !lastWaitReason) {
    return { shouldDispatch: false, reason: "동일 공급자 작업 실행 중 (순차 대기)" };
  }
  return {
    shouldDispatch: false,
    reason: lastWaitReason || "실행 조건 대기 중",
    waitUntil: lastWaitUntil,
  };
}

export interface QuotaInterruptionResult {
  isQuotaExhausted: boolean;
  exhaustedWindow?: "5h" | "weekly";
  baselineResetAt?: string;
  baselinePct?: number;
  reason?: string;
}

const QUOTA_EXHAUSTION_ERROR_REGEX = /\b429\b|rate[_ -]?limit|quota[_ -]?(?:exceeded|exhausted|limit)|usage[_ -]?limit|limit[_ -]?reached|too many requests|resource_exhausted|insufficient[_ -]?quota|weekly limit|5[- ]?hour limit|한도 초과|쿼터 부족/i;

export function classifyQuotaInterruption(
  errorMessage: string,
  provider: string,
  tokenSnapshot: any,
  nowMs = Date.now(),
): QuotaInterruptionResult {
  if (provider !== "openai.codex.app" && !provider.startsWith("google.antigravity")) {
    return { isQuotaExhausted: false };
  }

  const cloudProvider: "openai.codex.app" | "google.antigravity.ide" =
    provider.startsWith("google.antigravity") ? "google.antigravity.ide" : "openai.codex.app";
  const fiveHour = extractProviderWindowQuota(tokenSnapshot, cloudProvider, "5h", nowMs);
  const weekly = extractProviderWindowQuota(tokenSnapshot, cloudProvider, "weekly", nowMs);

  if (weekly.isFresh && weekly.pct !== undefined && weekly.pct <= 1) {
    return {
      isQuotaExhausted: true,
      exhaustedWindow: "weekly",
      baselineResetAt: weekly.resetIso,
      baselinePct: weekly.pct,
      reason: "주간 쿼터 소진 감지",
    };
  }

  if (fiveHour.isFresh && fiveHour.pct !== undefined && fiveHour.pct <= 1) {
    return {
      isQuotaExhausted: true,
      exhaustedWindow: "5h",
      baselineResetAt: fiveHour.resetIso,
      baselinePct: fiveHour.pct,
      reason: "5시간 쿼터 소진 감지",
    };
  }

  if (QUOTA_EXHAUSTION_ERROR_REGEX.test(errorMessage || "")) {
    const isWeeklyErr = /weekly|주간/i.test(errorMessage || "");
    const snap = isWeeklyErr ? weekly : fiveHour;
    return {
      isQuotaExhausted: true,
      exhaustedWindow: isWeeklyErr ? "weekly" : "5h",
      baselineResetAt: snap.resetIso,
      baselinePct: snap.pct,
      reason: isWeeklyErr ? "주간 쿼터 한도 오류 감지" : "5시간 쿼터 한도 오류 감지",
    };
  }

  return { isQuotaExhausted: false };
}
