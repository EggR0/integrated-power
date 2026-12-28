import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { TokenManager, createHeadlessTokenManagerHost } from "../TokenManager";
import type { TokenStatus, AccountQuotaInfo, GcpProjectQuotaInfo } from "../types";
import { resolveIntegratedPowerStateRoot } from "../storagePath";

export interface GpuStatus {
  id: number;
  name: string;
  utilizationPercentage: number;
  vramUsedMb: number;
  vramTotalMb: number;
  powerDrawW?: number;
  powerLimitW?: number;
}

export interface QuotaPoolInfo {
  id: string;
  provider: string;
  remainingPercentage?: number;
  resetTime?: string;
  measuredAt?: string;
  windowDurationMins?: number;
  source?: string;
  confidence?: string;
}

export interface LiveTokenStatus {
  activeAccountEmail?: string;
  activeIdeAccountEmail?: string;
  activeAgy2AccountEmail?: string;
  accounts?: Record<string, AccountQuotaInfo>;
  gcpProjects?: Record<string, GcpProjectQuotaInfo>;

  antigravityPercentage?: number;
  antigravityResetTime?: string;
  antigravityWeeklyPercentage?: number;
  antigravityWeeklyResetTime?: string;
  antigravityTokensLeft?: number;
  antigravityMax?: number;
  antigravityWeeklyTokensLeft?: number;
  antigravityWeeklyMax?: number;
  antigravityEstimatedAbsolute?: number;

  argonPercentage?: number;
  argonResetTime?: string;
  argonWeeklyPercentage?: number;
  argonWeeklyResetTime?: string;
  argonTokensLeft?: number;
  argonMax?: number;
  argonWeeklyTokensLeft?: number;
  argonWeeklyMax?: number;
  argonEstimatedAbsolute?: number;
  argonWeeklyEstimatedAbsolute?: number;

  opusPercentage?: number;
  opusResetTime?: string;
  opusWeeklyPercentage?: number;
  opusWeeklyResetTime?: string;
  opusTokensLeft?: number;
  opusMax?: number;
  opusWeeklyTokensLeft?: number;
  opusWeeklyMax?: number;
  opusEstimatedAbsolute?: number;
  opusWeeklyEstimatedAbsolute?: number;

  codexPercentage?: number;
  codexResetTime?: string;
  codexWeeklyPercentage?: number;
  codexWeeklyResetTime?: string;
  codexTokensLeft?: number;
  codexMax?: number;
  codexWeeklyTokensLeft?: number;
  codexWeeklyMax?: number;
  codexEstimatedAbsolute?: number;
  codexWeeklyEstimatedAbsolute?: number;
  codexStatus?: string;

  taskRouting: "normal" | "degraded" | "critical";
  lastSync: string;
  refreshing?: boolean;
  errors?: string[];
  quotaPools?: QuotaPoolInfo[];
  localComputeStatus: {
    status: "online" | "offline" | "busy";
    modelName: string;
    vramUsedMb: number;
    vramTotalMb: number;
    gpus: GpuStatus[];
    endpointHealth?: string;
    loadedModels?: string[];
    programName?: string;
  };
  directUsage?: {
    todayTokens: number;
    todayPaidTokens?: number;
    todayThinkingTokens: number;
    sevenDaysTokens: number;
    sevenDaysPaidTokens?: number;
    eventCount: number;
    status?: string;
    sources?: string[];
    lastUsedAt?: string;
    lastMeasuredAt?: string;
    errors?: string[];
  };
  activity?: string[];
}

export interface TokenStatusScannerOptions {
  force?: boolean;
  /** Test seam; production callers use the validated headless TokenManager. */
  tokenManager?: Pick<TokenManager, "getStatus">;
  now?: () => Date;
  maxAgeMs?: number;
  tokenStatusPath?: string | null;
}

const HEADLESS_SWR_REFRESH_MS = 10_000;
const headlessManagers = new Map<string, TokenManager>();
const backgroundRefreshes = new Map<string, Promise<void>>();
const lastHeadlessSnapshots = new Map<string, { savedAt: number; status: LiveTokenStatus }>();

