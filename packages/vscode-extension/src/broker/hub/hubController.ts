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
  }): Promise<HubTodoItem> {
    const rawText = input.text.trim();
    if (!rawText) {
      throw new Error("Task text cannot be empty.");
    }

    const id = `todo-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const blockId = `tsk-${crypto.randomBytes(4).toString("hex")}`;
    const shared = getSharedHub();
    const privacyTier = shared?.classifyDomainAndPrivacy?.(rawText)?.privacyTier || "strictly_local";
    const now = new Date().toISOString();
    const item: HubTodoItem = {
      id,
      blockId,
      title: rawText.split("\n")[0].trim().substring(0, 80),
      rawText,
      status: "analysis_pending",
      domain: "core",
      privacyTier,
      category: input.categoryOverride || "general",
      urgencyScore: 0,
      clarificationQuestions: [],
      clarificationAnswers: [],
      contextNotes: [],
      allowManualCredit: input.allowManualCredit ?? shared?.hasExplicitManualCreditOptIn?.(rawText) ?? false,
      analysisAttempts: 0,
      analysisNextAttemptAt: now,
      analysisCategoryOverride: input.categoryOverride,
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
        this.scheduleTodoJudgment(id, input.categoryOverride);
        return updated;
      }
    }

    this.scheduleTodoJudgment(id, input.categoryOverride);
    return this.getTodo(id) || item;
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

  public async dispatchTodo(
    id: string,
    options?: {
      preferredProvider?: ProviderId;
      tokenSnapshot?: any;
      executeNow?: boolean;
    }
  ): Promise<{ todo: HubTodoItem; task?: TaskEnvelope; delegationEvent?: TaskEvent }> {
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

    // Determine initial provider candidate
    let provider: ProviderId = options?.preferredProvider || "openai.codex.app";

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

    let task: TaskEnvelope | undefined;
    let delegationEvent: TaskEvent | undefined;

    if (this.broker) {
      task = await this.broker.createTask({
        title: todo.title,
        goal: todo.rawText + playbookSlice,
        originProvider: provider,
        recommendedProvider: provider,
        privacy: todo.privacyTier === "strictly_local" ? "local" : "private",
      });

      todo = {
        ...todo,
        linkedBrokerTaskId: task.id,
        assignedRoute: provider,
        status: "in_progress",
        updatedAt: new Date().toISOString(),
      };

      if (options?.executeNow) {
        delegationEvent = await this.broker.delegate({
          taskId: task.id,
          provider,
          prompt: task.goal,
          expectedRevision: task.revision,
        });
      }
    } else {
      todo = {
        ...todo,
        assignedRoute: provider,
        status: "in_progress",
        updatedAt: new Date().toISOString(),
      };
    }

    this.todos[index] = todo;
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
      const updated = this.todos.find((t) => t.id === todo.id);
      if (updated) {
        return { todo: updated, task, delegationEvent };
      }
    }

    return { todo, task, delegationEvent };
  }
}
