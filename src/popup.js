const DEFAULT_BRANCH_RULES = [
  {
    id: "rule_error_fix",
    name: "报错/异常原地修复",
    enabled: true,
    matchType: "keywords",
    pattern:
      "Traceback (most recent call last), SyntaxError:, TypeError:, ReferenceError:, CompilerError, Build failed, 编译失败, 运行报错, fatal error:",
    action: "inject_hold",
    targetStep: 1,
    template:
      "检测到上一轮回复中存在报错或异常（命中 `{{matched}}`）：\n> {{snippet}}\n\n请直接定位根因并输出修复后的完整代码与验证步骤，解决前暂不进入下一阶段。"
  },
  {
    id: "rule_anti_lazy",
    name: "反偷懒省略追责补全",
    enabled: true,
    matchType: "regex",
    pattern:
      "(\\/\\/\\s*\\.\\.\\.\\s*(其余|剩余|省略|略)|#\\s*\\.\\.\\.\\s*(其余|剩余|省略|略)|\\/\\*\\s*\\.\\.\\.\\s*\\*\\/|其余代码保持不变|此处省略具体实现|TODO:\\s*implement)",
    action: "inject_hold",
    targetStep: 1,
    template:
      "检测到上一轮输出包含省略占位符（`{{matched}}`）。请不要省略任何逻辑，直接补全完整、可直接编译运行的实现代码。"
  },
  {
    id: "rule_auto_decide",
    name: "遇到询问方案自动拍板",
    enabled: false,
    matchType: "keywords",
    pattern:
      "请告诉我你的选择, 你更倾向于哪种方案, 请确认是否继续, 需要我先实现哪一个",
    action: "inject_hold",
    targetStep: 1,
    template:
      "请直接采用工程架构最稳健、完整度最高的最优方案立刻执行，无需等待人工二次确认。"
  }
];

const DEFAULT_CONFIG = {
  enabled: false,
  mode: "loop",
  loopPrompt: "请继续推进下一步，保持上下文连贯，直接给出完整具体的实现。",
  queueText:
    "第一步：梳理整体架构与关键边界条件\n---\n第二步：实现核心模块完整代码并自检潜在缺陷\n---\n第三步：补充极端场景容错与验证用例",
  queueIndex: 0,
  branchingEnabled: true,
  maxConsecutiveBranchHits: 3,
  branchRules: DEFAULT_BRANCH_RULES,
  stopKeywords: "[TASK_DONE], [全部完成]",
  silenceMs: 3500,
  maxReplies: 20,
  stalledSec: 75,
  hardFreezeSec: 45,
  retryBeforeReload: 1,
  maxReloads: 5,
  audioKeepAlive: true,
  autoReloadOnStall: true,
  notifyOnEvents: true
};

let activeWindowId = null;
let currentRules = [];

function cloneRules(rules) {
  return JSON.parse(JSON.stringify(Array.isArray(rules) ? rules : DEFAULT_BRANCH_RULES));
}

function showToast(msg, color = "#4ade80") {
  const el = document.getElementById("toast");
  el.style.color = color;
  el.textContent = msg;
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = "";
  }, 2400);
}

function syncModeVisibility() {
  const mode = document.getElementById("mode").value;
  document.getElementById("loopField").style.display = mode === "loop" ? "block" : "none";
  document.getElementById("queueField").style.display = mode === "queue" ? "block" : "none";
}

