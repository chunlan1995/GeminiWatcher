/**
 * GeminiWatcher v2.0.0 4-Tab Console Controller (Popup & SidePanel)
 * - 防抖自动保存（无需滚动找保存按钮）
 * - 多标签 Gemini 会话切换 / 定位 / 一键接管
 * - 可视化队列步骤条、自定义预设管理、折叠式分支规则编辑器
 * - 一键新开会话并无缝续接、GitHub 自更新状态联动
 */

const {
  BUILTIN_PRESETS,
  DEFAULT_CONFIG,
  GENERAL_BRANCH_RULES,
  WATCHDOG_PROFILES,
  DEFAULT_APPROVAL_BLACKLIST_GENERAL,
  DEFAULT_USER_VERIFICATION_KEYWORDS,
  parseCommaTerms,
  parseQueueStepsShared,
  evaluateScopedBranchRules,
  buildScopedTextsFromRawMarkdown
} = globalThis.GW_SHARED;

let activeWindowId = null;
let activeTabId = null;
let activeConvId = "";
let currentRules = [];
let customPresets = [];
let currentEnabled = false;
let currentWatchdogProfile = "balanced";
let currentQueueIndex = 0;
let autoSaveTimer = null;
let isHydrating = false;
const expandedRuleIds = new Set();

function cloneObj(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function showToast(msg, border = "#38bdf8") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.borderColor = border;
  el.style.display = "block";
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.style.display = "none";
  }, 2400);
}

function flashSavedPill() {
  const pill = document.getElementById("savePill");
  if (!pill) return;
  pill.classList.add("show");
  clearTimeout(pill._timer);
  pill._timer = setTimeout(() => pill.classList.remove("show"), 1600);
}

// ==================== Tab 导航 ====================
function switchTab(tabName) {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-pane").forEach((pane) => {
    pane.classList.toggle("active", pane.id === `pane-${tabName}`);
  });
  try {
    localStorage.setItem("gw_popup_active_tab", tabName);
  } catch (_) {}
}

function setDriveModeUI(mode) {
  const clean = mode === "queue" ? "queue" : "loop";
  document.getElementById("mode").value = clean;
  document.getElementById("modeLoopBtn").classList.toggle("active", clean === "loop");
  document.getElementById("modeQueueBtn").classList.toggle("active", clean === "queue");
  document.getElementById("loopField").style.display = clean === "loop" ? "block" : "none";
  document.getElementById("queueField").style.display = clean === "queue" ? "block" : "none";
}

function renderQueueStepPills() {
  const container = document.getElementById("queueStepPills");
  if (!container) return;
  while (container.firstChild) container.removeChild(container.firstChild);
  const steps = parseQueueStepsShared(document.getElementById("queueText").value);
  document.getElementById("queueIdxLabel").textContent = String(
    Math.min(currentQueueIndex + 1, Math.max(1, steps.length))
  );
  if (!steps.length) return;

  steps.forEach((stepText, idx) => {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className =
      "step-pill" +
      (idx < currentQueueIndex
        ? " done"
        : idx === currentQueueIndex
        ? " current"
        : "");
    const shortTitle = stepText.replace(/\s+/g, " ").slice(0, 18);
    pill.textContent = `${idx < currentQueueIndex ? "✓" : idx + 1}. ${shortTitle}${
      stepText.length > 18 ? "…" : ""
    }`;
    pill.title = `点击跳转到第 ${idx + 1} 步：\n${stepText}`;
    pill.addEventListener("click", () => {
      currentQueueIndex = idx;
      chrome.storage.local.set({ queueIndex: idx }, () => {
        renderQueueStepPills();
        showToast(`队列游标已切换到第 ${idx + 1} 步`);
      });
    });
    container.appendChild(pill);
  });
}

function syncSectionVisibility() {
  setDriveModeUI(document.getElementById("mode").value);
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

  // 更新守护 Tab 折叠徽章
  const approveOn = document.getElementById("autoApproveTools").checked;
  const blCount = parseCommaTerms(
    document.getElementById("autoApproveBlacklist").value
  ).length;
  const approveBadge = document.getElementById("approveAccBadge");
  if (approveBadge) {
    approveBadge.textContent = approveOn
      ? `开启 · ${blCount} 黑名单`
      : "已关闭";
  }

  const revOn = document.getElementById("pauseOnUserVerification").checked;
  const revBadge = document.getElementById("reviewAccBadge");
  if (revBadge) {
    revBadge.textContent = revOn ? "已开启" : "已关闭";
  }

  const activeCount = currentRules.filter((r) => r && r.enabled).length;
  const branchBadge = document.getElementById("branchAccBadge");
  if (branchBadge) {
    branchBadge.textContent = document.getElementById("branchingEnabled").checked
      ? `启用 ${activeCount}/${currentRules.length} 条`
      : "已关闭";
  }

  document.querySelectorAll(".profile-card").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.profile === currentWatchdogProfile);
  });
}

// ==================== 预设管理（内置 + 自定义） ====================
function getAllPresetsMap() {
  const map = {};
  for (const p of Object.values(BUILTIN_PRESETS)) {
    map[p.id] = { ...p, builtin: true };
  }
  if (Array.isArray(customPresets)) {
    for (const p of customPresets) {
      if (p && p.id) map[p.id] = { ...p, builtin: false };
    }
  }
  return map;
}

function populatePresetDropdown(selectedId) {
  const sel = document.getElementById("presetSelect");
  while (sel.firstChild) sel.removeChild(sel.firstChild);

  const gBuilt = document.createElement("optgroup");
  gBuilt.label = "内置工程预设";
  for (const preset of Object.values(BUILTIN_PRESETS)) {
    const opt = document.createElement("option");
    opt.value = preset.id;
    opt.textContent = preset.name;
    if (preset.id === selectedId) opt.selected = true;
    gBuilt.appendChild(opt);
  }
  sel.appendChild(gBuilt);

  if (Array.isArray(customPresets) && customPresets.length) {
    const gCustom = document.createElement("optgroup");
    gCustom.label = "我的自定义预设";
    for (const preset of customPresets) {
      const opt = document.createElement("option");
      opt.value = preset.id;
      opt.textContent = `★ ${preset.name}`;
      if (preset.id === selectedId) opt.selected = true;
      gCustom.appendChild(opt);
    }
    sel.appendChild(gCustom);
  }

  updateDeletePresetButton();
}

