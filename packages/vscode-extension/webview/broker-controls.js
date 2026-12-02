(function (global) {
  "use strict";

  const drafts = {
    quickAdd: "",
    createOpen: false,
    title: "",
    goal: "",
    originProvider: "local.openai-compatible",
    delegates: Object.create(null),
  };
  let historyOpen = false;
  const terminalTaskStatuses = new Set(["completed", "cancelled", "canceled", "failed", "merged"]);

  function element(tagName, className, text) {
    const node = document.createElement(tagName);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, action, disabled) {
    const node = element("button", "broker-action", label);
    node.type = "button";
    node.disabled = Boolean(disabled);
    node.addEventListener("click", action);
    return node;
  }

  function textField(label, multiline, value, onInput) {
    const wrapper = element("label", "broker-field");
    wrapper.appendChild(element("span", "broker-field-label", label));
    const input = element(multiline ? "textarea" : "input", "broker-input");
    if (!multiline) input.type = "text";
    input.required = true;
    input.maxLength = multiline ? 12000 : 120;
    input.setAttribute("aria-label", label);
    input.value = value || "";
    input.addEventListener("input", () => onInput(input.value));
    wrapper.appendChild(input);
    return { wrapper, input };
  }

  function providerSelect(label) {
    const wrapper = element("label", "broker-field");
    wrapper.appendChild(element("span", "broker-field-label", label));
    const select = element("select", "broker-input");
    select.setAttribute("aria-label", label);
    for (const [value, name] of [
      ["local.openai-compatible", "Local"],
      ["openai.codex.app", "Codex"],
      ["google.antigravity.ide", "Antigravity"],
    ]) {
      const option = element("option", "", name);
      option.value = value;
      select.appendChild(option);
    }
    wrapper.appendChild(select);
    return { wrapper, select };
  }

  function quickAddBar(send, disabled) {
    const bar = element("div", "broker-quick-add");
    const input = element("input", "broker-input broker-quick-input");
    input.type = "text";
    input.placeholder = "작업/메모 입력 (Enter로 큐 추가)...";
    input.setAttribute("aria-label", "Quick add task");
    input.setAttribute("data-broker-focus", "quick-add");
    input.maxLength = 1000;
    input.value = drafts.quickAdd || "";
    input.addEventListener("input", () => {
      drafts.quickAdd = input.value;
    });

    const addBtn = element("button", "broker-action broker-primary", "+ 추가");
    addBtn.type = "button";
    addBtn.disabled = Boolean(disabled);

    function submitQuickTask() {
      const val = input.value.trim();
      if (!val || addBtn.disabled) return;
      addBtn.disabled = true;
      const title = val.length > 50 ? val.slice(0, 47) + "..." : val;
      send({
        type: "createBrokerTask",
        title,
        goal: val,
        originProvider: "local.openai-compatible",
        rawInput: val,
      });
      drafts.quickAdd = "";
      input.value = "";
    }

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submitQuickTask();
      }
    });
    addBtn.addEventListener("click", submitQuickTask);

    bar.append(input, addBtn);
    return bar;
  }

  function createTaskForm(send, disabled) {
    const details = element("details", "broker-create");
    details.open = drafts.createOpen;
    details.addEventListener("toggle", () => { drafts.createOpen = details.open; });
    details.appendChild(element("summary", "broker-summary", "New task"));
    const form = element("form", "broker-form");
    const title = textField("Task title", false, drafts.title, (value) => { drafts.title = value; });
    const goal = textField("Goal", true, drafts.goal, (value) => { drafts.goal = value; });
    const provider = providerSelect("Origin");
    title.input.setAttribute("data-broker-focus", "create-title");
    goal.input.setAttribute("data-broker-focus", "create-goal");
    provider.select.setAttribute("data-broker-focus", "create-provider");
    provider.select.value = drafts.originProvider;
    provider.select.addEventListener("change", () => { drafts.originProvider = provider.select.value; });
    form.append(title.wrapper, goal.wrapper, provider.wrapper);
    const submit = element("button", "broker-action broker-primary", "Create task");
    submit.type = "submit";
    submit.disabled = Boolean(disabled);
    form.appendChild(submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const taskTitle = title.input.value.trim();
      const taskGoal = goal.input.value.trim();
      if (!taskTitle || !taskGoal || submit.disabled) return;
      submit.disabled = true;
      send({ type: "createBrokerTask", title: taskTitle, goal: taskGoal, originProvider: provider.select.value });
    });
    details.appendChild(form);
    return details;
  }

  function delegateForm(task, send, disabled) {
    const draft = drafts.delegates[task.id] || (drafts.delegates[task.id] = {
      open: false, prompt: "", provider: "local.openai-compatible",
    });
    const details = element("details", "broker-delegate");
    details.open = draft.open;
    details.addEventListener("toggle", () => { draft.open = details.open; });
    details.appendChild(element("summary", "broker-summary", "Delegate"));
    const form = element("form", "broker-form");
    const prompt = textField("Delegation prompt", true, draft.prompt, (value) => { draft.prompt = value; });
    const provider = providerSelect("Provider");
    prompt.input.setAttribute("data-broker-focus", `delegate-prompt:${task.id}`);
    provider.select.setAttribute("data-broker-focus", `delegate-provider:${task.id}`);
    provider.select.value = draft.provider;
    provider.select.addEventListener("change", () => { draft.provider = provider.select.value; });
    form.append(prompt.wrapper, provider.wrapper);
    const submit = element("button", "broker-action", "Delegate");
    submit.type = "submit";
    submit.disabled = Boolean(disabled);
    form.appendChild(submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = prompt.input.value.trim();
      if (!value || submit.disabled) return;
      submit.disabled = true;
      send({
        type: "delegateBrokerTask",
        taskId: task.id,
        expectedRevision: task.revision,
        provider: provider.select.value,
        prompt: value,
      });
    });
    details.appendChild(form);
    return details;
  }

  function taskCreatedDate(value) {
    if (typeof value !== "string") return undefined;
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
    if (!match) return undefined;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
    return { full: `${match[1]}-${match[2]}-${match[3]}`, short: `${month}/${day}` };
  }

  function providerShortName(provider) {
    if (provider === "openai.codex.app") return "Codex";
    if (provider === "google.antigravity.ide") return "Agy";
    return "Local";
  }

  function renderTaskCard(task, send, writeDisabled, platforms) {
    const card = element("article", "broker-card");
    const name = typeof task.title === "string" && task.title ? task.title : task.id;
    card.appendChild(element("h3", "broker-card-title", name || "Untitled task"));
    const date = taskCreatedDate(task.createdAt);
    card.appendChild(element("p", "broker-task-state", `${task.status || "unknown"} · r${Number(task.revision) || 0}${date ? ` · ${date.full}` : ""}`));

    // Render tags
    const tagList = element("div", "broker-tag-list");
    if (Array.isArray(task.tags) && task.tags.length > 0) {
      for (const tag of task.tags) {
        tagList.appendChild(element("span", "broker-tag", `#${tag}`));
      }
    }
    if (task.status === "created") {
      const classifyBtn = element("button", "broker-action broker-classify-btn", "🏷️ AI 분류");
      classifyBtn.type = "button";
      classifyBtn.title = "클릭하여 플랫폼(오프라인, Antigravity Flash, Codex Luna, Local)을 선택해 분류 작업을 실행합니다";
      classifyBtn.disabled = Boolean(writeDisabled);
      classifyBtn.addEventListener("click", () => {
        send({
          type: "requestClassifyMenu",
          taskId: task.id,
          expectedRevision: task.revision,
        });
      });
      tagList.appendChild(classifyBtn);
    }
    if (tagList.children.length > 0) {
      card.appendChild(tagList);
    }

    const goal = typeof task.goal === "string" ? task.goal : "";
    if (goal && goal !== name) card.appendChild(element("p", "broker-task-goal", goal));

    const actions = element("div", "broker-actions");

    // Equal-size 3-platform execution button group if task is created
    if (task.status === "created") {
      const rec = task.recommendedProvider || "google.antigravity.ide";
      const runGroup = element("div", "broker-run-group");

      const platformList = [
        {
          id: "google.antigravity.ide",
          label: "Antigravity",
          online: Boolean(platforms?.antigravityOnline),
          reason: platforms?.antigravityReason || "Antigravity IDE 또는 CLI가 감지되지 않았습니다.",
        },
        {
          id: "openai.codex.app",
          label: "Codex",
          online: Boolean(platforms?.codexOnline),
          reason: platforms?.codexReason || "Codex CLI가 설치되어 있지 않거나 PATH에 없습니다.",
        },
        {
          id: "local.openai-compatible",
          label: "Local",
          online: Boolean(platforms?.localOnline),
          reason: platforms?.localReason || "Local LLM 서버(Ollama/vLLM)가 실행 중이지 않습니다.",
        },
      ];

      for (const p of platformList) {
        const isRec = p.id === rec;
        const btnText = isRec ? `▶ ${p.label}` : p.label;
        const btnClass = "broker-action broker-platform-btn" + (isRec ? " broker-recommended" : "") + (!p.online ? " broker-btn-offline" : "");
        const btn = element("button", btnClass, btnText);
        btn.type = "button";
        btn.disabled = Boolean(writeDisabled || !p.online);
        btn.title = !p.online
          ? `${p.label} (비활성화: ${p.reason})`
          : (isRec ? `추천 플랫폼 (${p.label})에서 실행` : `${p.label}에서 실행`);
        btn.addEventListener("click", () => {
          send({
            type: "delegateBrokerTask",
            taskId: task.id,
            expectedRevision: task.revision,
            provider: p.id,
            prompt: task.goal || task.title,
          });
        });
        runGroup.appendChild(btn);
      }
      actions.appendChild(runGroup);
    }

    if (task.status === "created" || task.status === "running" || task.status === "awaiting_approval") {
      actions.appendChild(button("Cancel", () => send({
        type: "cancelBrokerTask", taskId: task.id, expectedRevision: task.revision,
      }), writeDisabled));
    }
    if (task.status === "created" || task.status === "running") actions.appendChild(delegateForm(task, send, writeDisabled));
    card.appendChild(actions);
    return card;
  }

  function render(container, state, send) {
    const section = element("section", "broker-panel");
    const heading = element("div", "broker-heading");
    heading.appendChild(element("h2", "broker-title", "Broker tasks"));
    heading.appendChild(button("Refresh", () => send({ type: "refreshBroker" }), false));
    section.appendChild(heading);

    const workspace = typeof state.workspaceName === "string" ? state.workspaceName : "Current workspace";
    section.appendChild(element("p", "broker-workspace", workspace));
    if (state.error) section.appendChild(element("p", "broker-error", state.error));
    if (state.loading) section.appendChild(element("p", "broker-muted", "Loading tasks…"));
    const writeDisabled = Boolean(state.busy || state.loading || state.error);
    section.appendChild(quickAddBar(send, writeDisabled));
    section.appendChild(createTaskForm(send, writeDisabled));

    const tasks = Array.isArray(state.tasks) ? state.tasks : [];
    const activeTasks = tasks.filter((task) => !terminalTaskStatuses.has(String(task.status || "").toLowerCase()));
    const historyTasks = tasks.filter((task) => terminalTaskStatuses.has(String(task.status || "").toLowerCase()));
    const taskList = element("div", "broker-list");
    taskList.setAttribute("aria-label", "Workspace tasks");
    if (!tasks.length && !state.loading) taskList.appendChild(element("p", "broker-muted", "No tasks in this workspace."));
    for (const task of activeTasks) taskList.appendChild(renderTaskCard(task, send, writeDisabled, state.platforms));
    if (historyTasks.length) {
      const history = element("details", "broker-history");
      history.open = historyOpen;
      history.addEventListener("toggle", () => { historyOpen = history.open; });
      const latestDate = historyTasks.map((task) => taskCreatedDate(task.createdAt)).filter(Boolean)
        .map((date) => date.full).sort().at(-1);
      const shortDate = latestDate ? taskCreatedDate(latestDate)?.short : undefined;
      const fullLabel = `History (${historyTasks.length})${latestDate ? ` · ${latestDate}` : ""}`;
      const mediumLabel = `History (${historyTasks.length})${shortDate ? ` · ${shortDate}` : ""}`;
      const historySummary = element("summary", "broker-summary");
      historySummary.setAttribute("aria-label", fullLabel);
      historySummary.title = fullLabel;
      historySummary.appendChild(element("span", "text-full", fullLabel));
      historySummary.appendChild(element("span", "text-medium", mediumLabel));
      historySummary.appendChild(element("span", "text-short", `History (${historyTasks.length})`));
      history.appendChild(historySummary);
      const historyList = element("div", "broker-list");
      for (const task of historyTasks) historyList.appendChild(renderTaskCard(task, send, writeDisabled, state.platforms));
      history.appendChild(historyList);
      taskList.appendChild(history);
    }
    section.appendChild(taskList);

    const aiOpsList = element("section", "broker-ai-ops");
    aiOpsList.setAttribute("aria-labelledby", "broker-ai-ops-title");
    aiOpsList.appendChild(element("h3", "broker-subtitle", "AI Ops native sessions"));
    aiOpsList.setAttribute("role", "region");
    const manager = element("div", "broker-ai-ops-manager");
    const endpoint = element("input", "broker-input");
    endpoint.type = "url";
    endpoint.maxLength = 500;
    endpoint.placeholder = "Qwen endpoint (leave blank until configured)";
    endpoint.setAttribute("aria-label", "AI Ops Qwen endpoint");
    manager.appendChild(endpoint);
    const managerActions = element("div", "broker-ai-ops-actions");
    for (const [action, label, title] of [
      ["status", "Status", "Refresh AI Ops task status"],
      ["register", "Register", "Register / update AI Ops scheduled task"],
      ["start", "Start", "Start AI Ops task"],
      ["pause", "Pause", "Pause AI Ops task"],
      ["resume", "Resume", "Resume AI Ops task"],
      ["configure", "Save", "Save Qwen endpoint"],
      ["remove", "Remove", "Remove AI Ops scheduled task"],
    ]) {
      const actionButton = button(label, () => {
        if (action === "remove" && !global.confirm("Remove the AI Ops scheduled task and unchanged files? Session/review state is preserved.")) return;
        send({ type: "aiOpsManage", action, endpoint: action === "configure" ? endpoint.value : undefined });
      }, false);
      actionButton.title = title;
      managerActions.appendChild(actionButton);
    }
    manager.appendChild(managerActions);
    manager.appendChild(element("p", "broker-muted", [state.aiOpsTaskState, state.aiOpsManagerMessage].filter(Boolean).join(": ") || "D:\\Workspace\\ai-ops"));
    aiOpsList.appendChild(manager);
    const aiOpsSessions = Array.isArray(state.aiOpsSessions) ? state.aiOpsSessions : [];
    if (state.aiOpsError) aiOpsList.appendChild(element("p", "broker-muted", `AI Ops status unavailable: ${state.aiOpsError}`));
    if (!aiOpsSessions.length && !state.aiOpsError) aiOpsList.appendChild(element("p", "broker-muted", "No native AI sessions in this workspace."));
    const reviewLabels = {
      termination_unconfirmed: "종료 미확인",
      terminal_time_unknown: "종료 시각 미확인",
      waiting_terminal_grace: "종료 확인 · 감사 대기",
      review_pending: "감사 대기열",
      reviewed: "감사 완료",
      broker_running: "Broker 작업 실행 중",
      broker_approval_waiting: "Broker 승인 대기",
      broker_not_terminal: "Broker 종료 대기",
      broker_terminal_awaiting_audit: "Broker 종료 · 감사 대기",
      requires_fresh_terminal: "종료 증거 필요",
    };
    for (const session of aiOpsSessions) {
      const card = element("article", "broker-card broker-ai-ops-card");
      card.appendChild(element("strong", "broker-ai-ops-tool", session.tool || session.provider || "AI session"));
      card.appendChild(element("p", "broker-ai-ops-status", reviewLabels[session.audit_status] || session.audit_status || "상태 미확인"));
      if (session.model) card.appendChild(element("p", "broker-muted", `Model: ${Array.isArray(session.model) ? session.model.join(", ") : session.model}`));
      if (session.project_name) card.appendChild(element("p", "broker-muted", `Project: ${session.project_name}`));
      if (session.last_activity_at) card.appendChild(element("p", "broker-muted", `Last activity: ${session.last_activity_at}`));
      if (session.linked_task_id) card.appendChild(element("p", "broker-muted", `Linked task: ${session.linked_task_id} · ${session.linked_task_status || "unknown"}`));
      const summary = session.review_summary;
      if (summary?.has_mistake && summary.mistake) card.appendChild(element("p", "broker-ai-ops-summary", summary.mistake));
      if (summary?.prevention) card.appendChild(element("p", "broker-muted", `Prevention: ${summary.prevention}`));
      aiOpsList.appendChild(card);
    }
    section.appendChild(aiOpsList);

    const approvalList = element("div", "broker-approvals");
    approvalList.appendChild(element("h3", "broker-subtitle", "Approvals"));
    const approvals = Array.isArray(state.approvals) ? state.approvals : [];
    if (!approvals.length) approvalList.appendChild(element("p", "broker-muted", "No pending approvals."));
    for (const approval of approvals) {
      const card = element("article", "broker-card broker-approval");
      card.appendChild(element("p", "broker-approval-action", approval.action || "Approval"));
      card.appendChild(element("p", "broker-task-goal", approval.description || ""));
      const actions = element("div", "broker-actions");
      actions.appendChild(button("Approve", () => send({
        type: "resolveBrokerApproval", action: "approve", approvalId: approval.id,
        expectedRevision: approval.expectedRevision,
      }), writeDisabled));
      actions.appendChild(button("Reject", () => send({
        type: "resolveBrokerApproval", action: "reject", approvalId: approval.id,
        expectedRevision: approval.expectedRevision,
      }), writeDisabled));
      card.appendChild(actions);
      approvalList.appendChild(card);
    }
    section.appendChild(approvalList);

    const artifactList = element("div", "broker-artifacts");
    artifactList.appendChild(element("h3", "broker-subtitle", "Workspace artifacts"));
    const artifacts = Array.isArray(state.artifacts) ? state.artifacts : [];
    if (!artifacts.length) artifactList.appendChild(element("p", "broker-muted", "No workspace artifacts."));
    for (const artifact of artifacts) {
      const card = element("article", "broker-card broker-artifact");
      card.appendChild(element("p", "broker-task-goal", artifact.label || artifact.runTitle || "Artifact"));
      if (artifact.canOpen && artifact.id) {
        card.appendChild(button("Open", () => send({ type: "openArtifact", artifactId: artifact.id }), false));
      }
      artifactList.appendChild(card);
    }
    section.appendChild(artifactList);
    container.replaceChildren(section);
  }

  global.IPBrokerControls = { render };
})(window);
