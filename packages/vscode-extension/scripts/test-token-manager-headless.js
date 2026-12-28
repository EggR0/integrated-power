const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const Module = require("module");

const extensionRoot = path.resolve(__dirname, "..");
const tempRoot = fs.mkdtempSync(path.join(extensionRoot, ".token-manager-headless-"));
const originalLoad = Module._load;

async function main() {
  try {
    execFileSync(process.execPath, [
      path.join(extensionRoot, "node_modules", "typescript", "bin", "tsc"),
      "-p", path.join(extensionRoot, "tsconfig.json"), "--outDir", tempRoot, "--sourceMap", "false",
    ], { cwd: extensionRoot, stdio: "pipe" });

    process.env.NODE_PATH = path.join(extensionRoot, "node_modules");
    Module._initPaths();
    Module._load = function (request, parent, isMain) {
      if (request === "vscode") throw new Error("headless collector attempted to load vscode");
      return originalLoad.call(this, request, parent, isMain);
    };

    const { TokenManager, createHeadlessTokenManagerHost } = require(path.join(tempRoot, "TokenManager.js"));
    const providerCalls = { codex: 0, antigravity: 0, localLlm: 0, claude: 0 };
    class FixtureTokenManager extends TokenManager {
      async fetchCodexQuota() {
        providerCalls.codex++;
        return { codexPercentage: 61, codexWeeklyPercentage: 82, codexResetTime: "2030-01-01T00:00:00.000Z" };
      }
      async fetchAntigravityQuota() {
        providerCalls.antigravity++;
        return { antigravityPercentage: 72, antigravityWeeklyPercentage: 88, opusPercentage: 66, opusWeeklyPercentage: 77 };
      }
      async fetchLocalLlmStatus() {
        providerCalls.localLlm++;
        return { localComputeStatus: { endpointHealth: "online", programName: "Fixture", loadedModels: [], gpus: [] } };
      }
      async fetchClaudeDirectUsage() {
        providerCalls.claude++;
        return { status: "no-data", today: {}, sevenDays: {}, sources: [], lastMeasuredAt: "2026-10-13T00:00:00.000Z", errors: [] };
      }
    }
    const host = createHeadlessTokenManagerHost();

    class PreferredOllamaFixture extends TokenManager {
      probedUrls = [];
      async fetchGpuMetrics() { return []; }
      async httpGetJson(url) {
        this.probedUrls.push(url);
        if (url === "http://127.0.0.1:11435/api/ps") return { models: [] };
        throw new Error("synthetic endpoint unavailable");
      }
    }
    const priorEndpoint = process.env.INTEGRATED_POWER_LOCAL_ENDPOINT;
    const priorOllamaHost = process.env.OLLAMA_HOST;
    delete process.env.INTEGRATED_POWER_LOCAL_ENDPOINT;
    delete process.env.OLLAMA_HOST;
    const ollamaFixture = new PreferredOllamaFixture(host);
    const ollamaStatus = await ollamaFixture.fetchLocalLlmStatus();
    assert.deepStrictEqual(ollamaFixture.probedUrls, ["http://127.0.0.1:11435/api/ps"], "the documented D-port endpoint is tried before legacy Ollama ports");
    assert.strictEqual(ollamaStatus.localComputeStatus.endpointHealth, "idle", "responsive Ollama without a loaded model is idle, not offline");
    process.env.INTEGRATED_POWER_LOCAL_ENDPOINT = "http://127.0.0.1:19123";
    try {
      class ConfiguredEndpointFixture extends PreferredOllamaFixture {
        async httpGetJson(url) {
          this.probedUrls.push(url);
          if (url === "http://127.0.0.1:19123/v1/models") return { data: [{ id: "synthetic-local-model" }] };
          throw new Error("synthetic endpoint route not available");
        }
      }
      const configured = new ConfiguredEndpointFixture(host);
      const configuredStatus = await configured.fetchLocalLlmStatus();
      assert.strictEqual(configured.probedUrls[0], "http://127.0.0.1:19123/api/ps", "configured local endpoint takes precedence over defaults");
      assert.ok(configured.probedUrls.includes("http://127.0.0.1:19123/v1/models"), "configured OpenAI-compatible endpoint uses the existing models-list probe shape");
      assert.deepStrictEqual(configuredStatus.localComputeStatus.loadedModels, ["synthetic-local-model"]);
    } finally {
      if (priorEndpoint === undefined) delete process.env.INTEGRATED_POWER_LOCAL_ENDPOINT;
      else process.env.INTEGRATED_POWER_LOCAL_ENDPOINT = priorEndpoint;
      if (priorOllamaHost === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = priorOllamaHost;
    }

    class LocalTimeoutFixture extends FixtureTokenManager {
      async fetchLocalLlmStatus() { return new Promise(() => {}); }
      async withTimeout(promise, timeoutMs, fallbackValue) {
        if (timeoutMs === 10_000) {
          assert.strictEqual(fallbackValue, undefined, "local telemetry timeout cannot use a successful offline fallback");
          throw new Error("Quota source timed out after 10000ms.");
        }
        return super.withTimeout(promise, timeoutMs, fallbackValue);
      }
    }
    const timeoutStatus = await new LocalTimeoutFixture(host).getStatus(undefined, { refreshQuota: true, forceRefresh: true });
    assert.ok(timeoutStatus.errors.some((error) => error.includes("LocalLLM: Quota source timed out")), "a timed-out local source remains an explicit failure");
    assert.strictEqual(timeoutStatus.localComputeStatus, undefined, "timeout cannot masquerade as a fresh offline probe result");
    Object.assign(providerCalls, { codex: 0, antigravity: 0, localLlm: 0, claude: 0 });

    const fixturePath = path.join(tempRoot, "missing-dashboard.json");
    fs.writeFileSync(fixturePath, "synthetic fixture", "utf8");
    assert.strictEqual((await host.readFile({ fsPath: fixturePath })).toString(), "synthetic fixture", "headless host uses Node fs");
    const manager = new FixtureTokenManager(host);
    const nowMs = Date.now();
    const staleWeeklyReset = new Date(nowMs + 6 * 24 * 60 * 60 * 1000).toISOString();
    const staleEvent = {
      type: "event_msg",
      timestamp: new Date(nowMs - 13 * 60 * 60 * 1000).toISOString(),
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { window_minutes: 300, used_percent: 0, resets_at: Math.floor((nowMs + 2 * 60 * 60 * 1000) / 1000) },
          secondary: { window_minutes: 10080, used_percent: 60, resets_at: Math.floor(Date.parse(staleWeeklyReset) / 1000) },
        },
      },
    };
    const staleCodex = manager.codexQuotaFromEvent(staleEvent, nowMs - 13 * 60 * 60 * 1000);
    assert.strictEqual(staleCodex, undefined, "an old session event cannot report current provider quota or a projected future reset");
    const expiredCodex = manager.codexWindowQuota({ used_percent: 70, resets_at: Math.floor((nowMs - 60_000) / 1000) });
    assert.strictEqual(expiredCodex.percentage, undefined, "expired passive session quota is stale, not a current window measurement");
    const windowedCodex = manager.codexQuotaFromEvent({
      type: "event_msg",
      timestamp: new Date(nowMs).toISOString(),
      payload: { type: "token_count", rate_limits: {
        primary: { window_minutes: 300, used_percent: 20, resets_at: Math.floor((nowMs + 2 * 60 * 60_000) / 1000) },
        secondary: { window_minutes: 10080, used_percent: 40, resets_at: Math.floor((nowMs + 6 * 24 * 60 * 60_000) / 1000) },
      } },
    });
    assert.strictEqual(windowedCodex.codexPercentage, 80, "5-hour display is selected by its provider-reported duration, not the primary slot");
    assert.strictEqual(windowedCodex.codexWeeklyPercentage, 60, "weekly display uses the provider-reported 10080-minute window");
    const otherCodexBucket = manager.codexQuotaFromEvent({
      type: "event_msg", timestamp: new Date(nowMs).toISOString(),
      payload: { type: "token_count", rate_limits: { limit_id: "other", primary: { window_minutes: 300, used_percent: 1 }, secondary: { window_minutes: 10080, used_percent: 2 } } },
    });
    assert.strictEqual(otherCodexBucket, undefined, "passive session limits explicitly belonging to another bucket are not Codex quota");
    const unsupportedCodex = manager.codexQuotaFromEvent({
      type: "event_msg", timestamp: new Date(nowMs).toISOString(),
      payload: { type: "token_count", rate_limits: {
        primary: { window_minutes: 60, used_percent: 1 },
        secondary: { window_minutes: 30, used_percent: 2 },
      } },
    });
    assert.strictEqual(unsupportedCodex.codexPercentage, undefined, "unrecognized duration is not mislabeled as a 5-hour quota");
    assert.strictEqual(unsupportedCodex.codexWeeklyPercentage, undefined, "unrecognized duration is not mislabeled as weekly quota");
    assert.strictEqual(manager.timestampFromUsageEvent({}), undefined, "missing event timestamps must remain unknown instead of counting as current usage");
    const keepAlive = setInterval(() => undefined, 25);
    try {
      await assert.rejects(manager.withTimeout(new Promise(() => {}), 1), /timed out/i, "a quota source timeout must not become a successful empty result");
    } finally {
      clearInterval(keepAlive);
    }

    const [result, concurrentResult] = await Promise.all([
      manager.getStatus(undefined, { refreshQuota: true }),
      manager.getStatus(undefined, { refreshQuota: true }),
    ]);
    assert.strictEqual(result.codexPercentage, 61, "fresh collector value reaches TokenStatus");
    assert.strictEqual(concurrentResult.codexPercentage, 61, "concurrent caller receives same fresh result");
    assert.strictEqual(result.antigravityPercentage, 72, "existing Antigravity collector is reused");
    assert.strictEqual(result.opusWeeklyPercentage, 77, "existing Opus collector is reused");
    assert.strictEqual(result.localComputeStatus?.endpointHealth, "online", "local metric source is reused");
    assert.deepStrictEqual(providerCalls, { codex: 1, antigravity: 1, localLlm: 1, claude: 1 }, "concurrent refreshes share the existing in-flight collection");
    console.log("headless TokenManager collector passed: no VS Code import, Node fs host, fresh values, in-flight collection coalesced");

    const usageRoot = path.join(tempRoot, "claude-fixtures");
    const telemetryDir = path.join(usageRoot, "telemetry");
    const reportsDir = path.join(usageRoot, "reports");
    fs.mkdirSync(telemetryDir, { recursive: true });
    fs.mkdirSync(reportsDir, { recursive: true });
    const eventTimestamp = new Date(Date.now() - 60_000).toISOString();
    const native = (id, messageId, timestamp, usage) => JSON.stringify({
      type: "assistant_usage", id, timestamp, producer: { provider: "anthropic", model: "claude-fixture" },
      message: { id: messageId, model: "claude-fixture", usage },
    });
    const telemetryPath = path.join(telemetryDir, "events.jsonl");
    const nativeEvents = [
      native("native-1", "message-native", eventTimestamp, {
        input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 30,
        output_tokens: 10, reasoning_tokens: 5,
      }),
      native("duplicate-old", "message-update", eventTimestamp, { input_tokens: 100, output_tokens: 1 }),
      native("duplicate-new", "message-update", new Date(Date.now()).toISOString(), { input_tokens: 140, output_tokens: 10 }),
      JSON.stringify({ type: "assistant_usage", producer: { provider: "anthropic" }, usage: { input_tokens: 999, output_tokens: 1 } }),
      native("future", "message-future", new Date(Date.now() + 24 * 60 * 60_000).toISOString(), { input_tokens: 999, output_tokens: 1 }),
    ].join("\n");
    fs.writeFileSync(telemetryPath, nativeEvents, "utf8");
    fs.writeFileSync(path.join(reportsDir, "token_usage.csv"), [
      "Provider,Timestamp,InputTokens,CachedInputTokens,OutputTokens,ReasoningOutputTokens",
      `Anthropic,${eventTimestamp},100,20,10,5`,
    ].join("\n"), "utf8");
    const partialPath = path.join(usageRoot, "partial.jsonl");
    fs.writeFileSync(partialPath, [...Array(2000).fill("not-json"), native("partial-event", "message-partial", eventTimestamp, { input_tokens: 1, output_tokens: 1 })].join("\n"), "utf8");
    const claudeManager = new TokenManager(host);
    const nativeParsed = claudeManager.claudeUsageEventFromObject(JSON.parse(native("native-proof", "message-proof", eventTimestamp, {
      input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 30,
      output_tokens: 10, reasoning_tokens: 5,
    })), "Claude native fixture", true);
    assert.strictEqual(nativeParsed.totalTokens, 160, "native Anthropic input and both cache counters are counted once; reasoning is a subset");
    assert.strictEqual(nativeParsed.billableTokens, undefined, "missing provider billing fields stay unknown instead of becoming zero");
    const explicitZeroBillable = claudeManager.claudeUsageEventFromObject({
      timestamp: eventTimestamp, provider: "anthropic", usage: { input_tokens: 1, output_tokens: 1, billable_tokens: 0 },
    }, "explicit zero-billable fixture", false);
    assert.strictEqual(explicitZeroBillable.billableTokens, 0, "an explicit provider-reported zero billable count remains zero");
    assert.strictEqual(claudeManager.summarizeClaudeUsage([explicitZeroBillable]).billableTokens, 0, "a fully measured zero billable summary stays zero");
    assert.strictEqual(claudeManager.summarizeClaudeUsage([nativeParsed, explicitZeroBillable]).billableTokens, undefined, "one record without billing evidence makes the aggregate billing count unknown");
    const normalizedParsed = claudeManager.claudeUsageEventFromObject({
      provider: "anthropic", timestamp: eventTimestamp,
      usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, reasoningOutputTokens: 5 },
    }, "normalized provider fixture", false);
    assert.strictEqual(normalizedParsed.totalTokens, 110, "normalized JSONL input already contains cached tokens and is not double-counted");
    const canonicalAlias = path.join(telemetryDir, "..", "telemetry", "events.jsonl");
    claudeManager.findClaudeUsageFiles = async () => [
      { fullPath: canonicalAlias, mtimeMs: Date.now() },
      { fullPath: partialPath, mtimeMs: Date.now() },
    ];
    claudeManager.claudeSourceLabel = () => "Claude synthetic fixture";
    const claudeUsage = await claudeManager.fetchClaudeDirectUsage(usageRoot);
    assert.strictEqual(claudeUsage.status, "partial", "truncated local log coverage must be labeled partial");
    assert.ok(claudeUsage.errors.some((error) => /line limit/i.test(error)), "partial status explains the scan limit");
    assert.strictEqual(claudeUsage.today.totalTokens, 422, "native Anthropic cache counts, latest duplicate, and distinct local CSV follow explicit totals");
    assert.strictEqual(claudeUsage.today.eventCount, 4, "missing/future events are excluded and a canonical file overlap is counted once");
    assert.strictEqual(claudeUsage.today.cachedInputTokens, 70, "Anthropic cache-read/cache-creation and CSV cache counts are each included once");
    assert.strictEqual(claudeUsage.today.reasoningOutputTokens, 10, "reasoning remains a separately reported subcount");
    assert.strictEqual(claudeUsage.sevenDays.totalTokens, 422, "seven-day view uses the same observed event set");
    console.log("Claude collector fixtures passed: Anthropic cache accounting, CSV normalization, event/path dedupe, missing/future exclusion, and partial scan marking");

    const prompts = [];
    const terminalCommands = [];
    const fakeVscode = {
      window: {
        showErrorMessage: async (...args) => { prompts.push(args); return "Install Agy CLI"; },
        createTerminal: (name) => ({ show() {}, sendText: (command) => terminalCommands.push({ name, command }) }),
      },
      workspace: { fs: { readFile: async () => Buffer.from("") }, },
      Uri: { file: (fsPath) => ({ fsPath }) },
    };
    Module._load = function (request, parent, isMain) {
      if (request === "vscode") return fakeVscode;
      return originalLoad.call(this, request, parent, isMain);
    };
    const { AgyNotInstalledError } = require(path.join(tempRoot, "AgyQuotaClient.js"));
    class IdeAdapterFixture extends TokenManager {
      async fetchCodexQuota() { return { codexPercentage: 100, codexWeeklyPercentage: 100 }; }
      async fetchAntigravityQuota() { throw new AgyNotInstalledError("synthetic absent CLI"); }
      async fetchLocalLlmStatus() { return { localComputeStatus: { endpointHealth: "offline", programName: "Fixture", loadedModels: [], gpus: [] } }; }
      async fetchClaudeDirectUsage() { return { status: "no-data", today: {}, sevenDays: {}, sources: [], lastMeasuredAt: "2026-10-13T00:00:00.000Z", errors: [] }; }
    }
    const ideStatus = await new IdeAdapterFixture().getStatus(undefined, { refreshQuota: true, forceRefresh: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(ideStatus.antigravityPercentage, undefined, "missing CLI does not invent quota");
    assert.strictEqual(prompts[0]?.[1], "Install Agy CLI", "default IDE adapter retains explicit install consent UI");
    assert.strictEqual(terminalCommands[0]?.name, "Install Antigravity CLI");
    assert.ok(terminalCommands[0]?.command.includes("install.ps1"));
    console.log("IDE adapter passed: local endpoints honor configured/11435 precedence, idle means responsive, and local timeout remains an error");
    console.log("IDE adapter passed: lazy VS Code load preserves explicit Agy install consent flow");

    const { DashboardController } = require(path.join(tempRoot, "DashboardController.js"));
    const dashboard = Object.create(DashboardController.prototype);
    const merged = dashboard.mergeTokenStatus({
      antigravityPercentage: 20, opusWeeklyPercentage: 40, opusWeeklyTokensLeft: 400, opusWeeklyMax: 1000,
      codexPercentage: 30, codexWeeklyPercentage: 50, errors: [],
    }, { antigravityPercentage: 100, errors: [] });
    assert.strictEqual(merged.antigravityPercentage, 100, "a newly measured zero-use quota remains valid");
    assert.strictEqual(merged.opusWeeklyPercentage, undefined, "partial refresh cannot carry a stale provider window forward");
    assert.strictEqual(merged.opusWeeklyTokensLeft, undefined, "stale absolute counts are cleared with the missing window");
    assert.strictEqual(merged.codexPercentage, undefined, "omitted provider windows remain unknown after a successful partial snapshot");
    console.log("Dashboard merge fixture passed: fresh partial windows cannot resurrect stale percentages or token counts");

    const agyThreeGroupManager = new TokenManager(host);
    agyThreeGroupManager.agyQuotaClient = {
      fetchQuota: async () => ({
        fetchedAt: Date.now(),
        quota: {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                { id: "gemini-5h", window: "5h", remainingFraction: 0.9996, resetTime: "2026-10-30T12:20:09Z" },
                { id: "gemini-weekly", window: "weekly", remainingFraction: 0.2827, resetTime: "2026-10-31T08:03:54Z" },
              ],
            },
            {
              displayName: "Claude and GPT models",
              buckets: [
                { id: "3p-5h", window: "5h", remainingFraction: 1, resetTime: "2026-10-30T12:25:00Z" },
                { id: "3p-weekly", window: "weekly", remainingFraction: 0.875, resetTime: "2026-11-06T07:25:00Z" },
              ],
            },
            {
              displayName: "Gemini 4 Argon",
              buckets: [
                { id: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 0.9898, resetTime: "2026-11-06T07:21:48Z" },
              ],
            },
          ],
        },
      }),
    };
    const parsedThreeGroups = await agyThreeGroupManager.fetchAntigravityQuota();
    assert.strictEqual(Math.round(parsedThreeGroups.antigravityPercentage * 100) / 100, 99.96, "Gemini 5h bucket parsed from Gemini Models group");
    assert.strictEqual(Math.round(parsedThreeGroups.antigravityWeeklyPercentage * 100) / 100, 28.27, "Gemini weekly bucket parsed from Gemini Models group");
    assert.strictEqual(Math.round(parsedThreeGroups.argonWeeklyPercentage * 100) / 100, 98.98, "Argon weekly bucket parsed from Gemini 4 Argon group without colliding with Gemini Models");
    assert.strictEqual(parsedThreeGroups.argonWeeklyResetTime, "2026-11-06T07:21:48Z", "Argon weekly reset time preserved");
    assert.strictEqual(parsedThreeGroups.opusPercentage, 100, "Claude 5h bucket parsed from Claude and GPT models group");
    assert.strictEqual(parsedThreeGroups.opusWeeklyPercentage, 87.5, "Claude weekly bucket parsed from Claude and GPT models group");
    console.log("Antigravity 3-group quota parser passed: Gemini Models, Gemini 4 Argon, and Claude and GPT models tracked independently");

    // Verify extract-ide-auth.py handles protobuf varint 0x41 ('A') before nested base64 and reads Antigravity 2.0 app_storage.json
    const extractScriptPath = path.join(extensionRoot, "scripts", "extract-ide-auth.py");
    const authFixtureDir = path.join(tempRoot, "auth-fixture");
    fs.mkdirSync(authFixtureDir, { recursive: true });
    const pyCheck = execFileSync("python", [
      "-c",
      [
        "import base64, importlib.util, json, os, sqlite3, sys",
        "def enc_varint(n):",
        "    out = bytearray()",
        "    while True:",
        "        b = n & 0x7f; n >>= 7",
        "        if n: out.append(b | 0x80)",
        "        else: out.append(b); break",
        "    return bytes(out)",
        "def ld(fn, data): return enc_varint((fn << 3) | 2) + enc_varint(len(data)) + data",
        "# Pad inner_user so base64 length falls in [0x2080..0x20ff] where length varint ends in 0x41 ('A')",
        "inner_user = ld(7, b'ide-user@example.com') + ld(99, b'x' * 6240)",
        "inner_b64 = base64.b64encode(inner_user)",
        "assert enc_varint(len(inner_b64))[-1] == 0x41",
        "msg_user = ld(1, inner_b64)",
        "outer_user = base64.b64encode(ld(1, b'userStatusSentinelKey') + ld(2, msg_user)).decode('ascii')",
        "inner_tok = base64.b64encode(ld(1, b'ya29.synthetic_access_token') + ld(3, b'1//synthetic_refresh_token'))",
        "outer_tok = base64.b64encode(ld(1, b'oauthSentinelKey') + ld(2, ld(1, inner_tok))).decode('ascii')",
        "db_path = os.path.join(sys.argv[1], 'state.vscdb')",
        "con = sqlite3.connect(db_path)",
        "con.execute('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)')",
        "con.execute('INSERT INTO ItemTable VALUES (?, ?)', ('antigravityUnifiedStateSync.userStatus', outer_user))",
        "con.execute('INSERT INTO ItemTable VALUES (?, ?)', ('antigravityUnifiedStateSync.oauthToken', outer_tok))",
        "con.commit(); con.close()",
        "app_storage = os.path.join(sys.argv[1], 'app_storage.json')",
        "with open(app_storage, 'w', encoding='utf-8') as f: json.dump({'agy.onboarding.lastLoginUsername': 'agy2-user@example.com'}, f)",
        "spec = importlib.util.spec_from_file_location('extract_ide_auth', sys.argv[2])",
        "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)",
        "res = mod.extract_auth(ide_db_path=db_path, app_storage_path=app_storage)",
        "print(json.dumps(res))",
      ].join("\n"),
      authFixtureDir,
      extractScriptPath,
    ], { encoding: "utf8" });
    const extractedAuth = JSON.parse(pyCheck.trim());
    assert.strictEqual(extractedAuth.email, "ide-user@example.com", "protobuf parser must handle 0x41 ('A') varint without base64 1-char shift");
    assert.strictEqual(extractedAuth.agy2_email, "agy2-user@example.com", "extract_auth must return Antigravity 2.0 app_storage email");
    assert.strictEqual(extractedAuth.access_token, "ya29.synthetic_access_token");
    assert.strictEqual(extractedAuth.refresh_token, "1//synthetic_refresh_token");

    // Verify google.google-antigravity (IDE 2.x) overrides stale antigravityUnifiedStateSync.userStatus
    const v2AuthRaw = execFileSync("python", [
      "-c",
      [
        "import json, os, sqlite3, importlib.util, sys",
        "db_path = os.path.join(sys.argv[1], 'state-v2.vscdb')",
        "con = sqlite3.connect(db_path)",
        "con.execute('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)')",
        "con.execute('INSERT INTO ItemTable VALUES (?, ?)', ('antigravityUnifiedStateSync.userStatus', b'stale-ide@example.com'))",
        "con.execute('INSERT INTO ItemTable VALUES (?, ?)', ('antigravityUnifiedStateSync.oauthToken', b'ya29.stale_access_token 1//stale_refresh_token'))",
        "con.execute('INSERT INTO ItemTable VALUES (?, ?)', ('google.google-antigravity', json.dumps({'antigravity-storage': {'agy.onboarding.lastLoginUsername': 'fresh-ide@example.com'}}).encode('utf-8')))",
        "con.commit(); con.close()",
        "spec = importlib.util.spec_from_file_location('extract_ide_auth', sys.argv[2])",
        "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)",
        "res = mod.extract_auth(ide_db_path=db_path, app_storage_path=os.path.join(sys.argv[1], 'missing.json'))",
        "print(json.dumps(res))",
      ].join("\n"),
      authFixtureDir,
      extractScriptPath,
    ], { encoding: "utf8" });
    const v2Auth = JSON.parse(v2AuthRaw.trim());
    assert.strictEqual(v2Auth.email, "fresh-ide@example.com", "google.google-antigravity must take precedence over stale userStatus");
    assert.strictEqual(v2Auth.source, "google.google-antigravity");
    assert.strictEqual(v2Auth.access_token, null, "IDE 2.x auth must never mix legacy 1.x oauthToken");
    assert.strictEqual(v2Auth.refresh_token, null, "IDE 2.x auth must never mix legacy 1.x refresh_token");

    // Verify TokenManager propagates activeIdeAccountEmail, activeAgy2AccountEmail, and same-account flags
    const dualAccountManager = new TokenManager(host);
    dualAccountManager.agyQuotaClient = {
      fetchQuota: async () => ({
        fetchedAt: Date.now(),
        quota: { groups: [] },
        multiAccountResult: {
          primaryAccount: "shared@example.com",
          activeIdeAccount: "shared@example.com",
          activeAgy2Account: "shared@example.com",
          accounts: {
            "shared@example.com": {
              email: "shared@example.com",
              isIdeActive: true,
              isAgy2Active: true,
              antigravityPercentage: 91,
              fetchedAt: Date.now(),
            },
          },
          gcpProjects: {},
          quota: { groups: [] },
          token: { access_token: "synthetic", expiry: 9999999999 },
          account: "Pro",
          fetchedAt: Date.now(),
        },
      }),
    };
    const sameAccountQuota = await dualAccountManager.fetchAntigravityQuota();
    assert.strictEqual(sameAccountQuota.activeIdeAccountEmail, "shared@example.com");
    assert.strictEqual(sameAccountQuota.activeAgy2AccountEmail, "shared@example.com");
    assert.strictEqual(sameAccountQuota.accounts["shared@example.com"].isIdeActive, true);
    assert.strictEqual(sameAccountQuota.accounts["shared@example.com"].isAgy2Active, true);

    const { AgyQuotaClient } = require(path.join(tempRoot, "AgyQuotaClient.js"));
    assert.strictEqual(AgyQuotaClient.classifyQuotaGroup("Gemini Models", "gemini-5h"), "gemini");
    assert.strictEqual(AgyQuotaClient.classifyQuotaGroup("Neon", ""), "gemini");
    assert.strictEqual(AgyQuotaClient.classifyQuotaGroup("Claude and GPT models", "3p-5h"), "claude");
    assert.strictEqual(AgyQuotaClient.classifyQuotaGroup("", "3p-weekly"), "claude");
    assert.strictEqual(AgyQuotaClient.classifyQuotaGroup("Argon 4", "argon-5h"), "argon");
    assert.strictEqual(AgyQuotaClient.normalizeResetTime("1970-01-01T00:00:00Z"), undefined, "epoch-0 placeholder resetTime must be dropped");
    assert.strictEqual(AgyQuotaClient.normalizeResetTime("2026-12-05T18:09:09Z"), "2026-12-05T18:09:09Z", "real future resetTime must be preserved");
    console.log("Account extraction & dual/same-account propagation assertions passed");

    // Verify transient Antigravity failure preserves last-known-good account/quota data
    // while AgyNotAuthenticatedError clears it (fail-closed), and concurrent forceRefresh calls coalesce.
    let transientAttempt = 0;
    const transientMeasuredAt = new Date().toISOString();
    class TransientFailureManager extends TokenManager {
      async fetchCodexQuota() { return { codexPercentage: 88, codexWeeklyPercentage: 90 }; }
      async fetchLocalLlmStatus() { return { localComputeStatus: { endpointHealth: "offline", programName: "Offline", loadedModels: [], gpus: [] } }; }
      async fetchClaudeDirectUsage() { return { status: "no-data", today: {}, sevenDays: {}, sources: [], lastMeasuredAt: transientMeasuredAt, errors: [] }; }
      async fetchAntigravityQuota() {
        transientAttempt++;
        if (transientAttempt === 1) {
          return {
            antigravityPercentage: 73.5,
            antigravityWeeklyPercentage: 81.2,
            activeAccountEmail: "user@example.com",
            activeAgy2AccountEmail: "user@example.com",
            accounts: {
              "user@example.com": {
                email: "user@example.com",
                isIdeActive: false,
                isAgy2Active: true,
                antigravityPercentage: 73.5,
                antigravityWeeklyPercentage: 81.2,
                fetchedAt: Date.now(),
              },
            },
            measuredAt: transientMeasuredAt,
          };
        }
        if (transientAttempt === 2) {
          throw new Error("Quota source timed out after 20000ms.");
        }
        const { AgyNotAuthenticatedError } = require(path.join(tempRoot, "AgyQuotaClient.js"));
        throw new AgyNotAuthenticatedError("Sign in required.");
      }
    }
    const transientMgr = new TransientFailureManager(host);
    const firstGood = await transientMgr.getStatus(undefined, { refreshQuota: true, forceRefresh: true });
    assert.strictEqual(firstGood.antigravityPercentage, 73.5);
    assert.strictEqual(firstGood.activeAgy2AccountEmail, "user@example.com");
    const duringTransient = await transientMgr.getStatus(undefined, { refreshQuota: true, forceRefresh: true });
    assert.strictEqual(duringTransient.antigravityPercentage, 73.5, "transient failure preserves last-known-good Antigravity percentage");
    assert.strictEqual(duringTransient.activeAgy2AccountEmail, "user@example.com", "transient failure preserves activeAgy2AccountEmail");
    assert.ok(duringTransient.accounts && duringTransient.accounts["user@example.com"], "transient failure preserves accounts map");
    assert.ok(duringTransient.errors.some((e) => e.includes("timed out")), "transient failure still surfaces the error");
    const afterAuthError = await transientMgr.getStatus(undefined, { refreshQuota: true, forceRefresh: true });
    assert.strictEqual(afterAuthError.antigravityPercentage, undefined, "auth failure clears last-known-good quota (fail-closed)");

    let coalescedFetchCount = 0;
    class ForceCoalesceManager extends TokenManager {
      async fetchCodexQuota() { return { codexPercentage: 55 }; }
      async fetchLocalLlmStatus() { return { localComputeStatus: { endpointHealth: "offline", programName: "Offline", loadedModels: [], gpus: [] } }; }
      async fetchClaudeDirectUsage() { return { status: "no-data", today: {}, sevenDays: {}, sources: [], errors: [] }; }
      async fetchAntigravityQuota() {
        coalescedFetchCount++;
        await new Promise((r) => setTimeout(r, 40));
        return { antigravityPercentage: 64, measuredAt: new Date().toISOString() };
      }
    }
    const coalesceMgr = new ForceCoalesceManager(host);
    const [fc1, fc2] = await Promise.all([
      coalesceMgr.getStatus(undefined, { refreshQuota: true, forceRefresh: true }),
      coalesceMgr.getStatus(undefined, { refreshQuota: true, forceRefresh: true }),
    ]);
    assert.strictEqual(coalescedFetchCount, 1, "concurrent forceRefresh calls must coalesce onto the in-flight fetch");
    assert.strictEqual(fc1.antigravityPercentage, 64);
    assert.strictEqual(fc2.antigravityPercentage, 64);
    console.log("Transient Antigravity preservation & forceRefresh coalescing assertions passed");
  } finally {
    Module._load = originalLoad;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

let mainSettled = false;
process.on("beforeExit", () => {
  if (!mainSettled) {
    console.error("headless main exited before assertions completed");
    process.exitCode = 1;
  }
});
main().then(() => {
  mainSettled = true;
}).catch((error) => {
  mainSettled = true;
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
