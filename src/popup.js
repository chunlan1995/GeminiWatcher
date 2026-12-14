/**
 * GeminiWatcher v2.1.0 Minimal 2-Tab Console Controller
 */
const {
  DEFAULT_CONFIG,
  DEFAULT_APPROVAL_BLACKLIST_GENERAL,
  DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
  normalizeMountTools
} = globalThis.GW_SHARED;

let activeWindowId = null;
let mountTools = [];
let autoSaveTimer = null;
let isHydrating = false;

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

function flashSaved() {
  const pill = document.getElementById("savePill");
  if (!pill) return;
  pill.classList.add("show");
  clearTimeout(pill._timer);
  pill._timer = setTimeout(() => pill.classList.remove("show"), 1500);
}

function switchTab(tabName) {
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-pane").forEach((p) => {
    p.classList.toggle("active", p.id === `pane-${tabName}`);
  });
}

function renderMountToolsChips() {
  const wrap = document.getElementById("mountToolsChipWrap");
  while (wrap.firstChild) wrap.removeChild(wrap.firstChild);

  if (!mountTools.length) {
    const tip = document.createElement("span");
    tip.className = "sub-hint";
    tip.style.margin = "0";
    tip.textContent = "尚未添加 @工具，在下方输入名称添加（也可直接在页面输入框上方添加）";
    wrap.appendChild(tip);
    return;
  }

  mountTools.forEach((tool, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = tool.enabled ? "chip on" : "chip";
    btn.title = tool.enabled ? "已开启：发送时自动前置挂载（点击关闭）" : "已关闭（点击开启）";

    const dot = document.createElement("span");
    dot.textContent = tool.enabled ? "✓" : "○";
    const name = document.createElement("span");
    name.textContent = `@${tool.name}`;
    const del = document.createElement("span");
    del.className = "chip-del";
    del.textContent = "×";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      mountTools.splice(idx, 1);
      renderMountToolsChips();
      saveFormNow();
    });

    btn.addEventListener("click", () => {
      tool.enabled = !tool.enabled;
      renderMountToolsChips();
      saveFormNow();
    });

    btn.append(dot, name, del);
    wrap.appendChild(btn);
  });
}

function addNewToolFromInput() {
  const input = document.getElementById("newToolInput");
  const clean = input.value.replace(/^[@＠]+/, "").trim();
  if (!clean) return;
  input.value = "";
  if (mountTools.some((t) => t.name.toLowerCase() === clean.toLowerCase())) {
    showToast(`@${clean} 已存在`, "#fbbf24");
    return;
  }
  mountTools.push({ name: clean, enabled: true });
  renderMountToolsChips();
  saveFormNow();
  showToast(`已添加并开启 @${clean}`, "#22c55e");
}

function buildPatch() {
  const dotsVal = Number(document.getElementById("dotsStalledSec").value);
  return {
    autoMountToolsEnabled: document.getElementById("autoMountToolsEnabled").checked,
    mountTools: mountTools.map((t) => ({ name: t.name, enabled: Boolean(t.enabled) })),
    autoMountToolsList: mountTools.map((t) => t.name).join(", "),
    optionAnalyzerEnabled: document.getElementById("optionAnalyzerEnabled").checked,
    analyzerModelName:
      document.getElementById("analyzerModelName").value.trim() || "Hydrogen",
    optionAnalyzerAutoPopup: document.getElementById("optionAnalyzerAutoPopup").checked,
    autoContinueEnabled: document.getElementById("autoContinueEnabled").checked,
    continueText: document.getElementById("continueText").value.trim() || "继续",
    continueTriggerKeywords: document
      .getElementById("continueTriggerKeywords")
      .value.trim(),
    autoApproveTools: document.getElementById("autoApproveTools").checked,
    autoApprovePriority: document.getElementById("autoApprovePriority").value,
    autoApproveBlacklistEnabled: document.getElementById(
      "autoApproveBlacklistEnabled"
    ).checked,
    autoApproveBlacklist: document.getElementById("autoApproveBlacklist").value.trim(),
    dotsStalledSec: Number.isFinite(dotsVal) && dotsVal >= 15 ? Math.min(300, dotsVal) : 45,
    autoReloadOnStall: document.getElementById("autoReloadOnStall").checked,
    autoMigrateOnDeadlock: document.getElementById("autoMigrateOnDeadlock").checked,
    userTypingGuardEnabled: document.getElementById("userTypingGuardEnabled").checked,
    audioKeepAlive: document.getElementById("audioKeepAlive").checked,
    notifyOnEvents: document.getElementById("notifyOnEvents").checked,
    soundAlertEnabled: document.getElementById("soundAlertEnabled").checked,
    githubAutoCheckUpdate: document.getElementById("githubAutoCheckUpdate").checked,
    githubAutoSyncRules: document.getElementById("githubAutoSyncRules").checked
  };
}

