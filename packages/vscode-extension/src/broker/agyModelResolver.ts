import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { resolveIntegratedPowerStateRoot } from "../storagePath";

export interface AgyModelInfo {
  id: string;
  name: string;
}

export interface AgyModelResolution {
  model: string;
  effort: string;
  family: "gemini" | "argon" | "claude";
  displayName: string;
  cliModel: string;
}

let cachedDiscoveredModels: AgyModelInfo[] | undefined;
let cacheTime = 0;
const MEMORY_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const DISK_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const CACHE_FILE_NAME = "agy-models-cache.json";
const INTERNAL_MODEL_PREFIXES = ["tab_", "image_", "audio_", "mquery"];

function cacheFilePath(stateRoot?: string): string {
  return path.join(stateRoot || resolveIntegratedPowerStateRoot(), CACHE_FILE_NAME);
}

/**
 * Parses a Cloud Code `v1internal:fetchAvailableModels` response payload into
 * ordered `{ id, name }` entries without launching any external CLI subprocess.
 */
export function parseAvailableModelsPayload(payload: unknown): AgyModelInfo[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, any>;
  const modelsMap = obj.models && typeof obj.models === "object" && !Array.isArray(obj.models)
    ? (obj.models as Record<string, any>)
    : {};

  const result: AgyModelInfo[] = [];
  const seen = new Set<string>();

  const pushEntry = (rawId: string, rawName?: unknown) => {
    const id = rawId.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : id;
    result.push({ id, name });
  };

  if (Array.isArray(obj.agentModelSorts)) {
    for (const sort of obj.agentModelSorts) {
      if (!sort || !Array.isArray(sort.groups)) continue;
      for (const group of sort.groups) {
        if (!group || !Array.isArray(group.modelIds)) continue;
        for (const modelId of group.modelIds) {
          if (typeof modelId !== "string") continue;
          const entry = modelsMap[modelId];
          pushEntry(modelId, entry?.displayName);
        }
      }
    }
  }

  if (result.length > 0) {
    return result;
  }

  for (const [id, entry] of Object.entries(modelsMap)) {
    const lower = id.toLowerCase();
    if (INTERNAL_MODEL_PREFIXES.some((prefix) => lower.startsWith(prefix))) continue;
    if (!entry || typeof entry !== "object") continue;
    if (typeof (entry as Record<string, unknown>).displayName !== "string") continue;
    const displayName = String((entry as Record<string, unknown>).displayName).trim();
    if (!displayName) continue;
    pushEntry(id, displayName);
  }

  return result;
}

/**
 * Updates the in-memory AGY model catalog cache and atomically persists it under stateRoot.
 */
export function setDiscoveredAgyModels(models: AgyModelInfo[], stateRoot?: string): void {
  const normalized = models
    .filter((m) => m && typeof m.id === "string" && m.id.trim().length > 0)
    .map((m) => ({ id: m.id.trim(), name: (typeof m.name === "string" && m.name.trim()) ? m.name.trim() : m.id.trim() }));
  if (normalized.length === 0) return;

  cachedDiscoveredModels = normalized;
  cacheTime = Date.now();

  const filePath = cacheFilePath(stateRoot);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      tmpPath,
      `${JSON.stringify({ updatedAt: new Date(cacheTime).toISOString(), models: normalized }, null, 2)}\n`,
      { encoding: "utf8", flag: "wx" },
    );
    fs.renameSync(tmpPath, filePath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

/**
 * Clears both the in-memory cache and any persisted disk catalog cache.
 */
export function clearDiscoveredAgyModelsCache(stateRoot?: string): void {
  cachedDiscoveredModels = undefined;
  cacheTime = 0;
  try {
    fs.unlinkSync(cacheFilePath(stateRoot));
  } catch {}
}

/**
 * Reads cached AGY models from memory (<1h) or disk (<24h), never spawning `agy.exe`.
 */
export function loadDiscoveredAgyModels(stateRoot?: string): AgyModelInfo[] {
  if (!stateRoot && cachedDiscoveredModels && Date.now() - cacheTime < MEMORY_CACHE_TTL_MS) {
    return cachedDiscoveredModels;
  }

  try {
    const raw = fs.readFileSync(cacheFilePath(stateRoot), "utf8");
    const parsed = JSON.parse(raw) as { updatedAt?: string; models?: unknown };
    const updatedMs = typeof parsed?.updatedAt === "string" ? Date.parse(parsed.updatedAt) : NaN;
    if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > DISK_CACHE_TTL_MS) {
      return [];
    }
    if (!Array.isArray(parsed.models)) return [];
    const list = parsed.models
      .filter((m): m is AgyModelInfo => Boolean(m && typeof (m as any).id === "string" && (m as any).id.trim()))
      .map((m) => ({
        id: m.id.trim(),
        name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id.trim(),
      }));
    if (list.length > 0 && !stateRoot) {
      cachedDiscoveredModels = list;
      cacheTime = updatedMs;
    }
    return list;
  } catch {
    return !stateRoot && cachedDiscoveredModels ? cachedDiscoveredModels : [];
  }
}

