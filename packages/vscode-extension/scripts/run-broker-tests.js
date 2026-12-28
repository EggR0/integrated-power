const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { parseRunJsonl, parseLocalLlmMetricsCsv } = require("../../shared/telemetry/runState");
const { BrokerClient } = require("../out/broker/client");
const { scanLiveTokenStatus } = require("../out/broker/tokenScanner");
const { selectCodexRateLimitWindows } = require("../out/broker/codexAppServer");
const { rankLocalModelCandidates, rankCodexCatalogCandidates } = require("../out/broker/router");
const { findExecutableOnPath } = require("../out/broker/executable");
const {
  EncryptedEventLedger,
  IntegratedPowerBroker,
  createTaskId,
  shouldEscalate,
  chooseProvider,
  selectPreferredLocalModel,
  buildWorkspaceContext,
  JsonRpcStdioClient,
  processMcpRequest,
  startBrokerServer,
  loadOrCreateLedgerKey,
  loadExistingLedgerKey,
  createFirstWaveAdapters,
  listHostIntegrations,
  discoverInstallations,
  registerClaudeLocalMcp,
  saveHostIntegrationConfig,
  createPreferredEventLedger,
  SqlCipherEventLedger,
  migrateBrokerLedgers,
  migrateEncryptedLedger,
} = require("../out/broker");