function saveFormNow() {
  if (isHydrating) return;
  clearTimeout(autoSaveTimer);
  chrome.storage.local.set(buildPatch(), () => flashSaved());
}

function scheduleAutoSave(delayMs = 350) {
  if (isHydrating) return;
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(saveFormNow, delayMs);
}

function renderGitHubStatus(upd, rulesCache) {
  const curVer = chrome.runtime.getManifest().version || "2.3.0";
  const strip = document.getElementById("updateStrip");
  const topBtn = document.getElementById("openUpdaterTopBtn");
  const sysBadge = document.getElementById("sysUpdateBadge");
  const sysSum = document.getElementById("sysUpdateSummary");

  if (upd && upd.hasUpdate) {
    strip.style.display = "flex";
    document.getElementById(
      "updateStripText"
    ).textContent = `✨ GitHub 新版本 v${upd.remoteVersion} 可用（当前 v${curVer}）`;
    topBtn.classList.add("has-upd");
    topBtn.textContent = `新v${upd.remoteVersion}`;
    sysBadge.textContent = `可更新 -> v${upd.remoteVersion}`;
  } else {
    strip.style.display = "none";
    topBtn.classList.remove("has-upd");
    topBtn.textContent = "更新";
    sysBadge.textContent = `已是最新 v${curVer}`;
  }

  const ruleText =
    rulesCache && rulesCache.syncedAt
      ? `规则已同步 (${new Date(rulesCache.syncedAt).toLocaleTimeString().slice(0, 5)})`
      : "使用内置选择器";
  const chkText =
    upd && upd.checkedAt
      ? `上次检查 ${new Date(upd.checkedAt).toLocaleTimeString().slice(0, 5)}`
      : "尚未检查";
  sysSum.textContent = `${chkText} · ${ruleText}。点击下方按钮可直接从 GitHub 原地更新并重载，免 git pull。`;
}

function loadForm() {
  isHydrating = true;
  document.getElementById("versionTag").textContent = `v${
    chrome.runtime.getManifest().version || "2.3.0"
  }`;

  chrome.storage.local.get(null, (raw) => {
    const cfg = { ...DEFAULT_CONFIG, ...(raw || {}) };
    mountTools = normalizeMountTools(cfg.mountTools, cfg.autoMountToolsList);

    document.getElementById("autoMountToolsEnabled").checked =
      cfg.autoMountToolsEnabled !== false;
    renderMountToolsChips();

    document.getElementById("optionAnalyzerEnabled").checked =
      cfg.optionAnalyzerEnabled !== false;
    document.getElementById("analyzerModelName").value =
      cfg.analyzerModelName || "Hydrogen";
    document.getElementById("optionAnalyzerAutoPopup").checked = Boolean(
      cfg.optionAnalyzerAutoPopup
    );
    document.getElementById("autoContinueEnabled").checked =
      cfg.autoContinueEnabled !== false;
    document.getElementById("continueText").value = cfg.continueText || "继续";
    document.getElementById("continueTriggerKeywords").value =
      cfg.continueTriggerKeywords ?? DEFAULT_CONTINUE_TRIGGER_KEYWORDS;

    document.getElementById("autoApproveTools").checked =
      cfg.autoApproveTools !== false;
    document.getElementById("autoApprovePriority").value =
      cfg.autoApprovePriority || "always_first";
    document.getElementById("autoApproveBlacklistEnabled").checked =
      cfg.autoApproveBlacklistEnabled !== false;
    document.getElementById("autoApproveBlacklist").value =
      cfg.autoApproveBlacklist ?? DEFAULT_APPROVAL_BLACKLIST_GENERAL;

    document.getElementById("dotsStalledSec").value =
      Number(cfg.dotsStalledSec) >= 15 ? Number(cfg.dotsStalledSec) : 45;
    document.getElementById("autoReloadOnStall").checked =
      cfg.autoReloadOnStall !== false;
    document.getElementById("autoMigrateOnDeadlock").checked = Boolean(
      cfg.autoMigrateOnDeadlock
    );
    document.getElementById("userTypingGuardEnabled").checked =
      cfg.userTypingGuardEnabled !== false;
    document.getElementById("audioKeepAlive").checked = cfg.audioKeepAlive !== false;
    document.getElementById("notifyOnEvents").checked = cfg.notifyOnEvents !== false;
    document.getElementById("soundAlertEnabled").checked =
      cfg.soundAlertEnabled !== false;
    document.getElementById("githubAutoCheckUpdate").checked =
      cfg.githubAutoCheckUpdate !== false;
    document.getElementById("githubAutoSyncRules").checked =
      cfg.githubAutoSyncRules !== false;

    renderGitHubStatus(raw && raw.githubUpdateState, raw && raw.remoteRulesCache);
    isHydrating = false;
  });
}