function updateDeletePresetButton() {
  const pid = document.getElementById("presetSelect").value;
  const delBtn = document.getElementById("deleteCustomPresetBtn");
  const isCustom = !BUILTIN_PRESETS[pid] && customPresets.some((p) => p.id === pid);
  delBtn.style.display = isCustom ? "inline-block" : "none";
}

// ==================== 折叠式分支规则编辑器 ====================
const SCOPE_SHORT = {
  full: "全文",
  strip_code: "正文",
  code_only: "代码",
  tail_only: "末尾"
};
const ACTION_SHORT = {
  inject_hold: "原地修正",
  pause_checkpoint: "人工核验",
  inject_advance: "推进+1",
  goto_step: "跳步",
  stop: "停机"
};

function renderRulesEditor() {
  const container = document.getElementById("rulesContainer");
  while (container.firstChild) container.removeChild(container.firstChild);

  if (!currentRules.length) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.textContent = "暂无分支规则，点击上方「+ 新增分支规则」创建。";
    container.appendChild(empty);
    syncSectionVisibility();
    return;
  }

  currentRules.forEach((rule, idx) => {
    const ruleKey = rule.id || `idx_${idx}`;
    const isExpanded = expandedRuleIds.has(ruleKey);
    const card = document.createElement("div");
    card.className =
      "rule-card" +
      (rule.enabled ? "" : " disabled") +
      (isExpanded ? " expanded" : "");

    // 紧凑一行摘要
    const summary = document.createElement("div");
    summary.className = "rule-summary";

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = Boolean(rule.enabled);
    chk.addEventListener("click", (e) => e.stopPropagation());
    chk.addEventListener("change", () => {
      rule.enabled = chk.checked;
      card.classList.toggle("disabled", !rule.enabled);
      syncSectionVisibility();
      scheduleAutoSave();
    });

    const nameSpan = document.createElement("span");
    nameSpan.className = "rule-name-text";
    nameSpan.textContent = rule.name || "未命名规则";

    const scopeTag = document.createElement("span");
    scopeTag.className = "rule-tag";
    scopeTag.textContent = SCOPE_SHORT[rule.matchScope || "full"] || "全文";

    const actionTag = document.createElement("span");
    actionTag.className = "rule-tag";
    actionTag.textContent = ACTION_SHORT[rule.action || "inject_hold"] || "修正";

    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "mini-btn";
    upBtn.textContent = "↑";
    upBtn.title = "提高优先级";
    upBtn.disabled = idx === 0;
    upBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (idx === 0) return;
      [currentRules[idx - 1], currentRules[idx]] = [
        currentRules[idx],
        currentRules[idx - 1]
      ];
      renderRulesEditor();
      scheduleAutoSave();
    });

    const toggleExpandBtn = document.createElement("button");
    toggleExpandBtn.type = "button";
    toggleExpandBtn.className = "mini-btn";
    toggleExpandBtn.textContent = isExpanded ? "收起" : "编辑";

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "mini-btn danger";
    delBtn.textContent = "删";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      currentRules.splice(idx, 1);
      expandedRuleIds.delete(ruleKey);
      renderRulesEditor();
      scheduleAutoSave();
    });

    const flipExpand = () => {
      if (expandedRuleIds.has(ruleKey)) {
        expandedRuleIds.delete(ruleKey);
      } else {
        expandedRuleIds.add(ruleKey);
      }
      card.classList.toggle("expanded", expandedRuleIds.has(ruleKey));
      toggleExpandBtn.textContent = expandedRuleIds.has(ruleKey) ? "收起" : "编辑";
    };

    summary.addEventListener("click", flipExpand);
    toggleExpandBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      flipExpand();
    });

    summary.append(chk, nameSpan, scopeTag, actionTag, upBtn, toggleExpandBtn, delBtn);

    // 展开后的完整编辑表单
    const details = document.createElement("div");
    details.className = "rule-details";

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = rule.name || "";
    nameInput.placeholder = "规则名称";
    nameInput.addEventListener("input", () => {
      rule.name = nameInput.value;
      nameSpan.textContent = rule.name || "未命名规则";
      scheduleAutoSave();
    });

    const metaRow = document.createElement("div");
    metaRow.className = "row2";

    const typeSel = document.createElement("select");
    [
      { val: "keywords", label: "匹配: 任一关键词" },
      { val: "all_keywords", label: "匹配: 同时含全部词" },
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
      { val: "full", label: "作用域: 全文" },
      { val: "strip_code", label: "作用域: 仅正文" },
      { val: "code_only", label: "作用域: 仅代码块" },
      { val: "tail_only", label: "作用域: 末尾结论区" }
    ].forEach((opt) => {
      const o = document.createElement("option");
      o.value = opt.val;
      o.textContent = opt.label;
      if ((rule.matchScope || "full") === opt.val) o.selected = true;
      scopeSel.appendChild(o);
    });
    scopeSel.addEventListener("change", () => {
      rule.matchScope = scopeSel.value;
      scopeTag.textContent = SCOPE_SHORT[rule.matchScope] || "全文";
      scheduleAutoSave();
    });
    metaRow.append(typeSel, scopeSel);

    const patternInput = document.createElement("input");
    patternInput.type = "text";
    patternInput.value = rule.pattern || "";
    patternInput.placeholder =
      rule.matchType === "regex" ? "正则表达式..." : "正向关键词（逗号分隔）";
    typeSel.addEventListener("change", () => {
      rule.matchType = typeSel.value;
      patternInput.placeholder =
        rule.matchType === "regex" ? "正则表达式..." : "正向关键词（逗号分隔）";
      scheduleAutoSave();
    });
    patternInput.addEventListener("input", () => {
      rule.pattern = patternInput.value;
      scheduleAutoSave();
    });

    const excludeInput = document.createElement("input");
    excludeInput.type = "text";
    excludeInput.value = rule.excludePattern || "";
    excludeInput.placeholder = "负向豁免词（可选，如: Build succeeded, 编译通过）";
    excludeInput.addEventListener("input", () => {
      rule.excludePattern = excludeInput.value;
      scheduleAutoSave();
    });

    const actionRow = document.createElement("div");
    actionRow.style.display = "flex";
    actionRow.style.gap = "6px";

    const actionSel = document.createElement("select");
    actionSel.style.flex = "1";
    [
      { val: "inject_hold", label: "动作: 原地追问修正 (不跳步)" },
      { val: "pause_checkpoint", label: "动作: 挂起等待人工核验 (WAIT_REVIEW)" },
      { val: "inject_advance", label: "动作: 发送模板并推进下一步 (+1)" },
      { val: "goto_step", label: "动作: 发送模板并跳至指定步号" },
      { val: "stop", label: "动作: 立即熔断停机" }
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
    stepInput.style.width = "64px";
    stepInput.style.flex = "0 0 64px";
    stepInput.value = String(rule.targetStep || 1);
    stepInput.style.display = rule.action === "goto_step" ? "block" : "none";

    const needsTemplate =
      rule.action !== "stop" && rule.action !== "pause_checkpoint";
    const tplInput = document.createElement("textarea");
    tplInput.rows = 2;
    tplInput.value = rule.template || "";
    tplInput.placeholder = "追问模板，支持 {{matched}}、{{snippet}}、{{step}}";
    tplInput.style.display = needsTemplate ? "block" : "none";

    actionSel.addEventListener("change", () => {
      rule.action = actionSel.value;
      actionTag.textContent = ACTION_SHORT[rule.action] || "修正";
      stepInput.style.display = rule.action === "goto_step" ? "block" : "none";
      tplInput.style.display =
        rule.action !== "stop" && rule.action !== "pause_checkpoint"
          ? "block"
          : "none";
      scheduleAutoSave();
    });
    stepInput.addEventListener("input", () => {
      rule.targetStep = Math.max(1, Number(stepInput.value) || 1);
      scheduleAutoSave();
    });
    tplInput.addEventListener("input", () => {
      rule.template = tplInput.value;
      scheduleAutoSave();
    });

    actionRow.append(actionSel, stepInput);
    details.append(nameInput, metaRow, patternInput, excludeInput, actionRow, tplInput);
    card.append(summary, details);
    container.appendChild(card);
  });

  syncSectionVisibility();
}

