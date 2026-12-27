const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  EncryptedEventLedger,
  IntegratedPowerBroker,
  loadOrCreateLedgerKey,
  startBrokerServer,
} = require("../out/broker");
const sharedHub = require("../out/broker/shared-hub.js");

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ip-hub-sched-"));
  const stateDir = path.join(tempDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const ledgerKey = loadOrCreateLedgerKey(path.join(tempDir, "ledger.key"));

  try {
    // 1. Pure evaluateTodoSchedule rules (5h/weekly reset, privacy, approval, backoff)
    const nowMs = Date.now();
    const availAll = new Set(["openai.codex.app", "google.antigravity.ide", "local.openai-compatible"]);
    const baseTodo = {
      id: "todo-eval-1",
      blockId: "tsk-eval1",
      title: "Scheduled refactor",
      rawText: "Scheduled refactor",
      status: "ready",
      domain: "core",
      privacyTier: "private_cloud",
      category: "coding",
      urgencyScore: 0.5,
      clarificationQuestions: [],
      clarificationAnswers: [],
      contextNotes: [],
      allowManualCredit: false,
      schedulePolicy: "next_5h_reset",
      preferredProvider: "openai.codex.app",
      autoExecuteApproved: true,
      scheduledBaselineResetAt: new Date(nowMs + 30 * 60_000).toISOString(),
      originChannel: "dashboard",
      createdAt: new Date(nowMs - 10_000).toISOString(),
      updatedAt: new Date(nowMs - 10_000).toISOString(),
    };

    const waitDecision = sharedHub.evaluateTodoSchedule(
      baseTodo,
      { codexPercentage: 5, codexResetTime: baseTodo.scheduledBaselineResetAt, lastSync: new Date(nowMs).toISOString() },
      { nowMs, availableProviders: availAll, busyProviders: new Set(), autoDispatchEnabled: true }
    );
    assert.strictEqual(waitDecision.shouldDispatch, false, "must wait before baseline 5h resetTime");

    const postResetMs = nowMs + 31 * 60_000;
    const fireDecision = sharedHub.evaluateTodoSchedule(
      baseTodo,
      { codexPercentage: 100, codexResetTime: new Date(postResetMs + 5 * 3600_000).toISOString(), lastSync: new Date(postResetMs).toISOString() },
      { nowMs: postResetMs, availableProviders: availAll, busyProviders: new Set(), autoDispatchEnabled: true }
    );
    assert.strictEqual(fireDecision.shouldDispatch, true, "must dispatch after 5h resetTime with fresh >=80% quota");
    assert.strictEqual(fireDecision.resolvedProvider, "openai.codex.app");

    const unapprovedDecision = sharedHub.evaluateTodoSchedule(
      { ...baseTodo, schedulePolicy: "immediate", autoExecuteApproved: false },
      { codexPercentage: 100, lastSync: new Date(nowMs).toISOString() },
      { nowMs, availableProviders: availAll, busyProviders: new Set(), autoDispatchEnabled: true }
    );
    assert.strictEqual(unapprovedDecision.shouldDispatch, false, "unapproved cloud todo must not auto-dispatch");

    const localPrivacyDecision = sharedHub.evaluateTodoSchedule(
      { ...baseTodo, privacyTier: "strictly_local", schedulePolicy: "next_weekly_reset", preferredProvider: "openai.codex.app" },
      { codexPercentage: 100, lastSync: new Date(nowMs).toISOString() },
      { nowMs, availableProviders: availAll, busyProviders: new Set(), autoDispatchEnabled: true }
    );
    assert.strictEqual(localPrivacyDecision.shouldDispatch, true);
    assert.strictEqual(localPrivacyDecision.resolvedProvider, "local.openai-compatible", "strictly_local must isolate to local LLM");

    const busyDecision = sharedHub.evaluateTodoSchedule(
      { ...baseTodo, schedulePolicy: "immediate" },
      { codexPercentage: 100, lastSync: new Date(nowMs).toISOString() },
      { nowMs, availableProviders: availAll, busyProviders: new Set(["openai.codex.app"]), autoDispatchEnabled: true }
    );
    assert.strictEqual(busyDecision.shouldDispatch, false, "busy provider must serialize concurrent scheduled todos");
    console.log("PASS: pure evaluateTodoSchedule rules");

    // 2. Live schedulerTimer 5h-reset auto-dispatch, markReady, & failure backoff
    const schedLedger = new EncryptedEventLedger(path.join(tempDir, "sched-ledger.db"), ledgerKey);
    const schedExecCalls = [];
    let shouldFailNext = false;
    const schedBroker = new IntegratedPowerBroker(schedLedger, [
      {
        provider: "openai.codex.app",
        async discover() {
          return { provider: "openai.codex.app", available: true, mode: "app-server", capabilities: ["executor", "code-write"] };
        },
        async submit(_task, prompt) {
          if (shouldFailNext) throw new Error("Simulated codex failure");
          schedExecCalls.push(prompt);
          return { provider: "openai.codex.app", text: "Codex completed scheduled todo cleanly." };
        },
        async cancel() {},
      },
      {
        provider: "local.openai-compatible",
        async discover() {
          return { provider: "local.openai-compatible", available: false, mode: "local", capabilities: ["executor"] };
        },
        async submit() {
          throw new Error("offline");
        },
        async cancel() {},
      },
    ]);
    await schedBroker.initialize();

    let schedQuota = {
      codexPercentage: 5,
      codexResetTime: new Date(Date.now() + 60 * 60_000).toISOString(),
      lastSync: new Date().toISOString(),
    };
    const schedServer = await startBrokerServer(schedBroker, 0, {
      stateRoot: stateDir,
      tokenStatusReader: async () => schedQuota,
    });
    const schedBaseUrl = `http://127.0.0.1:${schedServer.port}`;
    try {
      const qInit = await fetch(`${schedBaseUrl}/v1/settings/quota`).then((r) => r.json());
      await fetch(`${schedBaseUrl}/v1/settings/quota`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: qInit.revision,
          initializeFrom: "desktop",
          idempotencyKey: "hub-sched-poll",
          settings: { pollIntervalMs: 1000 },
        }),
      });

      const pendingIngest = await fetch(`${schedBaseUrl}/v1/hub/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Run scheduled refactor after 5h quota reset",
          schedulePolicy: "next_5h_reset",
          preferredProvider: "openai.codex.app",
          autoExecuteApproved: true,
        }),
      }).then((r) => r.json());
      assert.strictEqual(pendingIngest.todo.status, "analysis_pending");

      const readyRes = await fetch(`${schedBaseUrl}/v1/hub/todos/${encodeURIComponent(pendingIngest.todo.id)}/ready`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).then((r) => r.json());
      assert.strictEqual(readyRes.todo.status, "ready", "markTodoReady must transition analysis_pending to ready");

      // Advance past baseline reset with fresh 100% quota
      const pastResetIso = new Date(Date.now() - 30_000).toISOString();
      const targetTodo = schedBroker.hubController.getTodo(pendingIngest.todo.id);
      targetTodo.scheduledBaselineResetAt = pastResetIso;
      schedQuota = {
        codexPercentage: 100,
        codexResetTime: new Date(Date.now() + 5 * 3600_000).toISOString(),
        lastSync: new Date().toISOString(),
      };

      const deadline = Date.now() + 5000;
      while (schedExecCalls.length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 150));
      assert.strictEqual(schedExecCalls.length, 1, "schedulerTimer must auto-dispatch todo after 5h reset");
      const doneTodo = schedBroker.hubController.getTodo(pendingIngest.todo.id);
      assert.strictEqual(doneTodo.status, "done", "auto-dispatched todo must transition to done");
      assert.ok(doneTodo.executionSummary.includes("Codex completed scheduled todo cleanly"), "executionSummary must be recorded");

      // Failure backoff check
      shouldFailNext = true;
      const failIngest = await fetch(`${schedBaseUrl}/v1/hub/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Failing scheduled todo check",
          schedulePolicy: "immediate",
          preferredProvider: "openai.codex.app",
          autoExecuteApproved: true,
          skipAnalysis: true,
        }),
      }).then((r) => r.json());
      assert.strictEqual(failIngest.todo.status, "ready");
      await new Promise((r) => setTimeout(r, 1400));
      const afterFail = schedBroker.hubController.getTodo(failIngest.todo.id);
      assert.strictEqual(afterFail.status, "ready", "failed dispatch must revert todo to ready");
      assert.ok((afterFail.dispatchAttempts ?? 0) >= 1, "dispatchAttempts must increment on failure");
      assert.ok(afterFail.lastDispatchError.includes("Simulated codex failure"), "lastDispatchError must record error");
      console.log("PASS: live schedulerTimer 5h-reset auto-dispatch, markReady, & failure backoff");
    } finally {
      await schedServer.close();
    }

    // 3. Mid-execution quota exhaustion detection + auto-reschedule + session/partial resume
    const q429 = sharedHub.classifyQuotaInterruption("429 rate_limit_exceeded", "openai.codex.app", {
      codexPercentage: 0,
      codexResetTime: new Date(Date.now() + 3600_000).toISOString(),
      codexWeeklyPercentage: 60,
      lastSync: new Date().toISOString(),
    });
    assert.strictEqual(q429.isQuotaExhausted, true);
    assert.strictEqual(q429.exhaustedWindow, "5h");

    const qWeekly = sharedHub.classifyQuotaInterruption("Request failed", "openai.codex.app", {
      codexPercentage: 0,
      codexWeeklyPercentage: 0,
      codexWeeklyResetTime: new Date(Date.now() + 24 * 3600_000).toISOString(),
      lastSync: new Date().toISOString(),
    });
    assert.strictEqual(qWeekly.isQuotaExhausted, true);
    assert.strictEqual(qWeekly.exhaustedWindow, "weekly");

    const qNormal = sharedHub.classifyQuotaInterruption("SyntaxError in file", "openai.codex.app", {
      codexPercentage: 80,
      codexWeeklyPercentage: 80,
      lastSync: new Date().toISOString(),
    });
    assert.strictEqual(qNormal.isQuotaExhausted, false);

    const resumeLedger = new EncryptedEventLedger(path.join(tempDir, "resume-ledger.db"), ledgerKey);
    const resumeCalls = [];
    let failWithQuotaOnce = true;
    const resumeBroker = new IntegratedPowerBroker(resumeLedger, [
      {
        provider: "openai.codex.app",
        async discover() {
          return { provider: "openai.codex.app", available: true, mode: "app-server", capabilities: ["executor", "code-write"] };
        },
        async submit(task, prompt) {
          resumeCalls.push({
            linkedConversationId: task.linkedConversationId,
            linkedProvider: task.linkedProvider,
            prompt,
          });
          if (failWithQuotaOnce) {
            failWithQuotaOnce = false;
            const err = new Error("429 rate_limit_exceeded: 5h quota exhausted");
            err.sessionId = "thr_resume_01";
            err.partialText = "Phase 1 complete";
            throw err;
          }
          return { provider: "openai.codex.app", text: "Resumed and finished Phase 2." };
        },
        async cancel() {},
      },
      {
        provider: "local.openai-compatible",
        async discover() {
          return { provider: "local.openai-compatible", available: false, mode: "local", capabilities: ["executor"] };
        },
        async submit() { throw new Error("offline"); },
        async cancel() {},
      },
    ]);
    await resumeBroker.initialize();

    let resumeQuota = {
      codexPercentage: 50,
      codexResetTime: new Date(Date.now() + 3600_000).toISOString(),
      codexWeeklyPercentage: 80,
      lastSync: new Date().toISOString(),
    };
    const resumeServer = await startBrokerServer(resumeBroker, 0, {
      stateRoot: path.join(tempDir, "resume-state"),
      tokenStatusReader: async () => resumeQuota,
    });
    const resumeBaseUrl = `http://127.0.0.1:${resumeServer.port}`;
    try {
      const rInit = await fetch(`${resumeBaseUrl}/v1/settings/quota`).then((r) => r.json());
      await fetch(`${resumeBaseUrl}/v1/settings/quota`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: rInit.revision,
          initializeFrom: "desktop",
          idempotencyKey: "hub-resume-poll",
          settings: { pollIntervalMs: 1000 },
        }),
      });

      const ingested = await fetch(`${resumeBaseUrl}/v1/hub/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Multi-phase refactoring task",
          schedulePolicy: "immediate",
          preferredProvider: "openai.codex.app",
          autoExecuteApproved: true,
          skipAnalysis: true,
        }),
      }).then((r) => r.json());

      // Wait for first dispatch + quota interruption
      const d1 = Date.now() + 5000;
      while (resumeCalls.length < 1 && Date.now() < d1) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 250));

      const interrupted = resumeBroker.hubController.getTodo(ingested.todo.id);
      assert.strictEqual(interrupted.status, "ready");
      assert.strictEqual(interrupted.schedulePolicy, "next_5h_reset", "quota interruption must auto-reschedule to next_5h_reset");
      assert.strictEqual(interrupted.interruptedByQuotaWindow, "5h");
      assert.strictEqual(interrupted.dispatchAttempts || 0, 0, "quota interruption must not consume normal retry budget");
      assert.strictEqual(interrupted.resumeSessionId, "thr_resume_01");
      assert.strictEqual(interrupted.resumePartialOutput, "Phase 1 complete");

      // Advance past reset with fresh 100% quota
      interrupted.scheduledBaselineResetAt = new Date(Date.now() - 30_000).toISOString();
      resumeQuota = {
        codexPercentage: 100,
        codexResetTime: new Date(Date.now() + 5 * 3600_000).toISOString(),
        codexWeeklyPercentage: 80,
        lastSync: new Date().toISOString(),
      };

      const d2 = Date.now() + 5000;
      while (resumeCalls.length < 2 && Date.now() < d2) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 250));

      assert.strictEqual(resumeCalls[1].linkedConversationId, "thr_resume_01", "resumed dispatch must pass saved sessionId");
      assert.ok(resumeCalls[1].prompt.includes("Phase 1 complete"), "resumed prompt must include saved partial output");
      const finished = resumeBroker.hubController.getTodo(ingested.todo.id);
      assert.strictEqual(finished.status, "done");
      assert.strictEqual(finished.resumeSessionId, undefined, "completed todo must clear resume state");
      assert.strictEqual(finished.interruptedByQuotaWindow, undefined);
      console.log("PASS: mid-execution quota exhaustion auto-reschedule & session resume");
    } finally {
      await resumeServer.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