async function pollLiveStatus() {
  try {
    const [telRes, sessRes, anaRes] = await Promise.all([
      chrome.runtime.sendMessage({ type: "GET_ACTIVE_TELEMETRY" }),
      chrome.runtime.sendMessage({ type: "GET_ALL_GEMINI_SESSIONS" }),
      chrome.runtime.sendMessage({ type: "GET_ANALYZER_STATUS" })
    ]);

    if (telRes && telRes.ok) {
      activeWindowId = telRes.windowId;
      const pill = document.getElementById("livePhase");
      const t = telRes.telemetry;
      if (t) {
        const phase = t.blockedApprovalKeyword ? "BLOCKED" : t.phase || "IDLE";
        pill.textContent = phase;
        const colors = {
          BLOCKED: "#dc2626",
          DEADLOCKED: "#dc2626",
          STUCK_DOTS: "#ea580c",
          RECOVERING: "#f97316",
          ANALYZING: "#2563eb",
          OPT_PICK: "#2563eb",
          STREAMING: "#d97706",
          COMPACTING: "#7c3aed",
          IDLE: "#16a34a"
        };
        pill.style.background = colors[phase] || "#334155";
      } else {
        pill.textContent = "未连接";
        pill.style.background = "#334155";
      }
    }

    if (anaRes && anaRes.ok) {
      const el = document.getElementById("analyzerStatusLine");
      el.textContent = anaRes.alive
        ? `独立分析会话：运行中 (Tab#${anaRes.analyzerTabId} · 本轮已分析 ${anaRes.usageCount || 0} 次)`
        : "独立分析会话：待命（首次分析时自动在后台创建独立 Gemini 会话）";
      el.style.color = anaRes.alive ? "#86efac" : "#93c5fd";
    }

    if (sessRes && sessRes.ok) {
      const sessions = sessRes.sessions || [];
      document.getElementById("sessionCountBadge").textContent = String(sessions.length);
      const list = document.getElementById("sessionsList");
      while (list.firstChild) list.removeChild(list.firstChild);
      if (!sessions.length) {
        const empty = document.createElement("div");
        empty.className = "sub-hint";
        empty.style.margin = "0";
        empty.textContent = "尚未打开任何 gemini.google.com 标签页";
        list.appendChild(empty);
        return;
      }
      for (const s of sessions) {
        const row = document.createElement("div");
        row.className = "session-row" + (s.isAnalyzer ? " analyzer" : "");

        const meta = document.createElement("div");
        meta.className = "session-meta";
        const title = document.createElement("div");
        title.className = "session-title";
        title.textContent = s.isAnalyzer
          ? `🧠 独立分析会话 (后台专用)`
          : `${s.active ? "● " : ""}${s.title}`;

        const t = s.telemetry || {};
        const tok =
          t.estTokens >= 1000
            ? `${(t.estTokens / 1000).toFixed(1)}kT`
            : `${t.estTokens || 0}T`;
        const sub = document.createElement("div");
        sub.className = "session-sub";
        sub.textContent = s.isAnalyzer
          ? `Tab#${s.tabId} · 后台选项分析专用`
          : `${t.phase || "IDLE"} · ${tok} · 审批${t.approvalCount || 0}次`;
        meta.append(title, sub);

        const jumpBtn = document.createElement("button");
        jumpBtn.type = "button";
        jumpBtn.className = "mini-btn";
        jumpBtn.textContent = "定位";
        jumpBtn.addEventListener("click", () => {
          chrome.runtime.sendMessage({ type: "FOCUS_GEMINI_TAB", tabId: s.tabId });
        });

        row.append(meta, jumpBtn);
        list.appendChild(row);
      }
    }
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  loadForm();
  pollLiveStatus();
  setInterval(pollLiveStatus, 2000);

  document.getElementById("addToolBtn").addEventListener("click", addNewToolFromInput);
  document.getElementById("newToolInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addNewToolFromInput();
    }
  });

  [
    "autoMountToolsEnabled",
    "optionAnalyzerEnabled",
    "optionAnalyzerAutoPopup",
    "autoContinueEnabled",
    "autoApproveTools",
    "autoApprovePriority",
    "autoApproveBlacklistEnabled",
    "autoReloadOnStall",
    "autoMigrateOnDeadlock",
    "userTypingGuardEnabled",
    "audioKeepAlive",
    "notifyOnEvents",
    "soundAlertEnabled",
    "githubAutoCheckUpdate",
    "githubAutoSyncRules"
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", saveFormNow);
  });

  [
    "analyzerModelName",
    "continueText",
    "continueTriggerKeywords",
    "autoApproveBlacklist",
    "dotsStalledSec"
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", () => scheduleAutoSave());
  });

  document.getElementById("analyzeNowBtn").addEventListener("click", async () => {
    showToast("已请求独立分析会话提炼当前回复选项...");
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "ANALYZE_NOW" }
    });
    if (!res || !res.ok) {
      showToast((res && res.error) || "未找到打开的 Gemini 对话页", "#ef4444");
    }
  });

  document.getElementById("resetAnalyzerBtn").addEventListener("click", async () => {
    showToast("正在重置独立分析会话...");
    const res = await chrome.runtime.sendMessage({ type: "RESET_ANALYZER_TAB" });
    if (res && res.ok) {
      showToast(`独立分析会话已重置就绪 (Tab#${res.analyzerTabId})`, "#22c55e");
      pollLiveStatus();
    } else {
      showToast("重置失败: " + ((res && res.error) || ""), "#ef4444");
    }
  });

  document.getElementById("unstickNowBtn").addEventListener("click", async () => {
    showToast("正在对当前 Gemini 会话执行停止并原地重试...", "#fb923c");
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "UNSTICK_NOW" }
    });
    if (!res || !res.ok) {
      showToast((res && res.error) || "未找到打开的 Gemini 对话页", "#ef4444");
    }
  });

  document.getElementById("rescueNewSessionBtn").addEventListener("click", async () => {
    showToast("正在提取上下文并开启干净新会话续接...", "#f87171");
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "RESCUE_NEW_SESSION", autoSend: true }
    });
    if (!res || !res.ok) {
      showToast((res && res.error) || "未找到打开的 Gemini 对话页", "#ef4444");
    }
  });

  document.getElementById("refreshSessionsBtn").addEventListener("click", pollLiveStatus);

  document.getElementById("openSidePanelBtn").addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_SIDEPANEL", windowId: activeWindowId });
  });

  const openUpdater = () => chrome.runtime.sendMessage({ type: "OPEN_UPDATER_PAGE" });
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
        renderGitHubStatus(res.state, d && d.remoteRulesCache)
      );
      showToast(
        res.state.hasUpdate
          ? `发现新版本 v${res.state.remoteVersion}！`
          : `已是最新版本 v${res.state.currentVersion}`,
        res.state.hasUpdate ? "#38bdf8" : "#22c55e"
      );
    } else {
      showToast("检查失败: " + ((res && res.error) || "网络异常"), "#ef4444");
    }
  });

  document.getElementById("syncRulesBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "SYNC_REMOTE_RULES" });
    if (res && res.ok) {
      chrome.storage.local.get("githubUpdateState", (d) =>
        renderGitHubStatus(d && d.githubUpdateState, res.cache)
      );
      showToast("云端选择器热同步成功！", "#22c55e");
    } else {
      showToast("同步失败: " + ((res && res.error) || "网络异常"), "#ef4444");
    }
  });

  document.getElementById("exportBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "EXPORT_LOGS" }
    });
    if (!res || !res.ok || !res.resp) {
      showToast("未连接到 Gemini 标签页", "#ef4444");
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
    showToast("运行日志已导出");
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.mountTools) {
      mountTools = normalizeMountTools(changes.mountTools.newValue, "");
      renderMountToolsChips();
    }
    if (changes.autoContinueEnabled) {
      document.getElementById("autoContinueEnabled").checked = Boolean(
        changes.autoContinueEnabled.newValue
      );
    }
    if (changes.optionAnalyzerEnabled) {
      document.getElementById("optionAnalyzerEnabled").checked = Boolean(
        changes.optionAnalyzerEnabled.newValue
      );
    }
    if (changes.githubUpdateState || changes.remoteRulesCache) {
      chrome.storage.local.get(["githubUpdateState", "remoteRulesCache"], (d) =>
        renderGitHubStatus(d.githubUpdateState, d.remoteRulesCache)
      );
    }
  });
});
