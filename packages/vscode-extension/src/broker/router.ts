import { AgentCapability, BudgetPolicy, ProviderId, TaskEnvelope } from "./protocol";

export interface RoutingContext {
  task: TaskEnvelope;
  capabilities: AgentCapability[];
  localSuccessByProvider?: Record<string, number>;
}

export interface RouteDecision {
  provider: ProviderId;
  score: number;
  reason: string[];
}

export interface LocalModelCandidateEvidence {
  Model: string;
  Installed?: boolean;
  VramFit?: boolean | null;
  ContextHintTokens?: number | null;
  Score?: number;
  TaskScore?: number;
  HistoricalSamples?: number;
  HistoricalSuccessRate?: number | null;
  AverageElapsedSeconds?: number | null;
  AverageTokensPerSecond?: number | null;
  PrimaryUse?: string;
}

export interface LocalModelRequirement {
  estimatedInputTokens: number;
  tokenEstimateMethod?: string;
  reservedOutputTokens?: number;
  taskType: string;
  preferredModel?: string;
}

export interface LocalModelDecision {
  model: string;
  score: number;
  evidence: string[];
  contextHintTokens: number;
  estimatedInputTokens: number;
  taskType: string;
}

export interface CodexCatalogModel {
  slug: string;
  context_window?: number;
  supported_reasoning_levels?: Array<{ effort?: string }>;
}

export interface CodexQuotaEvidence {
  measuredAt: string;
  remainingPercentage: number;
  source: string;
  confidence: string;
}

/** Codex is a cloud provider even though its bridge is a local app-server process. */
export function rankCodexCatalogCandidates(
  models: CodexCatalogModel[],
  requirement: { estimatedInputTokens: number; now: number; authorized: boolean; allowApiSpend: boolean; quota?: CodexQuotaEvidence },
): Array<{ model: string; contextHintTokens: number; remainingPercentage: number; score: number; evidence: string[] }> {
  const quota = requirement.quota;
  if (!requirement.authorized || !requirement.allowApiSpend || !quota) return [];
  const measuredAt = Date.parse(quota.measuredAt);
  const age = requirement.now - measuredAt;
  if (!Number.isFinite(measuredAt) || age < 0 || age > 5 * 60_000 ||
      !quota.source || !["exact", "reported-quota"].includes(quota.confidence) ||
      !Number.isFinite(quota.remainingPercentage) || quota.remainingPercentage <= 0 ||
      !Number.isFinite(requirement.estimatedInputTokens) || requirement.estimatedInputTokens < 0) return [];
  const reserve = 4096;
  return models.flatMap((entry) => {
    const model = typeof entry.slug === "string" ? entry.slug.trim() : "";
    const context = entry.context_window;
    if (!model || !Number.isSafeInteger(context) || Number(context) <= 0 ||
        requirement.estimatedInputTokens + reserve > Number(context)) return [];
    const effort = entry.supported_reasoning_levels?.some((item) => item.effort === "low") ? "low" : undefined;
    const headroom = (Number(context) - requirement.estimatedInputTokens - reserve) / Number(context);
    const score = Math.max(0, Math.min(1, quota.remainingPercentage / 100)) * 0.5 + Math.max(0, Math.min(1, headroom)) * 0.5;
    return [{
      model,
      contextHintTokens: Number(context),
      remainingPercentage: quota.remainingPercentage,
      score,
      evidence: [
        "provider:openai.codex.app",
        `catalog-model:${model}`,
        `context-window:${context}`,
        `prompt-context-estimate:${requirement.estimatedInputTokens}`,
        `codex-quota-remaining:${quota.remainingPercentage}`,
        `quota-age-ms:${age}`,
        `quota-source:${quota.source}`,
        `quota-confidence:${quota.confidence}`,
        effort ? `reasoning-effort:${effort}` : "reasoning-effort:unknown",
        "historical-performance:unknown",
        "external-send-authorized:true",
        "api-budget-authorized:true",
      ],
    }];
  }).sort((left, right) => right.score - left.score || left.model.localeCompare(right.model));
}

/** Rank only selector-verified installed candidates with positive hardware and context evidence. */
export function rankLocalModelCandidates(
  candidates: LocalModelCandidateEvidence[],
  requirement: LocalModelRequirement,
): LocalModelDecision | undefined {
  return listLocalModelCandidates(candidates, requirement)[0];
}