// ==================== 条件分支规则列表 DOM 渲染 ====================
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

    // 顶部栏：开关 + 规则名 + 上移/删除
    const top = document.createElement("div");
    top.className = "rule-top";

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = Boolean(rule.enabled);
    chk.title = "启用/禁用此分支规则";
    chk.addEventListener("change", () => {
      rule.enabled = chk.checked;
      card.className = rule.enabled ? "rule-card" : "rule-card disabled";
    });

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = rule.name || "";
    nameInput.placeholder = "规则名称 (如: 编译报错修复)";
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
    delBtn.textContent = "删除";
    delBtn.addEventListener("click", () => {
      currentRules.splice(idx, 1);
      renderRulesEditor();
    });

    top.append(chk, nameInput, upBtn, delBtn);

    // 第二行：匹配方式 + 匹配词/正则
    const matchRow = document.createElement("div");
    matchRow.className = "rule-row";

    const typeSel = document.createElement("select");
    [
      { val: "keywords", label: "任一关键词" },
      { val: "all_keywords", label: "同时含关键词" },
      { val: "regex", label: "正则表达式" }
    ].forEach((opt) => {
      const o = document.createElement("option");
      o.value = opt.val;
      o.textContent = opt.label;
      if ((rule.matchType || "keywords") === opt.val) o.selected = true;
      typeSel.appendChild(o);
    });

    const patternInput = document.createElement("input");
    patternInput.type = "text";
    patternInput.value = rule.pattern || "";
    patternInput.placeholder =
      rule.matchType === "regex"
        ? "正则，如: (TypeError|编译失败)"
        : "多个关键词用逗号分隔";

    typeSel.addEventListener("change", () => {
      rule.matchType = typeSel.value;
      patternInput.placeholder =
        rule.matchType === "regex"
          ? "正则，如: (TypeError|编译失败)"
          : "多个关键词用逗号分隔";
    });
    patternInput.addEventListener("input", () => {
      rule.pattern = patternInput.value;
    });

    matchRow.append(typeSel, patternInput);

    // 第三行：命中动作 + 跳转目标步号
    const actionRow = document.createElement("div");
    actionRow.className = "rule-action-row";

    const actionSel = document.createElement("select");
    [
      { val: "inject_hold", label: "动作: 发送此模板并保持当前步骤游标 (原地修正)" },
      { val: "inject_advance", label: "动作: 发送此模板并推进到下一步 (+1)" },
      { val: "goto_step", label: "动作: 发送此模板并跳转至指定队列步号" },
      { val: "stop", label: "动作: 立即停机并发送完成通知" }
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
    stepInput.title = "目标队列步号 (从 1 开始)";
    stepInput.style.display = rule.action === "goto_step" ? "block" : "none";

    const tplInput = document.createElement("textarea");
    tplInput.rows = 2;
    tplInput.value = rule.template || "";
    tplInput.placeholder = "追问话术模板，支持 {{matched}}、{{snippet}}、{{step}}";
    tplInput.style.display = rule.action === "stop" ? "none" : "block";

    actionSel.addEventListener("change", () => {
      rule.action = actionSel.value;
      stepInput.style.display = rule.action === "goto_step" ? "block" : "none";
      tplInput.style.display = rule.action === "stop" ? "none" : "block";
    });

    stepInput.addEventListener("input", () => {
      rule.targetStep = Math.max(1, Number(stepInput.value) || 1);
    });

    tplInput.addEventListener("input", () => {
      rule.template = tplInput.value;
    });

    actionRow.append(actionSel, stepInput);
    card.append(top, matchRow, actionRow, tplInput);
    container.appendChild(card);
  });
}

