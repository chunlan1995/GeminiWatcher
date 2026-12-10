const {
  BUILTIN_PRESETS,
  DEFAULT_CONFIG,
  GENERAL_BRANCH_RULES,
  DEFAULT_APPROVAL_BLACKLIST_GENERAL,
  DEFAULT_USER_VERIFICATION_KEYWORDS,
  parseCommaTerms,
  evaluateScopedBranchRules,
  buildScopedTextsFromRawMarkdown
} = globalThis.GW_SHARED;

let activeWindowId = null;
let activeTabId = null;
let activeConvId = "";
let currentRules = [];

function cloneObj(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function showToast(msg, color = "#4ade80") {
  const el = document.getElementById("toast");
  el.style.color = color;
  el.textContent = msg;
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = "";
  }, 2500);
}

function syncSectionVisibility() {
  const mode = document.getElementById("mode").value;
  document.getElementById("loopField").style.display =
    mode === "loop" ? "block" : "none";
  document.getElementById("queueField").style.display =
    mode === "queue" ? "block" : "none";
  document.getElementById("anchorFields").style.display = document.getElementById(
    "periodicAnchorEnabled"
  ).checked
    ? "block"
    : "none";
  document.getElementById("handoffFields").style.display = document.getElementById(
    "tokenHandoffEnabled"
  ).checked
    ? "block"
    : "none";
  document.getElementById("blacklistFieldWrap").style.display =
    document.getElementById("autoApproveBlacklistEnabled").checked
      ? "block"
      : "none";
  document.getElementById("userVerificationWrap").style.display =
    document.getElementById("pauseOnUserVerification").checked
      ? "block"
      : "none";
  document.getElementById("autoMountToolsWrap").style.display =
    document.getElementById("autoMountToolsEnabled").checked
      ? "block"
      : "none";
}

function populatePresetDropdown(selectedId) {
  const sel = document.getElementById("presetSelect");
  while (sel.firstChild) sel.removeChild(sel.firstChild);
  for (const preset of Object.values(BUILTIN_PRESETS)) {
    const opt = document.createElement("option");
    opt.value = preset.id;
    opt.textContent = preset.name;
    if (preset.id === selectedId) opt.selected = true;
    sel.appendChild(opt);
  }
}