// ==================== 沙盒测试 ====================
function runSandboxTest() {
  const out = document.getElementById("testResultBox");
  out.style.display = "block";
  const raw = (document.getElementById("testSampleInput").value || "").trim();
  if (!raw) {
    out.style.color = "#fbbf24";
    out.textContent = "请先粘贴一段模拟的 Gemini 回复文本。";
    return;
  }

  const stopTerms = parseCommaTerms(document.getElementById("stopKeywords").value);
  for (const kw of stopTerms) {
    if (raw.includes(kw)) {
      out.style.color = "#4ade80";
      out.textContent = `✅ 命中全局完成标志词 [${kw}] -> 直接优雅停机。`;
      return;
    }
  }

  const scoped = buildScopedTextsFromRawMarkdown(raw);
  const evalRes = evaluateScopedBranchRules(
    scoped,
    currentRules,
    currentQueueIndex + 1,
    1
  );

  const notes = (evalRes.exempted || []).map(
    (ex) => `🛡️ 规则 [${ex.ruleName}] 因命中豁免词 "${ex.exemptedBy}" 被放行`
  );
  if (evalRes.regexErrors.length) {
    out.style.color = "#f87171";
    out.textContent = `❌ 正则语法错误 (${evalRes.regexErrors[0].ruleName}): ${evalRes.regexErrors[0].error}`;
    return;
  }
  if (!document.getElementById("branchingEnabled").checked) {
    out.style.color = "#94a3b8";
    out.textContent = "ℹ️ 分支路由当前已关闭，将直接按主线推进。";
    return;
  }
  if (evalRes.match) {
    const bm = evalRes.match;
    out.style.color = "#38bdf8";
    const lines = [
      ...notes,
      `🎯 命中规则: [${bm.ruleName}] (${bm.matchScope}: "${bm.matched}")`,
      `⚡ 动作: ${ACTION_SHORT[bm.action] || bm.action}`
    ];
    if (bm.action !== "stop" && bm.action !== "pause_checkpoint") {
      lines.push(`--- 实际发送 ---\n${bm.prompt}`);
    }
    out.textContent = lines.join("\n");
    return;
  }
  out.style.color = "#a3e635";
  out.textContent = [...notes, "➡️ 未命中拦截规则，将正常推进下一条主线指令。"].join(
    "\n"
  );
}

// ==================== 表单读写 & 防抖自动保存 ====================
function applyPresetObjectToForm(preset) {
  setDriveModeUI(preset.mode || "queue");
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

  if (preset.watchdogProfile && WATCHDOG_PROFILES[preset.watchdogProfile]) {
    applyWatchdogProfile(preset.watchdogProfile, false);
  }
  if (preset.stalledSec) document.getElementById("stalledSec").value = preset.stalledSec;
  if (preset.toolStalledSec)
    document.getElementById("toolStalledSec").value = preset.toolStalledSec;
  if (typeof preset.autoApproveTools === "boolean")
    document.getElementById("autoApproveTools").checked = preset.autoApproveTools;
  if (preset.autoApprovePriority)
    document.getElementById("autoApprovePriority").value = preset.autoApprovePriority;
  if (typeof preset.autoApproveWhenPaused === "boolean")
    document.getElementById("autoApproveWhenPaused").checked =
      preset.autoApproveWhenPaused;
  if (typeof preset.autoApproveBlacklistEnabled === "boolean")
    document.getElementById("autoApproveBlacklistEnabled").checked =
      preset.autoApproveBlacklistEnabled;
  if (typeof preset.autoApproveBlacklist === "string")
    document.getElementById("autoApproveBlacklist").value =
      preset.autoApproveBlacklist;
  if (typeof preset.pauseOnUserVerification === "boolean")
    document.getElementById("pauseOnUserVerification").checked =
      preset.pauseOnUserVerification;
  if (typeof preset.reviewModalPopupEnabled === "boolean")
    document.getElementById("reviewModalPopupEnabled").checked =
      preset.reviewModalPopupEnabled;
  if (typeof preset.userVerificationKeywords === "string")
    document.getElementById("userVerificationKeywords").value =
      preset.userVerificationKeywords;
  if (typeof preset.autoMountToolsEnabled === "boolean")
    document.getElementById("autoMountToolsEnabled").checked =
      preset.autoMountToolsEnabled;
  if (typeof preset.autoMountToolsList === "string")
    document.getElementById("autoMountToolsList").value = preset.autoMountToolsList;
  if (preset.autoMountToolsScope)
    document.getElementById("autoMountToolsScope").value = preset.autoMountToolsScope;
  if (typeof preset.autoMountPrefillManual === "boolean")
    document.getElementById("autoMountPrefillManual").checked =
      preset.autoMountPrefillManual;

  currentRules = cloneObj(preset.branchRules || GENERAL_BRANCH_RULES);
  renderRulesEditor();
  renderQueueStepPills();
  syncSectionVisibility();
}