// ==================== 沙盒规则演练测试器 ====================
function testRulesAgainstSample(sampleText) {
  const out = document.getElementById("testResultBox");
  out.style.display = "block";
  const text = (sampleText || "").trim();
  if (!text) {
    out.style.color = "#fbbf24";
    out.textContent = "请先输入一段用于测试的模拟回复文本。";
    return;
  }

  const stopTerms = (document.getElementById("stopKeywords").value || "")
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const kw of stopTerms) {
    if (text.includes(kw)) {
      out.style.color = "#4ade80";
      out.textContent = `✅ 命中全局终止词 [${kw}] -> 将直接优雅停机。`;
      return;
    }
  }

  if (!document.getElementById("branchingEnabled").checked) {
    out.style.color = "#94a3b8";
    out.textContent = "ℹ️ 条件分支路由开关当前处于关闭状态，将走默认主线指令。";
    return;
  }

  const lower = text.toLowerCase();
  const curStep = (Number(document.getElementById("queueIdxLabel").textContent) || 0) + 1;

  for (const rule of currentRules) {
    if (!rule.enabled || !rule.pattern || !rule.pattern.trim()) continue;
    let hit = null;

    if (rule.matchType === "keywords") {
      const terms = rule.pattern.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
      for (const t of terms) {
        const idx = lower.indexOf(t.toLowerCase());
        if (idx !== -1) {
          hit = {
            matched: text.slice(idx, idx + t.length),
            snippet: text.slice(Math.max(0, idx - 40), Math.min(text.length, idx + t.length + 60)).replace(/\s+/g, " ")
          };
          break;
        }
      }
    } else if (rule.matchType === "all_keywords") {
      const terms = rule.pattern.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
      if (terms.length && terms.every((t) => lower.includes(t.toLowerCase()))) {
        const firstIdx = lower.indexOf(terms[0].toLowerCase());
        hit = {
          matched: terms.join(" + "),
          snippet: text.slice(Math.max(0, firstIdx - 40), Math.min(text.length, firstIdx + 80)).replace(/\s+/g, " ")
        };
      }
    } else if (rule.matchType === "regex") {
      try {
        const raw = rule.pattern.trim();
        const sm = raw.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
        const rx = sm
          ? new RegExp(sm[1], sm[2].replace(/g/g, "") || "i")
          : new RegExp(raw, "i");
        const m = rx.exec(text);
        if (m && m[0]) {
          hit = {
            matched: m[0],
            snippet: text.slice(Math.max(0, m.index - 40), Math.min(text.length, m.index + m[0].length + 60)).replace(/\s+/g, " ")
          };
        }
      } catch (e) {
        out.style.color = "#f87171";
        out.textContent = `❌ 规则 [${rule.name}] 正则语法错误: ${e.message}`;
        return;
      }
    }

    if (hit) {
      out.style.color = "#38bdf8";
      if (rule.action === "stop") {
        out.textContent = `🎯 命中规则 [${rule.name}] (特征: "${hit.matched}")\n动作: 立即停机`;
        return;
      }
      const rendered = (rule.template || "").replace(
        /\{\{\s*(matched|snippet|step|turn|rule)\s*\}\}/g,
        (_f, k) =>
          ({
            matched: hit.matched,
            snippet: hit.snippet,
            step: curStep,
            turn: 1,
            rule: rule.name || ""
          }[k] ?? "")
      );
      const actDesc =
        rule.action === "inject_hold"
          ? "原地修正 (保持步骤游标不变)"
          : rule.action === "inject_advance"
          ? "发送分支话术并推进下一步 (+1)"
          : `发送分支话术并跳转至第 ${rule.targetStep || 1} 步`;
      out.textContent = `🎯 命中规则 [${rule.name}]\n动作: ${actDesc}\n--- 实际将注入的话术 ---\n${rendered}`;
      return;
    }
  }

  out.style.color = "#a3e635";
  out.textContent = "➡️ 未命中任何分支拦截规则，将正常推进下一条主线队列/循环指令。";
}

function loadForm() {
  chrome.storage.local.get(DEFAULT_CONFIG, (cfg) => {
    document.getElementById("enabled").checked = Boolean(cfg.enabled);
    document.getElementById("mode").value = cfg.mode || "loop";
    document.getElementById("loopPrompt").value = cfg.loopPrompt || "";
    document.getElementById("queueText").value = cfg.queueText || "";
    document.getElementById("queueIdxLabel").textContent = String(cfg.queueIndex || 0);
    document.getElementById("branchingEnabled").checked = cfg.branchingEnabled !== false;
    document.getElementById("maxConsecutiveBranchHits").value =
      cfg.maxConsecutiveBranchHits || 3;
    currentRules = cloneRules(
      Array.isArray(cfg.branchRules) ? cfg.branchRules : DEFAULT_BRANCH_RULES
    );
    renderRulesEditor();

    document.getElementById("stopKeywords").value = cfg.stopKeywords || "";
    document.getElementById("silenceMs").value = cfg.silenceMs || 3500;
    document.getElementById("maxReplies").value = cfg.maxReplies || 20;
    document.getElementById("stalledSec").value = cfg.stalledSec || 75;
    document.getElementById("maxReloads").value = cfg.maxReloads || 5;
    document.getElementById("audioKeepAlive").checked = cfg.audioKeepAlive !== false;
    document.getElementById("autoReloadOnStall").checked = cfg.autoReloadOnStall !== false;
    document.getElementById("notifyOnEvents").checked = cfg.notifyOnEvents !== false;
    syncModeVisibility();
  });
}