function renderRulesEditor() {
  const container = document.getElementById("rulesContainer");
  while (container.firstChild) container.removeChild(container.firstChild);

  if (!currentRules.length) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.textContent = "暂无分支规则，点击右上角「+ 新增规则」创建。";
    container.appendChild(empty);
    return;
  }

  currentRules.forEach((rule, idx) => {
    const card = document.createElement("div");
    card.className = rule.enabled ? "rule-card" : "rule-card disabled";

    const top = document.createElement("div");
    top.className = "rule-top";

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = Boolean(rule.enabled);
    chk.addEventListener("change", () => {
      rule.enabled = chk.checked;
      card.className = rule.enabled ? "rule-card" : "rule-card disabled";
    });

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = rule.name || "";
    nameInput.placeholder = "规则名称";
    nameInput.addEventListener("input", () => {
      rule.name = nameInput.value;
    });

    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "mini-btn";
    upBtn.textContent = "↑";
    upBtn.title = "提高匹配优先级";
    upBtn.disabled = idx === 0;
    upBtn.addEventListener("click", () => {
      if (idx === 0) return;
      const tmp = currentRules[idx - 1];
      currentRules[idx - 1] = currentRules[idx];
      currentRules[idx] = tmp;
      renderRulesEditor();
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "mini-btn danger";
    delBtn.textContent = "删";
    delBtn.addEventListener("click", () => {
      currentRules.splice(idx, 1);
      renderRulesEditor();
    });

    top.append(chk, nameInput, upBtn, delBtn);

    const metaRow = document.createElement("div");
    metaRow.className = "rule-row2";

    const typeSel = document.createElement("select");
    [
      { val: "keywords", label: "匹配: 任一关键词" },
      { val: "all_keywords", label: "匹配: 同时含关键词" },
      { val: "regex", label: "匹配: 正则表达式" }
    ].forEach((opt) => {
      const o = document.createElement("option");
      o.value = opt.val;
      o.textContent = opt.label;
      if ((rule.matchType || "keywords") === opt.val) o.selected = true;
      typeSel.appendChild(o);
    });

    const scopeSel = document.createElement("select");
    [
      { val: "full", label: "作用域: 全文 (含代码)" },
      { val: "strip_code", label: "作用域: 仅正文 (剥离代码块)" },
      { val: "code_only", label: "作用域: 仅代码块 (pre/code)" },
      { val: "tail_only", label: "作用域: 末尾结论区 (450字)" }
    ].forEach((opt) => {
      const o = document.createElement("option");
      o.value = opt.val;
      o.textContent = opt.label;
      if ((rule.matchScope || "full") === opt.val) o.selected = true;
      scopeSel.appendChild(o);
    });

    scopeSel.addEventListener("change", () => {
      rule.matchScope = scopeSel.value;
    });

    metaRow.append(typeSel, scopeSel);

    const patternInput = document.createElement("input");
    patternInput.type = "text";
    patternInput.className = "rule-sub-input";
    patternInput.value = rule.pattern || "";
    patternInput.placeholder =
      rule.matchType === "regex"
        ? "正向匹配正则，如: default\\s*:\\s*break;"
        : "正向匹配关键词 (逗号分隔)";

    typeSel.addEventListener("change", () => {
      rule.matchType = typeSel.value;
      patternInput.placeholder =
        rule.matchType === "regex"
          ? "正向匹配正则，如: default\\s*:\\s*break;"
          : "正向匹配关键词 (逗号分隔)";
    });
    patternInput.addEventListener("input", () => {
      rule.pattern = patternInput.value;
    });

    const excludeInput = document.createElement("input");
    excludeInput.type = "text";
    excludeInput.className = "rule-sub-input";
    excludeInput.value = rule.excludePattern || "";
    excludeInput.placeholder =
      "负向豁免词 (可选，如: Build succeeded, 0 Error(s), 编译通过)";
    excludeInput.addEventListener("input", () => {
      rule.excludePattern = excludeInput.value;
    });

    const actionRow = document.createElement("div");
    actionRow.className = "rule-action-row";

    const actionSel = document.createElement("select");
    [
      { val: "inject_hold", label: "动作: 原地追问修正 (保持队列步号不变)" },
      { val: "pause_checkpoint", label: "动作: 挂起等待人工肉眼核验 (WAIT_REVIEW)" },
      { val: "inject_advance", label: "动作: 发送此模板并推进下一步 (+1)" },
      { val: "goto_step", label: "动作: 发送此模板并跳转至指定步号" },
      { val: "stop", label: "动作: 立即熔断停机并发送通知" }
    ].forEach((opt) => {
      const o = document.createElement("option");
      o.value = opt.val;
      o.textContent = opt.label;
      if ((rule.action || "inject_hold") === opt.val) o.selected = true;
      actionSel.appendChild(o);
    });

    const stepInput = document.createElement("input");
    stepInput.type = "number";
    stepInput.min = "1";
    stepInput.max = "200";
    stepInput.value = String(rule.targetStep || 1);
    stepInput.title = "跳转目标步号 (1-based)";
    stepInput.style.display = rule.action === "goto_step" ? "block" : "none";

    const needsTemplate =
      rule.action !== "stop" && rule.action !== "pause_checkpoint";
    const tplInput = document.createElement("textarea");
    tplInput.rows = 2;
    tplInput.value = rule.template || "";
    tplInput.placeholder =
      "追问话术模板，支持 {{matched}}、{{snippet}}、{{step}}、{{turn}}";
    tplInput.style.display = needsTemplate ? "block" : "none";

    actionSel.addEventListener("change", () => {
      rule.action = actionSel.value;
      stepInput.style.display = rule.action === "goto_step" ? "block" : "none";
      tplInput.style.display =
        rule.action !== "stop" && rule.action !== "pause_checkpoint"
          ? "block"
          : "none";
    });

    stepInput.addEventListener("input", () => {
      rule.targetStep = Math.max(1, Number(stepInput.value) || 1);
    });
    tplInput.addEventListener("input", () => {
      rule.template = tplInput.value;
    });

    actionRow.append(actionSel, stepInput);
    card.append(top, metaRow, patternInput, excludeInput, actionRow, tplInput);
    container.appendChild(card);
  });
}

function runSandboxTest() {
  const out = document.getElementById("testResultBox");
  out.style.display = "block";
  const raw = (document.getElementById("testSampleInput").value || "").trim();
  if (!raw) {
    out.style.color = "#fbbf24";
    out.textContent = "请先粘贴一段模拟的 Gemini 回复文本（支持包含 ``` 代码块）。";
    return;
  }

  const stopTerms = parseCommaTerms(
    document.getElementById("stopKeywords").value
  );
  for (const kw of stopTerms) {
    if (raw.includes(kw)) {
      out.style.color = "#4ade80";
      out.textContent = `✅ 命中全局完成标志词 [${kw}] -> 直接优雅停机。`;
      return;
    }
  }

  const scoped = buildScopedTextsFromRawMarkdown(raw);
  const curStep =
    (Number(document.getElementById("queueIdxLabel").textContent) || 0) + 1;
  const evalRes = evaluateScopedBranchRules(scoped, currentRules, curStep, 1);

  const notes = [];
  if (evalRes.exempted.length) {
    for (const ex of evalRes.exempted) {
      notes.push(`🛡️ 规则 [${ex.ruleName}] 因命中豁免词 "${ex.exemptedBy}" 被安全跳过`);
    }
  }
  if (evalRes.regexErrors.length) {
    out.style.color = "#f87171";
    out.textContent = `❌ 正则语法错误 (${evalRes.regexErrors[0].ruleName}): ${evalRes.regexErrors[0].error}`;
    return;
  }

  if (!document.getElementById("branchingEnabled").checked) {
    out.style.color = "#94a3b8";
    out.textContent = "ℹ️ 条件分支路由开关处于关闭状态，将发送主线队列/循环指令。";
    return;
  }

  if (evalRes.match) {
    const bm = evalRes.match;
    out.style.color = "#38bdf8";
    const headerLines = [
      ...notes,
      `🎯 命中规则: [${bm.ruleName}] (作用域: ${bm.matchScope} | 命中: "${bm.matched}")`
    ];
    if (bm.action === "stop") {
      headerLines.push("🛑 动作: 立即熔断停机");
    } else if (bm.action === "pause_checkpoint") {
      headerLines.push("🔍 动作: 挂起进入人工核验检查点 (WAIT_REVIEW)");
    } else {
      const actMap = {
        inject_hold: "原地修正 (保持步骤游标不变)",
        inject_advance: "发送分支模板并推进下一步 (+1)",
        goto_step: `发送分支模板并跳转至第 ${bm.targetStep} 步`
      };
      headerLines.push(`⚡ 动作: ${actMap[bm.action] || bm.action}`);
      headerLines.push(`--- 实际注入文本 ---\n${bm.prompt}`);
    }
    out.textContent = headerLines.join("\n");
    return;
  }

  out.style.color = "#a3e635";
  out.textContent = [
    ...notes,
    "➡️ 未命中任何拦截规则，将正常推进下一条主线队列/循环指令。"
  ].join("\n");
}

function applyPresetObjectToForm(preset) {
  document.getElementById("mode").value = preset.mode || "queue";
  document.getElementById("loopPrompt").value = preset.loopPrompt || "";
  document.getElementById("queueText").value = preset.queueText || "";
  document.getElementById("branchingEnabled").checked =
    preset.branchingEnabled !== false;
  document.getElementById("maxConsecutiveBranchHits").value =
    preset.maxConsecutiveBranchHits || 3;
  document.getElementById("pauseOnImageArtifact").checked = Boolean(
    preset.pauseOnImageArtifact
  );
  document.getElementById("periodicAnchorEnabled").checked = Boolean(
    preset.periodicAnchorEnabled
  );
  document.getElementById("periodicAnchorInterval").value =
    preset.periodicAnchorInterval || 3;
  document.getElementById("periodicAnchorText").value =
    preset.periodicAnchorText || "";
  document.getElementById("tokenHandoffEnabled").checked = Boolean(
    preset.tokenHandoffEnabled
  );
  document.getElementById("tokenHandoffLimit").value =
    preset.tokenHandoffLimit || 110000;
  document.getElementById("tokenHandoffPrompt").value =
    preset.tokenHandoffPrompt || "";
  document.getElementById("stopKeywords").value = preset.stopKeywords || "";
  if (preset.stalledSec) {
    document.getElementById("stalledSec").value = preset.stalledSec;
  }
  if (preset.toolStalledSec) {
    document.getElementById("toolStalledSec").value = preset.toolStalledSec;
  }
  if (typeof preset.autoApproveTools === "boolean") {
    document.getElementById("autoApproveTools").checked = preset.autoApproveTools;
  }
  if (preset.autoApprovePriority) {
    document.getElementById("autoApprovePriority").value =
      preset.autoApprovePriority;
  }
  if (typeof preset.autoApproveWhenPaused === "boolean") {
    document.getElementById("autoApproveWhenPaused").checked =
      preset.autoApproveWhenPaused;
  }
  if (typeof preset.autoApproveBlacklistEnabled === "boolean") {
    document.getElementById("autoApproveBlacklistEnabled").checked =
      preset.autoApproveBlacklistEnabled;
  }
  if (typeof preset.autoApproveBlacklist === "string") {
    document.getElementById("autoApproveBlacklist").value =
      preset.autoApproveBlacklist;
  }
  if (typeof preset.pauseOnUserVerification === "boolean") {
    document.getElementById("pauseOnUserVerification").checked =
      preset.pauseOnUserVerification;
  }
  if (typeof preset.reviewModalPopupEnabled === "boolean") {
    document.getElementById("reviewModalPopupEnabled").checked =
      preset.reviewModalPopupEnabled;
  }
  if (typeof preset.userVerificationKeywords === "string") {
    document.getElementById("userVerificationKeywords").value =
      preset.userVerificationKeywords;
  }
  if (typeof preset.autoMountToolsEnabled === "boolean") {
    document.getElementById("autoMountToolsEnabled").checked =
      preset.autoMountToolsEnabled;
  }
  if (typeof preset.autoMountToolsList === "string") {
    document.getElementById("autoMountToolsList").value =
      preset.autoMountToolsList;
  }
  if (preset.autoMountToolsScope) {
    document.getElementById("autoMountToolsScope").value =
      preset.autoMountToolsScope;
  }
  if (typeof preset.autoMountPrefillManual === "boolean") {
    document.getElementById("autoMountPrefillManual").checked =
      preset.autoMountPrefillManual;
  }

  currentRules = cloneObj(preset.branchRules || GENERAL_BRANCH_RULES);
  renderRulesEditor();
  syncSectionVisibility();
}

function loadForm() {
  chrome.storage.local.get(DEFAULT_CONFIG, (cfg) => {
    populatePresetDropdown(cfg.activePresetId || "default_general");
    document.getElementById("enabled").checked = Boolean(cfg.enabled);
    document.getElementById("lockToSession").checked =
      cfg.lockToSession !== false;

    document.getElementById("autoApproveTools").checked =
      cfg.autoApproveTools !== false;
    document.getElementById("autoApprovePriority").value =
      cfg.autoApprovePriority || "always_first";
    document.getElementById("autoApproveWhenPaused").checked =
      cfg.autoApproveWhenPaused !== false;
    document.getElementById("autoApproveBlacklistEnabled").checked =
      cfg.autoApproveBlacklistEnabled !== false;
    document.getElementById("autoApproveBlacklist").value =
      cfg.autoApproveBlacklist ?? DEFAULT_APPROVAL_BLACKLIST_GENERAL;

    document.getElementById("autoMountToolsEnabled").checked = Boolean(
      cfg.autoMountToolsEnabled
    );
    document.getElementById("autoMountToolsList").value =
      cfg.autoMountToolsList || "";
    document.getElementById("autoMountToolsScope").value =
      cfg.autoMountToolsScope || "every_turn";
    document.getElementById("autoMountPrefillManual").checked =
      cfg.autoMountPrefillManual !== false;

    document.getElementById("mode").value = cfg.mode || "loop";
    document.getElementById("loopPrompt").value = cfg.loopPrompt || "";
    document.getElementById("queueText").value = cfg.queueText || "";
    document.getElementById("queueIdxLabel").textContent = String(
      cfg.queueIndex || 0
    );
    document.getElementById("branchingEnabled").checked =
      cfg.branchingEnabled !== false;
    document.getElementById("pauseOnUserVerification").checked =
      cfg.pauseOnUserVerification !== false;
    document.getElementById("reviewModalPopupEnabled").checked =
      cfg.reviewModalPopupEnabled !== false;
    document.getElementById("userVerificationKeywords").value =
      cfg.userVerificationKeywords ?? DEFAULT_USER_VERIFICATION_KEYWORDS;
    document.getElementById("pauseOnImageArtifact").checked = Boolean(
      cfg.pauseOnImageArtifact
    );
    document.getElementById("maxConsecutiveBranchHits").value =
      cfg.maxConsecutiveBranchHits || 3;

    currentRules = cloneObj(
      Array.isArray(cfg.branchRules) ? cfg.branchRules : GENERAL_BRANCH_RULES
    );
    renderRulesEditor();

    document.getElementById("periodicAnchorEnabled").checked = Boolean(
      cfg.periodicAnchorEnabled
    );
    document.getElementById("periodicAnchorInterval").value =
      cfg.periodicAnchorInterval || 3;
    document.getElementById("periodicAnchorText").value =
      cfg.periodicAnchorText || "";

    document.getElementById("tokenHandoffEnabled").checked = Boolean(
      cfg.tokenHandoffEnabled
    );
    document.getElementById("tokenHandoffLimit").value =
      cfg.tokenHandoffLimit || 110000;
    document.getElementById("tokenHandoffPrompt").value =
      cfg.tokenHandoffPrompt || "";

    document.getElementById("stopKeywords").value = cfg.stopKeywords || "";
    document.getElementById("silenceMs").value = cfg.silenceMs || 3500;
    document.getElementById("maxReplies").value = cfg.maxReplies || 25;
    document.getElementById("stalledSec").value = cfg.stalledSec || 75;
    document.getElementById("toolStalledSec").value = cfg.toolStalledSec || 360;
    document.getElementById("compactingStalledSec").value =
      cfg.compactingStalledSec || 240;
    document.getElementById("maxDeadlockStrikes").value =
      cfg.maxDeadlockStrikes || 2;
    document.getElementById("audioKeepAlive").checked =
      cfg.audioKeepAlive !== false;
    document.getElementById("autoReloadOnStall").checked =
      cfg.autoReloadOnStall !== false;
    document.getElementById("notifyOnEvents").checked =
      cfg.notifyOnEvents !== false;
    syncSectionVisibility();
  });
}

function buildFormPatch() {
  return {
    enabled: document.getElementById("enabled").checked,
    lockToSession: document.getElementById("lockToSession").checked,
    autoApproveTools: document.getElementById("autoApproveTools").checked,
    autoApprovePriority: document.getElementById("autoApprovePriority").value,
    autoApproveWhenPaused: document.getElementById("autoApproveWhenPaused")
      .checked,
    autoApproveBlacklistEnabled: document.getElementById(
      "autoApproveBlacklistEnabled"
    ).checked,
    autoApproveBlacklist: document
      .getElementById("autoApproveBlacklist")
      .value.trim(),
    autoMountToolsEnabled: document.getElementById("autoMountToolsEnabled")
      .checked,
    autoMountToolsList: document
      .getElementById("autoMountToolsList")
      .value.trim(),
    autoMountToolsScope: document.getElementById("autoMountToolsScope").value,
    autoMountPrefillManual: document.getElementById("autoMountPrefillManual")
      .checked,
    activePresetId: document.getElementById("presetSelect").value,
    mode: document.getElementById("mode").value,
    loopPrompt:
      document.getElementById("loopPrompt").value.trim() ||
      DEFAULT_CONFIG.loopPrompt,
    queueText: document.getElementById("queueText").value,
    branchingEnabled: document.getElementById("branchingEnabled").checked,
    pauseOnUserVerification: document.getElementById("pauseOnUserVerification")
      .checked,
    reviewModalPopupEnabled: document.getElementById("reviewModalPopupEnabled")
      .checked,
    userVerificationKeywords: document
      .getElementById("userVerificationKeywords")
      .value.trim(),
    pauseOnImageArtifact: document.getElementById("pauseOnImageArtifact")
      .checked,
    maxConsecutiveBranchHits: Math.max(
      1,
      Number(document.getElementById("maxConsecutiveBranchHits").value) || 3
    ),
    branchRules: cloneObj(currentRules),
    periodicAnchorEnabled: document.getElementById("periodicAnchorEnabled")
      .checked,
    periodicAnchorInterval: Math.max(
      1,
      Number(document.getElementById("periodicAnchorInterval").value) || 3
    ),
    periodicAnchorText: document.getElementById("periodicAnchorText").value,
    tokenHandoffEnabled: document.getElementById("tokenHandoffEnabled").checked,
    tokenHandoffLimit: Math.max(
      20000,
      Number(document.getElementById("tokenHandoffLimit").value) || 110000
    ),
    tokenHandoffPrompt: document.getElementById("tokenHandoffPrompt").value,
    stopKeywords: document.getElementById("stopKeywords").value.trim(),
    silenceMs: Math.max(
      1500,
      Number(document.getElementById("silenceMs").value) || 3500
    ),
    maxReplies: Math.max(
      1,
      Number(document.getElementById("maxReplies").value) || 25
    ),
    stalledSec: Math.max(
      20,
      Number(document.getElementById("stalledSec").value) || 75
    ),
    toolStalledSec: Math.max(
      60,
      Number(document.getElementById("toolStalledSec").value) || 360
    ),
    compactingStalledSec: Math.max(
      90,
      Number(document.getElementById("compactingStalledSec").value) || 240
    ),
    maxDeadlockStrikes: Math.max(
      1,
      Math.min(5, Number(document.getElementById("maxDeadlockStrikes").value) || 2)
    ),
    audioKeepAlive: document.getElementById("audioKeepAlive").checked,
    autoReloadOnStall: document.getElementById("autoReloadOnStall").checked,
    notifyOnEvents: document.getElementById("notifyOnEvents").checked
  };
}

function saveForm() {
  const patch = buildFormPatch();
  chrome.storage.local.get(["boundTabId", "boundConvId"], (cur) => {
    if (patch.enabled && patch.lockToSession && !cur.boundTabId && activeTabId) {
      patch.boundTabId = activeTabId;
      patch.boundConvId = activeConvId || "";
    }
    chrome.storage.local.set(patch, () => {
      showToast("全部配置已保存并实时生效");
    });
  });
}

async function pollTelemetry() {
  try {
    const res = await chrome.runtime.sendMessage({
      type: "GET_ACTIVE_TELEMETRY"
    });
    if (!res || !res.ok) return;
    activeWindowId = res.windowId;
    activeTabId = res.tabId;
    activeConvId = res.convId || "";

    const lockTextEl = document.getElementById("lockStatusText");
    if (!res.lockToSession) {
      lockTextEl.textContent = `🌐 全局模式 (共打开 ${res.totalGeminiTabs || 0} 个标签页)`;
    } else if (res.boundTabId) {
      const isCurrent = res.tabId === res.boundTabId;
      const cid = res.boundConvId ? res.boundConvId.slice(0, 8) : "新对话";
      lockTextEl.textContent = isCurrent
        ? `🔒 已锁定本页 (Tab#${res.boundTabId} · ${cid})`
        : `🔒 锁定在 Tab#${res.boundTabId} (${cid}) · 当前页只读`;
    } else {
      lockTextEl.textContent = "🔒 单会话锁定：待绑定目标标签页";
    }

    if (!res.telemetry) return;
    const t = res.telemetry;

    document.getElementById("livePhase").textContent = t.blockedApprovalKeyword
      ? "BLOCKED"
      : t.phase || "IDLE";
    document.getElementById("liveDetail").textContent = t.blockedApprovalKeyword
      ? `🛑 高危拦截 [${t.blockedApprovalKeyword}]，请切回页面人工确认`
      : t.phaseDetail || "";
    document.getElementById("liveConv").textContent = t.convId
      ? t.convId.slice(0, 10)
      : "未落盘新会话";
    document.getElementById("liveNet").textContent =
      t.browserOnline && t.probeOnline
        ? `在线 (${t.probeRttMs || 0}ms)`
        : "离线/抖动";
    const kTok =
      t.estTokens >= 1000
        ? `${(t.estTokens / 1000).toFixed(1)}k`
        : String(t.estTokens || 0);
    document.getElementById("liveCtx").textContent = `U:${t.userCount || 0}/M:${
      t.modelCount || 0
    } (~${kTok}T)`;
    const subInfo =
      t.execSubstate === "APPROVAL_BLOCKED"
        ? " [🛑高危拦截]"
        : t.execSubstate === "COMPACTING"
        ? " [压缩上下文]"
        : t.execSubstate === "TOOL_OR_THINKING"
        ? " [思考/工具]"
        : "";
    document.getElementById("liveUp").textContent = `${
      t.upstreamState || "IDLE"
    }${subInfo}`;
    document.getElementById("liveProg").textContent =
      t.mode === "queue"
        ? `队列 ${t.queueIndex || 0}/${t.queueTotal || 0}`
        : `${t.replyCount || 0}/${t.maxReplies || 25} 轮`;

    const approvalEl = document.getElementById("liveApproval");
    if (t.blockedApprovalKeyword) {
      approvalEl.style.color = "#f87171";
      approvalEl.textContent = `🛑 拦截 [${t.blockedApprovalKeyword}]`;
    } else {
      approvalEl.style.color = "#4ade80";
      const blkNote =
        t.blockedApprovalCount > 0 ? ` (拦${t.blockedApprovalCount})` : "";
      approvalEl.textContent = `${t.approvalCount || 0} 次${blkNote}`;
    }

    document.getElementById("livePreview").textContent =
      t.latestModelPreview || "暂无模型回复摘要...";

    const dlBox = document.getElementById("remoteDeadlockBox");
    if (t.phase === "DEADLOCKED") {
      dlBox.style.display = "flex";
      document.getElementById("remoteDeadlockTitle").textContent = `🚨 会话死锁熔断 (连续 ${
        t.deadlockStrikes || 2
      } 次零进展)`;
      document.getElementById("remoteDeadlockDesc").textContent =
        t.deadlockReason ||
        "继续等待或刷新当前会话无效，建议复制续接单并在新会话继续。";
    } else {
      dlBox.style.display = "none";
    }

    const revBox = document.getElementById("remoteReviewBox");
    const revExcerptEl = document.getElementById("remoteReviewExcerpt");
    if (t.phase === "WAIT_REVIEW") {
      revBox.style.display = "flex";
      document.getElementById("remoteReviewTitle").textContent = `🔍 ${
        t.reviewReason || "待人工核验截图或里程碑"
      }`;
      if (t.reviewExcerpt) {
        revExcerptEl.style.display = "block";
        revExcerptEl.textContent = t.reviewExcerpt;
      } else {
        revExcerptEl.style.display = "none";
      }
    } else {
      revBox.style.display = "none";
    }
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  loadForm();
  pollTelemetry();
  setInterval(pollTelemetry, 1500);

  document.getElementById("mode").addEventListener("change", syncSectionVisibility);
  document
    .getElementById("periodicAnchorEnabled")
    .addEventListener("change", syncSectionVisibility);
  document
    .getElementById("tokenHandoffEnabled")
    .addEventListener("change", syncSectionVisibility);
  document
    .getElementById("autoApproveBlacklistEnabled")
    .addEventListener("change", () => {
      syncSectionVisibility();
      saveForm();
    });
  document
    .getElementById("pauseOnUserVerification")
    .addEventListener("change", () => {
      syncSectionVisibility();
      saveForm();
    });
  document
    .getElementById("reviewModalPopupEnabled")
    .addEventListener("change", saveForm);
  document
    .getElementById("autoMountToolsEnabled")
    .addEventListener("change", () => {
      syncSectionVisibility();
      saveForm();
    });
  document
    .getElementById("autoMountToolsScope")
    .addEventListener("change", saveForm);
  document
    .getElementById("autoMountPrefillManual")
    .addEventListener("change", saveForm);

  document.getElementById("enabled").addEventListener("change", saveForm);
  document.getElementById("lockToSession").addEventListener("change", saveForm);
  document
    .getElementById("autoApproveTools")
    .addEventListener("change", saveForm);
  document
    .getElementById("autoApprovePriority")
    .addEventListener("change", saveForm);
  document
    .getElementById("autoApproveWhenPaused")
    .addEventListener("change", saveForm);
  document.getElementById("saveBtn").addEventListener("click", saveForm);

  document
    .getElementById("bindCurrentTabBtn")
    .addEventListener("click", async () => {
      const res = await chrome.runtime.sendMessage({
        type: "BIND_SESSION_TO_ACTIVE_TAB",
        tabId: activeTabId
      });
      if (res && res.ok) {
        showToast(
          `已锁定 Tab#${res.boundTabId} (${
            res.boundConvId ? res.boundConvId.slice(0, 8) : "新会话"
          })`
        );
        pollTelemetry();
      } else {
        showToast((res && res.error) || "绑定失败", "#f87171");
      }
    });

  document.getElementById("applyPresetBtn").addEventListener("click", () => {
    const pid = document.getElementById("presetSelect").value;
    const preset = BUILTIN_PRESETS[pid];
    if (!preset) return;
    applyPresetObjectToForm(preset);
    chrome.storage.local.set({ queueIndex: 0 }, () => {
      document.getElementById("queueIdxLabel").textContent = "0";
    });
    saveForm();
    showToast(`已装载「${preset.name}」并重置队列到第 1 步`);
  });

  document.getElementById("exportPresetBtn").addEventListener("click", () => {
    const payload = buildFormPatch();
    delete payload.enabled;
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gemini-watcher-preset-${payload.activePresetId || "custom"}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("当前专案预设已导出为 JSON");
  });

  document.getElementById("importPresetBtn").addEventListener("click", () => {
    document.getElementById("importPresetFile").click();
  });

  document
    .getElementById("importPresetFile")
    .addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result || "{}"));
          applyPresetObjectToForm(parsed);
          saveForm();
          showToast("已成功导入并应用 JSON 专案配置");
        } catch (err) {
          showToast("JSON 格式解析失败: " + err.message, "#f87171");
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    });

  document
    .getElementById("remoteCopyHandoffBtn")
    .addEventListener("click", async () => {
      const res = await chrome.runtime.sendMessage({
        type: "DISPATCH_TO_GEMINI_TAB",
        payload: { action: "GET_DEADLOCK_HANDOFF" }
      });
      const text = res && res.ok && res.resp && res.resp.text;
      if (text) {
        try {
          await navigator.clipboard.writeText(text);
          showToast("已复制死锁续接摘要，可直接粘贴到新会话");
        } catch (_) {
          showToast("剪贴板写入失败，请直接在页面 HUD 复制", "#fbbf24");
        }
      } else {
        showToast("未能获取续接摘要", "#f87171");
      }
    });

  document
    .getElementById("remoteNewSessionBtn")
    .addEventListener("click", async () => {
      await chrome.runtime.sendMessage({ type: "OPEN_NEW_GEMINI_SESSION" });
      showToast("已打开新的干净 Gemini 会话标签页");
    });

  document
    .getElementById("remoteClearDeadlockBtn")
    .addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: "DISPATCH_TO_GEMINI_TAB",
        payload: { action: "CLEAR_DEADLOCK" }
      });
      showToast("已解除死锁标记", "#fbbf24");
      pollTelemetry();
    });

  document
    .getElementById("remoteApproveBtn")
    .addEventListener("click", async () => {
      const note = document.getElementById("remoteReviewNote").value;
      await chrome.runtime.sendMessage({
        type: "DISPATCH_TO_GEMINI_TAB",
        payload: { action: "REVIEW_APPROVE", note }
      });
      document.getElementById("remoteReviewNote").value = "";
      showToast("已确认核验通过，继续推进下一步");
    });

  document
    .getElementById("remoteOpenModalBtn")
    .addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: "DISPATCH_TO_GEMINI_TAB",
        payload: { action: "OPEN_REVIEW_MODAL" }
      });
      showToast("已在页面重新弹出核验提示框", "#fcd34d");
    });

  document
    .getElementById("remoteRejectBtn")
    .addEventListener("click", async () => {
      const note = document.getElementById("remoteReviewNote").value;
      await chrome.runtime.sendMessage({
        type: "DISPATCH_TO_GEMINI_TAB",
        payload: { action: "REVIEW_REJECT", note }
      });
      document.getElementById("remoteReviewNote").value = "";
      showToast("已发送瑕疵批注原地打回重修", "#fbbf24");
    });

  document.getElementById("addRuleBtn").addEventListener("click", () => {
    currentRules.push({
      id: "rule_" + Date.now(),
      name: `自定义分支 #${currentRules.length + 1}`,
      enabled: true,
      matchType: "keywords",
      matchScope: "strip_code",
      pattern: "",
      excludePattern: "",
      action: "inject_hold",
      targetStep: 1,
      template:
        "检测到上一轮回复包含 `{{matched}}`：\n> {{snippet}}\n\n请针对该问题进行修正并给出完整输出。"
    });
    renderRulesEditor();
  });

  document.getElementById("runTestBtn").addEventListener("click", runSandboxTest);

  document.getElementById("resetQueueIdx").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.storage.local.set({ queueIndex: 0 }, () => {
      document.getElementById("queueIdxLabel").textContent = "0";
      showToast("队列游标已重置为第 1 步");
    });
  });

  document.getElementById("stepNowBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "STEP_NOW" }
    });
    if (res && res.ok) {
      const branched = res.resp && res.resp.branched;
      const approved = res.resp && res.resp.approved;
      const blocked = res.resp && res.resp.blocked;
      if (blocked) {
        showToast(`高危拦截中 [${blocked}]，请先在页面人工确认`, "#f87171");
      } else {
        showToast(
          approved
            ? "已自动点击工具授权按钮"
            : branched
            ? `已命中分支 [${branched}] 并发送追问`
            : "已触发单步推进"
        );
      }
    } else {
      showToast((res && res.error) || "未找到目标 Gemini 页面", "#f87171");
    }
  });

  document
    .getElementById("openSidePanelBtn")
    .addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: "OPEN_SIDEPANEL",
        windowId: activeWindowId
      });
    });

  document.getElementById("exportBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "EXPORT_LOGS" }
    });
    if (!res || !res.ok || !res.resp) {
      showToast("导出失败：未连接到 Gemini 标签页", "#f87171");
      return;
    }
    const blob = new Blob([JSON.stringify(res.resp, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gemini-watcher-log-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("运行日志已导出下载");
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.queueIndex) {
      document.getElementById("queueIdxLabel").textContent = String(
        changes.queueIndex.newValue || 0
      );
    }
    if (changes.enabled) {
      document.getElementById("enabled").checked = Boolean(
        changes.enabled.newValue
      );
    }
    if (changes.autoApproveTools) {
      document.getElementById("autoApproveTools").checked = Boolean(
        changes.autoApproveTools.newValue
      );
    }
  });
});