function applyWatchdogProfile(profileId, triggerSave = true) {
  const prof = WATCHDOG_PROFILES[profileId];
  if (!prof) return;
  currentWatchdogProfile = prof.id;
  document.getElementById("silenceMs").value = prof.silenceMs;
  document.getElementById("stalledSec").value = prof.stalledSec;
  document.getElementById("toolStalledSec").value = prof.toolStalledSec;
  document.getElementById("compactingStalledSec").value = prof.compactingStalledSec;
  document.getElementById("maxDeadlockStrikes").value = prof.maxDeadlockStrikes;
  syncSectionVisibility();
  if (triggerSave) {
    saveFormNow();
    showToast(`已切换情景模式：${prof.name}`);
  }
}

function buildFormPatch() {
  return {
    lockToSession: document.getElementById("lockToSession").checked,
    autoApproveTools: document.getElementById("autoApproveTools").checked,
    autoApprovePriority: document.getElementById("autoApprovePriority").value,
    autoApproveWhenPaused: document.getElementById("autoApproveWhenPaused").checked,
    autoApproveBlacklistEnabled: document.getElementById(
      "autoApproveBlacklistEnabled"
    ).checked,
    autoApproveBlacklist: document
      .getElementById("autoApproveBlacklist")
      .value.trim(),
    autoMountToolsEnabled: document.getElementById("autoMountToolsEnabled").checked,
    autoMountToolsList: document.getElementById("autoMountToolsList").value.trim(),
    autoMountToolsScope: document.getElementById("autoMountToolsScope").value,
    autoMountPrefillManual: document.getElementById("autoMountPrefillManual").checked,
    activePresetId: document.getElementById("presetSelect").value,
    customPresets: cloneObj(customPresets),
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
    pauseOnImageArtifact: document.getElementById("pauseOnImageArtifact").checked,
    maxConsecutiveBranchHits: Math.max(
      1,
      Number(document.getElementById("maxConsecutiveBranchHits").value) || 3
    ),
    branchRules: cloneObj(currentRules),
    periodicAnchorEnabled: document.getElementById("periodicAnchorEnabled").checked,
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
    handoffAutoSend: document.getElementById("handoffAutoSend").checked,
    stopKeywords: document.getElementById("stopKeywords").value.trim(),
    watchdogProfile: currentWatchdogProfile,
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
    userTypingGuardEnabled: document.getElementById("userTypingGuardEnabled").checked,
    audioKeepAlive: document.getElementById("audioKeepAlive").checked,
    autoReloadOnStall: document.getElementById("autoReloadOnStall").checked,
    notifyOnEvents: document.getElementById("notifyOnEvents").checked,
    soundAlertEnabled: document.getElementById("soundAlertEnabled").checked,
    githubAutoCheckUpdate: document.getElementById("githubAutoCheckUpdate").checked,
    githubAutoSyncRules: document.getElementById("githubAutoSyncRules").checked
  };
}

function saveFormNow() {
  if (isHydrating) return;
  clearTimeout(autoSaveTimer);
  const patch = buildFormPatch();
  chrome.storage.local.set(patch, () => {
    flashSavedPill();
  });
}

function scheduleAutoSave(delayMs = 380) {
  if (isHydrating) return;
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(saveFormNow, delayMs);
}

function loadForm() {
  isHydrating = true;
  const manifestVer = chrome.runtime.getManifest().version || "2.0.0";
  document.getElementById("versionTag").textContent = `v${manifestVer}`;

  chrome.storage.local.get(null, (raw) => {
    const cfg = { ...DEFAULT_CONFIG, ...(raw || {}) };
    currentEnabled = Boolean(cfg.enabled);
    currentQueueIndex = Number(cfg.queueIndex) || 0;
    currentWatchdogProfile = cfg.watchdogProfile || "balanced";
    customPresets = Array.isArray(cfg.customPresets) ? cloneObj(cfg.customPresets) : [];

    populatePresetDropdown(cfg.activePresetId || "default_general");
    document.getElementById("lockToSession").checked = cfg.lockToSession !== false;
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

    setDriveModeUI(cfg.mode || "loop");
    document.getElementById("loopPrompt").value = cfg.loopPrompt || "";
    document.getElementById("queueText").value = cfg.queueText || "";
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
    renderQueueStepPills();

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
    document.getElementById("handoffAutoSend").checked = Boolean(
      cfg.handoffAutoSend
    );

    document.getElementById("stopKeywords").value = cfg.stopKeywords || "";
    document.getElementById("silenceMs").value = cfg.silenceMs || 3500;
    document.getElementById("maxReplies").value = cfg.maxReplies || 25;
    document.getElementById("stalledSec").value = cfg.stalledSec || 75;
    document.getElementById("toolStalledSec").value = cfg.toolStalledSec || 360;
    document.getElementById("compactingStalledSec").value =
      cfg.compactingStalledSec || 240;
    document.getElementById("maxDeadlockStrikes").value =
      cfg.maxDeadlockStrikes || 2;
    document.getElementById("userTypingGuardEnabled").checked =
      cfg.userTypingGuardEnabled !== false;
    document.getElementById("audioKeepAlive").checked =
      cfg.audioKeepAlive !== false;
    document.getElementById("autoReloadOnStall").checked =
      cfg.autoReloadOnStall !== false;
    document.getElementById("notifyOnEvents").checked =
      cfg.notifyOnEvents !== false;
    document.getElementById("soundAlertEnabled").checked =
      cfg.soundAlertEnabled !== false;
    document.getElementById("githubAutoCheckUpdate").checked =
      cfg.githubAutoCheckUpdate !== false;
    document.getElementById("githubAutoSyncRules").checked =
      cfg.githubAutoSyncRules !== false;

    renderGitHubUpdateStatus(raw && raw.githubUpdateState, raw && raw.remoteRulesCache);
    syncSectionVisibility();
    isHydrating = false;
  });
}