function saveForm() {
  const patch = {
    enabled: document.getElementById("enabled").checked,
    mode: document.getElementById("mode").value,
    loopPrompt:
      document.getElementById("loopPrompt").value.trim() || DEFAULT_CONFIG.loopPrompt,
    queueText: document.getElementById("queueText").value,
    branchingEnabled: document.getElementById("branchingEnabled").checked,
    maxConsecutiveBranchHits: Math.max(
      1,
      Number(document.getElementById("maxConsecutiveBranchHits").value) || 3
    ),
    branchRules: cloneRules(currentRules),
    stopKeywords: document.getElementById("stopKeywords").value.trim(),
    silenceMs: Math.max(1500, Number(document.getElementById("silenceMs").value) || 3500),
    maxReplies: Math.max(1, Number(document.getElementById("maxReplies").value) || 20),
    stalledSec: Math.max(20, Number(document.getElementById("stalledSec").value) || 75),
    maxReloads: Math.max(1, Number(document.getElementById("maxReloads").value) || 5),
    audioKeepAlive: document.getElementById("audioKeepAlive").checked,
    autoReloadOnStall: document.getElementById("autoReloadOnStall").checked,
    notifyOnEvents: document.getElementById("notifyOnEvents").checked
  };

  chrome.storage.local.set(patch, () => {
    showToast("配置与分支路由规则已保存并实时生效");
  });
}

async function pollTelemetry() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_TELEMETRY" });
    if (!res || !res.ok || !res.telemetry) return;
    activeWindowId = res.windowId;
    const t = res.telemetry;

    document.getElementById("livePhase").textContent = t.phase || "IDLE";
    document.getElementById("liveDetail").textContent = t.phaseDetail || "";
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
    document.getElementById("liveUp").textContent = `${t.upstreamState || "IDLE"} (${(
      (t.upstreamBytes || 0) / 1024
    ).toFixed(1)}KB)`;
    document.getElementById("liveProg").textContent =
      t.mode === "queue"
        ? `队列 ${t.queueIndex || 0}/${t.queueTotal || 0}`
        : `${t.replyCount || 0}/${t.maxReplies || 20} 轮`;

    const holdInfo =
      t.consecutiveBranchHits > 0
        ? ` (修正${t.consecutiveBranchHits}/${t.maxConsecutiveBranchHits || 3})`
        : "";
    document.getElementById("liveBranch").textContent = `${
      t.branchHitCount || 0
    } 次${holdInfo}`;
    document.getElementById("livePreview").textContent =
      t.latestModelPreview || "暂无模型回复摘要...";
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  loadForm();
  pollTelemetry();
  setInterval(pollTelemetry, 1500);

  document.getElementById("mode").addEventListener("change", syncModeVisibility);
  document.getElementById("enabled").addEventListener("change", saveForm);
  document.getElementById("saveBtn").addEventListener("click", saveForm);

  document.getElementById("addRuleBtn").addEventListener("click", () => {
    currentRules.push({
      id: "rule_" + Date.now(),
      name: `自定义分支 #${currentRules.length + 1}`,
      enabled: true,
      matchType: "keywords",
      pattern: "",
      action: "inject_hold",
      targetStep: 1,
      template:
        "检测到上一轮回复包含 `{{matched}}`：\n> {{snippet}}\n\n请针对该问题进行修正并给出完整输出。"
    });
    renderRulesEditor();
  });

  document.getElementById("resetRulesBtn").addEventListener("click", () => {
    currentRules = cloneRules(DEFAULT_BRANCH_RULES);
    renderRulesEditor();
    showToast("已恢复预设分支规则（点击底部保存生效）", "#93c5fd");
  });

  document.getElementById("runTestBtn").addEventListener("click", () => {
    const sample = document.getElementById("testSampleInput").value;
    testRulesAgainstSample(sample);
  });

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
      showToast(
        branched ? `已命中分支 [${branched}] 并发送追问` : "已触发单步推进"
      );
    } else {
      showToast((res && res.error) || "未找到活跃的 Gemini 页面", "#f87171");
    }
  });

  document.getElementById("openSidePanelBtn").addEventListener("click", async () => {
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
    showToast("日志已导出下载");
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.queueIndex) {
      document.getElementById("queueIdxLabel").textContent = String(
        changes.queueIndex.newValue || 0
      );
    }
    if (changes.enabled) {
      document.getElementById("enabled").checked = Boolean(changes.enabled.newValue);
    }
  });
});