function getOrCreateHeadlessManager(managerKey: string, assetRoot: string): TokenManager {
  let manager = headlessManagers.get(managerKey);
  if (!manager) {
    manager = new TokenManager(createHeadlessTokenManagerHost(), assetRoot);
    headlessManagers.set(managerKey, manager);
  }
  return manager;
}

function hasMeasurableQuota(status: TokenStatus): boolean {
  if (!Array.isArray(status.quotaPools)) return false;
  return status.quotaPools.some((pool) => {
    if (!pool || pool.provider === "local") return false;
    const pct = quotaPercentageOrUndefined(pool.remainingPercentage);
    const measuredAt = Date.parse(String(pool.measuredAt ?? ""));
    return pct !== undefined && Number.isFinite(measuredAt) && measuredAt > 0;
  });
}

function persistHeadlessTokenStatus(statePath: string, status: TokenStatus, nowDate: Date): void {
  if (!hasMeasurableQuota(status)) return;
  const pools = status.quotaPools?.map((pool) => ({
    id: pool.id,
    provider: pool.provider,
    remainingPercentage: quotaPercentageOrUndefined(pool.remainingPercentage),
    resetTime: pool.resetTime,
    measuredAt: pool.measuredAt,
    windowDurationMins: pool.windowDurationMins,
    source: pool.source,
    confidence: pool.confidence,
  }));
  const measuredIso = latestMeasurementTimestamp(pools, status.claudeDirectUsage?.lastMeasuredAt);
  if (!measuredIso) return;
  const payload = {
    ...status,
    lastSync: measuredIso,
    updatedAt: nowDate.toISOString(),
    writer: "broker-headless",
  };
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmpPath, statePath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

function triggerBackgroundHeadlessRefresh(
  managerKey: string,
  manager: Pick<TokenManager, "getStatus">,
  statePath: string | undefined,
  forceRefresh: boolean,
  now: () => Date,
): void {
  if (backgroundRefreshes.has(managerKey)) return;
  const task = (async () => {
    try {
      const status = await manager.getStatus(undefined, { refreshQuota: true, forceRefresh });
      if (!status) return;
      const mapped = mapTokenManagerStatus(status);
      if (hasMeasurableQuota(status)) {
        lastHeadlessSnapshots.set(managerKey, { savedAt: now().getTime(), status: mapped });
      }
      if (statePath) {
        persistHeadlessTokenStatus(statePath, status, now());
      }
    } catch {
      // Background SWR failures are non-fatal; next poll will retry.
    } finally {
      backgroundRefreshes.delete(managerKey);
    }
  })();
  backgroundRefreshes.set(managerKey, task);
}

// In-process force-refresh hook. The broker runs in the same Node process as
// the VS Code extension host, so it can ask the live IDE TokenManager to run a
// forced (cache-bypassing) refresh before the broker re-reads the state file.
// Registered by the extension entry point; a no-op when the IDE is not running.
let forceRefreshHandler: (() => Promise<void>) | undefined;
export function setForceRefreshHandler(handler: (() => Promise<void>) | undefined): void {
  forceRefreshHandler = handler;
}
export async function requestForceRefresh(): Promise<boolean> {
  if (!forceRefreshHandler) return false;
  try {
    await forceRefreshHandler();
    return true;
  } catch {
    return false;
  }
}

function findTokenStatusJsonPath(): string | undefined {
  const canonicalPath = path.join(resolveIntegratedPowerStateRoot(), "token_status.json");
  if (fs.existsSync(canonicalPath)) return canonicalPath;
  if (process.env.INTEGRATED_POWER_STATE_ROOT?.trim() || process.env.EGGR_STATE_ROOT?.trim()) return undefined;
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(localAppData, "IntegratedPower", "state", "token_status.json"),
    path.join(os.homedir(), ".config", "integrated-power", "state", "token_status.json"),
    path.join(localAppData, "EggR", "state", "token_status.json"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function quotaPercentageOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function mapTokenManagerStatus(status: TokenStatus): LiveTokenStatus {
  const gpus: GpuStatus[] = (status.localComputeStatus?.gpus ?? []).map((gpu) => ({
    id: gpu.id,
    name: gpu.name,
    utilizationPercentage: gpu.utilizationPercentage,
    vramUsedMb: gpu.vramUsedMb,
    vramTotalMb: gpu.vramTotalMb,
    powerDrawW: gpu.powerDrawW,
    powerLimitW: gpu.powerLimitW,
  }));
  const local = status.localComputeStatus;
  const usage = status.claudeDirectUsage;
  const quotaPools = status.quotaPools?.map((pool) => ({
    id: pool.id,
    provider: pool.provider,
    remainingPercentage: quotaPercentageOrUndefined(pool.remainingPercentage),
    resetTime: pool.resetTime,
    measuredAt: pool.measuredAt,
    windowDurationMins: pool.windowDurationMins,
    source: pool.source,
    confidence: pool.confidence,
  }));
  return {
    antigravityPercentage: status.antigravityPercentage,
    antigravityResetTime: status.antigravityResetTime,
    antigravityWeeklyPercentage: status.antigravityWeeklyPercentage,
    antigravityWeeklyResetTime: status.antigravityWeeklyResetTime,
    antigravityTokensLeft: status.antigravityTokensLeft,
    antigravityMax: status.antigravityMax,
    antigravityWeeklyTokensLeft: status.antigravityWeeklyTokensLeft,
    antigravityWeeklyMax: status.antigravityWeeklyMax,
    antigravityEstimatedAbsolute: status.antigravityEstimatedAbsolute,
    argonPercentage: status.argonPercentage,
    argonResetTime: status.argonResetTime,
    argonWeeklyPercentage: status.argonWeeklyPercentage,
    argonWeeklyResetTime: status.argonWeeklyResetTime,
    argonTokensLeft: status.argonTokensLeft,
    argonMax: status.argonMax,
    argonWeeklyTokensLeft: status.argonWeeklyTokensLeft,
    argonWeeklyMax: status.argonWeeklyMax,
    argonEstimatedAbsolute: status.argonEstimatedAbsolute,
    argonWeeklyEstimatedAbsolute: status.argonWeeklyEstimatedAbsolute,
    opusPercentage: status.opusPercentage,
    opusResetTime: status.opusResetTime,
    opusWeeklyPercentage: status.opusWeeklyPercentage,
    opusWeeklyResetTime: status.opusWeeklyResetTime,
    opusTokensLeft: status.opusTokensLeft,
    opusMax: status.opusMax,
    opusWeeklyTokensLeft: status.opusWeeklyTokensLeft,
    opusWeeklyMax: status.opusWeeklyMax,
    opusEstimatedAbsolute: status.opusEstimatedAbsolute,
    opusWeeklyEstimatedAbsolute: status.opusWeeklyEstimatedAbsolute,
    codexPercentage: status.codexPercentage,
    codexResetTime: status.codexResetTime,
    codexWeeklyPercentage: status.codexWeeklyPercentage,
    codexWeeklyResetTime: status.codexWeeklyResetTime,
    codexTokensLeft: status.codexTokensLeft,
    codexMax: status.codexMax,
    codexWeeklyTokensLeft: status.codexWeeklyTokensLeft,
    codexWeeklyMax: status.codexWeeklyMax,
    codexEstimatedAbsolute: status.codexEstimatedAbsolute,
    codexWeeklyEstimatedAbsolute: status.codexWeeklyEstimatedAbsolute,
    codexStatus: status.codexStatus,
    activeAccountEmail: status.activeAccountEmail,
    activeIdeAccountEmail: status.activeIdeAccountEmail,
    activeAgy2AccountEmail: status.activeAgy2AccountEmail,
    accounts: status.accounts,
    gcpProjects: status.gcpProjects,
    taskRouting: status.recommendedTaskWeight === "restricted" || status.recommendedTaskWeight === "degraded" || (status.codexPercentage !== undefined && status.codexPercentage < 20) || (status.antigravityPercentage !== undefined && status.antigravityPercentage < 20) ? "degraded" : "normal",
    lastSync: latestMeasurementTimestamp(quotaPools, usage?.lastMeasuredAt),
    errors: status.errors,
    quotaPools,
    localComputeStatus: {
      status: local?.endpointHealth === "ok" || local?.endpointHealth === "idle" ? "online" : "offline",
      modelName: local?.loadedModels?.[0] ?? "qwen3.8:27b",
      vramUsedMb: gpus.reduce((total, gpu) => total + gpu.vramUsedMb, 0),
      vramTotalMb: gpus.reduce((total, gpu) => total + gpu.vramTotalMb, 0),
      gpus,
      endpointHealth: local?.endpointHealth,
      loadedModels: local?.loadedModels ?? [],
      programName: local?.programName,
    },
    directUsage: usage ? {
      todayTokens: usage.today.totalTokens,
      todayPaidTokens: usage.today.billableTokens,
      todayThinkingTokens: usage.today.reasoningOutputTokens,
      sevenDaysTokens: usage.sevenDays.totalTokens,
      sevenDaysPaidTokens: usage.sevenDays.billableTokens,
      eventCount: usage.today.eventCount,
      status: usage.status,
      sources: usage.sources,
      lastUsedAt: usage.lastUsedAt,
      lastMeasuredAt: usage.lastMeasuredAt,
      errors: usage.errors,
    } : undefined,
    activity: status.activity,
  };
}

function cachedStatusIsFresh(value: unknown, nowMs: number, maxAgeMs: number): boolean {
  if (!value || typeof value !== "object") return false;
  const rawLastSync = (value as { lastSync?: unknown }).lastSync ?? (value as { updatedAt?: unknown }).updatedAt;
  const allPools = (value as { quotaPools?: unknown }).quotaPools;
  const poolTimestamps = Array.isArray(allPools)
    ? allPools.map((p) => Date.parse(String(p?.measuredAt ?? ""))).filter((t) => Number.isFinite(t) && t > 0)
    : [];
  const rawTimestamp = typeof rawLastSync === "string" && Number.isFinite(Date.parse(rawLastSync))
    ? Date.parse(rawLastSync)
    : NaN;
  const candidateTimestamps = [rawTimestamp, ...poolTimestamps].filter((t) => Number.isFinite(t) && t > 0);
  const measuredAt = candidateTimestamps.length > 0 ? Math.max(...candidateTimestamps) : NaN;
  if (!Number.isFinite(measuredAt) || measuredAt > nowMs + 60_000 || nowMs - measuredAt > maxAgeMs) return false;
  if (!Array.isArray(allPools)) return false;
  const pools = allPools.filter((pool) => pool && typeof pool === "object" && (pool as { provider?: unknown }).provider !== "local");
  if (pools.length === 0) return false;
  return pools.some((pool) => {
    if (!pool || typeof pool !== "object") return false;
    const poolMeasuredAt = Date.parse(String((pool as { measuredAt?: unknown }).measuredAt ?? ""));
    const percentage = quotaPercentageOrUndefined((pool as { remainingPercentage?: unknown }).remainingPercentage);
    return percentage !== undefined && Number.isFinite(poolMeasuredAt) && poolMeasuredAt <= nowMs + 60_000 && nowMs - poolMeasuredAt <= maxAgeMs;
  });
}

function latestMeasurementTimestamp(pools: QuotaPoolInfo[] | undefined, directUsageAt?: string): string {
  const values = [
    ...(pools ?? []).map((pool) => Date.parse(pool.measuredAt ?? "")),
    Date.parse(directUsageAt ?? ""),
  ].filter((value) => Number.isFinite(value) && value > 0);
  return values.length ? new Date(Math.max(...values)).toISOString() : "";
}

function readAgy2AppStorageEmail(): string | undefined {
  const appData = process.env.APPDATA;
  if (!appData) return undefined;
  const appStoragePath = path.join(appData, "Antigravity", "app_storage.json");
  try {
    if (!fs.existsSync(appStoragePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(appStoragePath, "utf8"));
    const raw = parsed?.["agy.onboarding.lastLoginUsername"] ?? parsed?.["jetski.onboarding.lastLoginUsername"];
    if (typeof raw === "string") {
      const match = raw.match(/[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z]{2,}/);
      if (match) return match[0];
    }
  } catch {
    // ignore malformed/missing file
  }
  return undefined;
}

function isCachedAccountStateStale(data: any, stateFileMtimeMs: number, _nowMs: number): boolean {
  const appData = process.env.APPDATA;
  if (!appData || !data || typeof data !== "object") return false;

  const scopePath = path.join(appData, "Antigravity", "credential-user-scope");
  try {
    if (fs.existsSync(scopePath) && fs.statSync(scopePath).mtimeMs > stateFileMtimeMs) {
      return true;
    }
  } catch {}

  const appStoragePath = path.join(appData, "Antigravity", "app_storage.json");
  try {
    if (fs.existsSync(appStoragePath) && fs.statSync(appStoragePath).mtimeMs > stateFileMtimeMs) {
      return true;
    }
  } catch {}

  const hasMultiAccountPayload = Boolean(data.accounts && typeof data.accounts === "object" && !Array.isArray(data.accounts));
  if (!hasMultiAccountPayload) {
    return false;
  }

  const appStorageEmail = readAgy2AppStorageEmail();
  if (appStorageEmail) {
    const cachedAgy2 = typeof data.activeAgy2AccountEmail === "string" ? data.activeAgy2AccountEmail : undefined;
    if (!cachedAgy2 || cachedAgy2.toLowerCase() !== appStorageEmail.toLowerCase()) {
      return true;
    }
  } else if (!data.activeAgy2AccountEmail) {
    return true;
  }

  const ideVscdbPath = path.join(appData, "Antigravity IDE", "User", "globalStorage", "state.vscdb");
  const ideWalPath = `${ideVscdbPath}-wal`;
  try {
    if (fs.existsSync(ideVscdbPath)) {
      if (!data.activeIdeAccountEmail) {
        return true;
      }
      const dbMtime = fs.statSync(ideVscdbPath).mtimeMs;
      const walMtime = fs.existsSync(ideWalPath) ? fs.statSync(ideWalPath).mtimeMs : 0;
      if (Math.max(dbMtime, walMtime) > stateFileMtimeMs) {
        return true;
      }
    }
  } catch {}

  return false;
}

export async function scanLiveTokenStatus(options: TokenStatusScannerOptions = {}): Promise<LiveTokenStatus> {
  const now = options.now ?? (() => new Date());
  const startedAt = now().getTime();
  let ideRefreshCompleted = false;
  if (options.force) ideRefreshCompleted = await requestForceRefresh();

  const statePath = options.tokenStatusPath === null ? undefined : options.tokenStatusPath ?? findTokenStatusJsonPath();
  const persistPath = options.tokenStatusPath === null || options.tokenManager
    ? undefined
    : (statePath ?? path.join(resolveIntegratedPowerStateRoot(), "token_status.json"));
  const assetRoot = brokerAssetRoot();
  const managerKey = `${path.resolve(assetRoot)}|${path.resolve(options.tokenStatusPath ?? resolveIntegratedPowerStateRoot())}`;
  const maxAgeMs = options.maxAgeMs ?? 5 * 60_000;
  let accountStateStale = false;
  if (statePath) {
    try {
      const stat = fs.statSync(statePath);
      const data = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const currentNowMs = now().getTime();
      const forceAllowsCache =
        !options.force ||
        (ideRefreshCompleted
          ? Date.parse(data.lastSync) >= startedAt
          : data.writer !== "broker-headless");
      if (cachedStatusIsFresh(data, currentNowMs, maxAgeMs) && forceAllowsCache) {
        accountStateStale = isCachedAccountStateStale(data, stat.mtimeMs, currentNowMs);
        if (!accountStateStale) {
          const mapped = mapCachedTokenStatus(data);
          if (!options.tokenManager && !options.force && data.writer === "broker-headless") {
            const updatedAtMs = Date.parse(String(data.updatedAt ?? data.lastSync ?? ""));
            const fileAgeMs = Number.isFinite(updatedAtMs) ? currentNowMs - updatedAtMs : currentNowMs - stat.mtimeMs;
            if (fileAgeMs >= HEADLESS_SWR_REFRESH_MS) {
              const manager = getOrCreateHeadlessManager(managerKey, assetRoot);
              triggerBackgroundHeadlessRefresh(managerKey, manager, persistPath, false, now);
              return { ...mapped, refreshing: true };
            }
          }
          return mapped;
        }
        // Account login state changed: bypass stale cache and await a fresh read below.
      }
    } catch {
      // Missing, malformed or stale file falls through to the shared collector.
    }
  }

  if (!options.tokenManager && !options.force) {
    const snap = lastHeadlessSnapshots.get(managerKey);
    if (snap && now().getTime() - snap.savedAt <= maxAgeMs) {
      const manager = getOrCreateHeadlessManager(managerKey, assetRoot);
      triggerBackgroundHeadlessRefresh(managerKey, manager, persistPath, accountStateStale, now);
      return { ...snap.status, refreshing: true };
    }
  }

  const manager = options.tokenManager ?? getOrCreateHeadlessManager(managerKey, assetRoot);
  const status = await manager.getStatus(undefined, { refreshQuota: true, forceRefresh: options.force === true || accountStateStale });
  if (status) {
    const mapped = mapTokenManagerStatus(status);
    if (!options.tokenManager) {
      if (hasMeasurableQuota(status)) {
        lastHeadlessSnapshots.set(managerKey, { savedAt: now().getTime(), status: mapped });
      }
      if (persistPath) {
        persistHeadlessTokenStatus(persistPath, status, now());
      }
    }
    return mapped;
  }
  return {
    taskRouting: "normal",
    lastSync: "",
    errors: ["TokenManager returned no telemetry result."],
    localComputeStatus: { status: "offline", modelName: "qwen3.8:27b", vramUsedMb: 0, vramTotalMb: 0, gpus: [] },
  };
}

function brokerAssetRoot(): string {
  const override = process.env.INTEGRATED_POWER_BROKER_ASSET_ROOT?.trim();
  if (override) return path.resolve(override);
  const manifestPath = path.join(__dirname, "broker-manifest.json");
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { assetRoot?: unknown };
    if (typeof manifest.assetRoot !== "string" || !manifest.assetRoot.trim()) {
      throw new Error(`Broker manifest does not declare an assetRoot: ${manifestPath}`);
    }
    const root = path.resolve(path.dirname(manifestPath), manifest.assetRoot);
    if (!fs.existsSync(path.join(root, "scripts", "read-agy-credential.ps1")) || !fs.existsSync(path.join(root, "assets", "ip-orchestrator-plugin", "skills", "ip-orchestrator", "scripts", "Select-LocalLLMModel.ps1"))) {
      throw new Error(`Broker assets are incomplete at ${root}; existing credential and selector scripts are required.`);
    }
    return root;
  }
  return path.resolve(__dirname, "..", "..");
}

function mapCachedTokenStatus(data: any): LiveTokenStatus {
  const pools = Array.isArray(data.quotaPools) ? data.quotaPools : [];
  const hasPoolSnapshot = Array.isArray(data.quotaPools);
  const first = (id: string, provider: string, weekly = false): any => pools.find((pool: any) =>
    pool?.id === id || (pool?.provider === provider && !String(pool?.id || "").startsWith("argon.") && Boolean(pool?.id?.includes("weekly")) === weekly));
  const antigravity = first("antigravity.default", "antigravity");
  const antigravityWeekly = first("antigravity.weekly", "antigravity", true);
  const argon = pools.find((pool: any) => pool?.id === "argon.default" || pool?.id === "argon.5h");
  const argonWeekly = pools.find((pool: any) => pool?.id === "argon.weekly");
  const opus = first("opus.default", "anthropic");
  const opusWeekly = first("opus.weekly", "anthropic", true);
  const codex = first("codex.5h", "codex");
  const codexWeekly = first("codex.weekly", "codex", true);
  const local = data.localComputeStatus;
  const gpus: GpuStatus[] = Array.isArray(local?.gpus) ? local.gpus : [];
  const usage = data.claudeDirectUsage;
  return {
    antigravityPercentage: antigravity ? quotaPercentageOrUndefined(antigravity.remainingPercentage) : hasPoolSnapshot ? undefined : quotaPercentageOrUndefined(data.antigravityPercentage),
    antigravityResetTime: antigravity ? antigravity.resetTime : hasPoolSnapshot ? undefined : data.antigravityResetTime,
    antigravityWeeklyPercentage: antigravityWeekly ? quotaPercentageOrUndefined(antigravityWeekly.remainingPercentage) : hasPoolSnapshot ? undefined : quotaPercentageOrUndefined(data.antigravityWeeklyPercentage),
    antigravityWeeklyResetTime: antigravityWeekly ? antigravityWeekly.resetTime : hasPoolSnapshot ? undefined : data.antigravityWeeklyResetTime,
    antigravityTokensLeft: antigravity || !hasPoolSnapshot ? numberOrUndefined(data.antigravityTokensLeft) : undefined, antigravityMax: antigravity || !hasPoolSnapshot ? numberOrUndefined(data.antigravityMax) : undefined,
    antigravityWeeklyTokensLeft: antigravityWeekly || !hasPoolSnapshot ? numberOrUndefined(data.antigravityWeeklyTokensLeft) : undefined, antigravityWeeklyMax: antigravityWeekly || !hasPoolSnapshot ? numberOrUndefined(data.antigravityWeeklyMax) : undefined,
    antigravityEstimatedAbsolute: numberOrUndefined(data.antigravityEstimatedAbsolute),
    argonPercentage: argon ? quotaPercentageOrUndefined(argon.remainingPercentage) : hasPoolSnapshot ? undefined : quotaPercentageOrUndefined(data.argonPercentage),
    argonResetTime: argon ? argon.resetTime : hasPoolSnapshot ? undefined : data.argonResetTime,
    argonWeeklyPercentage: argonWeekly ? quotaPercentageOrUndefined(argonWeekly.remainingPercentage) : hasPoolSnapshot ? undefined : quotaPercentageOrUndefined(data.argonWeeklyPercentage),
    argonWeeklyResetTime: argonWeekly ? argonWeekly.resetTime : hasPoolSnapshot ? undefined : data.argonWeeklyResetTime,
    argonTokensLeft: argon || !hasPoolSnapshot ? numberOrUndefined(data.argonTokensLeft) : undefined,
    argonMax: argon || !hasPoolSnapshot ? numberOrUndefined(data.argonMax) : undefined,
    argonWeeklyTokensLeft: argonWeekly || !hasPoolSnapshot ? numberOrUndefined(data.argonWeeklyTokensLeft) : undefined,
    argonWeeklyMax: argonWeekly || !hasPoolSnapshot ? numberOrUndefined(data.argonWeeklyMax) : undefined,
    argonEstimatedAbsolute: numberOrUndefined(data.argonEstimatedAbsolute),
    argonWeeklyEstimatedAbsolute: numberOrUndefined(data.argonWeeklyEstimatedAbsolute),
    opusPercentage: opus ? quotaPercentageOrUndefined(opus.remainingPercentage) : hasPoolSnapshot ? undefined : quotaPercentageOrUndefined(data.opusPercentage), opusResetTime: opus ? opus.resetTime : hasPoolSnapshot ? undefined : data.opusResetTime,
    opusWeeklyPercentage: opusWeekly ? quotaPercentageOrUndefined(opusWeekly.remainingPercentage) : hasPoolSnapshot ? undefined : quotaPercentageOrUndefined(data.opusWeeklyPercentage), opusWeeklyResetTime: opusWeekly ? opusWeekly.resetTime : hasPoolSnapshot ? undefined : data.opusWeeklyResetTime,
    opusTokensLeft: opus || !hasPoolSnapshot ? numberOrUndefined(data.opusTokensLeft) : undefined, opusMax: opus || !hasPoolSnapshot ? numberOrUndefined(data.opusMax) : undefined, opusWeeklyTokensLeft: opusWeekly || !hasPoolSnapshot ? numberOrUndefined(data.opusWeeklyTokensLeft) : undefined, opusWeeklyMax: opusWeekly || !hasPoolSnapshot ? numberOrUndefined(data.opusWeeklyMax) : undefined,
    opusEstimatedAbsolute: numberOrUndefined(data.opusEstimatedAbsolute), opusWeeklyEstimatedAbsolute: numberOrUndefined(data.opusWeeklyEstimatedAbsolute),
    codexPercentage: codex ? quotaPercentageOrUndefined(codex.remainingPercentage) : hasPoolSnapshot ? undefined : quotaPercentageOrUndefined(data.codexPercentage), codexResetTime: codex ? codex.resetTime : hasPoolSnapshot ? undefined : data.codexResetTime,
    codexWeeklyPercentage: codexWeekly ? quotaPercentageOrUndefined(codexWeekly.remainingPercentage) : hasPoolSnapshot ? undefined : quotaPercentageOrUndefined(data.codexWeeklyPercentage), codexWeeklyResetTime: codexWeekly ? codexWeekly.resetTime : hasPoolSnapshot ? undefined : data.codexWeeklyResetTime,
    codexTokensLeft: codex || !hasPoolSnapshot ? numberOrUndefined(data.codexTokensLeft) : undefined, codexMax: codex || !hasPoolSnapshot ? numberOrUndefined(data.codexMax) : undefined, codexWeeklyTokensLeft: codexWeekly || !hasPoolSnapshot ? numberOrUndefined(data.codexWeeklyTokensLeft) : undefined, codexWeeklyMax: codexWeekly || !hasPoolSnapshot ? numberOrUndefined(data.codexWeeklyMax) : undefined,
    codexEstimatedAbsolute: numberOrUndefined(data.codexEstimatedAbsolute), codexWeeklyEstimatedAbsolute: numberOrUndefined(data.codexWeeklyEstimatedAbsolute), codexStatus: stringOrUndefined(data.codexStatus),
    activeAccountEmail: data.activeAccountEmail,
    activeIdeAccountEmail: data.activeIdeAccountEmail,
    activeAgy2AccountEmail: data.activeAgy2AccountEmail,
    accounts: data.accounts,
    gcpProjects: data.gcpProjects,
    taskRouting: data.recommendedTaskWeight === "restricted" ? "critical" : data.recommendedTaskWeight === "degraded" ? "degraded" : "normal",
    lastSync: (() => {
      const poolLatest = latestMeasurementTimestamp(pools, usage?.lastMeasuredAt);
      const candidates = [Date.parse(String(data.lastSync ?? "")), Date.parse(String(data.updatedAt ?? "")), Date.parse(poolLatest)].filter((t) => Number.isFinite(t) && t > 0);
      return candidates.length > 0 ? new Date(Math.max(...candidates)).toISOString() : (data.lastSync as string) || poolLatest;
    })(),
    errors: Array.isArray(data.errors) ? data.errors.filter((item: unknown): item is string => typeof item === "string") : undefined,
    quotaPools: pools,
    localComputeStatus: {
      status: local?.endpointHealth === "ok" || local?.endpointHealth === "idle" ? "online" : "offline",
      modelName: local?.loadedModels?.[0] || "qwen3.8:27b",
      vramUsedMb: gpus.reduce((sum: number, gpu: GpuStatus) => sum + (gpu.vramUsedMb || 0), 0),
      vramTotalMb: gpus.reduce((sum: number, gpu: GpuStatus) => sum + (gpu.vramTotalMb || 0), 0),
      gpus, endpointHealth: local?.endpointHealth,
      loadedModels: Array.isArray(local?.loadedModels) ? local.loadedModels : [], programName: local?.programName,
    },
    directUsage: usage ? {
      todayTokens: usage.today?.totalTokens ?? 0, todayPaidTokens: numberOrUndefined(usage.today?.billableTokens),
      todayThinkingTokens: usage.today?.reasoningOutputTokens ?? 0, sevenDaysTokens: usage.sevenDays?.totalTokens ?? 0,
      sevenDaysPaidTokens: numberOrUndefined(usage.sevenDays?.billableTokens), eventCount: usage.today?.eventCount ?? 0,
      status: usage.status, sources: usage.sources, lastUsedAt: usage.lastUsedAt, lastMeasuredAt: usage.lastMeasuredAt, errors: usage.errors,
    } : undefined,
    activity: Array.isArray(data.activity) ? data.activity : undefined,
  };
}