// ==================== GitHub 更新状态渲染 ====================
function renderGitHubUpdateStatus(upd, rulesCache) {
  const curVer = chrome.runtime.getManifest().version || "2.0.0";
  const strip = document.getElementById("updateStrip");
  const topBtn = document.getElementById("openUpdaterTopBtn");
  const sysBadge = document.getElementById("sysUpdateBadge");
  const sysSum = document.getElementById("sysUpdateSummary");

  if (upd && upd.hasUpdate) {
    strip.style.display = "flex";
    document.getElementById("updateStripText").textContent = `✨ GitHub 新版本 v${upd.remoteVersion} 可用（当前 v${curVer}）`;
    topBtn.classList.add("has-upd");
    topBtn.textContent = `新v${upd.remoteVersion}`;
    sysBadge.textContent = `可更新 -> v${upd.remoteVersion}`;
    sysBadge.style.color = "#93c5fd";
  } else {
    strip.style.display = "none";
    topBtn.classList.remove("has-upd");
    topBtn.textContent = "更新";
    sysBadge.textContent = `已是最新 v${curVer}`;
    sysBadge.style.color = "#86efac";
  }

  const ruleText =
    rulesCache && rulesCache.syncedAt
      ? `云端规则已同步 (${new Date(rulesCache.syncedAt).toLocaleTimeString().slice(0, 5)})`
      : "使用内置选择器基线";
  const chkText =
    upd && upd.checkedAt
      ? `上次检查 ${new Date(upd.checkedAt).toLocaleTimeString().slice(0, 5)}`
      : "尚未检查";
  sysSum.textContent = `${chkText} · ${ruleText}。点击下方按钮可直接从 GitHub 原地更新并重载，免 git pull。`;
}

// ==================== 遥测与多标签会话列表轮询 ====================
function phasePillColor(phase) {
  switch (phase) {
    case "BLOCKED":
      return "#dc2626";
    case "DEADLOCKED":
      return "#e11d48";
    case "WAIT_REVIEW":
    case "WAIT_APPROVAL":
      return "#d97706";
    case "STREAMING":
      return "#d97706";
    case "THINKING":
      return "#0891b2";
    case "COMPACTING":
      return "#7c3aed";
    case "USER_TYPING":
      return "#0284c7";
    case "IDLE":
    case "COMPLETED":
      return "#16a34a";
    case "OBSERVE_ONLY":
      return "#0f766e";
    default:
      return "#334155";
  }
}

async function pollSessionsAndTelemetry() {
  try {
    const [telRes, sessRes] = await Promise.all([
      chrome.runtime.sendMessage({ type: "GET_ACTIVE_TELEMETRY" }),
      chrome.runtime.sendMessage({ type: "GET_ALL_GEMINI_SESSIONS" })
    ]);

    if (telRes && telRes.ok) {
      activeWindowId = telRes.windowId;
      activeTabId = telRes.tabId;
      activeConvId = telRes.convId || "";

      const t = telRes.telemetry;
      const heroBtn = document.getElementById("heroToggleBtn");
      const isBoundHere =
        !telRes.lockToSession ||
        !telRes.boundTabId ||
        telRes.boundTabId === telRes.tabId;

      if (!currentEnabled) {
        heroBtn.className = "hero-btn";
        heroBtn.textContent = telRes.lockToSession
          ? "▶ 锁定当前页并启动自动推进"
          : "▶ 启动全局自动推进";
      } else if (!isBoundHere) {
        heroBtn.className = "hero-btn takeover";
        heroBtn.textContent = "🔒 接管主推进锁定到此标签页";
      } else {
        heroBtn.className = "hero-btn running";
        heroBtn.textContent = "⏸ 暂停自动推进";
      }

      if (t) {
        const displayPhase = t.blockedApprovalKeyword
          ? "BLOCKED"
          : currentEnabled && !t.sessionAuthorized
          ? "OBSERVE_ONLY"
          : t.phase || "IDLE";
        const pill = document.getElementById("livePhase");
        pill.textContent = displayPhase;
        pill.style.background = phasePillColor(displayPhase);

        document.getElementById("liveDetail").textContent =
          t.blockedApprovalKeyword
            ? `🛑 高危拦截 [${t.blockedApprovalKeyword}]，请人工确认`
            : t.phaseDetail || "就绪";

        const netEl = document.getElementById("liveNet");
        const netOk = t.browserOnline && t.probeOnline;
        netEl.textContent = netOk
          ? `● 在线 (${t.probeRttMs || 0}ms)`
          : "● 网络异常";
        netEl.style.color = netOk ? "#4ade80" : "#f87171";

        // Token 水位条
        const limit =
          Math.max(
            20000,
            Number(document.getElementById("tokenHandoffLimit").value) || 110000
          );
        const est = Number(t.estTokens) || 0;
        const pct = Math.min(100, Math.round((est / limit) * 100));
        const kTok = est >= 1000 ? `${(est / 1000).toFixed(1)}k` : String(est);
        document.getElementById("liveTokenText").textContent = `${kTok} / ${Math.round(
          limit / 1000
        )}k Tok (${pct}%)`;
        const fill = document.getElementById("liveTokenFill");
        fill.style.width = `${pct}%`;
        fill.style.background =
          pct >= 85 ? "#ef4444" : pct >= 60 ? "#f59e0b" : "#22c55e";

        document.getElementById("liveCtx").textContent = `U:${t.userCount || 0} / M:${
          t.modelCount || 0
        }`;
        document.getElementById("liveProg").textContent =
          t.mode === "queue"
            ? `队列 ${t.queueIndex || 0}/${t.queueTotal || 0}`
            : `${t.replyCount || 0}/${t.maxReplies || 25} 轮`;

        const subTag =
          t.execSubstate === "COMPACTING"
            ? " [压缩]"
            : t.execSubstate === "TOOL_OR_THINKING"
            ? " [思考/工具]"
            : "";
        document.getElementById("liveUp").textContent = `${
          t.upstreamState || "IDLE"
        }${subTag}`;

        const appEl = document.getElementById("liveApproval");
        if (t.blockedApprovalKeyword) {
          appEl.style.color = "#f87171";
          appEl.textContent = `🛑 拦:${t.blockedApprovalKeyword}`;
        } else {
          appEl.style.color = "#4ade80";
          appEl.textContent = `${t.approvalCount || 0} 次`;
        }

        document.getElementById("livePreview").textContent =
          t.latestModelPreview || "暂无模型回复摘要...";

        // 告警卡片联动
        document.getElementById("remoteBlockedBox").style.display =
          t.blockedApprovalKeyword ? "flex" : "none";
        if (t.blockedApprovalKeyword) {
          document.getElementById(
            "remoteBlockedTitle"
          ).textContent = `🛑 高危拦截命中「${t.blockedApprovalKeyword}」`;
        }

        const dlBox = document.getElementById("remoteDeadlockBox");
        if (t.phase === "DEADLOCKED") {
          dlBox.style.display = "flex";
          document.getElementById(
            "remoteDeadlockTitle"
          ).textContent = `🚨 会话死锁熔断 (连续 ${t.deadlockStrikes || 2} 次零进展)`;
          document.getElementById("remoteDeadlockDesc").textContent =
            t.deadlockReason || "建议点击「一键新开续接」无缝迁移到干净会话。";
        } else {
          dlBox.style.display = "none";
        }

        const revBox = document.getElementById("remoteReviewBox");
        const revExcerpt = document.getElementById("remoteReviewExcerpt");
        if (t.phase === "WAIT_REVIEW") {
          revBox.style.display = "flex";
          document.getElementById("remoteReviewTitle").textContent = `🔍 ${
            t.reviewReason || "待人工核验"
          }`;
          if (t.reviewExcerpt) {
            revExcerpt.style.display = "block";
            revExcerpt.textContent = t.reviewExcerpt;
          } else {
            revExcerpt.style.display = "none";
          }
        } else {
          revBox.style.display = "none";
        }
      }
    }

    if (sessRes && sessRes.ok) {
      renderSessionsList(sessRes.sessions || []);
    }
  } catch (_) {}
}