async function main() {
  {
    const aiOpsRoot = path.join(path.resolve(__dirname, "../../.."), "tmp", "ai-ops-linked-terminal");
    fs.rmSync(aiOpsRoot, { recursive: true, force: true });
    fs.mkdirSync(aiOpsRoot, { recursive: true });
    const previousAiOpsRoot = process.env.INTEGRATED_POWER_AI_OPS_STATE_ROOT;
    process.env.INTEGRATED_POWER_AI_OPS_STATE_ROOT = aiOpsRoot;
    try {
      const adapter = {
        provider: "google.antigravity.ide",
        async discover() { return { provider: this.provider, label: "fixture", available: true, mode: "local", capabilities: ["executor"] }; },
        async connectConversation() {},
        async submit() { return { provider: this.provider, text: "completed fixture" }; },
        async cancel() {},
      };
      const linkedBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(aiOpsRoot, "broker", "events.enc.jsonl"), Buffer.alloc(32, 41)), [adapter]);
      await linkedBroker.initialize();
      const linkedTask = await linkedBroker.createTask({ title: "linked", goal: "fixture", originProvider: "local.openai-compatible", linkedConversationId: "native-conversation-1", linkedProvider: "google.antigravity.ide" });
      await linkedBroker.delegate({ taskId: linkedTask.id, provider: "google.antigravity.ide", prompt: "execute", expectedRevision: linkedTask.revision });
      const terminalRows = fs.readFileSync(path.join(aiOpsRoot, "managed_terminals.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
      const terminal = terminalRows[terminalRows.length - 1];
      assert.strictEqual(terminal.provider, "google.antigravity.ide");
      assert.strictEqual(terminal.native_id, "native-conversation-1");
      assert.strictEqual(terminal.status, "completed");
      assert.strictEqual(terminal.in_flight, false);
      assert.ok(terminal.terminal_id && terminal.terminal_at, "linked task terminal identity and time must be stable/evidenced");
      assert.ok(!Object.keys(terminal).some((key) => /prompt|transcript|tool/i.test(key)), "terminal sidecar must not carry raw session content");
    } finally {
      if (previousAiOpsRoot === undefined) delete process.env.INTEGRATED_POWER_AI_OPS_STATE_ROOT;
      else process.env.INTEGRATED_POWER_AI_OPS_STATE_ROOT = previousAiOpsRoot;
      fs.rmSync(aiOpsRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
  {
    const selected = rankLocalModelCandidates([
      { Model: "qwen3.8:27b", Installed: true, VramFit: true, ContextHintTokens: 32768, Score: 0.82, TaskScore: 0.9, HistoricalSamples: 12, HistoricalSuccessRate: 0.92, PrimaryUse: "coding" },
      { Model: "model-without-context", Installed: true, VramFit: true, Score: 0.99, HistoricalSamples: 0, PrimaryUse: "coding" },
      { Model: "vram-rejected", Installed: true, VramFit: false, ContextHintTokens: 65536, Score: 0.99, HistoricalSamples: 40, PrimaryUse: "coding" },
    ], { estimatedInputTokens: 12000, taskType: "coding", preferredModel: "qwen3.8:27b" });
    assert.strictEqual(selected?.model, "qwen3.8:27b", "automatic local routing requires installed, hardware-fit, context-eligible selector candidates");
    assert.ok(selected.evidence.some((entry) => entry === "historical-samples:12"), "selector history sample count is explicit");
    assert.strictEqual(rankLocalModelCandidates([
      { Model: "unknown-context", Installed: true, VramFit: true, Score: 1 },
    ], { estimatedInputTokens: 10, taskType: "coding" }), undefined, "unknown context cannot be claimed as eligible");
  }
  {
    const now = Date.now();
    const quota = { measuredAt: new Date(now - 30_000).toISOString(), remainingPercentage: 72, source: "cli-json", confidence: "reported-quota" };
    const requirement = { estimatedInputTokens: 12000, now, authorized: true, allowApiSpend: true, quota };
    const candidates = rankCodexCatalogCandidates([
      { slug: "gpt-6-sol", context_window: 65536, supported_reasoning_levels: [{ effort: "low" }] },
      { slug: "unknown-context", supported_reasoning_levels: [{ effort: "low" }] },
    ], requirement);
    assert.strictEqual(candidates.length, 1, "Codex eligibility requires exact catalog context and fresh quota evidence");
    assert.strictEqual(candidates[0].model, "gpt-6-sol");
    assert.strictEqual(rankCodexCatalogCandidates([{ slug: "gpt-6-sol", context_window: 65536 }], { ...requirement, authorized: false }).length, 0, "external-send approval is mandatory");
    assert.strictEqual(rankCodexCatalogCandidates([{ slug: "gpt-6-sol", context_window: 65536 }], { ...requirement, quota: { ...quota, measuredAt: new Date(now - 10 * 60_000).toISOString() } }).length, 0, "stale Codex quota is not eligible");
  }
  {
    const routeRoot = path.join(path.resolve(__dirname, "../../.."), "tmp", "ai-ops-route-fixture");
    fs.rmSync(routeRoot, { recursive: true, force: true });
    fs.mkdirSync(routeRoot, { recursive: true });
    const exactModel = "qwen3.8:27b";
    const plan = {
      endpoint: "http://127.0.0.1:11434", taskType: "coding", taskScale: "Small",
      estimatedInputTokens: 1280, tokenEstimateMethod: "utf8-byte/2 conservative local estimate", plannerModel: exactModel,
      selector: { SelectedModel: exactModel }, contextFiles: [],
      candidates: [{ model: exactModel, score: 0.83, evidence: ["installed:true", "vram-fit:true", "context-hint:32768"] }],
    };
    let routedWorkerModel;
    const local = {
      provider: "local.openai-compatible",
      async discover() { return { provider: this.provider, label: "Local", available: true, mode: "local", capabilities: ["executor"] }; },
      async connectConversation() {},
      async submit(task, prompt, options) {
        if (task.id.endsWith("-auto-route")) return { provider: this.provider, model: exactModel, text: JSON.stringify({ candidateId: `${this.provider}::${exactModel}`, difficulty: "simple", reason: "verified candidate fits estimated context" }) };
        routedWorkerModel = options?.model;
        return { provider: this.provider, model: options?.model, text: "worker result" };
      },
      async cancel() {},
    };
    const autoBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(routeRoot, "broker", "events.enc.jsonl"), Buffer.alloc(32, 67)), [local], async () => plan);
    await autoBroker.initialize();
    const task = await autoBroker.createTask({ title: "auto route", goal: "format this", originProvider: "openai.chatgpt.app", workspacePath: "D:/Workspace/Integrated POWER", privacy: "local", budget: { maxParticipants: 1, allowApiSpend: false } });
    const routedEvent = await autoBroker.delegate({ taskId: task.id, provider: "auto", prompt: "format this", expectedRevision: task.revision });
    assert.strictEqual(routedEvent.actor, "local.openai-compatible", "auto routing dispatches only the validated candidate provider");
    assert.strictEqual(routedEvent.payload.routingDecision.model, exactModel, "route decision is persisted with the delegated event");
    assert.strictEqual(routedWorkerModel, exactModel, "the actual worker receives the exact model selected by the local decision");
    fs.rmSync(routeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  {
    const selected = selectCodexRateLimitWindows({
      rateLimits: { limitId: "codex_other", primary: { usedPercent: 80 }, secondary: { usedPercent: 60 } },
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: { windowDurationMins: 300, usedPercent: 42 }, secondary: { windowDurationMins: 10080, usedPercent: 12 } },
        other: { limitId: "other", primary: { windowDurationMins: 300, usedPercent: 5 }, secondary: { windowDurationMins: 10080, usedPercent: 6 } },
      },
    });
    assert.strictEqual(selected.fiveHour.usedPercent, 42, "the nested codex snapshot supplies its own five-hour duration bucket");
    assert.strictEqual(selected.weekly.usedPercent, 12, "the nested codex snapshot supplies its own weekly duration bucket");
    const legacy = selectCodexRateLimitWindows({ rateLimits: { primary: { usedPercent: 3 }, secondary: { usedPercent: 80 } } });
    assert.strictEqual(legacy.fiveHour.usedPercent, 3, "legacy unlabeled response retains documented primary fallback");
    assert.strictEqual(legacy.weekly.usedPercent, 80);
    const unknown = selectCodexRateLimitWindows({ rateLimitsByLimitId: { monthly: { limitId: "monthly", primary: { windowDurationMins: 43200, usedPercent: 1 } } } });
    assert.strictEqual(unknown.fiveHour, undefined, "unknown windows are not mislabeled as five-hour quota");
    assert.strictEqual(unknown.weekly, undefined, "unknown windows are not mislabeled as weekly quota");
    const noCodex = selectCodexRateLimitWindows({
      rateLimits: { limitId: "other", primary: { usedPercent: 2 }, secondary: { usedPercent: 3 } },
      rateLimitsByLimitId: { other: { limitId: "other", primary: { usedPercent: 2 }, secondary: { usedPercent: 3 } } },
    });
    assert.deepStrictEqual(noCodex, {}, "a non-codex limit bucket cannot be relabeled as Codex quota");
  }
  {
    const measuredAt = "2026-10-13T04:00:00.000Z";
    const tokenManager = {
      async getStatus(fileUri, options) {
        assert.strictEqual(fileUri, undefined);
        assert.deepStrictEqual(options, { refreshQuota: true, forceRefresh: true });
        return {
          antigravityTokensLeft: 40, antigravityMax: 100, antigravityPercentage: 40,
          antigravityWeeklyTokensLeft: 70, antigravityWeeklyMax: 200,
          opusTokensLeft: 10, opusMax: 50, opusWeeklyTokensLeft: 20, opusWeeklyMax: 80,
          codexTokensLeft: 60, codexMax: 100, codexWeeklyTokensLeft: 120, codexWeeklyMax: 200,
          codexStatus: "Measured", recommendedTaskWeight: "degraded", activity: [],
          errors: ["synthetic provider warning"],
          quotaPools: [{ id: "codex.5h", provider: "codex", remainingPercentage: 60, source: "official-api", confidence: "reported-quota" }],
          localComputeStatus: { endpointHealth: "ok", loadedModels: ["qwen3.8:27b"], gpus: [{ id: 0, name: "Synthetic GPU", utilizationPercentage: 12, vramUsedMb: 1024, vramTotalMb: 8192 }] },
          claudeDirectUsage: { status: "measured", sources: ["synthetic"], lastMeasuredAt: measuredAt, today: { totalTokens: 11, billableTokens: 9, reasoningOutputTokens: 2, eventCount: 1 }, sevenDays: { totalTokens: 21, billableTokens: 18, reasoningOutputTokens: 3, eventCount: 2 } },
        };
      },
    };
    const collected = await scanLiveTokenStatus({ force: true, tokenManager, now: () => new Date(measuredAt) });
    assert.strictEqual(collected.lastSync, measuredAt, "cold-start collection reports completion time");
    assert.strictEqual(collected.codexTokensLeft, 60);
    assert.strictEqual(collected.taskRouting, "degraded");
    assert.strictEqual(collected.quotaPools[0].source, "official-api");
    assert.strictEqual(collected.localComputeStatus.loadedModels[0], "qwen3.8:27b");
    assert.strictEqual(collected.directUsage.lastMeasuredAt, measuredAt);
    assert.deepStrictEqual(collected.errors, ["synthetic provider warning"]);
    const staleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "integrated-power-stale-token-"));
    try {
      const staleFile = path.join(staleRoot, "token_status.json");
      fs.writeFileSync(staleFile, JSON.stringify({ lastSync: "2020-01-01T00:00:00.000Z", codexPercentage: 100 }));
      let staleCollectionCalls = 0;
      const staleResult = await scanLiveTokenStatus({
        tokenStatusPath: staleFile,
        now: () => new Date(measuredAt),
        tokenManager: { async getStatus(_uri, options) { staleCollectionCalls++; assert.deepStrictEqual(options, { refreshQuota: true, forceRefresh: false }); return { codexPercentage: 33, codexTokensLeft: 33, codexMax: 100, codexWeeklyTokensLeft: 50, codexWeeklyMax: 100, antigravityTokensLeft: 0, antigravityMax: 0, antigravityWeeklyTokensLeft: 0, antigravityWeeklyMax: 0, opusTokensLeft: 0, opusMax: 0, opusWeeklyTokensLeft: 0, opusWeeklyMax: 0, codexStatus: "fresh", llmStatus: "offline", recommendedTaskWeight: "normal", activity: [] }; } },
      });
      assert.strictEqual(staleCollectionCalls, 1, "stale file triggers the shared collector exactly once");
      assert.strictEqual(staleResult.codexPercentage, 33);
      assert.strictEqual(staleResult.lastSync, "", "collection completion is not a quota measurement timestamp");

      const partialPath = path.join(staleRoot, "partial-token-status.json");
      fs.writeFileSync(partialPath, JSON.stringify({
        lastSync: measuredAt,
        opusWeeklyPercentage: 40,
        opusWeeklyTokensLeft: 400,
        opusWeeklyMax: 1000,
        quotaPools: [{ id: "antigravity.default", provider: "antigravity", remainingPercentage: 100, measuredAt }],
      }));
      const partialResult = await scanLiveTokenStatus({ tokenStatusPath: partialPath, now: () => new Date(measuredAt) });
      assert.strictEqual(partialResult.antigravityPercentage, 100);
      assert.strictEqual(partialResult.opusWeeklyPercentage, undefined, "a fresh partial provider sample cannot republish a stale weekly flat-field fallback");
      assert.strictEqual(partialResult.opusWeeklyTokensLeft, undefined, "stale absolute counts are removed with their missing quota window");

      const idleResult = await scanLiveTokenStatus({ tokenStatusPath: null, now: () => new Date(measuredAt), tokenManager: {
        async getStatus() { return { localComputeStatus: { endpointHealth: "idle", loadedModels: [], gpus: [] }, errors: [] }; },
      } });
      assert.strictEqual(idleResult.localComputeStatus.status, "online", "a responsive idle local endpoint is connected, not offline");

      // When force=true and no IDE force-refresh handler is registered (standalone mode),
      // a fresh token_status.json must be bypassed so force=1 actually runs the collector.
      const freshFile = path.join(staleRoot, "fresh-force-bypass.json");
      fs.writeFileSync(freshFile, JSON.stringify({
        lastSync: measuredAt,
        updatedAt: measuredAt,
        writer: "broker-headless",
        codexPercentage: 99,
        quotaPools: [{ id: "codex.5h", provider: "codex", remainingPercentage: 99, measuredAt }],
      }));
      let forcedCalls = 0;
      const forcedBypass = await scanLiveTokenStatus({
        force: true,
        tokenStatusPath: freshFile,
        now: () => new Date(measuredAt),
        tokenManager: {
          async getStatus(_uri, options) {
            forcedCalls++;
            assert.deepStrictEqual(options, { refreshQuota: true, forceRefresh: true });
            return { codexPercentage: 42, quotaPools: [{ id: "codex.5h", provider: "codex", remainingPercentage: 42, measuredAt }], errors: [] };
          },
        },
      });
      assert.strictEqual(forcedCalls, 1, "force=true without IDE handler must bypass fresh token_status.json");
      assert.strictEqual(forcedBypass.codexPercentage, 42);
    } finally {
      fs.rmSync(staleRoot, { recursive: true, force: true });
    }
  }

  const manifestPath = path.join(__dirname, "..", "out", "broker", "broker-manifest.json");
  execFileSync(process.execPath, [path.join(__dirname, "build-broker-package.js")], { stdio: "inherit" });
  execFileSync(process.execPath, [path.join(__dirname, "write-broker-manifest.js")], { stdio: "pipe" });
  const brokerManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.strictEqual(brokerManifest.entrypoint, "index.js");
  assert.strictEqual(brokerManifest.schemaVersion, 2);
  assert.ok(brokerManifest.capabilities.includes("runs.read"));
  const brokerRoot = path.dirname(manifestPath);
  assert.strictEqual(brokerManifest.assetRoot, "../..");
  const brokerAssets = path.resolve(brokerRoot, brokerManifest.assetRoot);
  assert.ok(fs.existsSync(path.join(brokerAssets, "scripts", "read-agy-credential.ps1")), "manifest resource root includes existing credential authority");
  assert.ok(fs.existsSync(path.join(brokerAssets, "assets", "ip-orchestrator-plugin", "skills", "ip-orchestrator", "scripts", "Select-LocalLLMModel.ps1")), "manifest resource root includes existing selector authority");
  const sourceHash = crypto.createHash("sha256");
  const runtimeFiles = fs.readdirSync(brokerRoot, { recursive: true }).filter((entry) => typeof entry === "string" && entry.endsWith(".js")).sort();
  for (const relativePath of runtimeFiles) {
    sourceHash.update(relativePath.replace(/\\/g, "/"));
    sourceHash.update(Buffer.from([0]));
    sourceHash.update(fs.readFileSync(path.join(brokerRoot, relativePath)));
  }
  assert.strictEqual(brokerManifest.sourceDigest, sourceHash.digest("hex"), "manifest digest covers the sorted broker runtime tree");
  const isolatedPackage = fs.mkdtempSync(path.join(__dirname, "..", ".broker-isolated-"));
  try {
    fs.cpSync(brokerRoot, path.join(isolatedPackage, "broker"), { recursive: true });
    const packagedRuntimeScript = String.raw`
const fs = require('fs');
const path = require('path');
const { IntegratedPowerBroker, EncryptedEventLedger, startBrokerServer } = require('./broker/index.js');
const stateRoot = process.env.BROKER_TEST_STATE_ROOT;
const workspaceId = 'packaged-fixture';
const workspaceRoot = path.join(stateRoot, 'workspaces', workspaceId);
const aiOpsRoot = path.join(stateRoot, 'ai-ops-fixture');
const aiOpsSessionId = '0123456789abcdef0123456789abcdef';
const terminalId = 'fixture-terminal';
fs.mkdirSync(path.join(aiOpsRoot, 'results'), { recursive: true });
fs.writeFileSync(path.join(aiOpsRoot, 'processed_sessions.json'), JSON.stringify({ sessions: {
  [aiOpsSessionId]: { native_id: 'native-1', provider: 'google.antigravity.ide', tool: 'Antigravity IDE', model: 'gemini-4-hydrogen-xhigh', project_dir: 'D:/Workspace/project', started_at: '2026-12-01T00:00:00Z', last_activity_at: '2026-12-01T00:01:00Z', terminal_id: terminalId, terminal_at: '2026-12-01T00:02:00Z', terminal_reason: 'completed', review_status: 'reviewed', reviewed_terminal_id: terminalId, prompt: 'PRIVATE_TRANSCRIPT_MARKER', tool_calls: ['PRIVATE_TOOL_MARKER'] },
}}));
const terminalSuffix = require('crypto').createHash('sha256').update(terminalId).digest('hex').slice(0, 12);
fs.writeFileSync(path.join(aiOpsRoot, 'results', aiOpsSessionId + '-finished-' + terminalSuffix + '.json'), JSON.stringify({ should_save: true, review_date: '2026-12-01', has_mistake: true, task_type: 'coding', mistake: 'Sanitized summary', prompt: 'PRIVATE_TRANSCRIPT_MARKER', response: 'PRIVATE_RESPONSE_MARKER' }));
fs.mkdirSync(path.join(workspaceRoot, '.agent-runs'), { recursive: true });
fs.mkdirSync(path.join(workspaceRoot, 'reports'), { recursive: true });
fs.writeFileSync(path.join(workspaceRoot, '.agent-runs', 'runs.jsonl'), JSON.stringify({ id: 'cold-run', status: 'completed' }) + '\n');
fs.writeFileSync(path.join(workspaceRoot, 'reports', 'local_llm_metrics.csv'), 'Timestamp,TaskTitle,Model,TaskScale,ActualElapsedSeconds,TotalTokens,TaskType,Provider,Success,OutputChars,TokensPerSecond,SelectedBy,SelectionReason,ErrorMessage\n2026-10-13T00:00:00Z,cold,qwen3.8:27b,small,1,2,inference,ollama,true,3,2,selector,fixture,\n');
(async () => {
  const key = Buffer.alloc(32, 31);
  const ledgerPath = path.join(stateRoot, 'broker', 'events.enc.jsonl');
  let broker = new IntegratedPowerBroker(new EncryptedEventLedger(ledgerPath, key), []);
  await broker.initialize();
  const linkedTask = await broker.createTask({ title: 'linked native session', goal: 'project audit', originProvider: 'google.antigravity.ide', workspacePath: 'D:/Workspace/project', linkedConversationId: 'native-1', linkedProvider: 'google.antigravity.ide' });
  let server = await startBrokerServer(broker, 0, { aiOpsStateRoot: aiOpsRoot });
  const base = 'http://127.0.0.1:' + server.port;
  const health = await fetch(base + '/health').then((response) => response.json());
  const quotaSettings = await fetch(base + '/v1/settings/quota').then((response) => response.json());
  const runs = await fetch(base + '/v1/runs?workspaceId=' + workspaceId).then((response) => response.json());
  const metrics = await fetch(base + '/v1/metrics/local-llm?workspaceId=' + workspaceId).then((response) => response.json());
  const aiOps = await fetch(base + '/v1/ai-ops/sessions').then((response) => response.json());
  const deniedAiOps = await fetch(base + '/v1/ai-ops/sessions', { headers: { origin: 'https://untrusted.example' } });
  const created = await fetch(base + '/v1/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'cold-start continuity', goal: 'persist state', originProvider: 'local.openai-compatible' }) }).then((response) => response.json());
  await server.close();
  broker = new IntegratedPowerBroker(new EncryptedEventLedger(ledgerPath, key), []);
  await broker.initialize();
  server = await startBrokerServer(broker, 0);
  const tasks = await fetch('http://127.0.0.1:' + server.port + '/v1/tasks').then((response) => response.json());
  await server.close();
  if (health.schemaVersion !== 2 || quotaSettings.initialized !== false || runs.runs[0]?.id !== 'cold-run' || metrics.metrics[0]?.taskTitle !== 'cold' || !tasks.tasks.some((task) => task.id === created.task.id) || aiOps.sessions[0]?.linked_task_id !== linkedTask.id || aiOps.sessions[0]?.review_summary?.mistake !== 'Sanitized summary' || JSON.stringify(aiOps).includes('PRIVATE_TRANSCRIPT_MARKER') || JSON.stringify(aiOps).includes('PRIVATE_TOOL_MARKER') || JSON.stringify(aiOps).includes('PRIVATE_RESPONSE_MARKER') || deniedAiOps.status !== 403) throw new Error('packaged cold-start HTTP/state continuity failed');
  process.stdout.write(JSON.stringify({ schemaVersion: health.schemaVersion, runId: runs.runs[0].id, metricTask: metrics.metrics[0].taskTitle, taskId: created.task.id, settingsInitialized: quotaSettings.initialized }));
})().catch((error) => { console.error(error); process.exitCode = 1; });
`;
    const packagedEvidence = execFileSync(process.execPath, ["-e", packagedRuntimeScript], {
      cwd: isolatedPackage,
      env: { ...process.env, USERPROFILE: isolatedPackage, HOME: isolatedPackage, LOCALAPPDATA: isolatedPackage, INTEGRATED_POWER_STATE_ROOT: path.join(isolatedPackage, "state"), BROKER_TEST_STATE_ROOT: path.join(isolatedPackage, "state") },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.deepStrictEqual(JSON.parse(packagedEvidence), { schemaVersion: 2, runId: "cold-run", metricTask: "cold", taskId: JSON.parse(packagedEvidence).taskId, settingsInitialized: false });
  } finally {
    fs.rmSync(isolatedPackage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  {
    const notificationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "integrated-power-notifications-"));
    const notificationBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(notificationRoot, "broker", "events.enc.jsonl"), Buffer.alloc(32, 77)), []);
    await notificationBroker.initialize();
    let authoritativeStatus;
    const notificationServerOptions = { stateRoot: notificationRoot, autoSchedule: false, tokenStatusReader: async () => authoritativeStatus };
    let notificationServer = await startBrokerServer(notificationBroker, 0, notificationServerOptions);
    const notificationUrl = () => `http://127.0.0.1:${notificationServer.port}/v1/notifications/quota-refill`;
    const settingsUrl = () => `http://127.0.0.1:${notificationServer.port}/v1/settings/quota`;
    const sample = (value) => ({
      antigravityPercentage: value, antigravityWeeklyPercentage: value,
      opusPercentage: value, opusWeeklyPercentage: value,
      codexPercentage: value, codexWeeklyPercentage: value,
      claudePercentage: value, claudeWeeklyPercentage: value,
    });
    const postStatus = async (status, requestId) => fetch(notificationUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idempotencyKey: requestId }) });
    try {
      const initial = await fetch(settingsUrl()).then((response) => response.json());
      const initialize = await fetch(settingsUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: initial.revision, initializeFrom: "desktop", idempotencyKey: "notify-settings", settings: { notifyOnFull: true } }) });
      assert.strictEqual(initialize.status, 200);
      authoritativeStatus = sample(20);
      const baseline = await postStatus(sample(20), "notify-baseline");
      assert.strictEqual(baseline.status, 200, "broker exposes the canonical refill claim API");
      assert.deepStrictEqual((await baseline.json()).notifications, []);
      authoritativeStatus = sample(100);
      const [firstClaim, secondClaim] = await Promise.all([postStatus(sample(100), "notify-refill-client-a"), postStatus(sample(100), "notify-refill-client-b")]);
      const claims = await Promise.all([firstClaim.json(), secondClaim.json()]);
      assert.deepStrictEqual(claims.map((claim) => claim.notifications.length).sort(), [0, 8], "competing UI clients receive one shared set of eight refill events");
      assert.strictEqual(claims.flatMap((claim) => claim.notifications).filter((item) => item.configKey === "notifications.antigravityGemini5h").length, 1);
      const staleOutOfOrder = await postStatus(sample(20), "notify-stale-client").then((response) => response.json());
      assert.deepStrictEqual(staleOutOfOrder.notifications, [], "an out-of-order stale client payload cannot rewind the authoritative shared snapshot");
      await notificationServer.close();
      notificationServer = await startBrokerServer(notificationBroker, 0, notificationServerOptions);
      const afterRestart = await fetch(notificationUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((response) => response.json());
      assert.deepStrictEqual(afterRestart.notifications, [], "restart preserves the shared baseline and notified window IDs");
      const unchanged = await postStatus(sample(100), "notify-still-full").then((response) => response.json());
      assert.deepStrictEqual(unchanged.notifications, [], "repeated full snapshots do not duplicate notifications");
      authoritativeStatus = sample(30);
      const reset = await postStatus(sample(30), "notify-reset").then((response) => response.json());
      assert.deepStrictEqual(reset.notifications, []);
      authoritativeStatus = sample(100);
      const refillAgain = await postStatus(sample(100), "notify-refill-again").then((response) => response.json());
      assert.strictEqual(refillAgain.notifications.length, 8, "dropping below 100 resets notification claims for the next refill");
      const saved = await fetch(settingsUrl()).then((response) => response.json());
      const perWindowOff = await fetch(settingsUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: saved.revision, idempotencyKey: "notify-window-off", settings: { notifications: { antigravityGemini5h: false } } }) }).then((response) => response.json());
      authoritativeStatus = sample(20);
      await postStatus(sample(20), "notify-reset-window-off");
      authoritativeStatus = sample(100);
      const windowGated = await postStatus(sample(100), "notify-window-off-refill").then((response) => response.json());
      assert.strictEqual(windowGated.notifications.length, 7, "per-window setting filters only that shared event");
      const masterOff = await fetch(settingsUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: perWindowOff.revision, idempotencyKey: "notify-master-off", settings: { notifyOnFull: false } }) }).then((response) => response.json());
      authoritativeStatus = sample(20);
      await postStatus(sample(20), "notify-reset-master-off");
      authoritativeStatus = sample(100);
      const masterGated = await postStatus(sample(100), "notify-master-off-refill").then((response) => response.json());
      assert.strictEqual(masterGated.notifications.length, 0, "master setting gates all eight shared events");
      assert.strictEqual(masterOff.revision, perWindowOff.revision + 1);
    } finally {
      await notificationServer.close();
      fs.rmSync(notificationRoot, { recursive: true, force: true });
    }
  }
  const parsedRuns = parseRunJsonl([
    JSON.stringify({ id: "run-shared", title: "Quoted, title", status: "running", startedAt: "2026-10-13T01:00:00Z", artifacts: ["src/a.ts"] }),
    "{ malformed",
    JSON.stringify({ id: "run-shared", status: "completed", updatedAt: "2026-10-13T01:02:00Z", contextFiles: ["src/a.ts", "src/b.ts"] }),
  ].join("\n"), { normalizeArtifactPath: (value) => value });
  assert.strictEqual(parsedRuns.runs.length, 1, "shared run parser merges event deltas by id");
  assert.strictEqual(parsedRuns.runs[0].status, "completed");
  assert.strictEqual(parsedRuns.runs[0].active, false);
  assert.strictEqual(parsedRuns.runs[0].title, "Quoted, title");
  assert.strictEqual(parsedRuns.runs[0].contextFiles.length, 2);
  assert.strictEqual(parsedRuns.parseErrors.length, 1, "malformed JSONL is reported while valid records survive");
  const parsedMetrics = parseLocalLlmMetricsCsv('Timestamp,TaskTitle,Model,TaskScale,ActualElapsedSeconds,TotalTokens,TaskType,Provider,Success,OutputChars,TokensPerSecond,SelectedBy,SelectionReason,ErrorMessage\n2026-10-13T01:00:00Z,"task, one","qwen3.8:27b",large,4.5,28,inference,ollama,true,95,6.2,selector,"reason: ""selected""",');
  assert.strictEqual(parsedMetrics.metrics.length, 1, "shared CSV reader handles quoted commas and escaped quotes");
  assert.strictEqual(parsedMetrics.metrics[0].taskTitle, "task, one");
  assert.strictEqual(parsedMetrics.metrics[0].selectionReason, 'reason: "selected"');
  const multilineMetrics = parseLocalLlmMetricsCsv('Timestamp,TaskTitle,Model,TaskScale,ActualElapsedSeconds,TotalTokens,TaskType,Provider,Success,OutputChars,TokensPerSecond,SelectedBy,SelectionReason,ErrorMessage\n2026-10-13T01:00:00Z,"task\ncontinued",qwen3.8:27b,large,4.5,28,inference,ollama,true,95,6.2,selector,"line one\nline two",\n');
  assert.strictEqual(multilineMetrics.metrics[0].taskTitle, "task\ncontinued", "quoted CSV fields may span lines");
  assert.strictEqual(multilineMetrics.metrics[0].selectionReason, "line one\nline two");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "integrated-power-broker-"));
  try {
    const customAgyRoot = path.join(temp, "custom-antigravity", "bin");
    fs.mkdirSync(customAgyRoot, { recursive: true });
    const customAgyPath = path.join(customAgyRoot, process.platform === "win32" ? "agy.cmd" : "agy");
    fs.writeFileSync(customAgyPath, "fixture only; not executed");
    assert.strictEqual(findExecutableOnPath(process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"], { PATH: customAgyRoot }), customAgyPath, "prewarm resolves the installed CLI through existing PATH authority, including custom install roots");
    const ledger = new EncryptedEventLedger(path.join(temp, "events.enc.jsonl"), Buffer.alloc(32, 7));
    const adapters = [{
      provider: "google.antigravity.ide",
      async discover() { return { provider: this.provider, label: "Agy", available: true, mode: "gui", capabilities: ["leader", "executor", "streaming"] }; },
      async connectConversation() {},
      async submit() { return { provider: this.provider, text: "proposal" }; },
      async cancel() {},
    }];
    const broker = new IntegratedPowerBroker(ledger, adapters);
    await broker.initialize();
    const concurrentCreateInput = { title: "concurrent create", goal: "deduplicate", originProvider: "google.antigravity.ide", idempotencyKey: "create-same" };
    const [createdA, createdB] = await Promise.all([broker.createTask(concurrentCreateInput), broker.createTask(concurrentCreateInput)]);
    assert.strictEqual(createdA.id, createdB.id);
    assert.strictEqual((await broker.events(createdA.id)).filter((event) => event.type === "task.created").length, 1);
    const task = await broker.createTask({ title: "test", goal: "verify", originProvider: "google.antigravity.ide" });
    assert.strictEqual(task.revision, 1);
    await assert.rejects(() => broker.delegate({ taskId: task.id, provider: "google.antigravity.ide", prompt: "x", expectedRevision: 0 }), /revision conflict/i);
    await broker.delegate({ taskId: task.id, provider: "google.antigravity.ide", prompt: "x", expectedRevision: 1, idempotencyKey: "same" });
    const events = await broker.events(task.id);
    const duplicate = await broker.delegate({ taskId: task.id, provider: "google.antigravity.ide", prompt: "different", expectedRevision: 0, idempotencyKey: "same" });
    assert.strictEqual(duplicate.id, events.find((item) => item.type === "task.delegated").id);
    assert.ok(events.some((event) => event.type === "task.proposal"));
    assert.ok(events.some((event) => event.type === "task.completed"));
    assert.strictEqual(broker.getTask(task.id).status, "completed");
    assert.deepStrictEqual(broker.getTask(task.id).participants, ["google.antigravity.ide"]);

    // Concurrent GUI commands must serialize revision changes without
    // blocking cancellation of a provider that is still running.
    let releaseSlow;
    let slowCancelled = false;
    const slowAdapter = {
      provider: "local.openai-compatible",
      async discover() { return { provider: this.provider, label: "slow local", available: true, mode: "local", capabilities: ["executor", "cancel"] }; },
      async connectConversation() {},
      async submit() { await new Promise((resolve) => { releaseSlow = resolve; }); return { provider: this.provider, text: "slow proposal" }; },
      async cancel() { slowCancelled = true; releaseSlow?.(); },
    };
    const concurrentBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "concurrent.enc.jsonl"), Buffer.alloc(32, 12)), [slowAdapter]);
    await concurrentBroker.initialize();
    const concurrentTask = await concurrentBroker.createTask({ title: "concurrency", goal: "serialize", originProvider: slowAdapter.provider });
    const firstDelegation = concurrentBroker.delegate({ taskId: concurrentTask.id, provider: slowAdapter.provider, prompt: "slow", expectedRevision: concurrentTask.revision, idempotencyKey: "slow-delegation" });
    for (let attempt = 0; attempt < 20 && !(await concurrentBroker.events(concurrentTask.id)).some((item) => item.type === "task.delegated"); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(() => concurrentBroker.delegate({ taskId: concurrentTask.id, provider: slowAdapter.provider, prompt: "stale", expectedRevision: 0, idempotencyKey: "stale-delegation" }), /revision conflict/i);
    await concurrentBroker.cancel(concurrentTask.id, concurrentBroker.getTask(concurrentTask.id).revision, "cancel-slow");
    await firstDelegation;
    assert.strictEqual(slowCancelled, true);
    assert.strictEqual(concurrentBroker.getTask(concurrentTask.id).status, "cancelled");
    assert.ok(!(await concurrentBroker.events(concurrentTask.id)).some((item) => item.type === "task.completed"));

    let releaseFirst;
    let releaseSecond;
    const parallelAdapter = (provider, release) => ({
      provider,
      async discover() { return { provider: this.provider, label: provider, available: true, mode: "local", capabilities: ["executor"] }; },
      async connectConversation() {},
      async submit() { await new Promise((resolve) => { release.resolve = resolve; }); return { provider: this.provider, text: provider }; },
      async cancel() {},
    });
    const firstGate = {};
    const secondGate = {};
    const parallelBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "parallel.enc.jsonl"), Buffer.alloc(32, 13)), [
      parallelAdapter("local.openai-compatible", firstGate),
      parallelAdapter("google.antigravity.ide", secondGate),
    ]);
    await parallelBroker.initialize();
    const parallelTask = await parallelBroker.createTask({ title: "parallel", goal: "wait for all", originProvider: "local.openai-compatible" });
    const firstParallel = parallelBroker.delegate({ taskId: parallelTask.id, provider: "local.openai-compatible", prompt: "first", expectedRevision: parallelTask.revision, idempotencyKey: "parallel-first" });
    for (let attempt = 0; attempt < 20 && !(await parallelBroker.events(parallelTask.id)).some((item) => item.type === "task.delegated"); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    const secondParallel = parallelBroker.delegate({ taskId: parallelTask.id, provider: "google.antigravity.ide", prompt: "second", expectedRevision: parallelBroker.getTask(parallelTask.id).revision, idempotencyKey: "parallel-second" });
    for (let attempt = 0; attempt < 20 && (await parallelBroker.events(parallelTask.id)).filter((item) => item.type === "task.delegated").length < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    firstGate.resolve();
    await firstParallel;
    assert.strictEqual(parallelBroker.getTask(parallelTask.id).status, "running");
    assert.ok(!(await parallelBroker.events(parallelTask.id)).some((item) => item.type === "task.completed"));
    secondGate.resolve();
    await secondParallel;
    assert.strictEqual(parallelBroker.getTask(parallelTask.id).status, "completed");
    assert.strictEqual((await parallelBroker.events(parallelTask.id)).filter((item) => item.type === "task.completed").length, 1);

    const proposal = (await broker.listProposals(task.id))[0];
    const evaluationEvent = await broker.recordEvaluation({ taskId: task.id, proposalId: proposal.id, evaluator: "google.antigravity.ide", score: 0.9, rationale: "verified proposal", expectedRevision: task.revision, idempotencyKey: "evaluation-key" });
    const evidenceEvent = await broker.recordEvidence({ taskId: task.id, kind: "test", label: "broker test", passed: true, details: "automated verification", expectedRevision: broker.getTask(task.id).revision, idempotencyKey: "evidence-key" });
    const synthesisEvent = await broker.synthesize({ taskId: task.id, provider: "google.antigravity.ide", content: "synthesized result", confidence: 0.9, evidenceIds: [evidenceEvent.payload.id], expectedRevision: broker.getTask(task.id).revision, idempotencyKey: "synthesis-key" });
    assert.strictEqual(evaluationEvent.type, "task.evaluation");
    assert.strictEqual(synthesisEvent.type, "task.synthesis");
    assert.strictEqual((await broker.listEvaluations(task.id)).length, 1);
    assert.strictEqual(shouldEscalate(task, [{ passed: false }]), true);
    const decision = chooseProvider({ task, capabilities: await broker.discover() });
    assert.strictEqual(decision.provider, "google.antigravity.ide");
    assert.strictEqual(selectPreferredLocalModel(["qwen2.5:7b", "qwen2.5-coder:32b", "qwen3.6:27b", "qwen3.8:27b", "gpt-oss:20b"]), "qwen3.8:27b");
    const contextRoot = path.join(temp, "context");
    fs.mkdirSync(contextRoot, { recursive: true });
    fs.writeFileSync(path.join(contextRoot, "new.ts"), "const token = secret-value;", "utf8");
    const context = buildWorkspaceContext(contextRoot, ["new.ts"], 2000);
    assert.ok(context.text.includes("new.ts"));
    assert.ok(context.text.includes("token=[redacted]"));
    assert.ok(!context.text.includes("secret-value"));
    fs.writeFileSync(path.join(contextRoot, "secrets.ts"), "const auth = 'Bearer abc.def.ghi'; const key = 'sk-12345678901234567890';", "utf8");
    const redactedContext = buildWorkspaceContext(contextRoot, ["secrets.ts"], 2000);
    assert.ok(redactedContext.text.includes("Bearer [redacted]"));
    assert.ok(redactedContext.text.includes("sk-[redacted]"));
    assert.ok(!redactedContext.text.includes("abc.def.ghi"));
    fs.writeFileSync(path.join(contextRoot, "second.ts"), `${"const second = true;\n".repeat(100)}`, "utf8");
    const truncatedContext = buildWorkspaceContext(contextRoot, ["new.ts", "second.ts"], 1000);
    assert.strictEqual(new Set(truncatedContext.files).size, truncatedContext.files.length);
    assert.strictEqual(new Set(truncatedContext.omittedFiles).size, truncatedContext.omittedFiles.length);
    assert.ok(!truncatedContext.omittedFiles.includes("new.ts"));
    assert.ok(!truncatedContext.omittedFiles.includes("second.ts"));
    const restored = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "events.enc.jsonl"), Buffer.alloc(32, 7)), adapters);
    await restored.initialize();
    assert.strictEqual(restored.getTask(task.id).revision, task.revision);
    assert.strictEqual(restored.getTask(task.id).delegationDepth, 1);
    assert.strictEqual(restored.getTask(task.id).status, "completed");
    const sourceLedgerPath = path.join(temp, "legacy", "events.enc.jsonl");
    const canonicalLedgerPath = path.join(temp, "canonical", "events.enc.jsonl");
    const legacyKey = Buffer.alloc(32, 41);
    const canonicalKey = Buffer.alloc(32, 42);
    const legacyEvent = (await broker.events(task.id))[0];
    await new EncryptedEventLedger(sourceLedgerPath, legacyKey).append(legacyEvent);
    assert.strictEqual(await migrateEncryptedLedger(sourceLedgerPath, canonicalLedgerPath, legacyKey, canonicalKey), "migrated");
    assert.deepStrictEqual(await new EncryptedEventLedger(canonicalLedgerPath, canonicalKey).list(), [legacyEvent]);
    assert.strictEqual(await migrateEncryptedLedger(sourceLedgerPath, canonicalLedgerPath, legacyKey, canonicalKey), "destination-current");
    const sqlLegacyPath = path.join(temp, "sql-legacy", "events.enc.jsonl");
    const sqlLegacy = new SqlCipherEventLedger(sqlLegacyPath, legacyKey);
    await sqlLegacy.append(legacyEvent);
    sqlLegacy.close();
    const sqlMigrationTarget = path.join(temp, "sql-migration-target", "events.enc.jsonl");
    await migrateBrokerLedgers([{ path: sqlLegacyPath, key: legacyKey }], sqlMigrationTarget, () => canonicalKey);
    assert.deepStrictEqual(await new EncryptedEventLedger(sqlMigrationTarget, canonicalKey).list(), [legacyEvent], "legacy SQLCipher history is re-encrypted without deleting its source");
    assert.strictEqual(fs.existsSync(sqlLegacyPath), true);
    const divergedSourcePath = path.join(temp, "legacy-diverged", "events.enc.jsonl");
    const divergedEvent = { ...legacyEvent, id: `${legacyEvent.id}-other` };
    await new EncryptedEventLedger(divergedSourcePath, legacyKey).append(divergedEvent);
    const pairConflictTarget = path.join(temp, "pair-conflict", "events.enc.jsonl");
    await assert.rejects(() => migrateBrokerLedgers([
      { path: sourceLedgerPath, key: legacyKey },
      { path: divergedSourcePath, key: legacyKey },
    ], pairConflictTarget, () => canonicalKey), /histories diverge/);
    assert.strictEqual(fs.existsSync(pairConflictTarget), false, "all legacy histories are preflighted before destination writes");
    const fallbackCanonicalPath = path.join(temp, "fallback-canonical", "events.enc.jsonl");
    const fallbackCanonicalEvent = { ...legacyEvent, id: `${legacyEvent.id}-fallback` };
    await new EncryptedEventLedger(`${fallbackCanonicalPath}.jsonl`, canonicalKey).append(fallbackCanonicalEvent);
    const selectedFallback = createPreferredEventLedger(fallbackCanonicalPath, canonicalKey);
    assert.deepStrictEqual(await selectedFallback.list(), [fallbackCanonicalEvent], "existing encrypted fallback remains the selected canonical ledger");
    const corruptSource = path.join(temp, "corrupt", "events.enc.jsonl");
    fs.mkdirSync(path.dirname(corruptSource), { recursive: true });
    fs.writeFileSync(corruptSource, '{"version":1,"iv":"bad","tag":"bad","ciphertext":"bad"}\n', "utf8");
    await assert.rejects(() => migrateEncryptedLedger(corruptSource, path.join(temp, "corrupt-target", "events.enc.jsonl"), legacyKey, canonicalKey), /Unable to read encrypted ledger record/);
    assert.strictEqual(fs.existsSync(path.join(temp, "corrupt-target", "events.enc.jsonl")), false);
    const conflictPath = path.join(temp, "conflict", "events.enc.jsonl");
    const conflictingEvent = { ...legacyEvent, id: `${legacyEvent.id}-divergent`, revision: legacyEvent.revision + 100 };
    await new EncryptedEventLedger(conflictPath, canonicalKey).append(conflictingEvent);
    const conflictingBefore = fs.readFileSync(conflictPath);
    await assert.rejects(() => migrateEncryptedLedger(sourceLedgerPath, conflictPath, legacyKey, canonicalKey), /histories diverge/);
    assert.deepStrictEqual(fs.readFileSync(conflictPath), conflictingBefore, "conflicting target history is preserved for user review");
    const approval = await restored.requestApproval(task.id, "merge", "Merge reviewed work", "google.antigravity.ide");
    const approvalRestored = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "events.enc.jsonl"), Buffer.alloc(32, 7)), adapters);
    await approvalRestored.initialize();
    assert.strictEqual(approvalRestored.getApprovals().some((item) => item.id === approval.id), true);
    await approvalRestored.approve(approval.id);
    const approvalFinal = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "events.enc.jsonl"), Buffer.alloc(32, 7)), adapters);
    await approvalFinal.initialize();
    assert.strictEqual(approvalFinal.getApprovals().some((item) => item.id === approval.id), false);

    const failingAdapter = {
      provider: "google.antigravity.ide",
      async discover() { return { provider: this.provider, label: "Agy", available: true, mode: "cli", capabilities: ["executor"] }; },
      async connectConversation() {},
      async submit() { throw new Error("simulated adapter failure"); },
      async cancel() {},
    };
    const failingBroker = new IntegratedPowerBroker(
      new EncryptedEventLedger(path.join(temp, "failure.enc.jsonl"), Buffer.alloc(32, 9)),
      [failingAdapter],
    );
    await failingBroker.initialize();
    const failingTask = await failingBroker.createTask({ title: "failure", goal: "propagate", originProvider: "google.antigravity.ide" });
    await assert.rejects(
      () => failingBroker.delegate({ taskId: failingTask.id, provider: "google.antigravity.ide", prompt: "fail", expectedRevision: failingTask.revision }),
      /simulated adapter failure/,
    );
    assert.strictEqual(failingBroker.getTask(failingTask.id).status, "failed");

    const apiAdapter = {
      provider: "xai.grok",
      async discover() { return { provider: this.provider, label: "API test", available: true, mode: "api", capabilities: ["executor"] }; },
      async connectConversation() {},
      async submit() { return { provider: this.provider, text: "api proposal" }; },
      async cancel() {},
    };
    const apiBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "api.enc.jsonl"), Buffer.alloc(32, 6)), [apiAdapter]);
    await apiBroker.initialize();
    const apiTask = await apiBroker.createTask({ title: "api budget", goal: "gate spend", originProvider: "xai.grok" });
    await assert.rejects(() => apiBroker.delegate({ taskId: apiTask.id, provider: "xai.grok", prompt: "blocked", expectedRevision: apiTask.revision }), /budget/i);
    const budgetApproval = await apiBroker.requestApproval(apiTask.id, "budget-overage", "Allow one approved API execution", "user", apiTask.revision, "budget-key");
    await apiBroker.approve(budgetApproval.id, apiBroker.getTask(apiTask.id).revision, "approve-budget-key");
    const externalApproval = await apiBroker.requestApproval(apiTask.id, "external-send", "Allow approved external task transfer", "user", apiBroker.getTask(apiTask.id).revision, "external-key");
    await apiBroker.approve(externalApproval.id, apiBroker.getTask(apiTask.id).revision, "approve-external-key");
    await apiBroker.delegate({ taskId: apiTask.id, provider: "xai.grok", prompt: "approved", expectedRevision: apiBroker.getTask(apiTask.id).revision });

    const gitRoot = path.join(temp, "git-workspace");
    fs.mkdirSync(gitRoot, { recursive: true });
    require("child_process").execFileSync("git", ["-C", gitRoot, "init", "-q"]);
    fs.writeFileSync(path.join(gitRoot, "README.md"), "isolated\n", "utf8");
    require("child_process").execFileSync("git", ["-C", gitRoot, "add", "."]);
    require("child_process").execFileSync("git", ["-C", gitRoot, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"]);
    const isolatedAdapter = {
      provider: "google.antigravity.ide",
      async discover() { return { provider: this.provider, label: "Agy", available: true, mode: "cli", capabilities: ["executor", "code-write"] }; },
      async connectConversation() {},
      async submit(task) { assert.ok(task.isolatedWorkspacePath); assert.notStrictEqual(task.workspacePath, gitRoot); fs.writeFileSync(path.join(task.workspacePath, "CHANGE.md"), "approved change\n", "utf8"); require("child_process").execFileSync("git", ["-C", task.workspacePath, "add", "."]); require("child_process").execFileSync("git", ["-C", task.workspacePath, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "change"]); return { provider: this.provider, text: "isolated" }; },
      async cancel() {},
    };
    const isolatedAdapter2 = {
      provider: "openai.codex.app",
      async discover() { return { provider: this.provider, label: "Codex", available: true, mode: "app-server", capabilities: ["executor", "code-write"] }; },
      async connectConversation() {},
      async submit(task) { assert.ok(task.isolatedWorkspacePath); fs.writeFileSync(path.join(task.workspacePath, "CODEX.md"), "second isolated change\n", "utf8"); require("child_process").execFileSync("git", ["-C", task.workspacePath, "add", "."]); require("child_process").execFileSync("git", ["-C", task.workspacePath, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "codex change"]); return { provider: this.provider, text: "second isolated" }; },
      async cancel() {},
    };
    const isolatedBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "isolated.enc.jsonl"), Buffer.alloc(32, 8)), [isolatedAdapter, isolatedAdapter2]);
    await isolatedBroker.initialize();
    const isolatedTask = await isolatedBroker.createTask({ title: "isolation", goal: "write safely", originProvider: isolatedAdapter.provider, workspacePath: gitRoot, privacy: "external-approved", budget: { allowApiSpend: true } });
    await isolatedBroker.delegate({ taskId: isolatedTask.id, provider: isolatedAdapter.provider, prompt: "write", expectedRevision: isolatedTask.revision });
    assert.ok(isolatedBroker.getTask(isolatedTask.id).isolatedWorkspacePath);
    const firstWorkspace = isolatedBroker.getTask(isolatedTask.id).isolatedWorkspacePath;
    await isolatedBroker.delegate({ taskId: isolatedTask.id, provider: isolatedAdapter2.provider, prompt: "write second", expectedRevision: isolatedBroker.getTask(isolatedTask.id).revision });
    assert.notStrictEqual(isolatedBroker.getTask(isolatedTask.id).isolatedWorkspacePath, firstWorkspace);
    const mergeApproval = await isolatedBroker.requestApproval(isolatedTask.id, "merge", "merge", "user");
    await isolatedBroker.approve(mergeApproval.id);
    const mergeCommit = await isolatedBroker.mergeTask(isolatedTask.id, isolatedBroker.getTask(isolatedTask.id).revision);
    assert.match(mergeCommit, /^[0-9a-f]{7,}$/);
    assert.ok(fs.existsSync(path.join(gitRoot, "CHANGE.md")));
    const isolatedRestored = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "isolated.enc.jsonl"), Buffer.alloc(32, 8)), [isolatedAdapter, isolatedAdapter2]);
    await isolatedRestored.initialize();
    const restoredIsolatedTask = isolatedRestored.getTask(isolatedTask.id);
    assert.strictEqual(restoredIsolatedTask.status, "completed");
    assert.deepStrictEqual(restoredIsolatedTask.isolatedWorkspaces, []);
    assert.strictEqual(restoredIsolatedTask.workspacePath, gitRoot);

    // Stable Codex app-server JSONL handshake/event parsing with an in-memory transport.
    const { PassThrough } = require("stream");
    const fakeStdin = new PassThrough();
    const fakeStdout = new PassThrough();
    const fakeChild = {
      stdin: fakeStdin,
      stdout: fakeStdout,
      killed: false,
      kill() { this.killed = true; },
      on() { return this; },
    };
    fakeStdin.on("data", (chunk) => {
      const request = JSON.parse(String(chunk).trim());
      if (request.method === "initialize") fakeStdout.write(JSON.stringify({ id: request.id, result: {} }) + "\n");
      if (request.method === "thread/start") fakeStdout.write(JSON.stringify({ id: request.id, result: { thread: { id: "thr_test" } } }) + "\n");
      if (request.method === "turn/start") {
        fakeStdout.write(JSON.stringify({ id: request.id, result: { turn: { id: "turn_test", status: "inProgress" } } }) + "\n");
        fakeStdout.write(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "thr_test", delta: "READY" } }) + "\n");
        fakeStdout.write(JSON.stringify({ method: "turn/completed", params: { turn: { id: "turn_test", status: "completed" } } }) + "\n");
      }
    });
    const rpc = new JsonRpcStdioClient(fakeChild);
    await rpc.request("initialize", { clientInfo: { name: "test" } });
    rpc.notify("initialized", {});
    const started = await rpc.request("thread/start", {});
    const startedTurn = await rpc.request("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "test" }] });
    assert.strictEqual(await rpc.collectTurn(started.thread.id, startedTurn.turn.id), "READY");
    rpc.close();
    const hangingStdin = new PassThrough();
    const hangingStdout = new PassThrough();
    const hangingChild = { stdin: hangingStdin, stdout: hangingStdout, killed: false, kill() { this.killed = true; }, on(event, handler) { if (event === "close") this._close = handler; return this; } };
    const hangingRpc = new JsonRpcStdioClient(hangingChild);
    const hangingTurn = hangingRpc.collectTurn("thr_hanging");
    hangingRpc.close();
    await assert.rejects(hangingTurn, /closed/i);
    const mcpInit = await processMcpRequest(broker, { jsonrpc: "2.0", id: 11, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    const mcpTools = await processMcpRequest(broker, { jsonrpc: "2.0", id: 12, method: "tools/list", params: {} });
    assert.strictEqual(mcpInit.result.protocolVersion, "2025-06-18");
    assert.ok(mcpTools.result.tools.length >= 10);
    assert.ok(mcpTools.result.tools.some((tool) => tool.name === "integrated_power_cancel"));
    assert.ok(mcpTools.result.tools.some((tool) => tool.name === "integrated_power_merge"));
    const canonicalQuotaFixture = { codexPercentage: 0, codexWeeklyPercentage: 61, source: "synthetic-canonical-reader" };
    let mcpQuotaReads = 0;
    const mcpQuota = await processMcpRequest(broker, {
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "integrated_power_get_token_status", arguments: {} },
    }, async () => { mcpQuotaReads++; return canonicalQuotaFixture; });
    assert.deepStrictEqual(mcpQuota.result.structuredContent, canonicalQuotaFixture, "MCP quota tool returns the same injected canonical reader snapshot as HTTP");
    assert.strictEqual(mcpQuotaReads, 1, "MCP quota tool reads one canonical snapshot and does not invoke capability discovery");
    const keyPath = path.join(temp, "secure", "events.key");
    const keyring = new Map();
    const testKeyStore = {
      read(target) { return keyring.get(target); },
      write(target, value) { keyring.set(target, Buffer.from(value)); return true; },
      readFallback(target) { return keyring.get(`fallback:${target}`); },
      writeFallback(target, value) { keyring.set(`fallback:${target}`, Buffer.from(value)); return true; },
    };
    const firstKey = loadOrCreateLedgerKey(keyPath, testKeyStore);
    const secondKey = loadOrCreateLedgerKey(keyPath, testKeyStore);
    assert.strictEqual(firstKey.length, 32);
    assert.strictEqual(firstKey.equals(secondKey), true);
    const legacyKeyPath = path.join(temp, "legacy-key", "events.key");
    fs.mkdirSync(path.dirname(legacyKeyPath), { recursive: true });
    fs.writeFileSync(legacyKeyPath, Buffer.alloc(32, 91));
    const fallbackKeyring = new Map();
    const unavailableKeyStore = {
      read() { return undefined; }, write() { return false; },
      readFallback(target) { return fallbackKeyring.get(target); },
      writeFallback(target, value) { fallbackKeyring.set(target, Buffer.from(value)); return true; },
    };
    const preservedKey = loadOrCreateLedgerKey(legacyKeyPath, unavailableKeyStore);
    assert.deepStrictEqual(preservedKey, Buffer.alloc(32, 91), "an existing legacy key is never replaced with random bytes");
    assert.deepStrictEqual(loadExistingLedgerKey(legacyKeyPath, unavailableKeyStore), Buffer.alloc(32, 91));
    const providers = createFirstWaveAdapters().map((adapter) => adapter.provider);
    for (const provider of ["openai.chatgpt.app", "anthropic.claude.desktop", "anthropic.cowork", "xai.grok"]) assert.ok(providers.includes(provider));
    const hostIntegrations = listHostIntegrations();
    assert.strictEqual(hostIntegrations.length, 3);
    assert.ok(hostIntegrations.every((item) => item.capabilities.includes("leader")));
    assert.ok(!hostIntegrations.find((item) => item.provider === "openai.chatgpt.app").capabilities.includes("executor"));
    const installation = discoverInstallations();
    assert.ok(installation.some((item) => item.provider === "google.antigravity.ide"));
    assert.ok(installation.some((item) => item.provider === "anthropic.claude.desktop"));
    const originalChatGptUrl = process.env.INTEGRATED_POWER_CHATGPT_MCP_URL;
    const originalAppData = process.env.APPDATA;
    process.env.INTEGRATED_POWER_CHATGPT_MCP_URL = "https://tunnel.invalid/integrated-power/mcp";
    assert.strictEqual(listHostIntegrations().find((item) => item.provider === "openai.chatgpt.app").available, true);
    const claudeAppData = path.join(temp, "claude-appdata");
    fs.mkdirSync(path.join(claudeAppData, "Claude"), { recursive: true });
    fs.writeFileSync(path.join(claudeAppData, "Claude", "claude_desktop_config.json"), JSON.stringify({ mcpServers: { "integrated-power": { command: "node" } } }), "utf8");
    process.env.APPDATA = claudeAppData;
    assert.strictEqual(listHostIntegrations().find((item) => item.provider === "anthropic.claude.desktop").available, true);
    const claudeConfigPath = path.join(claudeAppData, "Claude", "claude_desktop_config.json");
    assert.throws(() => registerClaudeLocalMcp(false, claudeConfigPath), /confirmation/);
    const registration = registerClaudeLocalMcp(true, claudeConfigPath);
    assert.strictEqual(registration.changed, true);
    assert.ok(registration.backupPath && fs.existsSync(registration.backupPath));
    assert.ok(JSON.parse(fs.readFileSync(claudeConfigPath, "utf8")).mcpServers["integrated-power"]);
    if (originalChatGptUrl === undefined) delete process.env.INTEGRATED_POWER_CHATGPT_MCP_URL; else process.env.INTEGRATED_POWER_CHATGPT_MCP_URL = originalChatGptUrl;
    if (originalAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = originalAppData;
    const originalStateRoot = process.env.INTEGRATED_POWER_STATE_ROOT;
    process.env.INTEGRATED_POWER_STATE_ROOT = path.join(temp, "host-integrations");
    saveHostIntegrationConfig({ chatgptMcpUrl: "https://tunnel.invalid/mcp" }, true);
    assert.strictEqual(listHostIntegrations().find((item) => item.provider === "openai.chatgpt.app").available, true);
    assert.throws(() => saveHostIntegrationConfig({ chatgptMcpUrl: "http://127.0.0.1/mcp" }, true), /HTTPS/);
    if (originalStateRoot === undefined) delete process.env.INTEGRATED_POWER_STATE_ROOT; else process.env.INTEGRATED_POWER_STATE_ROOT = originalStateRoot;
    const sqlCipherPath = path.join(temp, "sqlcipher", "events.enc.jsonl");
    const sqlLedger = createPreferredEventLedger(sqlCipherPath, Buffer.alloc(32, 5));
    const sqlEvent = (await broker.events(task.id))[0];
    await sqlLedger.append(sqlEvent);
    assert.strictEqual((await sqlLedger.list(task.id)).length, 1);
    assert.strictEqual(sqlLedger instanceof SqlCipherEventLedger, true);
    assert.strictEqual(fs.readFileSync(sqlCipherPath).includes(Buffer.from("task.created")), false);
    sqlLedger.close?.();
    const telemetryRoot = path.join(temp, "telemetry-state");
    const workspaceId = "path-sharedfixture";
    const workspaceState = path.join(telemetryRoot, "workspaces", workspaceId);
    fs.mkdirSync(path.join(workspaceState, ".agent-runs"), { recursive: true });
    fs.mkdirSync(path.join(workspaceState, "reports"), { recursive: true });
    fs.writeFileSync(path.join(workspaceState, ".agent-runs", "runs.jsonl"), [
      JSON.stringify({ id: "shared-api-run", title: "Shared state", status: "running" }),
      "{ malformed",
      JSON.stringify({ id: "shared-api-run", status: "completed" }),
    ].join("\n"), "utf8");
    fs.writeFileSync(path.join(workspaceState, "reports", "local_llm_metrics.csv"), 'Timestamp,TaskTitle,Model,TaskScale,ActualElapsedSeconds,TotalTokens,TaskType,Provider,Success,OutputChars,TokensPerSecond,SelectedBy,SelectionReason,ErrorMessage\n2026-10-13T01:00:00Z,"task, one","qwen3.8:27b",large,4.5,28,inference,ollama,true,95,6.2,selector,"selected, preferred",\n', "utf8");
    const previousTelemetryRoot = process.env.INTEGRATED_POWER_STATE_ROOT;
    process.env.INTEGRATED_POWER_STATE_ROOT = telemetryRoot;
    let persistedTaskId;
    let dispatchCount = 0;
    let allowDispatch = true;
    let staleQuotaPoolId = "";
    const fakeQuota = {
      antigravityPercentage: 100, antigravityWeeklyPercentage: 80, antigravityResetTime: "2026-10-12T00:00:00.000Z",
      opusPercentage: 100, opusWeeklyPercentage: 80, opusResetTime: "2026-10-12T00:00:00.000Z",
      codexPercentage: 100, codexWeeklyPercentage: 80, codexResetTime: "2026-10-12T00:00:00.000Z",
      lastSync: new Date().toISOString(),
      quotaPools: [
        { id: "antigravity.default", provider: "antigravity", remainingPercentage: 100, windowDurationMins: 300, measuredAt: "" },
        { id: "antigravity.weekly", provider: "antigravity", remainingPercentage: 80, windowDurationMins: 10080, measuredAt: "" },
        { id: "opus.default", provider: "anthropic", remainingPercentage: 100, windowDurationMins: 300, measuredAt: "" },
        { id: "opus.weekly", provider: "anthropic", remainingPercentage: 80, windowDurationMins: 10080, measuredAt: "" },
        { id: "codex.5h", provider: "codex", remainingPercentage: 100, windowDurationMins: 300, measuredAt: "" },
        { id: "codex.weekly", provider: "codex", remainingPercentage: 80, windowDurationMins: 10080, measuredAt: "" },
      ],
    };
    const readFakeQuota = async () => {
      const measuredAt = new Date().toISOString();
      return {
        ...fakeQuota,
        lastSync: measuredAt,
        quotaPools: fakeQuota.quotaPools.map((pool) => ({
          ...pool,
          measuredAt: pool.id === staleQuotaPoolId ? new Date(Date.now() - 10 * 60_000).toISOString() : measuredAt,
        })),
      };
    };
    let dispatchedCalls = [];
    let restartHookCalls = 0;
    const httpServer = await startBrokerServer(broker, 0, {
      stateRoot: telemetryRoot,
      autoSchedule: false,
      onRestartRequested: () => { restartHookCalls += 1; },
      tokenStatusReader: readFakeQuota,
      prewarmDispatcher: async (target, model, root, account) => {
        dispatchCount++;
        dispatchedCalls.push({ target, model, account });
        return { spawned: allowDispatch, cancelledEarly: true, durationMs: 42 };
      },
    });
    try {
      const health = await fetch(`http://127.0.0.1:${httpServer.port}/health`).then((response) => response.json());
      assert.strictEqual(health.ok, true);
      assert.strictEqual(health.schemaVersion, 2);
      assert.strictEqual(health.restartSupported, true);
      assert.strictEqual(typeof health.pid, "number");
      assert.ok(health.capabilities.includes("runs.read"));
      const restartRes = await fetch(`http://127.0.0.1:${httpServer.port}/v1/broker/restart`, { method: "POST" });
      assert.strictEqual(restartRes.status, 202);
      const restartBody = await restartRes.json();
      assert.strictEqual(restartBody.restarting, true);
      await new Promise((r) => setTimeout(r, 220));
      assert.strictEqual(restartHookCalls, 1, "POST /v1/broker/restart must invoke onRestartRequested hook");
      const quotaSettingsUrl = `http://127.0.0.1:${httpServer.port}/v1/settings/quota`;
      const initialSettings = await fetch(quotaSettingsUrl).then((response) => response.json());
      assert.strictEqual(initialSettings.initialized, false);
      const seededSettings = {
        pollIntervalMs: 7000,
        notifyOnFull: false,
        prewarmModes: { antigravity: "once", opus: "click", codex: "always" },
        notifications: { antigravityGemini5h: false, claudeWeekly: false },
      };
      const settingsWrite = { expectedRevision: 0, initializeFrom: "ide", idempotencyKey: "settings-seed-1", settings: seededSettings };
      const settingsSaved = await fetch(quotaSettingsUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(settingsWrite) });
      assert.strictEqual(settingsSaved.status, 200);
      const settingsSnapshot = await settingsSaved.json();
      assert.strictEqual(settingsSnapshot.settings.notifyOnFull, false);
      assert.strictEqual(settingsSnapshot.settings.notifications.antigravityGemini5h, false);
      assert.strictEqual(settingsSnapshot.settings.notifications.chatgptWeekly, true);
      const settingsRetry = await fetch(quotaSettingsUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(settingsWrite) });
      assert.deepStrictEqual(await settingsRetry.json(), settingsSnapshot, "idempotent settings retry returns the original save result");
      const prewarmBody = { model: "antigravity", manual: false, expectedSettingsRevision: 1, idempotencyKey: "auto-once-window-a" };
      const [prewarmResponseA, prewarmResponseB] = await Promise.all([
        fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(prewarmBody) }),
        fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...prewarmBody, idempotencyKey: "auto-once-window-b" }) }),
      ]);
      const prewarmResults = await Promise.all([prewarmResponseA.json(), prewarmResponseB.json()]);
      assert.deepStrictEqual(prewarmResults.map((item) => item.status).sort(), ["dispatched", "duplicate"]);
      assert.strictEqual(prewarmResults.every((item) => item.timerConfirmed === false), true);
      assert.strictEqual(dispatchCount, 1, "two clients in one quota window cause one prewarm dispatch");
      const fiveHourEvents = await fetch(`http://127.0.0.1:${httpServer.port}/v1/notifications/prewarm?consumer=ipcc`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((response) => response.json());
      assert.ok(fiveHourEvents.notifications.some((event) => event.window === "5h" && event.message.includes("[5-hour]")), "5-hour prewarm status notifications identify the 5-hour window");
      fakeQuota.antigravityWeeklyPercentage = 100;
      const weeklyPrewarm = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "antigravity", window: "weekly", manual: true, idempotencyKey: "manual-antigravity-weekly-window" }) }).then((response) => response.json());
      assert.strictEqual(weeklyPrewarm.status, "dispatched");
      const weeklyEvents = await fetch(`http://127.0.0.1:${httpServer.port}/v1/notifications/prewarm?consumer=weekly-ipcc`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((response) => response.json());
      assert.ok(weeklyEvents.notifications.some((event) => event.window === "weekly" && event.message.includes("[Weekly (168h)]")), "weekly prewarm status notifications identify the weekly window");
      fakeQuota.antigravityWeeklyPercentage = 80;
      staleQuotaPoolId = "codex.5h";
      const mixedFreshness = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "codex", manual: true, idempotencyKey: "codex-mixed-freshness" }),
      }).then((response) => response.json());
      assert.strictEqual(mixedFreshness.status, "skipped", "fresh Antigravity data cannot authorize a Codex prewarm with a stale Codex 5-hour pool");
      assert.strictEqual(dispatchCount, 2, "the rejected stale Codex prewarm does not add another dispatch");
      staleQuotaPoolId = "";
      const afterOnce = await fetch(quotaSettingsUrl).then((response) => response.json());
      assert.strictEqual(afterOnce.settings.prewarmModes.antigravity, "click", "successful Once dispatch resets the shared mode");
      assert.strictEqual(afterOnce.revision, 2);
      const armFailedOnce = await fetch(quotaSettingsUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: 2, idempotencyKey: "settings-opus-once", settings: { ...afterOnce.settings, prewarmModes: { ...afterOnce.settings.prewarmModes, opus: "once" } } }) });
      assert.strictEqual(armFailedOnce.status, 200);
      allowDispatch = false;
      const failedPrewarm = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "opus", manual: false, expectedSettingsRevision: 3, idempotencyKey: "opus-once-failed" }) }).then((response) => response.json());
      assert.strictEqual(failedPrewarm.status, "failed");
      assert.strictEqual((await fetch(quotaSettingsUrl).then((response) => response.json())).settings.prewarmModes.opus, "once", "failed dispatch leaves Once armed");
      const immediateAutoRetryAfterFailure = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "opus", manual: false, expectedSettingsRevision: 3, idempotencyKey: "opus-once-failed-backoff-retry" }) }).then((response) => response.json());
      assert.strictEqual(immediateAutoRetryAfterFailure.status, "duplicate", "auto-prewarm retry after failure must be stopped for the current window");
      const prewarmStateFile = path.join(telemetryRoot, "broker", "prewarm-arbitration.json");
      const agedState = JSON.parse(fs.readFileSync(prewarmStateFile, "utf8"));
      for (const [k, v] of Object.entries(agedState.windows || {})) {
        if (k.includes(":opus:5h:") && v && v.status === "failed") {
          v.attemptedAt = Date.now() - 2 * 60 * 60 * 1000;
        }
      }
      fs.writeFileSync(prewarmStateFile, JSON.stringify(agedState, null, 2), "utf8");
      const agedAutoRetryAfterFailure = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "opus", manual: false, expectedSettingsRevision: 3, idempotencyKey: "opus-once-failed-aged-retry" }) }).then((response) => response.json());
      assert.strictEqual(agedAutoRetryAfterFailure.status, "duplicate", "auto-prewarm must remain stopped for the rest of the current window even hours later");
      const staleSettings = await fetch(quotaSettingsUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...settingsWrite, idempotencyKey: "settings-stale-1", settings: { ...seededSettings, pollIntervalMs: 9000 } }) });
      assert.strictEqual(staleSettings.status, 409);
      const staleSettingsBody = await staleSettings.json();
      assert.strictEqual(staleSettingsBody.revision, 3);
      assert.strictEqual(staleSettingsBody.settings.pollIntervalMs, 7000);
      const partialSettings = await fetch(quotaSettingsUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: 3, idempotencyKey: "settings-partial-notify", settings: { notifyOnFull: true } }) }).then((response) => response.json());
      assert.strictEqual(partialSettings.settings.notifyOnFull, true);
      assert.strictEqual(partialSettings.settings.notifications.antigravityGemini5h, false, "partial save preserves another target's disabled notification");
      assert.strictEqual(partialSettings.settings.notifications.claudeWeekly, false, "partial save preserves an unrelated disabled notification");
      assert.strictEqual(partialSettings.settings.prewarmModes.opus, "once", "partial save preserves an armed prewarm mode");
      assert.strictEqual(partialSettings.settings.pollIntervalMs, 7000);

      allowDispatch = true;
      // 1. Manual active countdown refusal (diffMs < 5h - 15m)
      fakeQuota.argonPercentage = 100;
      fakeQuota.argonResetTime = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
      const activeCountdownRes = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "argon", manual: true, idempotencyKey: "manual-active-countdown-refusal" }),
      }).then((r) => r.json());
      assert.strictEqual(activeCountdownRes.status, "skipped", "manual prewarm must be refused when 5h countdown is actively ticking");
      assert.ok(activeCountdownRes.error.includes("already active"), "error message mentions active timer");

      // 2. Dormant acceptance (diffMs >= 5h - 15m, top of window)
      fakeQuota.argonResetTime = new Date(Date.now() + (5 * 3600 - 5 * 60) * 1000).toISOString();
      const dormantRes = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "argon", manual: true, idempotencyKey: "manual-dormant-acceptance" }),
      }).then((r) => r.json());
      assert.strictEqual(dormantRes.status, "dispatched", "dormant top-of-window quota must be accepted for prewarm");
      assert.strictEqual(dormantRes.cancelledEarly, true);
      assert.strictEqual(dormantRes.durationMs, 42);
      delete fakeQuota.argonPercentage;
      delete fakeQuota.argonResetTime;

      // 3. Multi-account forwarding
      fakeQuota.accounts = {
        "alpha@test.com": { antigravityPercentage: 100, antigravityResetTime: new Date(Date.now() - 1000).toISOString(), fetchedAt: new Date().toISOString() },
        "beta@test.com": { antigravityPercentage: 100, antigravityResetTime: new Date(Date.now() - 1000).toISOString(), fetchedAt: new Date().toISOString() },
      };
      const missingAccountRes = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "antigravity", manual: true, account: "gamma@test.com", idempotencyKey: "multi-account-missing" }),
      }).then((r) => r.json());
      assert.strictEqual(missingAccountRes.status, "skipped");
      assert.strictEqual(missingAccountRes.error, "Account 'gamma@test.com' quota telemetry was not found.");

      const multiAccRes = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tokens/prewarm`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "antigravity", manual: true, account: "alpha@test.com", idempotencyKey: "multi-account-forward" }),
      }).then((r) => r.json());
      assert.strictEqual(multiAccRes.status, "dispatched");
      assert.strictEqual(multiAccRes.account, "alpha@test.com");
      assert.ok(dispatchedCalls.some((c) => c.account === "alpha@test.com"), "dispatcher received the forwarded account parameter");
      delete fakeQuota.accounts;
      delete fakeQuota.antigravityResetTime;

      process.env.INTEGRATED_POWER_STATE_ROOT = path.join(temp, "different-process-default");
      const workspaces = await fetch(`http://127.0.0.1:${httpServer.port}/v1/workspaces`).then((response) => response.json());
      assert.deepStrictEqual(workspaces.workspaces.map((item) => item.workspaceId), [workspaceId]);
      const runsResponse = await fetch(`http://127.0.0.1:${httpServer.port}/v1/runs?workspaceId=${workspaceId}`);
      assert.strictEqual(runsResponse.status, 200);
      const runsBody = await runsResponse.json();
      assert.strictEqual(runsBody.ok, true);
      assert.strictEqual(runsBody.activeCount, 0);
      assert.strictEqual(runsBody.runs[0].status, "completed");
      assert.strictEqual(runsBody.errors.length, 1);
      assert.strictEqual(runsBody.workspaceId, workspaceId);
      const metricsResponse = await fetch(`http://127.0.0.1:${httpServer.port}/v1/metrics/local-llm?workspaceId=${workspaceId}`);
      assert.strictEqual(metricsResponse.status, 200);
      const metricsBody = await metricsResponse.json();
      assert.strictEqual(metricsBody.metrics[0].taskTitle, "task, one");
      assert.strictEqual(metricsBody.ok, true);
      const missingMetrics = await fetch(`http://127.0.0.1:${httpServer.port}/v1/metrics/local-llm?workspaceId=path-missingfixture`);
      assert.strictEqual(missingMetrics.status, 404);
      assert.strictEqual((await missingMetrics.json()).ok, false, "missing metrics must not be reported as an empty success");
      process.env.INTEGRATED_POWER_STATE_ROOT = telemetryRoot;
      const client = new BrokerClient(() => httpServer.port);
      const clientHealth = await client.health();
      assert.ok(clientHealth.capabilities.includes("approvals.userDecision"));
      const clientWorkspaces = await client.listWorkspaces();
      assert.strictEqual(clientWorkspaces.workspaces[0].workspaceId, workspaceId);
      const scopedTask = await client.createTask({ title: "scoped UI task", goal: "verify workspace scoping", originProvider: "google.antigravity.ide", workspacePath: temp });
      persistedTaskId = scopedTask.id;
      const scopedTaskDetails = await client.getTaskDetails(scopedTask.id, { workspacePath: temp });
      assert.strictEqual(scopedTaskDetails.task.id, scopedTask.id);
      assert.ok(scopedTaskDetails.events.some((event) => event.type === "task.created"));
      const clientWorkspacesAfterTask = await client.listWorkspaces();
      assert.ok(clientWorkspacesAfterTask.workspaces.some((item) => item.workspaceId === scopedTaskDetails.workspaceId), "task workspaces appear even before a telemetry directory exists");
      assert.ok(clientWorkspacesAfterTask.workspaces.every((item) => !("workspacePath" in item)), "workspace discovery does not disclose paths");
      await assert.rejects(client.getTaskDetails(scopedTask.id, { workspaceId }), /404.*task_not_found/i, "task detail must not leak across workspace scopes");
      assert.strictEqual((await client.listTasks({ workspacePath: temp })).tasks.some((item) => item.id === scopedTask.id), true);
      assert.strictEqual((await client.listTasks({ workspaceId })).tasks.some((item) => item.id === scopedTask.id), false);
      const delegated = await client.delegateTask({ taskId: scopedTask.id, provider: "google.antigravity.ide", prompt: "review", expectedRevision: scopedTask.revision, idempotencyKey: "http-approval-delegate" });
      assert.strictEqual(delegated.type, "task.delegated");
      const delegatedTask = (await client.listTasks({ workspacePath: temp })).tasks.find((item) => item.id === scopedTask.id);
      const approval = await client.requestApproval({ taskId: scopedTask.id, action: "merge", description: "user review", requestedBy: "user", expectedRevision: delegatedTask.revision });
      assert.strictEqual((await client.listApprovals({ workspacePath: temp })).approvals.some((item) => item.id === approval.id), true);
      const queuedApproval = (await client.listApprovals({ workspacePath: temp })).approvals.find((item) => item.id === approval.id);
      assert.strictEqual(approval.requestedRevision, delegatedTask.revision);
      assert.strictEqual(queuedApproval.expectedRevision, delegatedTask.revision + 1);
      assert.strictEqual((await client.getTaskDetails(scopedTask.id, { workspacePath: temp })).task.revision, queuedApproval.expectedRevision);
      await client.approve(approval.id, queuedApproval.expectedRevision);
      assert.strictEqual((await client.listApprovals({ workspacePath: temp })).approvals.some((item) => item.id === approval.id), false);

      const prewarmNotifsFirst = await client.claimPrewarmNotifications();
      assert.strictEqual(prewarmNotifsFirst.ok, true);
      assert.ok(Array.isArray(prewarmNotifsFirst.notifications));
      assert.ok(prewarmNotifsFirst.notifications.length > 0, "prewarm notifications queue contains emitted events");
      assert.ok(prewarmNotifsFirst.notifications.some((n) => n.status === "dispatched" || n.status === "skipped"));
      const prewarmNotifsSecond = await client.claimPrewarmNotifications();
      assert.strictEqual(prewarmNotifsSecond.ok, true);
      assert.deepStrictEqual(prewarmNotifsSecond.notifications, [], "prewarm notification queue is drained upon claim");
      const card = await fetch(`http://127.0.0.1:${httpServer.port}/.well-known/agent-card.json`).then((response) => response.json());
      assert.strictEqual(card.supportedInterfaces[0].protocolBinding, "HTTP+JSON");
      const integrations = await fetch(`http://127.0.0.1:${httpServer.port}/v1/integrations`).then((response) => response.json());
      assert.strictEqual(integrations.integrations.length, 3);
      const chatgptSpec = await fetch(`http://127.0.0.1:${httpServer.port}/v1/integrations/chatgpt/spec`).then((response) => response.json());
      assert.ok(chatgptSpec.spec && chatgptSpec.snippet && chatgptSpec.snippet.mcpServers["integrated-power"]);
      const mcpSpec = await fetch(`http://127.0.0.1:${httpServer.port}/v1/integrations/mcp/spec`).then((response) => response.json());
      assert.ok(mcpSpec.spec && mcpSpec.snippet);
      const installationResponse = await fetch(`http://127.0.0.1:${httpServer.port}/v1/installation`).then((response) => response.json());
      assert.ok(installationResponse.installations.length >= 5);
      const mcpResponse = await fetch(`http://127.0.0.1:${httpServer.port}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) }).then((response) => response.json());
      assert.strictEqual(mcpResponse.result.protocolVersion, "2025-06-18");
      const stream = await fetch(`http://127.0.0.1:${httpServer.port}/v1/tasks/${encodeURIComponent(task.id)}/stream`);
      assert.strictEqual(stream.headers.get("x-ag-ui-version"), "1");
      const streamText = await stream.text();
      assert.ok(streamText.includes("RUN_STARTED") && streamText.includes("RUN_FINISHED"));

      // --- /v1/providers/external: broker-side fetch of a user-registered URL ---
      // The UI registers arbitrary http(s) endpoints; the broker fetches them
      // server-side so the browser's CORS never applies. We point it at a local
      // upstream that speaks the external quota wire format.
      const upstream = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/usage") {
          res.end(JSON.stringify({ windows: [{ label: "5Hours", remainingPercentage: 82 }, { label: "Weekly", usedPercentage: 30 }] }));
        } else if (req.url === "/plain") {
          res.end("not json at all");
        } else {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "boom" }));
        }
      });
      await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const upPort = upstream.address().port;
      try {
        const okRes = await fetch(`http://127.0.0.1:${httpServer.port}/v1/providers/external?url=${encodeURIComponent(`http://127.0.0.1:${upPort}/usage`)}`);
        assert.strictEqual(okRes.status, 200);
        const okJson = await okRes.json();
        assert.strictEqual(okJson.upstreamStatus, 200);
        assert.strictEqual(okJson.payload.windows[0].remainingPercentage, 82);

        const textRes = await fetch(`http://127.0.0.1:${httpServer.port}/v1/providers/external?url=${encodeURIComponent(`http://127.0.0.1:${upPort}/plain`)}`);
        assert.strictEqual(textRes.status, 200);
        const textJson = await textRes.json();
        assert.strictEqual(textJson.payload.raw, "not json at all");

        const upstreamErr = await fetch(`http://127.0.0.1:${httpServer.port}/v1/providers/external?url=${encodeURIComponent(`http://127.0.0.1:${upPort}/bad`)}`);
        assert.strictEqual(upstreamErr.status, 502);

        const badProtocol = await fetch(`http://127.0.0.1:${httpServer.port}/v1/providers/external?url=${encodeURIComponent("ftp://nope/x")}`);
        assert.strictEqual(badProtocol.status, 400);

        const noUrl = await fetch(`http://127.0.0.1:${httpServer.port}/v1/providers/external`);
        assert.strictEqual(noUrl.status, 400);
      } finally {
        await new Promise((resolve) => upstream.close(resolve));
      }
    } finally {
      await httpServer.close();
      if (previousTelemetryRoot === undefined) delete process.env.INTEGRATED_POWER_STATE_ROOT; else process.env.INTEGRATED_POWER_STATE_ROOT = previousTelemetryRoot;
    }
    {
      const schedulerRoot = path.join(temp, "broker-owned-scheduler");
      const scheduledBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(schedulerRoot, "broker", "events.enc.jsonl"), Buffer.alloc(32, 44)), []);
      await scheduledBroker.initialize();
      let scheduledDispatches = 0;
      const schedulerServer = await startBrokerServer(scheduledBroker, 0, {
        stateRoot: schedulerRoot,
        tokenStatusReader: readFakeQuota,
        prewarmDispatcher: async () => { scheduledDispatches++; return { spawned: true }; },
      });
      try {
        const schedulerBase = `http://127.0.0.1:${schedulerServer.port}`;
        const schedulerSettings = await fetch(`${schedulerBase}/v1/settings/quota`).then((response) => response.json());
        const schedulerSave = await fetch(`${schedulerBase}/v1/settings/quota`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: schedulerSettings.revision, initializeFrom: "ide", idempotencyKey: "scheduler-once-seed", settings: { pollIntervalMs: 1000, prewarmModes: { antigravity: "once", opus: "click", codex: "click" } } }) });
        assert.strictEqual(schedulerSave.status, 200);
        const deadline = Date.now() + 3500;
        while (!scheduledDispatches && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
        assert.strictEqual(scheduledDispatches, 1, "broker-owned scheduler dispatches an armed Once window without an IDE client");
        const schedulerAfter = await fetch(`${schedulerBase}/v1/settings/quota`).then((response) => response.json());
        assert.strictEqual(schedulerAfter.settings.prewarmModes.antigravity, "click", "headless scheduler consumes Once only after spawn");
      } finally {
        await schedulerServer.close();
      }
    }
    {
      const schedulerMultiRoot = path.join(temp, "scheduler-multi-account");
      const scheduledBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(schedulerMultiRoot, "broker", "events.enc.jsonl"), Buffer.alloc(32, 55)), []);
      await scheduledBroker.initialize();
      const dispatchedAccounts = [];
      const multiAccountQuota = async () => ({
        lastSync: new Date().toISOString(),
        activeIdeAccountEmail: "user-a@example.com",
        accounts: {
          "user-a@example.com": { isIdeActive: true, antigravityPercentage: 100, antigravityResetTime: new Date(Date.now() - 1000).toISOString(), fetchedAt: new Date().toISOString() },
          "user-b@example.com": { isIdeActive: false, antigravityPercentage: 100, antigravityResetTime: new Date(Date.now() - 1000).toISOString(), fetchedAt: new Date().toISOString() },
        },
      });
      const schedulerServer = await startBrokerServer(scheduledBroker, 0, {
        stateRoot: schedulerMultiRoot,
        tokenStatusReader: multiAccountQuota,
        prewarmDispatcher: async (_target, _model, _root, account) => {
          dispatchedAccounts.push(account);
          return { spawned: true };
        },
      });
      try {
        const schedulerBase = `http://127.0.0.1:${schedulerServer.port}`;
        const schedulerSettings = await fetch(`${schedulerBase}/v1/settings/quota`).then((r) => r.json());
        await fetch(`${schedulerBase}/v1/settings/quota`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRevision: schedulerSettings.revision, initializeFrom: "ide", idempotencyKey: "multi-acc-sched", settings: { pollIntervalMs: 500, prewarmModes: { antigravity: "always", opus: "click", codex: "click" } } }),
        });
        const deadline = Date.now() + 3500;
        while (dispatchedAccounts.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        await new Promise((r) => setTimeout(r, 600));
        assert.ok(dispatchedAccounts.includes("user-a@example.com"), "scheduler dispatches the IDE-active account");
        assert.ok(!dispatchedAccounts.includes("user-b@example.com"), "IDE prewarmModes=always must NOT auto-prewarm non-IDE accounts");

        // Now IPCC explicitly configures user-b@example.com as Once via accountPrewarmModes
        const rev2 = await fetch(`${schedulerBase}/v1/settings/quota`).then((r) => r.json());
        const setB = await fetch(`${schedulerBase}/v1/settings/quota`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRevision: rev2.revision, idempotencyKey: "multi-acc-ipcc-b", settings: { accountPrewarmModes: { "user-b@example.com": { antigravity: "once" } } } }),
        });
        assert.strictEqual(setB.status, 200);
        const deadlineB = Date.now() + 3500;
        while (!dispatchedAccounts.includes("user-b@example.com") && Date.now() < deadlineB) await new Promise((r) => setTimeout(r, 25));
        assert.ok(dispatchedAccounts.includes("user-b@example.com"), "IPCC per-account accountPrewarmModes must dispatch user-b@example.com");
        const afterB = await fetch(`${schedulerBase}/v1/settings/quota`).then((r) => r.json());
        assert.strictEqual(afterB.settings.accountPrewarmModes["user-b@example.com"].antigravity, "click", "account-scoped Once must reset only that account to click");
        assert.strictEqual(afterB.settings.prewarmModes.antigravity, "always", "account-scoped Once reset must preserve IDE prewarmModes");

        // Weekly prewarm settings must be preserved across partial saves and reset independently of 5h modes
        const rev3 = await fetch(`${schedulerBase}/v1/settings/quota`).then((r) => r.json());
        const setWeekly = await fetch(`${schedulerBase}/v1/settings/quota`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision: rev3.revision,
            idempotencyKey: "multi-acc-weekly-once",
            settings: {
              weeklyPrewarmModes: { antigravity: "click", opus: "click", codex: "click" },
              accountWeeklyPrewarmModes: { "user-b@example.com": { antigravity: "once" } },
            },
          }),
        });
        assert.strictEqual(setWeekly.status, 200);
        const rev4 = await fetch(`${schedulerBase}/v1/settings/quota`).then((r) => r.json());
        const partialIdeSave = await fetch(`${schedulerBase}/v1/settings/quota`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision: rev4.revision,
            idempotencyKey: "multi-acc-partial-save",
            settings: { pollIntervalMs: 500, prewarmModes: { antigravity: "always", opus: "click", codex: "click" } },
          }),
        });
        assert.strictEqual(partialIdeSave.status, 200);
        const afterPartial = await partialIdeSave.json();
        assert.strictEqual(afterPartial.settings.accountWeeklyPrewarmModes?.["user-b@example.com"]?.antigravity, "once", "partial save omitting weekly fields must preserve accountWeeklyPrewarmModes");
        const weeklyQuotaRoot = path.join(temp, "scheduler-weekly-only");
        const weeklyBroker = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(weeklyQuotaRoot, "broker", "events.enc.jsonl"), Buffer.alloc(32, 9)), []);
        await weeklyBroker.initialize();
        const weeklyDispatches = [];
        const weeklyServer = await startBrokerServer(weeklyBroker, 0, {
          stateRoot: weeklyQuotaRoot,
          tokenStatusReader: async () => ({
            lastSync: new Date().toISOString(),
            antigravityPercentage: 50,
            antigravityWeeklyPercentage: 100,
            antigravityWeeklyResetTime: new Date(Date.now() - 1000).toISOString(),
            accounts: {
              "weekly@example.com": {
                isIdeActive: true,
                antigravityPercentage: 50,
                antigravityWeeklyPercentage: 100,
                antigravityWeeklyResetTime: new Date(Date.now() - 1000).toISOString(),
              },
            },
          }),
          prewarmDispatcher: async (target, _model, _root, account) => {
            weeklyDispatches.push({ target, account });
            return { spawned: true };
          },
        });
        try {
          const wBase = `http://127.0.0.1:${weeklyServer.port}`;
          const wInit = await fetch(`${wBase}/v1/settings/quota`).then((r) => r.json());
          await fetch(`${wBase}/v1/settings/quota`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              expectedRevision: wInit.revision,
              initializeFrom: "desktop",
              idempotencyKey: "weekly-once-seed",
              settings: {
                pollIntervalMs: 500,
                prewarmModes: { antigravity: "always", opus: "click", codex: "click" },
                weeklyPrewarmModes: { antigravity: "once", opus: "click", codex: "click" },
              },
            }),
          });
          const wDeadline = Date.now() + 3500;
          while (weeklyDispatches.length < 1 && Date.now() < wDeadline) await new Promise((r) => setTimeout(r, 25));
          assert.ok(weeklyDispatches.some((d) => d.target === "antigravity" && d.account === "weekly@example.com"), "weeklyPrewarmModes=once must dispatch weekly prewarm");
          const wAfter = await fetch(`${wBase}/v1/settings/quota`).then((r) => r.json());
          assert.strictEqual(wAfter.settings.weeklyPrewarmModes.antigravity, "click", "weekly Once dispatch must reset weeklyPrewarmModes to click");
          assert.strictEqual(wAfter.settings.prewarmModes.antigravity, "always", "weekly Once reset must preserve 5h prewarmModes");
        } finally {
          await weeklyServer.close();
        }
      } finally {
        await schedulerServer.close();
      }
    }
    const afterHttpRestart = new IntegratedPowerBroker(new EncryptedEventLedger(path.join(temp, "events.enc.jsonl"), Buffer.alloc(32, 7)), createFirstWaveAdapters());
    await afterHttpRestart.initialize();
    assert.strictEqual(afterHttpRestart.getTask(persistedTaskId).title, "scoped UI task", "HTTP-created task state survives broker reconstruction from the same ledger");

    // --- Prewarm honest verification & per-consumer notification cursor isolation ---
    {
      const honestVerifyRoot = path.join(temp, "honest-verify-broker");
      const honestBroker = new IntegratedPowerBroker(
        new EncryptedEventLedger(path.join(honestVerifyRoot, "broker", "events.enc.jsonl"), Buffer.alloc(32, 77)),
        [],
      );
      await honestBroker.initialize();

      let currentFakeQuota = {
        lastSync: new Date().toISOString(),
        antigravityPercentage: 100,
        antigravityResetTime: new Date(Date.now() - 1000).toISOString(),
        accounts: {
          "dormant-acct@example.com": {
            antigravityPercentage: 100,
            antigravityResetTime: new Date(Date.now() + (5 * 3600 - 5 * 60) * 1000).toISOString(),
            fetchedAt: Date.now(),
          },
        },
      };

      let fakeDispatcherCallCount = 0;
      const honestServer = await startBrokerServer(honestBroker, 0, {
        stateRoot: honestVerifyRoot,
        tokenStatusReader: async () => ({
          ...currentFakeQuota,
          lastSync: new Date().toISOString(),
          accounts: {
            "dormant-acct@example.com": {
              ...currentFakeQuota.accounts["dormant-acct@example.com"],
              fetchedAt: Date.now(),
            },
          },
        }),
        prewarmDispatcher: async () => {
          fakeDispatcherCallCount++;
          return { spawned: true, cancelledEarly: true, durationMs: 25 };
        },
        prewarmVerifyDelayMs: 40,
        prewarmVerifyRetryDelayMs: 0,
      });

      try {
        const client = new BrokerClient(() => honestServer.port);

        // a. 99.99% manual prewarm rejection (status: "skipped")
        currentFakeQuota.antigravityPercentage = 99.99;
        const skippedPrewarm = await fetch(`http://127.0.0.1:${honestServer.port}/v1/tokens/prewarm`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "antigravity", manual: true, idempotencyKey: "test-reject-9999" }),
        }).then((r) => r.json());
        assert.strictEqual(skippedPrewarm.status, "skipped", "99.99% quota must be rejected as skipped");
        assert.strictEqual(skippedPrewarm.timerConfirmed, false);
        assert.ok(skippedPrewarm.error && skippedPrewarm.error.includes("not 100% full"));
        assert.strictEqual(fakeDispatcherCallCount, 0, "rejected prewarm must not call dispatcher");
        // a2. 99.99833% weekly micro-usage prewarm rejection (status: "skipped")
        currentFakeQuota.antigravityWeeklyPercentage = 99.99833;
        const skippedWeeklyMicro = await fetch(`http://127.0.0.1:${honestServer.port}/v1/tokens/prewarm`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "antigravity", window: "weekly", manual: true, idempotencyKey: "test-reject-weekly-9999833" }),
        }).then((r) => r.json());
        assert.strictEqual(skippedWeeklyMicro.status, "skipped", "99.99833% weekly micro-usage must be rejected as skipped");
        assert.ok(skippedWeeklyMicro.error && skippedWeeklyMicro.error.includes("not 100% full"));
        currentFakeQuota.antigravityWeeklyPercentage = 100;
        // Drain skipped notifications from subtests (a)/(a2) so subtests (b) and (c) yield expected counts
        await client.claimPrewarmNotifications();

        // b. verifyTimer emits status: "verified" & timerConfirmed: true when mock telemetry shows quota drop (99.4%)
        currentFakeQuota.antigravityPercentage = 100;
        currentFakeQuota.antigravityResetTime = new Date(Date.now() - 1000).toISOString();
        const dispatchedVerified = await fetch(`http://127.0.0.1:${honestServer.port}/v1/tokens/prewarm`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "antigravity", manual: true, idempotencyKey: "test-verified-dispatch" }),
        }).then((r) => r.json());
        assert.strictEqual(dispatchedVerified.status, "dispatched");
        assert.strictEqual(fakeDispatcherCallCount, 1);

        // Simulate quota dropping upon remote verification
        currentFakeQuota.antigravityPercentage = 99.4;
        await new Promise((resolve) => setTimeout(resolve, 80));

        // Poll via consumer "test-consumer-verified"
        const verifiedNotifs = await client.claimPrewarmNotifications("test-consumer-verified");
        assert.strictEqual(verifiedNotifs.ok, true);
        assert.ok(verifiedNotifs.notifications.some((n) => n.status === "verified" && n.timerConfirmed === true), "verification check confirms remote quota drop");
        assert.ok(verifiedNotifs.notifications.every((n) => typeof n.seqId === "number"), "all notifications carry seqId");

        // c. verifyTimer emits status: "unconfirmed" & timerConfirmed: false when mock telemetry remains 100% dormant
        currentFakeQuota.accounts["dormant-acct@example.com"].antigravityPercentage = 100;
        // set reset time to dormant window (>= 5h - 15m)
        currentFakeQuota.accounts["dormant-acct@example.com"].antigravityResetTime = new Date(Date.now() + (5 * 3600 - 5 * 60) * 1000).toISOString();
        const dispatchedUnconfirmed = await fetch(`http://127.0.0.1:${honestServer.port}/v1/tokens/prewarm`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "antigravity", account: "dormant-acct@example.com", manual: true, idempotencyKey: "test-unconfirmed-dispatch" }),
        }).then((r) => r.json());
        assert.strictEqual(dispatchedUnconfirmed.status, "dispatched");
        assert.strictEqual(dispatchedUnconfirmed.account, "dormant-acct@example.com");

        // Telemetry remains 100% and timer does not activate
        await new Promise((resolve) => setTimeout(resolve, 80));

        const unconfirmedNotifs = await client.claimPrewarmNotifications("test-consumer-unconfirmed");
        assert.strictEqual(unconfirmedNotifs.ok, true);
        assert.ok(unconfirmedNotifs.notifications.some((n) => n.status === "unconfirmed" && n.timerConfirmed === false && n.level === "warn" && n.account === "dormant-acct@example.com"), "verification check flags unconfirmed timer when telemetry remains dormant 100%");

        // d. 5-hour usage changing after a weekly dispatch must not confirm the weekly timer.
        currentFakeQuota.antigravityPercentage = 100;
        currentFakeQuota.antigravityWeeklyPercentage = 100;
        const dispatchedWeekly = await fetch(`http://127.0.0.1:${honestServer.port}/v1/tokens/prewarm`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "antigravity", window: "weekly", manual: true, idempotencyKey: "test-weekly-ignores-five-hour-change" }),
        }).then((r) => r.json());
        assert.strictEqual(dispatchedWeekly.status, "dispatched");
        currentFakeQuota.antigravityPercentage = 99.4;
        await new Promise((resolve) => setTimeout(resolve, 80));
        const weeklyIsolationNotifs = await client.claimPrewarmNotifications("test-consumer-weekly-isolation");
        assert.ok(weeklyIsolationNotifs.notifications.some((n) => n.window === "weekly" && n.status === "unconfirmed" && n.timerConfirmed === false && n.message.includes("[Weekly (168h)]")), "5-hour usage change alone leaves the weekly timer unconfirmed and the message labels the weekly window");

        // e. Per-consumer notification cursor isolation
        const ipccNotifs = await client.claimPrewarmNotifications("ipcc");
        assert.strictEqual(ipccNotifs.ok, true);
        assert.strictEqual(ipccNotifs.notifications.length, 6, "ipcc consumer gets all dispatched and verification notifications from b, c, and d");

        const vsixNotifs = await client.claimPrewarmNotifications("vsix");
        assert.strictEqual(vsixNotifs.ok, true);
        assert.strictEqual(vsixNotifs.notifications.length, ipccNotifs.notifications.length, "vsix consumer receives identical notifications independently");
        assert.deepStrictEqual(vsixNotifs.notifications.map((n) => n.id), ipccNotifs.notifications.map((n) => n.id));

        // Subsequent calls for ipcc and vsix return empty without new events
        const ipccFollowUp = await client.claimPrewarmNotifications("ipcc");
        assert.deepStrictEqual(ipccFollowUp.notifications, [], "ipcc cursor advanced to end");
        const vsixFollowUp = await client.claimPrewarmNotifications("vsix");
        assert.deepStrictEqual(vsixFollowUp.notifications, [], "vsix cursor advanced to end");

        // Legacy claim without consumer drains the queue
        const legacyClaim = await client.claimPrewarmNotifications();
        assert.ok(legacyClaim.notifications.length > 0, "legacy claim receives remaining items in queue");
        const legacyClaimDrained = await client.claimPrewarmNotifications();
        assert.deepStrictEqual(legacyClaimDrained.notifications, [], "legacy claim drains the queue");
      } finally {
        await honestServer.close();
      }
    }

    // --- /v1/tokens/status: schema passthrough + ?force=1 -------------------
    // The broker must surface the original token_status.json fields (absolute
    // token counts, quota pools with source/confidence, endpoint health, Claude
    // direct-usage status/sources, errors) instead of collapsing them. And
    // ?force=1 must trigger the in-process live IDE refresh hook before
    // re-reading the state file.
    const stateRoot = path.join(temp, "token-state");
    const stateDir = path.join(stateRoot, "IntegratedPower", "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const tokenFile = path.join(stateDir, "token_status.json");
    const baseFixture = {
      activeAccountEmail: "ide-fixture@example.com",
      activeIdeAccountEmail: "ide-fixture@example.com",
      activeAgy2AccountEmail: "agy2-fixture@example.com",
      antigravityTokensLeft: 12345,
      antigravityMax: 50000,
      antigravityWeeklyTokensLeft: 999,
      antigravityWeeklyMax: 1000,
      antigravityEstimatedAbsolute: 4321,
      opusEstimatedAbsolute: 777,
      opusWeeklyEstimatedAbsolute: 888,
      codexTokensLeft: 111,
      codexMax: 500,
      codexWeeklyTokensLeft: 222,
      codexWeeklyMax: 500,
      codexEstimatedAbsolute: 333,
      codexWeeklyEstimatedAbsolute: 444,
      codexStatus: "working",
      lastSync: new Date().toISOString(),
      errors: ["telemetry hiccup"],
      quotaPools: [
        { id: "codex.5h", provider: "codex", remainingPercentage: 100, resetTime: "2026-09-01T14:41:19.000Z", measuredAt: new Date().toISOString(), windowDurationMins: 300, source: "cli-json", confidence: "reported-quota" },
        { id: "antigravity.default", provider: "antigravity", remainingPercentage: 91.3, resetTime: "2026-09-02T06:09:28Z", measuredAt: new Date().toISOString(), windowDurationMins: 300, source: "provider-api", confidence: "reported-quota" },
      ],
      localComputeStatus: {
        endpointHealth: "ok",
        programName: "Ollama",
        loadedModels: ["qwen3.8:27b"],
        gpus: [{ id: 0, name: "Test GPU", utilizationPercentage: 5, vramUsedMb: 1000, vramTotalMb: 8000 }],
      },
      claudeDirectUsage: {
        status: "measured",
        today: { totalTokens: 10, billableTokens: 4, eventCount: 1 },
        sevenDays: { totalTokens: 20, billableTokens: 8, eventCount: 2 },
        sources: ["claude-cli"],
        lastMeasuredAt: "2026-09-02T01:29:30.260Z",
        errors: [],
      },
      activity: ["Token manager initialized."],
    };
    fs.writeFileSync(tokenFile, JSON.stringify(baseFixture), "utf8");
    const savedLocalAppData = process.env.LOCALAPPDATA;
    const savedAppData = process.env.APPDATA;
    const savedStateRootEnv = process.env.INTEGRATED_POWER_STATE_ROOT;
    process.env.LOCALAPPDATA = stateRoot;
    process.env.APPDATA = stateRoot;
    process.env.INTEGRATED_POWER_STATE_ROOT = stateDir;
    let forceHandlerCalls = 0;
    try {
      const { setForceRefreshHandler, startBrokerServer: startTokenServer } = require("../out/broker");
      const standaloneTokenServer = await startTokenServer(broker, 0);
      try {
        const standaloneForce = await fetch(`http://127.0.0.1:${standaloneTokenServer.port}/v1/tokens/status?force=1`).then((r) => r.json());
        assert.strictEqual(standaloneForce.forced, false, "an unavailable in-process refresh must not be reported as successful");
        assert.strictEqual(standaloneForce.tokenStatus.lastSync, baseFixture.lastSync, "reading fresh token state must preserve its source measurement timestamp");
      } finally {
        await standaloneTokenServer.close();
      }
      let injectedReaderCalls = 0;
      const injectedTokenServer = await startTokenServer(broker, 0, {
        stateRoot: path.join(stateRoot, "injected-reader"),
        tokenStatusReader: async () => { injectedReaderCalls++; return { marker: "injected-fake-status" }; },
      });
      try {
        const injected = await fetch(`http://127.0.0.1:${injectedTokenServer.port}/v1/tokens/status?force=1`).then((r) => r.json());
        assert.deepStrictEqual(injected.tokenStatus, { marker: "injected-fake-status" }, "HTTP token status must use the injected reader instead of the production scanner");
        assert.strictEqual(injectedReaderCalls, 1, "HTTP force reads should use the injected fake provider exactly once");
        assert.strictEqual(forceHandlerCalls, 0, "injected readers must not invoke the IDE force-refresh hook");
      } finally {
        await injectedTokenServer.close();
      }
      setForceRefreshHandler(async () => {
        forceHandlerCalls++;
        // Simulate the live IDE re-probing and rewriting the state file. Codex
        // percentage is derived from quotaPools, so rewrite that pool too.
        fs.writeFileSync(
          tokenFile,
          JSON.stringify({
            ...baseFixture,
            lastSync: new Date().toISOString(),
            codexPercentage: 55,
            codexTokensLeft: 777,
            quotaPools: baseFixture.quotaPools.map((p) =>
              p.id === "codex.5h" ? { ...p, remainingPercentage: 55 } : p,
            ),
          }),
          "utf8",
        );
      });
      const tokenServer = await startTokenServer(broker, 0);
      try {
        const normal = await fetch(`http://127.0.0.1:${tokenServer.port}/v1/tokens/status`).then((r) => r.json());
        assert.strictEqual(normal.ok, true);
        assert.strictEqual(normal.forced, false);
        assert.strictEqual(normal.tokenStatus.lastSync, baseFixture.lastSync);
        const ts = normal.tokenStatus;
        assert.strictEqual(ts.activeIdeAccountEmail, "ide-fixture@example.com");
        assert.strictEqual(ts.activeAgy2AccountEmail, "agy2-fixture@example.com");
        // Absolute token passthrough
        assert.strictEqual(ts.antigravityTokensLeft, 12345);
        assert.strictEqual(ts.antigravityMax, 50000);
        assert.strictEqual(ts.antigravityEstimatedAbsolute, 4321);
        assert.strictEqual(ts.opusEstimatedAbsolute, 777);
        assert.strictEqual(ts.codexTokensLeft, 111);
        assert.strictEqual(ts.codexWeeklyEstimatedAbsolute, 444);
        // codexStatus passthrough
        assert.strictEqual(ts.codexStatus, "working");
        // quota pools keep source/confidence
        assert.ok(Array.isArray(ts.quotaPools));
        const agyPool = ts.quotaPools.find((p) => p.id === "antigravity.default");
        assert.strictEqual(agyPool.source, "provider-api");
        assert.strictEqual(agyPool.confidence, "reported-quota");
        // endpoint health / loaded models / program name
        assert.strictEqual(ts.localComputeStatus.endpointHealth, "ok");
        assert.deepStrictEqual(ts.localComputeStatus.loadedModels, ["qwen3.8:27b"]);
        assert.strictEqual(ts.localComputeStatus.programName, "Ollama");
        // Claude direct usage status/sources
        assert.strictEqual(ts.directUsage.status, "measured");
        assert.deepStrictEqual(ts.directUsage.sources, ["claude-cli"]);
        assert.strictEqual(ts.directUsage.lastMeasuredAt, "2026-09-02T01:29:30.260Z");
        // top-level errors passthrough
        assert.deepStrictEqual(ts.errors, ["telemetry hiccup"]);

        const forced = await fetch(`http://127.0.0.1:${tokenServer.port}/v1/tokens/status?force=1`).then((r) => r.json());
        assert.strictEqual(forced.ok, true);
        assert.strictEqual(forced.forced, true);
        assert.strictEqual(forceHandlerCalls, 1);
        // The handler rewrote the file; the broker re-read it (codex now 55/777).
        assert.strictEqual(forced.tokenStatus.codexPercentage, 55);
        assert.strictEqual(forced.tokenStatus.codexTokensLeft, 777);
        assert.ok(Date.parse(forced.tokenStatus.lastSync) >= Date.parse(baseFixture.lastSync));
      } finally {
        await tokenServer.close();
        setForceRefreshHandler(undefined);
      }

      // Real spawnPrewarm fail-closed check: without an explicit or active Antigravity account,
      // prewarm must fail cleanly instead of silently targeting a hardcoded personal account.
      const noAccountPrewarmServer = await startTokenServer(broker, 0, {
        stateRoot: path.join(stateRoot, "no-account-prewarm"),
        autoSchedule: false,
        tokenStatusReader: async () => ({
          antigravityPercentage: 100,
          antigravityWeeklyPercentage: 100,
          taskRouting: "normal",
          lastSync: new Date().toISOString(),
          localComputeStatus: { status: "offline", modelName: "qwen3.8:27b", vramUsedMb: 0, vramTotalMb: 0, gpus: [] },
        }),
      });
      try {
        const noAccountRes = await fetch(`http://127.0.0.1:${noAccountPrewarmServer.port}/v1/tokens/prewarm`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "antigravity", manual: true, idempotencyKey: "no-account-fail-closed" }),
        }).then((r) => r.json());
        assert.strictEqual(noAccountRes.status, "failed", "prewarm without an account must fail rather than fallback to a hardcoded email");
        assert.strictEqual(noAccountRes.error, "No target Antigravity account specified for prewarm.");
        const logsRes = await fetch(`http://127.0.0.1:${noAccountPrewarmServer.port}/v1/logs?lines=25`).then((r) => r.json());
        assert.strictEqual(logsRes.ok, true, "/v1/logs must return ok: true");
        assert.ok(Array.isArray(logsRes.lines) && logsRes.lines.some((line) => line.includes("[BROKER] HTTP broker listening")), "/v1/logs must include broker startup log line");
      } finally {
        await noAccountPrewarmServer.close();
      }
      // Verify [QUOTA] logging when an account reports gemini+opus but omits argon
      const missingGroupServer = await startTokenServer(broker, 0, {
        stateRoot: path.join(stateRoot, "missing-group-log"),
        autoSchedule: false,
        tokenStatusReader: async () => ({
          activeIdeAccountEmail: "user@example.com",
          accounts: {
            "user@example.com": { email: "user@example.com", isIdeActive: true, antigravityPercentage: 95, opusPercentage: 80 },
          },
          antigravityPercentage: 95,
          opusPercentage: 80,
          taskRouting: "normal",
          lastSync: new Date().toISOString(),
          localComputeStatus: { endpointHealth: "offline", loadedModels: [], gpus: [] },
        }),
      });
      try {
        const readCalls = [];
        const origReadFileSync = fs.readFileSync;
        fs.readFileSync = function (filePath, ...rest) {
          readCalls.push(String(filePath));
          return origReadFileSync.call(fs, filePath, ...rest);
        };
        let healthRes;
        try {
          healthRes = await fetch(`http://127.0.0.1:${missingGroupServer.port}/health`).then((r) => r.json());
        } finally {
          fs.readFileSync = origReadFileSync;
        }
        assert.strictEqual(healthRes.brokerVersion, require("../package.json").version, "/health must report the loaded package/manifest brokerVersion");
        assert.ok(!readCalls.some((p) => p.includes("broker-manifest.json")), `/health must not re-read broker-manifest.json on disk: ${JSON.stringify(readCalls)}`);
        await fetch(`http://127.0.0.1:${missingGroupServer.port}/v1/tokens/status`).then((r) => r.json());
        const qLogs = await fetch(`http://127.0.0.1:${missingGroupServer.port}/v1/logs?lines=25`).then((r) => r.json());
        assert.ok(qLogs.lines.some((line) => line.includes("[QUOTA] Unreported model groups hidden") && line.includes("user@example.com=[argon]")), `/v1/logs must record unreported model groups: ${JSON.stringify(qLogs.lines)}`);
      } finally {
        await missingGroupServer.close();
      }
      // 1. Corrupt quota-notification-state.json self-heal + deduplicated route logging
      {
        const healRoot = path.join(stateRoot, "corrupt-notification-state");
        const brokerSub = path.join(healRoot, "broker");
        fs.mkdirSync(brokerSub, { recursive: true });
        const corruptFile = path.join(brokerSub, "quota-notification-state.json");
        fs.writeFileSync(corruptFile, Buffer.alloc(128, 0));
        const healServer = await startTokenServer(broker, 0, {
          stateRoot: healRoot,
          autoSchedule: false,
          tokenStatusReader: async () => ({
            antigravityPercentage: 100,
            taskRouting: "normal",
            lastSync: new Date().toISOString(),
            localComputeStatus: { status: "offline", modelName: "qwen3.8:27b", vramUsedMb: 0, vramTotalMb: 0, gpus: [] },
          }),
        });
        try {
          const r1 = await fetch(`http://127.0.0.1:${healServer.port}/v1/notifications/quota-refill`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          const r2 = await fetch(`http://127.0.0.1:${healServer.port}/v1/notifications/quota-refill`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          assert.strictEqual(r1.status, 200, "first quota-refill after corruption must self-heal and succeed");
          assert.strictEqual(r2.status, 200, "second quota-refill must succeed cleanly");
          const backups = fs.readdirSync(brokerSub).filter((f) => f.startsWith("quota-notification-state.json.corrupt-") && f.endsWith(".bak"));
          assert.strictEqual(backups.length, 1, "corrupt state file must be quarantined to one .bak file");
          const healed = JSON.parse(fs.readFileSync(corruptFile, "utf8"));
          assert.ok(healed && typeof healed.previous === "object" && Array.isArray(healed.notifiedIds), "quota-notification-state.json must contain valid JSON after self-heal");
          const healLogs = await fetch(`http://127.0.0.1:${healServer.port}/v1/logs?lines=30`).then((r) => r.json());
          assert.strictEqual(healLogs.lines.filter((l) => l.includes("Quarantined corrupt quota notification state")).length, 1, "must log quarantine once");
          assert.strictEqual(healLogs.lines.filter((l) => l.includes("Route error POST /v1/notifications/quota-refill")).length, 0, "must not spam Route error for corrupt state");
        } finally {
          await healServer.close();
        }
      }
      // 2. Multi-account opus prewarm isolation (secondary 100% dormant account must NOT inherit primary quotaPools reset timer)
      {
        const opusIsoRoot = path.join(stateRoot, "opus-iso-prewarm");
        const primaryReset = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
        let dispatchedArgs = null;
        const opusIsoServer = await startTokenServer(broker, 0, {
          stateRoot: opusIsoRoot,
          autoSchedule: false,
          prewarmDispatcher: async (target, model, _root, account) => {
            dispatchedArgs = { target, model, account };
            return { spawned: true, cancelledEarly: true, durationMs: 25 };
          },
          tokenStatusReader: async () => ({
            activeIdeAccountEmail: "primary@example.com",
            accounts: {
              "primary@example.com": {
                email: "primary@example.com",
                isIdeActive: true,
                opusPercentage: 97.4,
                opusResetTime: primaryReset,
                opusWeeklyPercentage: 98.7,
                opusWeeklyResetTime: new Date(Date.now() + 165 * 3600 * 1000).toISOString(),
              },
              "secondary@example.com": {
                email: "secondary@example.com",
                isAgy2Active: true,
                opusPercentage: 100,
                opusWeeklyPercentage: 100,
              },
            },
            opusPercentage: 97.4,
            opusResetTime: primaryReset,
            quotaPools: [
              { id: "opus.default", provider: "anthropic", remainingPercentage: 97.4, resetTime: primaryReset, measuredAt: new Date().toISOString(), windowDurationMins: 300 },
            ],
            taskRouting: "normal",
            lastSync: new Date().toISOString(),
            localComputeStatus: { status: "offline", modelName: "qwen3.8:27b", vramUsedMb: 0, vramTotalMb: 0, gpus: [] },
          }),
        });
        try {
          const opusRes = await fetch(`http://127.0.0.1:${opusIsoServer.port}/v1/tokens/prewarm`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "opus", window: "5h", account: "secondary@example.com", manual: true, idempotencyKey: "opus-iso-secondary-5h" }),
          }).then((r) => r.json());
          assert.strictEqual(opusRes.status, "dispatched", `secondary 100% opus must dispatch instead of inheriting primary reset timer: ${JSON.stringify(opusRes)}`);
          assert.deepStrictEqual(dispatchedArgs?.account, "secondary@example.com");
          assert.strictEqual(dispatchedArgs?.target, "opus");
        } finally {
          await opusIsoServer.close();
        }
      }
      // 3. Static credential isolation guard (never overwrite global gemini:antigravity target)
      {
        const agyClientSrc = fs.readFileSync(path.join(__dirname, "..", "src", "AgyQuotaClient.ts"), "utf8");
        assert.ok(!agyClientSrc.includes("writeCredential('gemini:antigravity',") && !agyClientSrc.includes('writeCredential("gemini:antigravity",'), "AgyQuotaClient.ts must never overwrite global gemini:antigravity target");
        const serverSrc = fs.readFileSync(path.join(__dirname, "..", "src", "broker", "server.ts"), "utf8");
        assert.ok(serverSrc.includes("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"), "server.ts must isolate agy CLI prewarm via AGY_CLI_FORCE_FILE_TOKEN_STORAGE");
        assert.ok(!serverSrc.includes("switchAgyAccount("), "server.ts must not mutate global credentials via switchAgyAccount");
        assert.ok(!serverSrc.includes('"--disable", "skills"'), "server.ts must not pass removed --disable skills flag to Codex CLI");
        assert.ok(serverSrc.includes("unknown feature flag"), "server.ts must include Codex CLI unknown-flag minimal fallback");
      }
    } finally {
      if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLocalAppData;
      if (savedAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = savedAppData;
      if (savedStateRootEnv === undefined) delete process.env.INTEGRATED_POWER_STATE_ROOT; else process.env.INTEGRATED_POWER_STATE_ROOT = savedStateRootEnv;
      fs.rmSync(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    console.log("broker tests passed");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
