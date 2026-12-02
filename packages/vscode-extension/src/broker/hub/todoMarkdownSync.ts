import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type {
  HubTodoItem,
  HubTodoStatus,
  ClarificationQuestion,
} from "./index";
import type { PlaybookStore } from "./playbookStore";

export const STATUS_TO_CHECKBOX: Record<HubTodoStatus, string> = {
  analysis_pending: "?",
  needs_clarification: "?",
  ready: " ",
  in_progress: "/",
  awaiting_approval: "!",
  done: "x",
};

export const CHECKBOX_TO_STATUS: Record<string, HubTodoStatus> = {
  "?": "needs_clarification",
  " ": "ready",
  "/": "in_progress",
  "!": "awaiting_approval",
  "x": "done",
  "X": "done",
};

export const CHECKLIST_LINE_REGEX = /^(\s*[-*]\s*\[)([ ?/!xX])(\]\s+)(.*?)(?:\s+\^(tsk-[a-zA-Z0-9_-]+))?\s*$/;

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

export function generateDeterministicBlockId(title: string, lineIndex = 0): string {
  const hash = crypto.createHash("sha256").update(`${title.trim()}#${lineIndex}`).digest("hex");
  return `tsk-${hash.substring(0, 8)}`;
}

export interface SyncOptions {
  playbookStore?: PlaybookStore;
  direction?: "push" | "pull" | "bidirectional";
}

export interface SyncResult {
  todos: HubTodoItem[];
  fileUpdated: boolean;
  activeFilePath: string;
}

