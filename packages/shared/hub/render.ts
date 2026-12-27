/**
 * Pure, clean, XSS-safe HTML renderers for Hub Ecosystem Matrix,
 * Hub Todo Items (with Clarification & Dispatch actions), and Category Playbooks.
 *
 * Free of DOM and Node dependencies. Safe for webviews, dashboards, and static export.
 */

import {
  EcosystemSnapshot,
  EcosystemConnectorStatus,
  HubTodoItem,
  CategoryPlaybook,
  LifeDomain,
  PrivacyTier,
  HubTodoStatus,
  ConnectorState,
} from "./types";

/**
 * Escapes characters that could lead to HTML injection or XSS vulnerabilities.
 */
export function escapeHtml(str: unknown): string {
  if (str === null || str === undefined) {
    return "";
  }
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Returns human-readable Korean label and badge styling for Life Domains.
 */
export function getDomainBadgeInfo(domain: LifeDomain): { label: string; colorStyle: string } {
  switch (domain) {
    case "private":
      return {
        label: "Private (건강·세무)",
        colorStyle: "background:color-mix(in srgb, var(--accent-rose) 12%, var(--bg-card)); color:var(--accent-rose); border:1px solid color-mix(in srgb, var(--accent-rose) 38%, var(--border-color));",
      };
    case "relations":
      return {
        label: "Relations (가족·관계)",
        colorStyle: "background:color-mix(in srgb, var(--accent-purple) 14%, var(--bg-card)); color:var(--text-main); border:1px solid color-mix(in srgb, var(--accent-purple) 38%, var(--border-color));",
      };
    case "incubate":
      return {
        label: "Incubate (수익·사이드)",
        colorStyle: "background:color-mix(in srgb, var(--accent-amber) 14%, var(--bg-card)); color:var(--accent-amber-light, var(--accent-amber)); border:1px solid color-mix(in srgb, var(--accent-amber) 38%, var(--border-color));",
      };
    case "collab":
      return {
        label: "Collab (협업·외부)",
        colorStyle: "background:color-mix(in srgb, var(--accent-emerald) 12%, var(--bg-card)); color:var(--accent-emerald); border:1px solid color-mix(in srgb, var(--accent-emerald) 38%, var(--border-color));",
      };
    case "core":
    default:
      return {
        label: "Core (일상·기본)",
        colorStyle: "background:var(--glass-surface-subtle); color:var(--text-muted); border:1px solid var(--border-subtle);",
      };
  }
}

/**
 * Returns human-readable Korean label and badge styling for Privacy Tiers.
 */
export function getPrivacyTierBadgeInfo(tier: PrivacyTier): { label: string; icon: string; colorStyle: string } {
  switch (tier) {
    case "strictly_local":
      return {
        label: "로컬전용 격리 (Strictly Local)",
        icon: "🔒",
        colorStyle: "background:color-mix(in srgb, var(--accent-emerald) 12%, var(--bg-card)); color:var(--accent-emerald); border:1px solid color-mix(in srgb, var(--accent-emerald) 38%, var(--border-color));",
      };
    case "redacted_cloud":
      return {
        label: "가명화 전송 (Redacted Cloud)",
        icon: "🛡️",
        colorStyle: "background:color-mix(in srgb, var(--accent-amber) 14%, var(--bg-card)); color:var(--accent-amber-light, var(--accent-amber)); border:1px solid color-mix(in srgb, var(--accent-amber) 38%, var(--border-color));",
      };
    case "private_cloud":
      return {
        label: "비공개 클라우드 (Private Cloud)",
        icon: "☁️",
        colorStyle: "background:var(--glass-surface-subtle); color:var(--text-muted); border:1px solid var(--border-subtle);",
      };
    case "workspace_scoped":
    default:
      return {
        label: "워크스페이스 공유 (Workspace Scoped)",
        icon: "👥",
        colorStyle: "background:color-mix(in srgb, var(--accent-purple) 12%, var(--bg-card)); color:var(--text-main); border:1px solid color-mix(in srgb, var(--accent-purple) 38%, var(--border-color));",
      };
  }
}

/**
 * Returns state indicator label and color for Ecosystem Connectors.
 */
export function getConnectorStateInfo(state: ConnectorState): { label: string; colorStyle: string; icon: string } {
  switch (state) {
    case "ready":
      return {
        label: "연결 준비 완료",
        colorStyle: "background:#14532d; color:#86efac; border:1px solid #22c55e;",
        icon: "🟢",
      };
    case "installed_offline":
      return {
        label: "설치됨 (대기/오프라인)",
        colorStyle: "background:#713f12; color:#fde047; border:1px solid #eab308;",
        icon: "🟡",
      };
    case "installed_unconfigured":
      return {
        label: "설치됨 (설정 필요)",
        colorStyle: "background:#78350f; color:#fed7aa; border:1px solid #f97316;",
        icon: "🟠",
      };
    case "not_installed":
    default:
      return {
        label: "미설치 (선택 사양)",
        colorStyle: "background:#27272a; color:#a1a1aa; border:1px solid #3f3f46;",
        icon: "⚪",
      };
  }
}

/**
 * Renders the Ecosystem Connectors & Obsidian Vault Discovery matrix as compact cards.
 */
export function renderEcosystemMatrixHtml(ecosystem: EcosystemSnapshot): string {
  const scannedTime = ecosystem.scannedAt ? new Date(ecosystem.scannedAt).toLocaleString() : "미스캔";

  let html = `
<div class="hub-ecosystem-matrix" style="display:flex; flex-direction:column; gap:16px; font-family:sans-serif; color:#e2e8f0;">
  <div class="hub-ecosystem-header" style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #334155; padding-bottom:8px;">
    <div>
      <span style="font-weight:700; font-size:15px; color:#f8fafc;">📡 통합 관제 생태계 커넥터 현황</span>
      <span style="font-size:12px; color:#94a3b8; margin-left:8px;">(${escapeHtml(ecosystem.platform)} / 스캔: ${escapeHtml(scannedTime)})</span>
    </div>
    <div style="font-size:12px; color:#94a3b8;">
      활성 Todo: <code style="background:#1e293b; padding:2px 6px; border-radius:4px; color:#38bdf8;">${escapeHtml(ecosystem.activeTodoFilePath || "기본 저장소")}</code>
    </div>
  </div>`;

  // Vaults Discovery Section
  if (ecosystem.vaults && ecosystem.vaults.length > 0) {
    html += `
  <div class="hub-vaults-section" style="background:#0f172a; border:1px solid #1e293b; border-radius:6px; padding:10px 14px;">
    <div style="font-size:13px; font-weight:600; color:#38bdf8; margin-bottom:6px;">🗂️ 감지된 옵시디언 볼트 (${ecosystem.vaults.length}개)</div>
    <div style="display:flex; flex-direction:column; gap:6px;">`;

    for (const vault of ecosystem.vaults) {
      const pluginSummary = vault.installedPlugins.length > 0
        ? `플러그인: ${vault.installedPlugins.join(", ")}`
        : "설치된 플러그인 없음";

      html += `
      <div style="display:flex; justify-content:space-between; align-items:center; background:#1e293b; padding:6px 10px; border-radius:4px; font-size:12px;">
        <div>
          <span style="font-weight:600; color:#f1f5f9;">${escapeHtml(vault.name)}</span>
          <span style="color:#64748b; margin-left:6px;">(${escapeHtml(vault.source)})</span>
          <span style="color:#94a3b8; margin-left:8px;">${escapeHtml(pluginSummary)}</span>
        </div>
        <div style="color:#64748b; font-family:monospace; font-size:11px;">${escapeHtml(vault.path)}</div>
      </div>`;
    }

    html += `
    </div>
  </div>`;
  }

  // Connectors Grid
  if (!ecosystem.connectors || ecosystem.connectors.length === 0) {
    html += `
  <div style="padding:16px; text-align:center; color:#64748b; font-size:13px;">
    감지된 커넥터 정보가 없습니다.
  </div>`;
  } else {
    html += `
  <div class="hub-connectors-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(310px, 1fr)); gap:12px;">`;

    for (const c of ecosystem.connectors) {
      const stateInfo = getConnectorStateInfo(c.state);
      const protocolBadge = c.protocol.toUpperCase();

      html += `
    <div class="hub-connector-card" style="background:#0f172a; border:1px solid #1e293b; border-radius:6px; padding:12px; display:flex; flex-direction:column; justify-content:space-between; gap:8px;">
      <div>
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:6px;">
          <div>
            <span style="font-weight:600; font-size:13px; color:#f8fafc;">${escapeHtml(c.label)}</span>
            <span style="font-size:11px; margin-left:6px; padding:2px 5px; border-radius:3px; background:#1e293b; color:#94a3b8; border:1px solid #334155;">${escapeHtml(protocolBadge)}</span>
          </div>
          <span style="font-size:11px; padding:2px 8px; border-radius:12px; ${stateInfo.colorStyle}">
            ${stateInfo.icon} ${escapeHtml(stateInfo.label)}
          </span>
        </div>
        <div style="font-size:12px; color:#94a3b8; line-height:1.4;">
          ${escapeHtml(c.details || "표준 프로토콜 인터페이스")}
        </div>
      </div>
      <div>`;

      if (c.endpoint) {
        html += `
        <div style="font-size:11px; color:#64748b; font-family:monospace; margin-top:4px;">
          엔드포인트: ${escapeHtml(c.endpoint)}
        </div>`;
      }

      if (c.installHint && c.state !== "ready") {
        html += `
        <div style="font-size:11px; color:#eab308; background:#422006; border:1px solid #713f12; padding:4px 8px; border-radius:4px; margin-top:6px;">
          💡 설치 안내: ${escapeHtml(c.installHint)}
        </div>`;
      }

      html += `
      </div>
    </div>`;
    }

    html += `
  </div>`;
  }

  html += `
</div>`;
  return html;
}

/**
 * Returns human-readable label and status prefix for Hub Todo Items.
 */
export function getTodoStatusInfo(status: HubTodoStatus): { marker: string; label: string; badgeStyle: string } {
  switch (status) {
    case "analysis_pending":
      return {
        marker: "",
        label: "판별 대기",
        badgeStyle: "background:color-mix(in srgb, var(--accent-purple) 14%, var(--bg-card)); color:var(--text-main); border:1px solid color-mix(in srgb, var(--accent-purple) 45%, var(--border-color));",
      };
    case "needs_clarification":
      return {
        marker: "",
        label: "추가 질문",
        badgeStyle: "background:color-mix(in srgb, var(--accent-amber) 16%, var(--bg-card)); color:var(--accent-amber-light, var(--accent-amber)); border:1px solid color-mix(in srgb, var(--accent-amber) 50%, var(--border-color));",
      };
    case "ready":
      return {
        marker: "",
        label: "배당 준비",
        badgeStyle: "background:color-mix(in srgb, var(--accent-emerald) 14%, var(--bg-card)); color:var(--accent-emerald); border:1px solid color-mix(in srgb, var(--accent-emerald) 45%, var(--border-color));",
      };
    case "in_progress":
      return {
        marker: "",
        label: "실행 중",
        badgeStyle: "background:color-mix(in srgb, var(--accent-purple) 15%, var(--bg-card)); color:var(--text-main); border:1px solid color-mix(in srgb, var(--accent-purple) 45%, var(--border-color));",
      };
    case "awaiting_approval":
      return {
        marker: "",
        label: "승인 대기",
        badgeStyle: "background:color-mix(in srgb, var(--accent-rose) 14%, var(--bg-card)); color:var(--accent-rose); border:1px solid color-mix(in srgb, var(--accent-rose) 45%, var(--border-color));",
      };
    case "done":
    default:
      return {
        marker: "",
        label: "완료",
        badgeStyle: "background:var(--glass-surface-subtle); color:var(--text-muted); border:1px solid var(--border-subtle);",
      };
  }
}

export function getScheduleBadgeInfo(todo: HubTodoItem): { policyLabel: string; providerLabel: string } | null {
  const policy = todo.schedulePolicy;
  if (!policy || policy === "manual") return null;
  const policyLabel = policy === "next_5h_reset"
    ? "⏱ 5h 리셋 후"
    : policy === "next_weekly_reset"
      ? "⏱ 주간 리셋 후"
      : policy === "when_quota_available"
        ? "⏱ 쿼터 여유 시"
        : "⚡ 즉시 자동";
  const providerLabel = todo.preferredProvider === "openai.codex.app"
    ? "Codex"
    : todo.preferredProvider === "google.antigravity.ide"
      ? "Antigravity"
      : todo.preferredProvider === "local.openai-compatible"
        ? "로컬 LLM"
        : "자동";
  return { policyLabel, providerLabel };
}

/**
 * Renders the Hub Todo List HTML with compact status, unanswered questions,
 * and explicit dispatch actions.
 */
export function renderHubTodoListHtml(todos: HubTodoItem[]): string {
  if (!todos || todos.length === 0) {
    return `
<div class="hub-todo-empty" style="padding:24px; text-align:center; color:var(--text-muted); font-size:13px; font-family:sans-serif; background:var(--bg-card); border:1px solid var(--border-subtle); border-radius:6px;">
  현재 등록된 Hub Todo 항목이 없습니다.
</div>`;
  }

  let html = `
<div class="hub-todo-container" style="display:flex; flex-direction:column; gap:12px; font-family:sans-serif; color:var(--text-main);">`;

  for (const todo of todos) {
    const statusInfo = getTodoStatusInfo(todo.status);
    const scheduleBadge = getScheduleBadgeInfo(todo);
    const featureOwned = Array.isArray(todo.clarificationAnswers);
    const questions = Array.isArray(todo.clarificationQuestions) ? todo.clarificationQuestions : [];
    const answeredIds = new Set((todo.clarificationAnswers || []).filter((answer) => answer.answer?.trim()).map((answer) => answer.id));
    const unansweredQuestions = questions.filter((question) => !question.answer?.trim() && !answeredIds.has(question.id));

    html += `
  <div class="hub-todo-card" data-todo-id="${escapeHtml(todo.id)}" style="background:var(--bg-card); border:1px solid var(--border-subtle); border-radius:6px; padding:14px; display:flex; flex-direction:column; gap:10px;">
    <!-- Card Header -->
    <div class="hub-todo-heading">
      <div class="hub-todo-title">${escapeHtml(todo.title)}</div>
      <span class="hub-todo-status" style="${statusInfo.badgeStyle}">${escapeHtml(statusInfo.label)}</span>
      ${!featureOwned && (todo.status === "needs_clarification" || todo.status === "analysis_pending") ? `<span class="hub-todo-legacy-label">기존 항목</span>` : ""}
    </div>`;

    if (scheduleBadge || todo.lastScheduleReason || todo.interruptedByQuotaWindow) {
      const resumeBadge = todo.interruptedByQuotaWindow
        ? `<span class="hub-resume-badge">⏸ ${todo.interruptedByQuotaWindow === "weekly" ? "주간" : "5시간"} 쿼터 소진 중단 · 이어하기 예약${todo.resumeWorktreeBranch ? ` (${escapeHtml(todo.resumeWorktreeBranch)})` : ""}</span>`
        : "";
      html += `
    <div class="hub-todo-meta-row">
      ${scheduleBadge ? `<span class="hub-schedule-badge">${escapeHtml(scheduleBadge.policyLabel)} · ${escapeHtml(scheduleBadge.providerLabel)}</span>` : ""}
      ${resumeBadge}
      ${todo.lastScheduleReason ? `<span class="hub-schedule-reason">${escapeHtml(todo.lastScheduleReason)}</span>` : ""}
    </div>`;
    }

    if (todo.lastDispatchError) {
      html += `
    <div class="hub-todo-error">⚠️ ${escapeHtml(todo.lastDispatchError)}</div>`;
    }

    if (todo.status === "done" && todo.executionSummary) {
      const summary = todo.executionSummary.length > 180
        ? `${todo.executionSummary.slice(0, 177)}...`
        : todo.executionSummary;
      html += `
    <div class="hub-todo-summary">${escapeHtml(summary)}</div>`;
    }

    html += `

    `;

    // Action Section depending on status
    if (todo.status === "analysis_pending" && featureOwned && questions.length === 0) {
      html += `
    <div class="hub-todo-action hub-todo-action-pending">
      <span>로컬 LLM 판별 대기 중</span>
      <button class="hub-btn-mark-ready" type="button" data-hub-ready-id="${escapeHtml(todo.id)}">바로 준비</button>
    </div>`;
    } else if ((todo.status === "needs_clarification" || todo.status === "analysis_pending") && questions.length > 0) {
      html += `
    <div class="hub-clarification-summary">
      ${unansweredQuestions.length ? `추가 질문 ${unansweredQuestions.length}개` : "추가 답변 대기 없음"}
      ${featureOwned && unansweredQuestions.length ? `<div class="hub-clarification-actions">
        <button class="hub-btn-clarify" data-hub-clarify-id="${escapeHtml(todo.id)}">
          추가 질문에 답하기
        </button>
      </div>` : ""}
    </div>`;
    } else if (todo.status === "ready" && featureOwned) {
      html += `
    <!-- Dispatch Action Section -->
    <div class="hub-todo-action hub-todo-action-ready">
      <span>판별이 끝났습니다</span>
      <div class="hub-todo-action-buttons">
        ${scheduleBadge ? `<button class="hub-btn-cancel-schedule" type="button" data-hub-cancel-schedule-id="${escapeHtml(todo.id)}">예약 취소</button>` : ""}
        <button class="hub-btn-dispatch" data-hub-dispatch-id="${escapeHtml(todo.id)}">
          배당 실행
        </button>
      </div>
    </div>`;
    } else if (todo.status === "in_progress") {
      html += `
    <!-- In Progress Section -->
    <div class="hub-todo-action hub-todo-action-progress">작업이 실행 중입니다${todo.assignedRoute ? ` (${escapeHtml(todo.assignedRoute)})` : ""}</div>`;
    } else if (todo.status === "awaiting_approval") {
      html += `
    <!-- Approval Section -->
    <div class="hub-todo-action hub-todo-action-approval">
      <button class="hub-btn-approve" data-hub-approve-id="${escapeHtml(todo.id)}">
        승인 완료
      </button>
    </div>`;
    }

    html += `
  </div>`;
  }

  html += `
</div>`;
  return html;
}

/**
 * Renders Category Playbooks with Episodic, Semantic, and Procedural memory lists.
 */
export function renderPlaybooksHtml(playbooks: CategoryPlaybook[]): string {
  if (!playbooks || playbooks.length === 0) {
    return `
<div class="hub-playbooks-empty" style="padding:20px; text-align:center; color:#64748b; font-size:13px; font-family:sans-serif; background:#0f172a; border:1px solid #1e293b; border-radius:6px;">
  등록된 카테고리 플레이북이 없습니다. 작업이 완료될 때마다 선호와 규칙이 축적됩니다.
</div>`;
  }

  let html = `
<div class="hub-playbooks-container" style="display:flex; flex-direction:column; gap:14px; font-family:sans-serif; color:#e2e8f0;">`;

  for (const pb of playbooks) {
    const updated = pb.updatedAt ? new Date(pb.updatedAt).toLocaleDateString() : "-";

    html += `
  <div class="hub-playbook-card" style="background:#0f172a; border:1px solid #1e293b; border-radius:6px; padding:14px;">
    <!-- Header -->
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; border-bottom:1px solid #1e293b; padding-bottom:8px;">
      <div>
        <span style="font-weight:700; font-size:14px; color:#f8fafc;">📘 ${escapeHtml(pb.label)}</span>
        <span style="font-size:12px; color:#64748b; margin-left:6px;">(${escapeHtml(pb.category)})</span>
      </div>
      <div style="display:flex; align-items:center; gap:8px;">
        <span style="font-size:11px; color:#64748b;">업데이트: ${escapeHtml(updated)}</span>
        <button class="hub-btn-add-rule" data-hub-playbook-category="${escapeHtml(pb.category)}" style="background:#1e293b; border:1px solid #334155; color:#cbd5e1; font-size:11px; padding:3px 8px; border-radius:4px; cursor:pointer;">
          + 규칙 추가
        </button>
      </div>
    </div>

    <!-- Memory Sections Grid -->
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:10px;">
      <!-- Procedural Rules -->
      <div style="background:#1e293b; border-radius:4px; padding:10px;">
        <div style="font-size:12px; font-weight:600; color:#38bdf8; margin-bottom:6px;">⚡ 절차 규칙 (Procedural)</div>`;

    if (!pb.procedural || pb.procedural.length === 0) {
      html += `<div style="font-size:11px; color:#64748b;">등록된 규칙 없음</div>`;
    } else {
      html += `<ul style="margin:0; padding-left:16px; font-size:11px; color:#cbd5e1; display:flex; flex-direction:column; gap:4px;">`;
      for (const item of pb.procedural) {
        html += `<li><strong>[${escapeHtml(item.trigger)}]</strong> ${escapeHtml(item.rule)}</li>`;
      }
      html += `</ul>`;
    }

    html += `
      </div>

      <!-- Semantic Preferences -->
      <div style="background:#1e293b; border-radius:4px; padding:10px;">
        <div style="font-size:12px; font-weight:600; color:#a78bfa; margin-bottom:6px;">🧠 선호 맥락 (Semantic)</div>`;

    if (!pb.semantic || pb.semantic.length === 0) {
      html += `<div style="font-size:11px; color:#64748b;">등록된 선호 없음</div>`;
    } else {
      html += `<ul style="margin:0; padding-left:16px; font-size:11px; color:#cbd5e1; display:flex; flex-direction:column; gap:4px;">`;
      for (const item of pb.semantic) {
        html += `<li><strong>${escapeHtml(item.preference)}</strong>: ${escapeHtml(item.rationale)}</li>`;
      }
      html += `</ul>`;
    }

    html += `
      </div>

      <!-- Episodic History -->
      <div style="background:#1e293b; border-radius:4px; padding:10px;">
        <div style="font-size:12px; font-weight:600; color:#34d399; margin-bottom:6px;">📜 최근 일화 (Episodic)</div>`;

    if (!pb.episodic || pb.episodic.length === 0) {
      html += `<div style="font-size:11px; color:#64748b;">기록된 일화 없음</div>`;
    } else {
      html += `<ul style="margin:0; padding-left:16px; font-size:11px; color:#cbd5e1; display:flex; flex-direction:column; gap:4px;">`;
      for (const item of pb.episodic) {
        html += `<li>${escapeHtml(item.summary)} <span style="font-size:10px; color:#64748b;">(${escapeHtml(item.recordedAt.slice(0, 10))})</span></li>`;
      }
      html += `</ul>`;
    }

    html += `
      </div>
    </div>
  </div>`;
  }

  html += `
</div>`;
  return html;
}
