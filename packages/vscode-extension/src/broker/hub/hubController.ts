import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type {
  HubConfig,
  HubOverviewSnapshot,
  HubTodoItem,
  HubTodoStatus,
  HubTodoJudgment,
  HubTodoAnswer,
  TodoOriginChannel,
  TodoPreferredProvider,
  TodoSchedulePolicy,
  ClarificationQuestion,
  CategoryPlaybook,
  EcosystemSnapshot,
} from "./index";
import type { IntegratedPowerBroker } from "../broker";
import type { ProviderId, TaskEnvelope, TaskEvent } from "../protocol";
import { resolvePlatformStateRoot } from "../platformPaths";
import { scanEcosystem } from "./ecosystemDiscovery";
import { HubConfigStore } from "./hubConfigStore";
import { PlaybookStore } from "./playbookStore";
import { TodoMarkdownSync } from "./todoMarkdownSync";
import { judgeHubTodo } from "../localRunner";

type TodoJudge = (
  text: string,
  answers: readonly { question: string; answer: string }[]
) => Promise<HubTodoJudgment>;

const VALID_DOMAINS = new Set(["private", "relations", "incubate", "collab", "core"]);
const PRIVACY_RANK: Record<string, number> = { workspace_scoped: 1, private_cloud: 2, redacted_cloud: 3, strictly_local: 4 };
const MIN_JUDGMENT_RETRY_MS = 60_000;
const MAX_JUDGMENT_RETRY_MS = 15 * 60_000;