function renderSessionsList(sessions) {
  const listEl = document.getElementById("sessionsList");
  document.getElementById("sessionCountBadge").textContent = String(sessions.length);
  while (listEl.firstChild) listEl.removeChild(listEl.firstChild);

  if (!sessions.length) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.textContent = "尚未打开任何 gemini.google.com 会话标签页";
    listEl.appendChild(empty);
    return;
  }

  for (const s of sessions) {
    const row = document.createElement("div");
    row.className = "session-row" + (s.isBound ? " bound" : "");

    const meta = document.createElement("div");
    meta.className = "session-meta";

    const title = document.createElement("div");
    title.className = "session-title";
    title.textContent = `${s.isBound ? "🔒 " : s.active ? "● " : ""}${s.title}`;

    const t = s.telemetry || {};
    const phase = t.blockedApprovalKeyword
      ? "BLOCKED"
      : t.phase || "UNSYNCED";
    const tok =
      t.estTokens >= 1000
        ? `${(t.estTokens / 1000).toFixed(1)}kT`
        : `${t.estTokens || 0}T`;
    const sub = document.createElement("div");
    sub.className = "session-sub";
    sub.textContent = `${phase} · ${tok} · ${
      s.convId ? s.convId.slice(0, 8) : "新对话"
    }`;

    meta.append(title, sub);

    const btns = document.createElement("div");
    btns.className = "session-btns";

    const jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.className = "mini-btn";
    jumpBtn.textContent = "定位";
    jumpBtn.addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: "FOCUS_GEMINI_TAB",
        tabId: s.tabId
      });
    });

    const lockBtn = document.createElement("button");
    lockBtn.type = "button";
    lockBtn.className = s.isBound ? "mini-btn accent" : "mini-btn";
    lockBtn.textContent = s.isBound ? "已锁" : "锁定";
    lockBtn.disabled = s.isBound;
    lockBtn.addEventListener("click", async () => {
      const res = await chrome.runtime.sendMessage({
        type: "BIND_SESSION_TO_ACTIVE_TAB",
        tabId: s.tabId
      });
      if (res && res.ok) {
        showToast(`已锁定到「${s.title.slice(0, 14)}」`);
        pollSessionsAndTelemetry();
      }
    });

    btns.append(jumpBtn, lockBtn);
    row.append(meta, btns);
    listEl.appendChild(row);
  }
}

// ==================== 一键新开续接流程 ====================
async function triggerSeamlessMigration(reason = "主动长对话换窗续接") {
  const res = await chrome.runtime.sendMessage({
    type: "DISPATCH_TO_GEMINI_TAB",
    payload: { action: "GET_SESSION_HANDOFF", reason }
  });
  const text = res && res.ok && res.resp && res.resp.text;
  if (!text) {
    showToast("未连接到当前 Gemini 页面，将直接打开新会话", "#fbbf24");
    await chrome.runtime.sendMessage({ type: "OPEN_NEW_GEMINI_SESSION" });
    return;
  }

  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {}

  const autoSend = document.getElementById("handoffAutoSend").checked;
  const openRes = await chrome.runtime.sendMessage({
    type: "OPEN_NEW_SESSION_AND_HANDOFF",
    handoffText: text,
    autoSend,
    bindNewTab: true,
    enableAfterHandoff: currentEnabled
  });
  if (openRes && openRes.ok) {
    showToast(
      autoSend
        ? "已新开会话并绑定，将自动挂载工具并发送续接单！"
        : "已新开会话并绑定，将自动预填续接单供你核对发送！",
      "#22c55e"
    );
  }
}