/**
 * Returns true only when `agy.exe` expects an explicit `--effort` flag for the model ID.
 * Effort-suffixed IDs (e.g. `gemini-4-carbon-low`) and orchestrator IDs reject `--effort`.
 */
export function shouldPassAgyEffortFlag(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  if (/orchestrator/i.test(trimmed)) return false;
  if (/(?:^|-)(low|medium|high|xhigh|max)$/i.test(trimmed)) return false;
  return true;
}

/**
 * Pure model resolver: given an arbitrary list of discovered models, resolves the lowest
 * resource/cost model matching the given family keyword ("gemini", "argon", or "claude").
 * Automatically adapts regardless of version numbers, prefixes, or naming convention changes.
 */
export function resolveLowestModelFromList(
  models: AgyModelInfo[],
  family: "gemini" | "argon" | "claude",
): AgyModelResolution | undefined {
  const keyword = family.toLowerCase();
  const matches = models.filter((m) => {
    const idLower = m.id.toLowerCase();
    const nameLower = m.name.toLowerCase();
    if (family === "gemini") {
      return (idLower.includes("gemini") || nameLower.includes("gemini"))
        && !idLower.includes("argon")
        && !nameLower.includes("argon");
    }
    return idLower.includes(keyword) || nameLower.includes(keyword);
  });

  if (matches.length === 0) return undefined;

  let picked: AgyModelInfo | undefined;
  if (family === "gemini") {
    const nonOrch = matches.filter((m) => !`${m.id} ${m.name}`.toLowerCase().includes("orchestrator"));
    const pool = nonOrch.length > 0 ? nonOrch : matches;
    const tag = (m: AgyModelInfo) => `${m.id} ${m.name}`.toLowerCase();
    const hasLow = (m: AgyModelInfo) => tag(m).includes("low");
    const isFlashLike = (m: AgyModelInfo) => /(?:^|[-_\s])(flash|lite|mini)(?:$|[-_\s])/.test(tag(m));

    picked =
      pool.find((m) => hasLow(m) && isFlashLike(m))
      || pool.find((m) => hasLow(m) && tag(m).includes("carbon"))
      || pool.find((m) => hasLow(m) && tag(m).includes("hydrogen"))
      || pool.find((m) => hasLow(m))
      || pool.find((m) => {
        const t = tag(m);
        return isFlashLike(m) || t.includes("carbon") || t.includes("hydrogen");
      })
      || pool[0];
  } else if (family === "argon") {
    const tag = (m: AgyModelInfo) => `${m.id} ${m.name}`.toLowerCase();
    picked =
      matches.find((m) => tag(m).includes("low") && tag(m).includes("argon"))
      || matches.find((m) => tag(m).includes("low"))
      || matches.find((m) => tag(m).includes("argon"))
      || matches[0];
  } else {
    const tag = (m: AgyModelInfo) => `${m.id} ${m.name}`.toLowerCase();
    picked =
      matches.find((m) => tag(m).includes("low") && (tag(m).includes("haiku") || tag(m).includes("sonnet")))
      || matches.find((m) => tag(m).includes("low"))
      || matches.find((m) => tag(m).includes("haiku") || tag(m).includes("sonnet"))
      || matches[0];
  }

  return {
    model: picked.id,
    effort: "low",
    family,
    displayName: picked.name,
    cliModel: picked.id,
  };
}

/**
 * Resolves the lowest resource/cost model for Antigravity (AGY) 5-hour quota pre-warming.
 * Uses the cached catalog populated via `v1internal:fetchAvailableModels`, falling back
 * to verified Gemini 4 / Claude 5.5 identifiers if no cache is present yet.
 */
export function getLowestAgyModel(
  family: "gemini" | "argon" | "claude",
  modelsOverride?: AgyModelInfo[],
): AgyModelResolution {
  const models = modelsOverride || loadDiscoveredAgyModels();
  const resolved = resolveLowestModelFromList(models, family);
  if (resolved) return resolved;

  if (family === "gemini") {
    return {
      model: "gemini-4-carbon-low",
      effort: "low",
      family: "gemini",
      displayName: "Gemini 4 Carbon (Low)",
      cliModel: "gemini-4-carbon-low",
    };
  }
  if (family === "argon") {
    return {
      model: "gemini-pro-orchestrator-argon",
      effort: "low",
      family: "argon",
      displayName: "Orchestrator (Argon)",
      cliModel: "gemini-pro-orchestrator-argon",
    };
  }

  return {
    model: "claude-sonnet-5-5-low",
    effort: "low",
    family: "claude",
    displayName: "Claude Sonnet 5.5 (Low)",
    cliModel: "claude-sonnet-5-5-low",
  };
}