function normalizeQuestion(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function questionId(question: string): string {
  return `q-${crypto.createHash("sha256").update(normalizeQuestion(question)).digest("hex").slice(0, 16)}`;
}

function judgmentFingerprint(text: string, answers: readonly HubTodoAnswer[]): string {
  const normalizedAnswers = answers
    .map(({ question, answer }) => [normalizeQuestion(question), answer.trim()])
    .filter(([, answer]) => answer)
    .sort(([questionA], [questionB]) => questionA.localeCompare(questionB));
  return crypto.createHash("sha256").update(JSON.stringify([text.trim(), normalizedAnswers])).digest("hex");
}

function judgmentRetryDelay(attempt: number): number {
  return Math.min(MAX_JUDGMENT_RETRY_MS, MIN_JUDGMENT_RETRY_MS * (2 ** Math.max(0, attempt - 1)));
}

function validateJudgment(value: unknown): HubTodoJudgment {
  if (!value || typeof value !== "object") throw new Error("Hub judgment is not an object.");
  const judgment = value as Record<string, unknown>;
  if (judgment.status !== "ready" && judgment.status !== "needs_clarification") throw new Error("Hub judgment has an invalid status.");
  if (typeof judgment.category !== "string" || !judgment.category.trim() || judgment.category.trim().length > 80) throw new Error("Hub judgment has an invalid category.");
  if (typeof judgment.domain !== "string" || !VALID_DOMAINS.has(judgment.domain)) throw new Error("Hub judgment has an invalid domain.");
  if (!Array.isArray(judgment.questions) || judgment.questions.length > 12) throw new Error("Hub judgment has an invalid question list.");
  const questions = judgment.questions.map((entry) => {
    const question = (entry as { question?: unknown } | null)?.question;
    if (typeof question !== "string" || !question.trim() || question.trim().length > 600) throw new Error("Hub judgment contains an invalid question.");
    return { question: question.trim() };
  });
  if ((judgment.status === "ready" && questions.length > 0) || (judgment.status === "needs_clarification" && questions.length === 0)) {
    throw new Error("Hub judgment status and questions are inconsistent.");
  }
  const seen = new Set<string>();
  const deduplicated: Array<{ question: string }> = [];
  for (const entry of questions) {
    const key = normalizeQuestion(entry.question);
    if (!seen.has(key)) {
      seen.add(key);
      deduplicated.push(entry);
    }
  }
  return { status: judgment.status, category: judgment.category.trim(), domain: judgment.domain as HubTodoJudgment["domain"], questions: deduplicated };
}

let _sharedHub: any;
function getSharedHub(): any {
  if (!_sharedHub) {
    try {
      _sharedHub = require(path.join(__dirname, "..", "shared-hub.js"));
    } catch {
      try {
        _sharedHub = require("../../../../shared/hub");
      } catch {
        _sharedHub = undefined;
      }
    }
  }
  return _sharedHub;
}

function normPct(val?: number): number {
  if (val === undefined || val === null || isNaN(val)) return 1.0;
  return val > 1 ? val / 100 : val;
}

export class HubController {
  private readonly stateRoot: string;
  private readonly todosFilePath: string;
  private readonly configStore: HubConfigStore;
  private readonly playbookStore: PlaybookStore;
  private readonly todoSync: TodoMarkdownSync;
  private readonly broker?: IntegratedPowerBroker;
  private todos: HubTodoItem[] = [];
  private lastEcosystem?: EcosystemSnapshot;
  private readonly todoJudge: TodoJudge;
  private activeJudgmentTodoId?: string;
  private nextJudgmentAllowedAt = 0;
  private readonly activeDispatches = new Map<string, ProviderId>();
  private tokenStatusReader?: () => Promise<any>;

  public setTokenStatusReader(reader: () => Promise<any>): void {
    this.tokenStatusReader = reader;
  }

  public constructor(
    stateRoot?: string,
    broker?: IntegratedPowerBroker,
    configStore?: HubConfigStore,
    playbookStore?: PlaybookStore,
    todoSync?: TodoMarkdownSync,
    todoJudge: TodoJudge = judgeHubTodo
  ) {
    this.stateRoot = stateRoot ? path.resolve(stateRoot) : resolvePlatformStateRoot();
    this.todosFilePath = path.join(this.stateRoot, "hub-todos.json");
    this.broker = broker;
    this.configStore = configStore || new HubConfigStore(path.join(this.stateRoot, "hub-config.json"));
    this.playbookStore = playbookStore || new PlaybookStore(this.stateRoot);
    this.todoSync = todoSync || new TodoMarkdownSync();
    this.todoJudge = todoJudge;
    this.loadTodos();
    this.recoverOrphanedInProgressTodos();
  }

  private recoverOrphanedInProgressTodos(): void {
    let changed = false;
    const now = new Date().toISOString();
    for (let i = 0; i < this.todos.length; i++) {
      const todo = this.todos[i];
      if (todo.status === "in_progress" && !this.activeDispatches.has(todo.id)) {
        this.todos[i] = {
          ...todo,
          status: "ready",
          schedulePolicy: "manual",
          lastDispatchError: "이전 브로커 세션 종료로 실행이 중단되었습니다. 확인 후 다시 실행하세요.",
          lastScheduleReason: "중단 복구됨 (수동 확인 필요)",
          updatedAt: now,
        };
        changed = true;
      }
    }
    if (changed) {
      this.saveTodos();
      try {
        this.syncTodoStateToMarkdown();
      } catch {
        // Non-fatal if markdown path is not yet configured
      }
    }
  }

  public hasScheduledTodos(): boolean {
    const config = this.configStore.getConfig();
    if (config.autoDispatchEnabled === false) return false;
    return this.todos.some(
      (todo) => todo.status === "ready" && Boolean(todo.schedulePolicy && todo.schedulePolicy !== "manual")
    );
  }

  public getConfigStore(): HubConfigStore {
    return this.configStore;
  }

  public getPlaybookStore(): PlaybookStore {
    return this.playbookStore;
  }

  public getTodoSync(): TodoMarkdownSync {
    return this.todoSync;
  }

  public updateConfig(partial: Partial<HubConfig>): HubConfig {
    return this.configStore.updateConfig(partial);
  }

  public savePlaybook(playbook: CategoryPlaybook): CategoryPlaybook {
    this.playbookStore.savePlaybook(playbook);
    return this.playbookStore.getPlaybook(playbook.category) || playbook;
  }

  public async syncTodos(): Promise<{ ok: boolean; todos: HubTodoItem[]; fileUpdated: boolean; activeFilePath: string }> {
    const config = this.configStore.getConfig();
    const activePath = config.customTodoFilePath
      ? path.resolve(config.customTodoFilePath)
      : (this.lastEcosystem?.activeTodoFilePath || path.join(this.stateRoot, "Todo.md"));

    const syncResult = this.todoSync.sync(activePath, this.todos, {
      playbookStore: this.playbookStore,
    });
    this.todos = syncResult.todos;
    this.saveTodos();
    this.scheduleNextPendingJudgment();
    return { ok: true, ...syncResult, todos: this.getTodos() };
  }

  public getTodos(): HubTodoItem[] {
    return [...this.todos];
  }

  public getTodo(id: string): HubTodoItem | undefined {
    return this.todos.find((t) => t.id === id || t.blockId === id);
  }

  private loadTodos(): void {
    try {
      if (fs.existsSync(this.todosFilePath)) {
        const raw = fs.readFileSync(this.todosFilePath, "utf8");
        const list = JSON.parse(raw);
        if (Array.isArray(list)) {
          this.todos = list;
          return;
        }
      }
    } catch {
      // Fall back to empty list on read error
    }
    this.todos = [];
  }

  private saveTodos(): void {
    try {
      const dir = path.dirname(this.todosFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.todosFilePath, JSON.stringify(this.todos, null, 2), "utf8");
    } catch (err) {
      throw new Error(`Failed to save hub todos to ${this.todosFilePath}: ${err}`);
    }
  }

  private syncTodoStateToMarkdown(): void {
    const config = this.configStore.getConfig();
    if (!config.autoSyncMarkdown) return;
    const activePath = config.customTodoFilePath || this.lastEcosystem?.activeTodoFilePath || path.join(this.stateRoot, "Todo.md");
    const syncResult = this.todoSync.sync(activePath, this.todos, {
      playbookStore: this.playbookStore,
      direction: "push",
    });
    this.todos = syncResult.todos;
    this.saveTodos();
  }

  private scheduleNextPendingJudgment(): void {
    if (this.activeJudgmentTodoId || Date.now() < this.nextJudgmentAllowedAt) return;
    const now = Date.now();
    const todo = this.todos
      .filter((item) => item.status === "analysis_pending" && Number.isInteger(item.analysisAttempts) && Number(item.analysisAttempts) >= 0)
      .filter((item) => !item.analysisNextAttemptAt || Date.parse(item.analysisNextAttemptAt) <= now)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (todo) this.scheduleTodoJudgment(todo.id);
  }

  private scheduleTodoJudgment(todoId: string, categoryOverride?: string): void {
    if (this.activeJudgmentTodoId || Date.now() < this.nextJudgmentAllowedAt) return;
    const index = this.todos.findIndex((item) => item.id === todoId);
    if (index < 0) return;
    const todo = this.todos[index];
    if (todo.status !== "analysis_pending" || !Number.isInteger(todo.analysisAttempts) || Number(todo.analysisAttempts) < 0) return;
    const nextAttemptAt = todo.analysisNextAttemptAt ? Date.parse(todo.analysisNextAttemptAt) : 0;
    if (Number.isFinite(nextAttemptAt) && nextAttemptAt > Date.now()) return;

    const answers = [...(todo.clarificationAnswers || [])];
    const fingerprint = judgmentFingerprint(todo.rawText, answers);
    const attempt = Number(todo.analysisAttempts) + 1;
    const dueAt = new Date(Date.now() + judgmentRetryDelay(attempt)).toISOString();
    this.todos[index] = { ...todo, analysisAttempts: attempt, analysisNextAttemptAt: dueAt };
    this.saveTodos();
    this.activeJudgmentTodoId = todoId;

    void (async () => {
      try {
        const judgment = validateJudgment(await this.todoJudge(
          todo.rawText,
          answers.map(({ question, answer }) => ({ question, answer }))
        ));
        const currentIndex = this.todos.findIndex((item) => item.id === todoId);
        if (currentIndex < 0) return;
        const current = this.todos[currentIndex];
        if (current.status !== "analysis_pending" || judgmentFingerprint(current.rawText, current.clarificationAnswers || []) !== fingerprint) return;

        const historyQuestions = new Set(answers.map((entry) => normalizeQuestion(entry.question)));
        const clarificationQuestions = judgment.questions
          .filter((entry) => !historyQuestions.has(normalizeQuestion(entry.question)))
          .map(({ question }) => ({ id: questionId(question), question }));
        if (judgment.status === "needs_clarification" && clarificationQuestions.length === 0) {
          throw new Error("Hub judgment repeated only already-answered questions.");
        }
        const { ambiguityScore: _ambiguityScore, ...updated } = current;
        Object.assign(updated, {
          status: judgment.status,
          domain: judgment.domain,
          category: categoryOverride || current.analysisCategoryOverride || judgment.category,
          clarificationQuestions,
          analysisAttempts: undefined,
          analysisNextAttemptAt: undefined,
          analysisCategoryOverride: undefined,
          updatedAt: new Date().toISOString(),
        });
        delete updated.analysisAttempts;
        delete updated.analysisNextAttemptAt;
        delete updated.analysisCategoryOverride;
        this.todos[currentIndex] = updated;
        this.saveTodos();
        this.syncTodoStateToMarkdown();
      } catch {
        const currentIndex = this.todos.findIndex((item) => item.id === todoId);
        if (currentIndex >= 0) {
          const current = this.todos[currentIndex];
          if (current.status === "analysis_pending" && judgmentFingerprint(current.rawText, current.clarificationAnswers || []) === fingerprint) {
            this.todos[currentIndex] = {
              ...current,
              analysisNextAttemptAt: new Date(Date.now() + judgmentRetryDelay(attempt)).toISOString(),
            };
            this.saveTodos();
          }
        }
        this.nextJudgmentAllowedAt = Date.now() + MIN_JUDGMENT_RETRY_MS;
      } finally {
        if (this.activeJudgmentTodoId === todoId) this.activeJudgmentTodoId = undefined;
      }
    })();
  }

  public async getOverview(forceRefresh?: boolean): Promise<HubOverviewSnapshot> {
    const config = this.configStore.getConfig();
    const ecosystem = await scanEcosystem(config, forceRefresh, undefined, undefined, this.stateRoot);
    this.lastEcosystem = ecosystem;

    const activeTodoPath = config.customTodoFilePath
      ? path.resolve(config.customTodoFilePath)
      : ecosystem.activeTodoFilePath;

    if (config.autoSyncMarkdown && activeTodoPath) {
      const syncResult = this.todoSync.sync(activeTodoPath, this.todos, {
        playbookStore: this.playbookStore,
      });
      this.todos = syncResult.todos;
      this.saveTodos();
    }
    this.scheduleNextPendingJudgment();

    return {
      schemaVersion: 1,
      config,
      ecosystem,
      todos: [...this.todos],
      playbooks: this.playbookStore.getPlaybooks(),
    };
  }

  public async ingestTodo(input: {
    text: string;
    originChannel?: TodoOriginChannel;
    categoryOverride?: string;
    allowManualCredit?: boolean;
    schedulePolicy?: TodoSchedulePolicy;
    preferredProvider?: TodoPreferredProvider;
    minQuotaPct?: number;
    workspacePath?: string;
    autoExecuteApproved?: boolean;
    skipAnalysis?: boolean;
    tokenSnapshot?: any;
  }): Promise<HubTodoItem> {
    const rawText = input.text.trim();
    if (!rawText) {
      throw new Error("Task text cannot be empty.");
    }

    const id = `todo-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const blockId = `tsk-${crypto.randomBytes(4).toString("hex")}`;
    const shared = getSharedHub();
    const domainClassification = shared?.classifyDomainAndPrivacy?.(rawText);
    const privacyTier = domainClassification?.privacyTier || "strictly_local";
    const domain = domainClassification?.domain || "core";
    const schedulePolicy: TodoSchedulePolicy = shared?.normalizeTodoSchedulePolicy
      ? shared.normalizeTodoSchedulePolicy(input.schedulePolicy)
      : (input.schedulePolicy || "manual");
    const preferredProvider: TodoPreferredProvider = shared?.normalizeTodoPreferredProvider
      ? shared.normalizeTodoPreferredProvider(input.preferredProvider)
      : (input.preferredProvider || "auto");
    const isStrictlyLocal = privacyTier === "strictly_local";
    const autoExecuteApproved = isStrictlyLocal ? false : Boolean(input.autoExecuteApproved);
    const allowManualCredit = isStrictlyLocal
      ? false
      : (input.allowManualCredit ?? shared?.hasExplicitManualCreditOptIn?.(rawText) ?? false);
    const minQuotaPct = typeof input.minQuotaPct === "number" && Number.isFinite(input.minQuotaPct)
      ? Math.max(1, Math.min(100, Math.round(input.minQuotaPct)))
      : undefined;
    const workspacePath = typeof input.workspacePath === "string" && input.workspacePath.trim()
      ? path.resolve(input.workspacePath.trim())
      : undefined;
    const baseline = (schedulePolicy === "next_5h_reset" || schedulePolicy === "next_weekly_reset") && shared?.captureScheduleBaseline
      ? shared.captureScheduleBaseline(input.tokenSnapshot, preferredProvider, schedulePolicy)
      : {};
    const skipAnalysis = input.skipAnalysis === true;
    const now = new Date().toISOString();
    const item: HubTodoItem = {
      id,
      blockId,
      title: rawText.split("\n")[0].trim().substring(0, 80),
      rawText,
      status: skipAnalysis ? "ready" : "analysis_pending",
      domain,
      privacyTier,
      category: input.categoryOverride || "general",
      urgencyScore: 0,
      clarificationQuestions: [],
      clarificationAnswers: [],
      ...(skipAnalysis ? {} : {
        analysisAttempts: 0,
        analysisNextAttemptAt: now,
        analysisCategoryOverride: input.categoryOverride,
      }),
      contextNotes: [],
      allowManualCredit,
      ...(schedulePolicy !== "manual" ? {
        schedulePolicy,
        preferredProvider,
        scheduledAt: now,
        autoExecuteApproved,
        ...(minQuotaPct !== undefined ? { minQuotaPct } : {}),
        ...(baseline.scheduledBaselineResetAt ? { scheduledBaselineResetAt: baseline.scheduledBaselineResetAt } : {}),
        ...(baseline.scheduledBaselinePct !== undefined ? { scheduledBaselinePct: baseline.scheduledBaselinePct } : {}),
      } : {
        ...(preferredProvider !== "auto" ? { preferredProvider } : {}),
        ...(autoExecuteApproved ? { autoExecuteApproved } : {}),
        ...(minQuotaPct !== undefined ? { minQuotaPct } : {}),
      }),
      ...(workspacePath ? { workspacePath } : {}),
      originChannel: input.originChannel || "dashboard",
      createdAt: now,
      updatedAt: now,
    };

    this.todos.unshift(item);
    this.saveTodos();

    const config = this.configStore.getConfig();
    if (config.autoSyncMarkdown) {
      const activePath = config.customTodoFilePath || this.lastEcosystem?.activeTodoFilePath || path.join(this.stateRoot, "Todo.md");
      const syncResult = this.todoSync.sync(activePath, this.todos, {
        playbookStore: this.playbookStore,
        direction: "push",
      });
      this.todos = syncResult.todos;
      this.saveTodos();
      const updated = this.todos.find((t) => t.id === id);
      if (updated) {
        if (!skipAnalysis) this.scheduleTodoJudgment(id, input.categoryOverride);
        return updated;
      }
    }

    if (!skipAnalysis) this.scheduleTodoJudgment(id, input.categoryOverride);
    return this.getTodo(id) || item;
  }

  public markTodoReady(id: string): HubTodoItem {
    const index = this.todos.findIndex((t) => t.id === id || t.blockId === id);
    if (index === -1) {
      throw new Error(`Todo not found: ${id}`);
    }
    const todo = this.todos[index];
    if (todo.status !== "analysis_pending" && todo.status !== "needs_clarification") {
      return todo;
    }
    const updated: HubTodoItem = {
      ...todo,
      status: "ready",
      clarificationQuestions: [],
      updatedAt: new Date().toISOString(),
    };
    delete updated.analysisAttempts;
    delete updated.analysisNextAttemptAt;
    delete updated.analysisCategoryOverride;
    this.todos[index] = updated;
    this.saveTodos();
    this.syncTodoStateToMarkdown();
    return this.getTodo(updated.id) || updated;
  }

  public updateTodoSchedule(
    id: string,
    patch: {
      schedulePolicy?: TodoSchedulePolicy;
      preferredProvider?: TodoPreferredProvider;
      minQuotaPct?: number;
      workspacePath?: string;
      autoExecuteApproved?: boolean;
      allowManualCredit?: boolean;
    },
    tokenSnapshot?: any,
  ): HubTodoItem {
    const index = this.todos.findIndex((t) => t.id === id || t.blockId === id);
    if (index === -1) {
      throw new Error(`Todo not found: ${id}`);
    }
    const current = this.todos[index];
    const shared = getSharedHub();
    const isStrictlyLocal = current.privacyTier === "strictly_local";
    const schedulePolicy: TodoSchedulePolicy = patch.schedulePolicy !== undefined
      ? (shared?.normalizeTodoSchedulePolicy ? shared.normalizeTodoSchedulePolicy(patch.schedulePolicy) : patch.schedulePolicy)
      : (current.schedulePolicy || "manual");
    const preferredProvider: TodoPreferredProvider = patch.preferredProvider !== undefined
      ? (shared?.normalizeTodoPreferredProvider ? shared.normalizeTodoPreferredProvider(patch.preferredProvider) : patch.preferredProvider)
      : (current.preferredProvider || "auto");
    const now = new Date().toISOString();
    const rearmed = schedulePolicy !== "manual";
    const baseline = (schedulePolicy === "next_5h_reset" || schedulePolicy === "next_weekly_reset") && shared?.captureScheduleBaseline
      ? shared.captureScheduleBaseline(tokenSnapshot, preferredProvider, schedulePolicy)
      : {};
    const next: HubTodoItem = {
      ...current,
      schedulePolicy,
      preferredProvider,
      autoExecuteApproved: isStrictlyLocal
        ? false
        : (patch.autoExecuteApproved !== undefined ? Boolean(patch.autoExecuteApproved) : Boolean(current.autoExecuteApproved)),
      allowManualCredit: isStrictlyLocal
        ? false
        : (patch.allowManualCredit !== undefined ? Boolean(patch.allowManualCredit) : current.allowManualCredit),
      ...(patch.minQuotaPct !== undefined
        ? { minQuotaPct: Math.max(1, Math.min(100, Math.round(Number(patch.minQuotaPct)))) }
        : {}),
      ...(patch.workspacePath !== undefined
        ? { workspacePath: patch.workspacePath ? path.resolve(patch.workspacePath) : undefined }
        : {}),
      ...(rearmed ? { scheduledAt: now, dispatchAttempts: 0 } : {}),
      scheduledBaselineResetAt: baseline.scheduledBaselineResetAt,
      scheduledBaselinePct: baseline.scheduledBaselinePct,
      lastScheduleReason: rearmed ? "스케줄 예약됨" : "예약 취소됨 (수동)",
      updatedAt: now,
    };
    delete next.dispatchNextAttemptAt;
    delete next.lastDispatchError;
    this.todos[index] = next;
    this.saveTodos();
    this.syncTodoStateToMarkdown();
    return this.getTodo(next.id) || next;
  }

  public async clarifyTodo(
    id: string,
    clarification: {
      answers: ClarificationQuestion[];
      learnedPreference?: string;
      learnedRule?: string;
    }
  ): Promise<HubTodoItem> {
    const index = this.todos.findIndex((t) => t.id === id || t.blockId === id);
    if (index === -1) {
      throw new Error(`Todo not found: ${id}`);
    }
    const todo = this.todos[index];
    if (!Array.isArray(todo.clarificationAnswers)) {
      throw new Error("Legacy todo rows cannot be re-triaged or answered.");
    }
    if (todo.status !== "needs_clarification" && !(todo.status === "analysis_pending" && todo.clarificationQuestions.length > 0)) {
      throw new Error("This todo has no pending clarification questions.");
    }
    if (!Array.isArray(clarification.answers) || !clarification.answers.length) {
      throw new Error("At least one clarification answer is required.");
    }

    const answersById = new Map<string, ClarificationQuestion>();
    for (const question of todo.clarificationQuestions) answersById.set(question.id, question);
    const historyById = new Map<string, HubTodoAnswer>();
    for (const answer of todo.clarificationAnswers || []) historyById.set(answer.id, answer);
    const questions = todo.clarificationQuestions.map((question) => ({ ...question }));
    const questionIndex = new Map<string, number>();
    questions.forEach((question, at) => questionIndex.set(question.id, at));
    const now = new Date().toISOString();
    let hasNewAnswer = false;
    const answerSummaries: string[] = [];
    for (const submitted of clarification.answers) {
      const answer = typeof submitted?.answer === "string" ? submitted.answer.trim() : "";
      if (!answer) continue;
      if (answer.length > 4000) throw new Error("Clarification answer is too long.");
      const question = typeof submitted.id === "string" ? answersById.get(submitted.id) : undefined;
      if (!question) throw new Error("Clarification answer refers to an unknown question.");
      const previous = historyById.get(question.id);
      if (previous?.answer !== answer) hasNewAnswer = true;
      const answeredQuestion: HubTodoAnswer = { id: question.id, question: question.question, answer, answeredAt: now };
      historyById.set(question.id, answeredQuestion);
      answerSummaries.push(`${question.question}: ${answer}`);
      const at = questionIndex.get(question.id);
      if (at !== undefined) questions[at] = { ...questions[at], answer, answeredAt: now };
    }
    if (!answerSummaries.length) throw new Error("At least one clarification answer is required.");

    const answers = [...historyById.values()];
    this.todos[index] = {
      ...todo,
      status: "analysis_pending",
      clarificationQuestions: questions,
      clarificationAnswers: answers,
      analysisAttempts: 0,
      analysisNextAttemptAt: now,
      updatedAt: now,
    };
    this.saveTodos();
    this.syncTodoStateToMarkdown();
    if (hasNewAnswer) {
      this.playbookStore.extractPlaybookInsightsFromClarification(
        todo,
        answerSummaries.join("; "),
        clarification.learnedPreference,
        clarification.learnedRule
      );
    }
    this.scheduleTodoJudgment(todo.id);
    return this.getTodo(todo.id) || this.todos[index];
  }

  public async approveTodo(
    id: string,
    options?: { tokenSnapshot?: any; executeNow?: boolean }
  ): Promise<{ todo: HubTodoItem; approvedBrokerApprovals: number; task?: TaskEnvelope }> {
    const index = this.todos.findIndex((t) => t.id === id || t.blockId === id);
    if (index === -1) {
      throw new Error(`Todo not found: ${id}`);
    }
    const todo = this.todos[index];
    let approvedBrokerApprovals = 0;
    let task: TaskEnvelope | undefined;

    if (todo.linkedBrokerTaskId && this.broker) {
      const listApprovalsFn = (this.broker as any).listApprovals;
      const allApprovals = typeof listApprovalsFn === "function"
        ? await listApprovalsFn.call(this.broker)
        : (this.broker.getApprovals?.() ?? []);
      const pendingApprovals = Array.isArray(allApprovals)
        ? allApprovals.filter((approval: any) => approval?.taskId === todo.linkedBrokerTaskId)
        : [];
      for (const approval of pendingApprovals) {
        if (approval?.id) {
          await this.broker.approve(approval.id);
          approvedBrokerApprovals++;
        }
      }
      task = this.broker.getTask?.(todo.linkedBrokerTaskId);
    }

    const now = new Date().toISOString();
    const updated: HubTodoItem = {
      ...todo,
      autoExecuteApproved: true,
      updatedAt: now,
    };

    let shouldExecuteNow = false;
    if (todo.status === "awaiting_approval") {
      const proposals = task && this.broker
        ? await this.broker.listProposals(task.id).catch(() => [])
        : [];
      const taskAlreadyCompleted = Boolean(
        task && (
          task.status === "completed"
          || (proposals.length > 0 && task.status !== "awaiting_approval" && task.status !== "running" && task.status !== "created")
        )
      );
      if (taskAlreadyCompleted) {
        updated.status = "done";
      } else {
        updated.status = "ready";
        updated.lastScheduleReason = "사용자 승인 완료";
        shouldExecuteNow = Boolean(options?.executeNow);
      }
    }

    this.todos[index] = updated;
    this.saveTodos();
    this.syncTodoStateToMarkdown();

    if (shouldExecuteNow) {
      const dispatched = await this.dispatchTodo(updated.id, {
        tokenSnapshot: options?.tokenSnapshot,
        executeNow: true,
        approveExternalExecution: true,
      });
      return {
        todo: dispatched.todo,
        approvedBrokerApprovals,
        task: dispatched.task ?? task,
      };
    }

    return {
      todo: this.getTodo(updated.id) || updated,
      approvedBrokerApprovals,
      task,
    };
  }

  public async dispatchTodo(
    id: string,
    options?: {
      action?: "approve" | "dispatch";
      preferredProvider?: ProviderId;
      tokenSnapshot?: any;
      executeNow?: boolean;
      asyncExecution?: boolean;
      approveExternalExecution?: boolean;
    }
  ): Promise<{ todo: HubTodoItem; task?: TaskEnvelope; delegationEvent?: TaskEvent }> {
    if (options?.action === "approve") {
      return this.approveTodo(id, {
        tokenSnapshot: options.tokenSnapshot,
        executeNow: options.executeNow,
      });
    }
    const index = this.todos.findIndex((t) => t.id === id || t.blockId === id);
    if (index === -1) {
      throw new Error(`Todo not found: ${id}`);
    }
    let todo = this.todos[index];

    if (todo.status === "analysis_pending") {
      throw new Error("Todo analysis is pending; it cannot be dispatched yet.");
    }

    // Guard 1: Reject if clarification is still required
    if (todo.status === "needs_clarification") {
      throw new Error("Task requires clarification before dispatch. Please answer pending clarification questions first.");
    }

    if (options?.executeNow && this.activeDispatches.has(todo.id)) {
      throw new Error("Todo is already executing.");
    }

    // Determine initial provider candidate
    let provider: ProviderId = options?.preferredProvider
      || (todo.preferredProvider && todo.preferredProvider !== "auto" ? todo.preferredProvider : "openai.codex.app");

    // Guard 2: Privacy Firewall (strictly_local MUST route to local engine)
    if (todo.privacyTier === "strictly_local") {
      provider = "local.openai-compatible";
    }

    // Guard 3: Manual GCP Credit Lock (Never route to agy without explicit user opt-in)
    if (provider.startsWith("google.antigravity") && !todo.allowManualCredit) {
      provider = "openai.codex.app";
    }

    // Guard 4: Quota & Cascading (<15% triggers cascade to alternate or local)
    if (options?.tokenSnapshot && provider !== "local.openai-compatible") {
      const getProviderQuota = (p: ProviderId): number => {
        if (p.startsWith("google.antigravity")) {
          return normPct(options.tokenSnapshot.antigravityPercentage ?? options.tokenSnapshot.antigravityWeeklyPercentage);
        }
        if (p === "openai.codex.app") {
          return normPct(options.tokenSnapshot.codexPercentage ?? options.tokenSnapshot.codexWeeklyPercentage);
        }
        return 1.0;
      };

      const currentQuota = getProviderQuota(provider);
      if (currentQuota < 0.15) {
        if (provider === "openai.codex.app") {
          const agyQuota = getProviderQuota("google.antigravity.ide");
          if (todo.privacyTier !== "strictly_local" && todo.allowManualCredit && agyQuota >= 0.15) {
            provider = "google.antigravity.ide";
          } else {
            provider = "local.openai-compatible";
          }
        } else if (provider.startsWith("google.antigravity")) {
          const codexQuota = getProviderQuota("openai.codex.app");
          if (todo.privacyTier !== "strictly_local" && codexQuota >= 0.15) {
            provider = "openai.codex.app";
          } else {
            provider = "local.openai-compatible";
          }
        }
      }
    }

    const isCloudProvider = provider === "openai.codex.app" || provider.startsWith("google.antigravity");
    if (options?.executeNow && isCloudProvider) {
      if (todo.privacyTier === "strictly_local" || (!todo.autoExecuteApproved && !options.approveExternalExecution)) {
        throw new Error("External cloud execution requires explicit user approval.");
      }
    }

    // Format category playbook context slice
    const playbook = this.playbookStore.getPlaybook(todo.category);
    let playbookSlice = "";
    if (playbook) {
      const parts: string[] = [];
      if (playbook.semantic.length > 0) {
        parts.push("Learned Preferences:\n" + playbook.semantic.map((s) => `- ${s.preference} (${s.rationale})`).join("\n"));
      }
      if (playbook.procedural.length > 0) {
        parts.push("Procedural Rules:\n" + playbook.procedural.map((p) => `- Trigger: ${p.trigger} => Rule: ${p.rule}`).join("\n"));
      }
      if (parts.length > 0) {
        playbookSlice = `\n\n--- [Playbook Context: ${playbook.label}] ---\n` + parts.join("\n\n");
      }
    }

    const isResuming = Boolean(
      todo.resumeProvider === provider
      && (todo.resumeSessionId || todo.resumeWorktreePath || todo.resumePartialOutput)
    );
    let resumeContextSlice = "";
    if (isResuming) {
      const lines = [
        "--- [이전 쿼터 중단 지점 이어하기] ---",
        `이전 실행이 ${todo.interruptedByQuotaWindow === "weekly" ? "주간" : "5시간"} 쿼터 소진으로 중단되었습니다. 이미 완료된 작업은 반복하지 말고 이어서 완료하세요.`,
      ];
      if (todo.resumePartialOutput) {
        lines.push(`이전 부분 출력:\n${todo.resumePartialOutput}`);
      }
      resumeContextSlice = `\n\n${lines.join("\n")}`;
    }

    let task: TaskEnvelope | undefined;
    let delegationEvent: TaskEvent | undefined;

    if (this.broker) {
      const hasValidResumeWorktree = Boolean(
        isResuming
        && todo.resumeWorktreePath
        && fs.existsSync(todo.resumeWorktreePath)
      );
      const validGitWorkspace = todo.workspacePath && fs.existsSync(todo.workspacePath) && fs.existsSync(path.join(todo.workspacePath, ".git"))
        ? todo.workspacePath
        : undefined;
      task = await this.broker.createTask({
        title: todo.title,
        goal: todo.rawText + playbookSlice + resumeContextSlice,
        originProvider: provider,
        recommendedProvider: provider,
        ...(isResuming && todo.resumeSessionId ? { linkedConversationId: todo.resumeSessionId, linkedProvider: provider } : {}),
        ...(hasValidResumeWorktree && todo.resumeWorktreePath && todo.resumeWorktreeBranch
          ? {
            workspacePath: todo.resumeBaseWorkspacePath || validGitWorkspace,
            resumeIsolatedWorkspace: {
              root: todo.resumeWorktreePath,
              branch: todo.resumeWorktreeBranch,
              basePath: todo.resumeBaseWorkspacePath || validGitWorkspace || todo.resumeWorktreePath,
            },
          }
          : (validGitWorkspace ? { workspacePath: validGitWorkspace } : {})),
        privacy: todo.privacyTier === "strictly_local"
          ? "local"
          : (options?.executeNow && isCloudProvider ? "external-approved" : "private"),
        ...(options?.executeNow && isCloudProvider ? { budget: { allowApiSpend: true, maxParticipants: 2 } } : {}),
      });

      todo = {
        ...todo,
        linkedBrokerTaskId: task.id,
        assignedRoute: provider,
        status: "in_progress",
        lastScheduleReason: options?.executeNow
          ? (isResuming ? `${provider} 이어하기 실행 중` : `${provider} 실행 중`)
          : todo.lastScheduleReason,
        updatedAt: new Date().toISOString(),
      };
      delete todo.lastDispatchError;
      this.todos[index] = todo;
      this.saveTodos();

      if (options?.executeNow) {
        const brokerRef = this.broker;
        const createdTask = task;
        this.activeDispatches.set(todo.id, provider);

        const runDelegation = async () => {
          try {
            const event = await brokerRef.delegate({
              taskId: createdTask.id,
              provider,
              prompt: createdTask.goal,
              expectedRevision: createdTask.revision,
            });
            delegationEvent = event;
            const proposals = await brokerRef.listProposals(createdTask.id);
            const latestProposal = proposals[proposals.length - 1]?.content?.trim() || "";
            const idx = this.todos.findIndex((t) => t.id === todo.id);
            if (idx >= 0) {
              const updated: HubTodoItem = {
                ...this.todos[idx],
                status: "done",
                schedulePolicy: "manual",
                lastScheduleReason: `${provider} 실행 완료`,
                ...(latestProposal ? { executionSummary: latestProposal.slice(0, 500) } : {}),
                updatedAt: new Date().toISOString(),
              };
              delete updated.lastDispatchError;
              delete updated.dispatchNextAttemptAt;
              delete updated.resumeProvider;
              delete updated.resumeSessionId;
              delete updated.resumeWorktreePath;
              delete updated.resumeWorktreeBranch;
              delete updated.resumeBaseWorkspacePath;
              delete updated.resumePartialOutput;
              delete updated.interruptedByQuotaWindow;
              delete updated.quotaInterruptionCount;
              this.todos[idx] = updated;
              this.saveTodos();
              this.syncTodoStateToMarkdown();
            }
            return event;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const shared = getSharedHub();
            const latestSnapshot = (await this.tokenStatusReader?.().catch(() => undefined)) ?? options?.tokenSnapshot;
            const quotaCheck = shared?.classifyQuotaInterruption?.(message, provider, latestSnapshot, Date.now());
            const idx = this.todos.findIndex((t) => t.id === todo.id);
            if (idx >= 0) {
              const current = this.todos[idx];
              if (quotaCheck?.isQuotaExhausted && (current.quotaInterruptionCount ?? 0) < 5) {
                const exhaustedWindow: "5h" | "weekly" = quotaCheck.exhaustedWindow === "weekly" ? "weekly" : "5h";
                const windowLabel = exhaustedWindow === "weekly" ? "주간" : "5시간";
                const partialSnippet = (err as any)?.partialText
                  ? String((err as any).partialText).slice(-1000)
                  : current.resumePartialOutput;
                const nextTodo: HubTodoItem = {
                  ...current,
                  status: "ready",
                  schedulePolicy: exhaustedWindow === "weekly" ? "next_weekly_reset" : "next_5h_reset",
                  preferredProvider: provider as TodoPreferredProvider,
                  autoExecuteApproved: true,
                  scheduledBaselineResetAt: quotaCheck.baselineResetAt,
                  scheduledBaselinePct: quotaCheck.baselinePct,
                  interruptedByQuotaWindow: exhaustedWindow,
                  quotaInterruptionCount: (current.quotaInterruptionCount ?? 0) + 1,
                  resumeProvider: provider,
                  resumeSessionId: (err as any)?.sessionId || current.resumeSessionId,
                  resumeWorktreePath: (err as any)?.isolatedWorkspacePath || current.resumeWorktreePath,
                  resumeWorktreeBranch: (err as any)?.isolatedWorkspaceBranch || current.resumeWorktreeBranch,
                  resumeBaseWorkspacePath: (err as any)?.baseWorkspacePath || current.resumeBaseWorkspacePath,
                  resumePartialOutput: partialSnippet,
                  lastScheduleReason: `${windowLabel} 쿼터 소진 중단 — 다음 초기화 후 자동 이어하기 예약`,
                  updatedAt: new Date().toISOString(),
                };
                delete nextTodo.dispatchNextAttemptAt;
                delete nextTodo.lastDispatchError;
                this.todos[idx] = nextTodo;
                this.saveTodos();
                this.syncTodoStateToMarkdown();
              } else {
                const isAuthError = /Authentication required|authentication timed out|로그인이 필요합니다|requires explicit/i.test(message);
                const attempts = (current.dispatchAttempts ?? 0) + 1;
                const backoffMs = Math.min(30 * 60_000, 60_000 * Math.pow(2, attempts - 1));
                const pauseSchedule = isAuthError || attempts >= 3;
                this.todos[idx] = {
                  ...current,
                  status: "ready",
                  dispatchAttempts: attempts,
                  ...(pauseSchedule ? { schedulePolicy: "manual" as const } : { dispatchNextAttemptAt: new Date(Date.now() + backoffMs).toISOString() }),
                  lastDispatchError: message.slice(0, 300),
                  lastScheduleReason: isAuthError
                    ? "인증/권한 확인 필요 (예약 일시중지)"
                    : pauseSchedule
                      ? "실행 실패 3회로 예약 일시중지"
                      : `실행 실패 (${attempts}/3) — 재시도 대기`,
                  updatedAt: new Date().toISOString(),
                };
                this.saveTodos();
                this.syncTodoStateToMarkdown();
              }
            }
            throw err;
          } finally {
            this.activeDispatches.delete(todo.id);
          }
        };

        if (options.asyncExecution) {
          void runDelegation().catch(() => undefined);
          return { todo: this.getTodo(todo.id) || todo, task };
        }
        await runDelegation();
        todo = this.getTodo(todo.id) || todo;
      }
    } else {
      todo = {
        ...todo,
        assignedRoute: provider,
        status: "in_progress",
        updatedAt: new Date().toISOString(),
      };
      this.todos[index] = todo;
      this.saveTodos();
    }

    const config = this.configStore.getConfig();
    if (config.autoSyncMarkdown) {
      const activePath = config.customTodoFilePath || this.lastEcosystem?.activeTodoFilePath || path.join(this.stateRoot, "Todo.md");
      const syncResult = this.todoSync.sync(activePath, this.todos, {
        playbookStore: this.playbookStore,
        direction: "push",
      });
      this.todos = syncResult.todos;
      this.saveTodos();
      const updated = this.todos.find((t) => t.id === todo.id);
      if (updated) {
        return { todo: updated, task, delegationEvent };
      }
    }

    return { todo, task, delegationEvent };
  }

  public async evaluateScheduledTodos(
    tokenSnapshot: any,
    nowMs = Date.now(),
  ): Promise<Array<{ todoId: string; dispatched: boolean; provider?: string; reason: string }>> {
    const config = this.configStore.getConfig();
    if (config.autoDispatchEnabled === false || !this.broker) {
      return [];
    }
    const shared = getSharedHub();
    if (!shared?.evaluateTodoSchedule) {
      return [];
    }

    const capabilities = await this.broker.discover();
    const availableProviders = new Set(
      capabilities.filter((cap) => cap.available).map((cap) => cap.provider)
    );
    const busyProviders = new Set<string>(this.activeDispatches.values());

    const candidates = this.todos
      .filter((t) => t.status === "ready" && t.schedulePolicy && t.schedulePolicy !== "manual")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const results: Array<{ todoId: string; dispatched: boolean; provider?: string; reason: string }> = [];
    let metadataDirty = false;
    const nowIso = new Date(nowMs).toISOString();

    for (const candidate of candidates) {
      const decision = shared.evaluateTodoSchedule(candidate, tokenSnapshot, {
        nowMs,
        availableProviders,
        busyProviders,
        autoDispatchEnabled: true,
      });

      const idx = this.todos.findIndex((t) => t.id === candidate.id);
      if (idx >= 0) {
        const current = this.todos[idx];
        const reasonChanged = current.lastScheduleReason !== decision.reason;
        const pauseChanged = Boolean(decision.pauseSchedule && current.schedulePolicy !== "manual");
        if (reasonChanged || pauseChanged) {
          this.todos[idx] = {
            ...current,
            lastScheduleEvalAt: nowIso,
            lastScheduleReason: decision.reason,
            ...(decision.pauseSchedule ? { schedulePolicy: "manual" as const } : {}),
            updatedAt: nowIso,
          };
          metadataDirty = true;
        }
      }

      if (decision.shouldDispatch && decision.resolvedProvider) {
        busyProviders.add(decision.resolvedProvider);
        if (metadataDirty) {
          this.saveTodos();
          metadataDirty = false;
        }
        try {
          await this.dispatchTodo(candidate.id, {
            preferredProvider: decision.resolvedProvider,
            tokenSnapshot,
            executeNow: true,
            asyncExecution: true,
            approveExternalExecution: candidate.autoExecuteApproved === true,
          });
          results.push({ todoId: candidate.id, dispatched: true, provider: decision.resolvedProvider, reason: decision.reason });
        } catch (err) {
          results.push({ todoId: candidate.id, dispatched: false, provider: decision.resolvedProvider, reason: err instanceof Error ? err.message : String(err) });
        }
      } else {
        results.push({ todoId: candidate.id, dispatched: false, reason: decision.reason });
      }
    }

    if (metadataDirty) {
      this.saveTodos();
    }
    return results;
  }
}