export function listLocalModelCandidates(
  candidates: LocalModelCandidateEvidence[],
  requirement: LocalModelRequirement,
): LocalModelDecision[] {
  if (!Number.isFinite(requirement.estimatedInputTokens) || requirement.estimatedInputTokens < 0) return [];
  const reserve = Math.max(0, requirement.reservedOutputTokens ?? 4096);
  const eligible = candidates.flatMap((candidate) => {
    const model = typeof candidate.Model === "string" ? candidate.Model.trim() : "";
    const context = candidate.ContextHintTokens;
    const score = candidate.Score;
    if (!model || candidate.Installed !== true || candidate.VramFit !== true ||
        typeof context !== "number" || !Number.isFinite(context) ||
        typeof score !== "number" || !Number.isFinite(score) ||
        requirement.estimatedInputTokens + reserve > context) return [];
    const preferred = model === requirement.preferredModel;
    const contextHeadroom = (context - requirement.estimatedInputTokens - reserve) / context;
    const rankedScore = score + (preferred ? 0.01 : 0) + Math.max(0, Math.min(0.02, contextHeadroom * 0.02));
    const samples = Number.isFinite(candidate.HistoricalSamples) ? Math.max(0, Number(candidate.HistoricalSamples)) : 0;
    const evidence = [
      `selector-score:${score}`,
      "installed:true",
      "vram-fit:true",
      `context-hint:${context}`,
      `prompt-context-estimate:${requirement.estimatedInputTokens}:${requirement.tokenEstimateMethod || "unknown"}`,
      `task-type:${requirement.taskType || "unknown"}`,
      samples > 0 ? `historical-samples:${samples}` : "historical-performance:unknown",
      candidate.PrimaryUse ? `primary-use:${candidate.PrimaryUse}` : "primary-use:unknown",
    ];
    if (typeof candidate.HistoricalSuccessRate === "number" && Number.isFinite(candidate.HistoricalSuccessRate)) evidence.push(`historical-success-rate:${candidate.HistoricalSuccessRate}`);
    if (typeof candidate.AverageTokensPerSecond === "number" && Number.isFinite(candidate.AverageTokensPerSecond)) evidence.push(`historical-tokens-per-second:${candidate.AverageTokensPerSecond}`);
    return [{ model, score: rankedScore, evidence, contextHintTokens: context, estimatedInputTokens: requirement.estimatedInputTokens, taskType: requirement.taskType }];
  });
  eligible.sort((left, right) => right.score - left.score || left.model.localeCompare(right.model));
  return eligible;
}

const defaultBudget: BudgetPolicy = {
  maxParticipants: 4,
  allowApiSpend: false,
};

export function normalizeBudget(input?: Partial<BudgetPolicy>): BudgetPolicy {
  const maxParticipants = Math.min(
    4,
    Math.max(1, Math.floor(input?.maxParticipants ?? defaultBudget.maxParticipants)),
  );
  return {
    maxParticipants,
    maxUsd: input?.maxUsd,
    maxTokens: input?.maxTokens,
    allowApiSpend: input?.allowApiSpend === true,
  };
}

export function chooseProvider(context: RoutingContext): RouteDecision | undefined {
  const candidates = context.capabilities.filter((item) => item.available);
  if (!candidates.length) return undefined;
  const scored = candidates.map((capability) => {
    let score = 0;
    const reasons: string[] = [];
    if (capability.capabilities.includes("executor")) { score += 30; reasons.push("executor"); }
    if (capability.capabilities.includes("streaming")) { score += 10; reasons.push("streaming"); }
    if (capability.capabilities.includes("code-write") && context.task.workspacePath) {
      score += 20; reasons.push("workspace-capable");
    }
    if (capability.mode === "local") { score += 10; reasons.push("local-first"); }
    if (capability.provider.startsWith("xai.")) score -= 100;
    const success = context.localSuccessByProvider?.[capability.provider];
    if (typeof success === "number") {
      score += Math.max(-10, Math.min(20, success * 20));
      reasons.push("local-history");
    }
    if (!context.task.budget.allowApiSpend && capability.mode === "api") {
      score -= 1000;
      reasons.push("api-spend-disabled");
    }
    return { provider: capability.provider, score, reason: reasons };
  });
  scored.sort((left, right) => right.score - left.score);
  const best = scored[0];
  return best ? { provider: best.provider, score: best.score, reason: best.reason } : undefined;
}

export function shouldEscalate(
  task: TaskEnvelope,
  evidence: Array<{ passed: boolean }>,
  confidence?: number,
): boolean {
  if (task.budget.maxParticipants <= 1) return false;
  if (evidence.some((item) => !item.passed)) return true;
  return typeof confidence === "number" && confidence < 0.7;
}