// ==================== 事件绑定 ====================
document.addEventListener("DOMContentLoaded", () => {
  try {
    const lastTab = localStorage.getItem("gw_popup_active_tab");
    if (lastTab && ["monitor", "drive", "guard", "system"].includes(lastTab)) {
      switchTab(lastTab);
    }
  } catch (_) {}

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  loadForm();
  pollSessionsAndTelemetry();
  setInterval(pollSessionsAndTelemetry, 1800);

  // 自动保存监听：所有输入与开关变更自动落盘
  const immediateSaveIds = [
    "lockToSession",
    "autoApproveTools",
    "autoApprovePriority",
    "autoApproveWhenPaused",
    "autoApproveBlacklistEnabled",
    "autoMountToolsEnabled",
    "autoMountToolsScope",
    "autoMountPrefillManual",
    "branchingEnabled",
    "pauseOnUserVerification",
    "reviewModalPopupEnabled",
    "pauseOnImageArtifact",
    "periodicAnchorEnabled",
    "tokenHandoffEnabled",
    "handoffAutoSend",
    "userTypingGuardEnabled",
    "audioKeepAlive",
    "autoReloadOnStall",
    "notifyOnEvents",
    "soundAlertEnabled",
    "githubAutoCheckUpdate",
    "githubAutoSyncRules"
  ];
  immediateSaveIds.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("change", () => {
      syncSectionVisibility();
      saveFormNow();
    });
  });

  const debouncedInputIds = [
    "loopPrompt",
    "queueText",
    "stopKeywords",
    "autoMountToolsList",
    "autoApproveBlacklist",
    "userVerificationKeywords",
    "maxConsecutiveBranchHits",
    "periodicAnchorInterval",
    "periodicAnchorText",
    "tokenHandoffLimit",
    "tokenHandoffPrompt",
    "silenceMs",
    "maxReplies",
    "stalledSec",
    "toolStalledSec",
    "compactingStalledSec",
    "maxDeadlockStrikes"
  ];
  debouncedInputIds.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("input", () => {
      if (id === "queueText") renderQueueStepPills();
      if (id === "autoApproveBlacklist") syncSectionVisibility();
      scheduleAutoSave();
    });
  });

  // 模式切换
  document.getElementById("modeLoopBtn").addEventListener("click", () => {
    setDriveModeUI("loop");
    saveFormNow();
  });
  document.getElementById("modeQueueBtn").addEventListener("click", () => {
    setDriveModeUI("queue");
    renderQueueStepPills();
    saveFormNow();
  });

  // 看门狗情景预设
  document.querySelectorAll(".profile-card").forEach((btn) => {
    btn.addEventListener("click", () => applyWatchdogProfile(btn.dataset.profile, true));
  });

  // Hero 启停/接管按钮
  document.getElementById("heroToggleBtn").addEventListener("click", async () => {
    const telRes = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_TELEMETRY" });
    const isBoundHere =
      !telRes ||
      !telRes.lockToSession ||
      !telRes.boundTabId ||
      telRes.boundTabId === telRes.tabId;

    if (currentEnabled && !isBoundHere && telRes && telRes.tabId) {
      await chrome.runtime.sendMessage({
        type: "BIND_SESSION_TO_ACTIVE_TAB",
        tabId: telRes.tabId,
        enable: true
      });
      showToast("已接管主推进锁定到当前页");
      pollSessionsAndTelemetry();
      return;
    }

    const next = !currentEnabled;
    if (next && telRes && telRes.tabId && document.getElementById("lockToSession").checked) {
      await chrome.runtime.sendMessage({
        type: "BIND_SESSION_TO_ACTIVE_TAB",
        tabId: telRes.tabId,
        enable: true
      });
    } else {
      await chrome.storage.local.set({ enabled: next });
    }
    currentEnabled = next;
    showToast(next ? "自动推进已启动" : "自动推进已暂停");
    pollSessionsAndTelemetry();
  });

  // 快捷工具栏
  document.getElementById("stepNowBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "STEP_NOW" }
    });
    if (res && res.ok) {
      const r = res.resp || {};
      if (r.blocked) showToast(`高危拦截中 [${r.blocked}]`, "#ef4444");
      else if (r.approved) showToast("已自动点击工具授权");
      else if (r.branched) showToast(`命中分支 [${r.branched}]`);
      else showToast("已触发单步推进");
    } else {
      showToast((res && res.error) || "未找到 Gemini 页面", "#ef4444");
    }
  });

  document
    .getElementById("migrateSessionBtn")
    .addEventListener("click", () => triggerSeamlessMigration("主动长对话换窗续接"));

  document
    .getElementById("deadlockMigrateBtn")
    .addEventListener("click", () => triggerSeamlessMigration("会话死锁熔断迁移"));

  async function copyCurrentHandoff() {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "GET_SESSION_HANDOFF" }
    });
    const text = res && res.ok && res.resp && res.resp.text;
    if (!text) {
      showToast("未连接到 Gemini 页面", "#ef4444");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast("已复制长对话续接单到剪贴板", "#22c55e");
    } catch (_) {
      showToast("剪贴板写入受限", "#fbbf24");
    }
  }
  document.getElementById("copyHandoffBtn").addEventListener("click", copyCurrentHandoff);
  document
    .getElementById("remoteCopyHandoffBtn")
    .addEventListener("click", copyCurrentHandoff);

  document.getElementById("mountToolsNowBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "MOUNT_TOOLS_NOW" }
    });
    if (res && res.ok && res.resp && res.resp.ok) {
      showToast(`已挂载: ${(res.resp.mounted || []).map((t) => "@" + t).join(" ")}`);
    } else {
      showToast(
        (res && res.resp && res.resp.error) || "请先在「推进」页配置 @工具名",
        "#fbbf24"
      );
    }
  });

  document
    .getElementById("refreshSessionsBtn")
    .addEventListener("click", pollSessionsAndTelemetry);

  // 预设操作
  document
    .getElementById("presetSelect")
    .addEventListener("change", updateDeletePresetButton);

  document.getElementById("applyPresetBtn").addEventListener("click", () => {
    const pid = document.getElementById("presetSelect").value;
    const preset = getAllPresetsMap()[pid];
    if (!preset) return;
    applyPresetObjectToForm(preset);
    currentQueueIndex = 0;
    chrome.storage.local.set({ queueIndex: 0 }, () => {
      renderQueueStepPills();
      saveFormNow();
      showToast(`已装载预设「${preset.name}」`);
    });
  });

  document.getElementById("saveCustomPresetBtn").addEventListener("click", () => {
    const name = window.prompt("请输入新的自定义预设名称：", "我的专案预设");
    if (!name || !name.trim()) return;
    const cleanName = name.trim().slice(0, 40);
    const id = "custom_" + Date.now();
    const snapshot = buildFormPatch();
    delete snapshot.customPresets;
    delete snapshot.activePresetId;
    customPresets.push({
      id,
      name: cleanName,
      ...snapshot
    });
    populatePresetDropdown(id);
    saveFormNow();
    showToast(`已保存自定义预设「${cleanName}」`, "#22c55e");
  });

  document.getElementById("deleteCustomPresetBtn").addEventListener("click", () => {
    const pid = document.getElementById("presetSelect").value;
    if (BUILTIN_PRESETS[pid]) return;
    customPresets = customPresets.filter((p) => p.id !== pid);
    populatePresetDropdown("default_general");
    saveFormNow();
    showToast("已删除该自定义预设");
  });

  document.getElementById("exportPresetBtn").addEventListener("click", () => {
    const payload = buildFormPatch();
    delete payload.customPresets;
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gemini-watcher-preset-${payload.activePresetId || "custom"}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("预设配置已导出为 JSON");
  });

  document.getElementById("importPresetBtn").addEventListener("click", () => {
    document.getElementById("importPresetFile").click();
  });

  document.getElementById("importPresetFile").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || "{}"));
        applyPresetObjectToForm(parsed);
        saveFormNow();
        showToast("已导入并应用 JSON 配置", "#22c55e");
      } catch (err) {
        showToast("JSON 解析失败: " + err.message, "#ef4444");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });

  // 死锁与核验远程控制
  document
    .getElementById("remoteClearDeadlockBtn")
    .addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: "DISPATCH_TO_GEMINI_TAB",
        payload: { action: "CLEAR_DEADLOCK" }
      });
      showToast("已解除死锁标记");
      pollSessionsAndTelemetry();
    });

  document.getElementById("remoteApproveBtn").addEventListener("click", async () => {
    const note = document.getElementById("remoteReviewNote").value;
    await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "REVIEW_APPROVE", note }
    });
    document.getElementById("remoteReviewNote").value = "";
    showToast("已确认核验通过，继续推进");
  });

  document.getElementById("remoteRejectBtn").addEventListener("click", async () => {
    const note = document.getElementById("remoteReviewNote").value;
    await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "REVIEW_REJECT", note }
    });
    document.getElementById("remoteReviewNote").value = "";
    showToast("已发送批注打回重修", "#f59e0b");
  });

  document
    .getElementById("remoteOpenModalBtn")
    .addEventListener("click", async () => {
      await chrome.runtime.sendMessage({
        type: "DISPATCH_TO_GEMINI_TAB",
        payload: { action: "OPEN_REVIEW_MODAL" }
      });
    });

  // 分支规则与沙盒
  document.getElementById("addRuleBtn").addEventListener("click", () => {
    const id = "rule_" + Date.now();
    currentRules.push({
      id,
      name: `自定义分支 #${currentRules.length + 1}`,
      enabled: true,
      matchType: "keywords",
      matchScope: "strip_code",
      pattern: "",
      excludePattern: "",
      action: "inject_hold",
      targetStep: 1,
      template:
        "检测到上一轮回复包含 `{{matched}}`：\n> {{snippet}}\n\n请针对该问题修正并给出完整输出。"
    });
    expandedRuleIds.add(id);
    renderRulesEditor();
    scheduleAutoSave();
  });

  document.getElementById("runTestBtn").addEventListener("click", runSandboxTest);

  document.getElementById("resetQueueIdx").addEventListener("click", () => {
    currentQueueIndex = 0;
    chrome.storage.local.set({ queueIndex: 0 }, () => {
      renderQueueStepPills();
      showToast("队列游标已重置为第 1 步");
    });
  });

  // 侧边栏与 GitHub 自更新入口
  document.getElementById("openSidePanelBtn").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({
      type: "OPEN_SIDEPANEL",
      windowId: activeWindowId
    });
  });

  const openUpdater = () =>
    chrome.runtime.sendMessage({ type: "OPEN_UPDATER_PAGE" });
  document.getElementById("openUpdaterTopBtn").addEventListener("click", openUpdater);
  document.getElementById("openUpdaterBtn").addEventListener("click", openUpdater);
  document.getElementById("updateStripBtn").addEventListener("click", openUpdater);

  document.getElementById("checkUpdateBtn").addEventListener("click", async () => {
    showToast("正在检查 GitHub 最新版本...");
    const res = await chrome.runtime.sendMessage({
      type: "CHECK_GITHUB_UPDATE",
      force: true
    });
    if (res && res.ok && res.state) {
      chrome.storage.local.get("remoteRulesCache", (d) =>
        renderGitHubUpdateStatus(res.state, d && d.remoteRulesCache)
      );
      showToast(
        res.state.hasUpdate
          ? `发现新版本 v${res.state.remoteVersion}！`
          : `已是最新版本 v${res.state.currentVersion}`,
        res.state.hasUpdate ? "#38bdf8" : "#22c55e"
      );
    } else {
      showToast("检查更新失败: " + ((res && res.error) || "网络异常"), "#ef4444");
    }
  });

  document.getElementById("syncRulesBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "SYNC_REMOTE_RULES" });
    if (res && res.ok) {
      chrome.storage.local.get("githubUpdateState", (d) =>
        renderGitHubUpdateStatus(d && d.githubUpdateState, res.cache)
      );
      showToast("云端选择器规则热同步成功！", "#22c55e");
    } else {
      showToast("同步失败: " + ((res && res.error) || "网络异常"), "#ef4444");
    }
  });

  document.getElementById("resetCountersBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "RESET_COUNTERS" }
    });
    showToast(res && res.ok ? "已重置当前会话计数器" : "未连接到 Gemini 页面");
  });

  document.getElementById("exportBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "EXPORT_LOGS" }
    });
    if (!res || !res.ok || !res.resp) {
      showToast("导出失败：未连接到 Gemini 页面", "#ef4444");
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
      currentQueueIndex = Number(changes.queueIndex.newValue) || 0;
      renderQueueStepPills();
    }
    if (changes.enabled) {
      currentEnabled = Boolean(changes.enabled.newValue);
    }
    if (changes.autoApproveTools) {
      document.getElementById("autoApproveTools").checked = Boolean(
        changes.autoApproveTools.newValue
      );
      syncSectionVisibility();
    }
    if (changes.githubUpdateState || changes.remoteRulesCache) {
      chrome.storage.local.get(["githubUpdateState", "remoteRulesCache"], (d) =>
        renderGitHubUpdateStatus(d.githubUpdateState, d.remoteRulesCache)
      );
    }
  });
});