export class TodoMarkdownSync {
  public sync(
    filePath: string,
    existingTodos: HubTodoItem[],
    options?: SyncOptions
  ): SyncResult {
    const resolvedPath = path.resolve(filePath);
    const shared = getSharedHub();

    // 1. If file does not exist, initialize it
    if (!fs.existsSync(resolvedPath)) {
      const dir = path.dirname(resolvedPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const initialLines: string[] = ["# Todos", ""];
      for (const todo of existingTodos) {
        const mark = STATUS_TO_CHECKBOX[todo.status] || " ";
        initialLines.push(`- [${mark}] ${todo.title} ^${todo.blockId}`);
      }
      fs.writeFileSync(resolvedPath, initialLines.join("\n") + "\n", "utf8");
      return {
        todos: [...existingTodos],
        fileUpdated: true,
        activeFilePath: resolvedPath,
      };
    }

    // 2. Read existing markdown content
    let raw = "";
    try {
      raw = fs.readFileSync(resolvedPath, "utf8");
    } catch (err) {
      return {
        todos: [...existingTodos],
        fileUpdated: false,
        activeFilePath: resolvedPath,
      };
    }

    const rawLines = raw.split(/\r?\n/);
    const syncedTodos: HubTodoItem[] = [];
    const seenBlockIds = new Set<string>();
    const seenTodoIds = new Set<string>();
    const updatedLines: string[] = [];
    let fileChanged = false;

    const existingMap = new Map<string, HubTodoItem>();
    for (const t of existingTodos) {
      existingMap.set(t.blockId, t);
      existingMap.set(t.id, t);
    }

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const match = CHECKLIST_LINE_REGEX.exec(line);

      if (match) {
        const prefix = match[1];
        let markChar = match[2];
        const separator = match[3];
        const rawContent = match[4].trim();
        let blockId = match[5];

        if (!blockId) {
          blockId = generateDeterministicBlockId(rawContent, i);
          fileChanged = true;
        }

        const statusFromMd = CHECKBOX_TO_STATUS[markChar] || "ready";
        const existing = existingMap.get(blockId);
        let item: HubTodoItem;

        if (existing) {
          item = { ...existing };
          const expectedMark = STATUS_TO_CHECKBOX[item.status] || " ";

          if (item.status === "analysis_pending") {
            // Analysis is the broker's authority while a judgment is pending.
            markChar = "?";
          } else if (options?.direction === "push") {
            // Memory is authoritative: align Markdown checkbox to memory item status
            if (markChar !== expectedMark) {
              markChar = expectedMark;
              fileChanged = true;
            }
          } else {
            // Bidirectional/Pull: user change in Markdown takes precedence
            if (item.status !== statusFromMd) {
              item.status = statusFromMd;
              item.updatedAt = new Date().toISOString();
            } else if (markChar !== expectedMark) {
              markChar = expectedMark;
              fileChanged = true;
            }
          }

          if (item.title !== rawContent) {
            const protectedStatus = item.status === "done" || item.status === "in_progress" || item.status === "awaiting_approval";
            const featureOwned = Array.isArray(item.clarificationAnswers);
            item.title = rawContent;
            item.rawText = rawContent;
            item.updatedAt = new Date().toISOString();
            if (!protectedStatus && featureOwned) {
              item.status = "analysis_pending";
              item.domain = "core";
              const detectedPrivacy = shared?.classifyDomainAndPrivacy?.(rawContent)?.privacyTier;
              const privacyRank: Record<string, number> = { workspace_scoped: 1, private_cloud: 2, redacted_cloud: 3, strictly_local: 4 };
              if (detectedPrivacy && (privacyRank[detectedPrivacy] || 0) > (privacyRank[item.privacyTier] || 0)) {
                item.privacyTier = detectedPrivacy;
              }
              item.category = "general";
              if (shared?.hasExplicitManualCreditOptIn) item.allowManualCredit = shared.hasExplicitManualCreditOptIn(rawContent);
              item.ambiguityScore = undefined;
              item.clarificationQuestions = [];
              item.clarificationAnswers = [];
              item.analysisAttempts = 0;
              item.analysisNextAttemptAt = item.updatedAt;
              item.analysisCategoryOverride = undefined;
              markChar = "?";
            }
          }
        } else {
          // New todo created directly in Markdown file
          const id = `todo-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
          const now = new Date().toISOString();
          const protectedStatus = statusFromMd === "done" || statusFromMd === "in_progress" || statusFromMd === "awaiting_approval";
          item = {
            id,
            blockId,
            title: rawContent,
            rawText: rawContent,
            status: protectedStatus ? statusFromMd : "analysis_pending",
            domain: "core",
            privacyTier: shared?.classifyDomainAndPrivacy?.(rawContent)?.privacyTier || "strictly_local",
            category: "general",
            urgencyScore: 0,
            clarificationQuestions: [],
            clarificationAnswers: [],
            contextNotes: [],
            allowManualCredit: shared?.hasExplicitManualCreditOptIn?.(rawContent) ?? false,
            analysisAttempts: protectedStatus ? undefined : 0,
            analysisNextAttemptAt: protectedStatus ? undefined : now,
            originChannel: "markdown",
            createdAt: now,
            updatedAt: now,
          };
          if (!protectedStatus) markChar = "?";
        }

        seenBlockIds.add(blockId);
        seenTodoIds.add(item.id);
        syncedTodos.push(item);

        const newLine = `${prefix}${markChar}${separator}${rawContent} ^${blockId}`;
        if (newLine !== line) {
          fileChanged = true;
        }
        updatedLines.push(newLine);
      } else {
        // Non-checklist line preserved exactly as is
        updatedLines.push(line);
      }
    }

    // 3. Append missing todos from memory that weren't present in the markdown
    for (const todo of existingTodos) {
      if (!seenBlockIds.has(todo.blockId) && !seenTodoIds.has(todo.id)) {
        const mark = STATUS_TO_CHECKBOX[todo.status] || " ";
        updatedLines.push(`- [${mark}] ${todo.title} ^${todo.blockId}`);
        syncedTodos.push(todo);
        seenBlockIds.add(todo.blockId);
        seenTodoIds.add(todo.id);
        fileChanged = true;
      }
    }

    if (fileChanged) {
      fs.writeFileSync(resolvedPath, updatedLines.join("\n"), "utf8");
    }

    return {
      todos: syncedTodos,
      fileUpdated: fileChanged,
      activeFilePath: resolvedPath,
    };
  }
}
