/**
 * GeminiWatcher v2.4.0 Per-Session Console Controller
 * - Tab 1 (主控): 严格绑定单个 Gemini 会话 ID (sessionConfigs[sessionKey])，绝不污染其他会话
 * - Tab 2 (全局设置与更新): 全局防卡死超时、防休眠、通知与 GitHub 直连自更新
 */
const {
  DEFAULT_CONFIG,
  DEFAULT_SESSION_CONFIG,
  DEFAULT_APPROVAL_BLACKLIST_GENERAL,
  DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
  normalizeMountTools,
  makeSessionKey,
  extractSessionConfig,
  mergeKnownToolNames,
  upsertSessionConfig,
  deleteSessionConfig,
  migrateConfig
} = globalThis.GW_SHARED;

let activeWindowId = null;
let openChatSessions = [];
let allSessionConfigs = {};
let knownMountToolNames = [];

let selectedSessionKey = "";
let selectedTabId = null;
let selectedConvId = "";
let selectedTitle = "";
let userManuallySelectedKey = false;
let lastObservedActiveTabSessionKey = "";

let mountTools = [];
let sessionSaveTimer = null;
let globalSaveTimer = null;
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

function flashSaved(label = "✓ 已保存到本会话") {
  const pill = document.getElementById("savePill");
  if (!pill) return;
  pill.textContent = label;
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

function formatSessionLabel(entry) {
  const title = (entry.title || "Gemini 会话").slice(0, 26);
  if (entry.convId) {
    return `${entry.active ? "● " : ""}${title} (${entry.convId.slice(0, 6)})`;
  }
  return `${entry.active ? "● " : ""}新会话草稿 (Tab#${entry.tabId || "?"})`;
}

function renderSessionBindingHeader() {
  const select = document.getElementById("activeSessionSelect");
  const badge = document.getElementById("sessionIdBadge");
  const hint = document.getElementById("sessionBindingHint");
  const copySelect = document.getElementById("copyFromSessionSelect");
  const copyBtn = document.getElementById("copySessionCfgBtn");
  const resetBtn = document.getElementById("resetSessionCfgBtn");

  while (select.firstChild) select.removeChild(select.firstChild);

  if (!openChatSessions.length && !selectedSessionKey) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "尚未打开任何 Gemini 对话标签页";
    select.appendChild(opt);
    select.disabled = true;
    badge.textContent = "未连接";
    hint.textContent = "请先在浏览器打开一个 gemini.google.com 会话页面，即可为该会话单独绑定配置。";
    copyBtn.disabled = true;
    resetBtn.disabled = true;
  } else {
    select.disabled = false;
    const seenKeys = new Set();
    for (const s of openChatSessions) {
      if (!s.sessionKey || seenKeys.has(s.sessionKey)) continue;
      seenKeys.add(s.sessionKey);
      const opt = document.createElement("option");
      opt.value = s.sessionKey;
      opt.textContent = formatSessionLabel(s);
      select.appendChild(opt);
    }
    if (selectedSessionKey && !seenKeys.has(selectedSessionKey)) {
      const saved = allSessionConfigs[selectedSessionKey] || {};
      const opt = document.createElement("option");
      opt.value = selectedSessionKey;
      opt.textContent = `[已保存] ${(saved.title || "历史会话").slice(0, 22)} (${
        selectedConvId ? selectedConvId.slice(0, 6) : selectedSessionKey.slice(0, 10)
      })`;
      select.appendChild(opt);
    }
    select.value = selectedSessionKey;

    if (selectedConvId) {
      badge.textContent = `ID:${selectedConvId.slice(0, 8)}`;
      hint.textContent = `已严格绑定到会话 ${selectedConvId}，下方所有 @挂载与开关仅对本会话生效，绝不影响其他会话。`;
    } else if (selectedSessionKey.startsWith("draft:")) {
      badge.textContent = "新会话草稿";
      hint.textContent =
        "当前为全新空白会话草稿：下方设置仅作用于本标签页，发送第一条消息后自动持久绑定到该新会话 ID。";
    } else {
      badge.textContent = "独立会话";
      hint.textContent = "下方配置仅作用于当前选中的会话。";
    }
    resetBtn.disabled = !selectedSessionKey;
  }

  // 构建「从其他已配置会话复制」下拉列表
  while (copySelect.firstChild) copySelect.removeChild(copySelect.firstChild);
  const otherKeys = Object.keys(allSessionConfigs || {})
    .filter((k) => k && k !== selectedSessionKey && k.startsWith("conv:"))
    .sort(
      (a, b) =>
        Number((allSessionConfigs[b] && allSessionConfigs[b].updatedAt) || 0) -
        Number((allSessionConfigs[a] && allSessionConfigs[a].updatedAt) || 0)
    );

  if (!otherKeys.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "暂无其他已配置会话可复用";
    copySelect.appendChild(opt);
    copySelect.disabled = true;
    copyBtn.disabled = true;
  } else {
    copySelect.disabled = false;
    copyBtn.disabled = !selectedSessionKey;
    for (const k of otherKeys.slice(0, 25)) {
      const cfg = allSessionConfigs[k] || {};
      const toolsCount = Array.isArray(cfg.mountTools)
        ? cfg.mountTools.filter((t) => t && t.enabled).length
        : 0;
      const cid = cfg.convId || k.slice(5);
      const opt = document.createElement("option");
      opt.value = k;
      opt.textContent = `${(cfg.title || "历史会话").slice(0, 16)} (${cid.slice(
        0,
        6
      )}) · ${toolsCount}个@`;
      copySelect.appendChild(opt);
    }
  }
}

function renderKnownToolSuggestions() {
  const wrap = document.getElementById("knownToolsSuggestWrap");
  while (wrap.firstChild) wrap.removeChild(wrap.firstChild);

  const curSet = new Set(mountTools.map((t) => t.name.toLowerCase()));
  const suggestions = (knownMountToolNames || []).filter(
    (name) => name && !curSet.has(name.toLowerCase())
  );

  if (!suggestions.length) {
    wrap.style.display = "none";
    return;
  }

  wrap.style.display = "flex";
  const lbl = document.createElement("span");
  lbl.className = "sub-hint";
  lbl.style.margin = "0";
  lbl.textContent = "常用快捷添加到本会话：";
  wrap.appendChild(lbl);

  for (const name of suggestions.slice(0, 8)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "suggest-chip";
    btn.textContent = `+ @${name}`;
    btn.title = `一键添加到当前会话并开启（不影响其他会话）`;
    btn.addEventListener("click", () => {
      if (!selectedSessionKey) {
        showToast("请先打开一个 Gemini 会话标签页", "#fbbf24");
        return;
      }
      mountTools.push({ name, enabled: true });
      renderMountToolsChips();
      saveSessionFormNow();
      showToast(`已为当前会话开启 @${name}`, "#22c55e");
    });
    wrap.appendChild(btn);
  }
}

function renderMountToolsChips() {
  const wrap = document.getElementById("mountToolsChipWrap");
  while (wrap.firstChild) wrap.removeChild(wrap.firstChild);

  if (!mountTools.length) {
    const tip = document.createElement("span");
    tip.className = "sub-hint";
    tip.style.margin = "0";
    tip.textContent = "本会话尚未添加 @工具（仅影响当前会话，绝不污染其他对话）";
    wrap.appendChild(tip);
    renderKnownToolSuggestions();
    return;
  }

  mountTools.forEach((tool, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = tool.enabled ? "chip on" : "chip";
    btn.title = tool.enabled
      ? "仅本会话开启：发送时自动前置挂载（点击关闭）"
      : "已关闭（点击开启）";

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
      saveSessionFormNow();
    });

    btn.addEventListener("click", () => {
      tool.enabled = !tool.enabled;
      renderMountToolsChips();
      saveSessionFormNow();
    });

    btn.append(dot, name, del);
    wrap.appendChild(btn);
  });

  renderKnownToolSuggestions();
}

function addNewToolFromInput() {
  if (!selectedSessionKey) {
    showToast("请先打开一个 Gemini 会话标签页", "#fbbf24");
    return;
  }
  const input = document.getElementById("newToolInput");
  const clean = input.value.replace(/^[@＠]+/, "").trim();
  if (!clean) return;
  input.value = "";
  if (mountTools.some((t) => t.name.toLowerCase() === clean.toLowerCase())) {
    showToast(`@${clean} 已在本会话列表中`, "#fbbf24");
    return;
  }
  mountTools.push({ name: clean, enabled: true });
  renderMountToolsChips();
  saveSessionFormNow();
  showToast(`已为当前会话添加并开启 @${clean}`, "#22c55e");
}

function buildSessionPatchFromForm() {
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
    autoApproveBlacklist: document.getElementById("autoApproveBlacklist").value.trim()
  };
}

function buildGlobalPatchFromForm() {
  const dotsVal = Number(document.getElementById("dotsStalledSec").value);
  return {
    autoUnstickEnabled: document.getElementById("autoUnstickEnabled").checked,
    dotsStalledSec:
      Number.isFinite(dotsVal) && dotsVal >= 20 ? Math.min(300, dotsVal) : 75,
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

function saveSessionFormNow() {
  if (isHydrating) return;
  if (!selectedSessionKey) {
    showToast("未绑定到打开的 Gemini 会话，无法保存会话级配置", "#fbbf24");
    return;
  }
  clearTimeout(sessionSaveTimer);
  const patch = buildSessionPatchFromForm();

  chrome.storage.local.get(["sessionConfigs", "knownMountToolNames"], (stored) => {
    const baseMap = (stored && stored.sessionConfigs) || allSessionConfigs || {};
    const nextMap = upsertSessionConfig(baseMap, selectedSessionKey, patch, {
      convId: selectedConvId,
      title: selectedTitle
    });
    const nextKnown = mergeKnownToolNames(
      (stored && stored.knownMountToolNames) || knownMountToolNames || [],
      patch.mountTools
    );
    allSessionConfigs = nextMap;
    knownMountToolNames = nextKnown;
    chrome.storage.local.set(
      { sessionConfigs: nextMap, knownMountToolNames: nextKnown },
      () => {
        renderSessionBindingHeader();
        renderKnownToolSuggestions();
        flashSaved("✓ 已保存到当前会话");
      }
    );
  });
}

function scheduleSessionAutoSave(delayMs = 350) {
  if (isHydrating) return;
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(saveSessionFormNow, delayMs);
}

function saveGlobalFormNow() {
  if (isHydrating) return;
  clearTimeout(globalSaveTimer);
  chrome.storage.local.set(buildGlobalPatchFromForm(), () =>
    flashSaved("✓ 全局设置已保存")
  );
}

function scheduleGlobalAutoSave(delayMs = 350) {
  if (isHydrating) return;
  clearTimeout(globalSaveTimer);
  globalSaveTimer = setTimeout(saveGlobalFormNow, delayMs);
}

function hydrateSessionFormFields() {
  isHydrating = true;
  const sCfg = selectedSessionKey
    ? extractSessionConfig(allSessionConfigs, selectedSessionKey)
    : { ...DEFAULT_SESSION_CONFIG };

  mountTools = normalizeMountTools(sCfg.mountTools, sCfg.autoMountToolsList);

  document.getElementById("autoMountToolsEnabled").checked =
    sCfg.autoMountToolsEnabled !== false;
  renderMountToolsChips();

  document.getElementById("optionAnalyzerEnabled").checked = Boolean(
    sCfg.optionAnalyzerEnabled
  );
  document.getElementById("analyzerModelName").value =
    sCfg.analyzerModelName || "Hydrogen";
  document.getElementById("optionAnalyzerAutoPopup").checked = Boolean(
    sCfg.optionAnalyzerAutoPopup
  );
  document.getElementById("autoContinueEnabled").checked = Boolean(
    sCfg.autoContinueEnabled
  );
  document.getElementById("continueText").value = sCfg.continueText || "继续";
  document.getElementById("continueTriggerKeywords").value =
    sCfg.continueTriggerKeywords ?? DEFAULT_CONTINUE_TRIGGER_KEYWORDS;

  document.getElementById("autoApproveTools").checked = Boolean(
    sCfg.autoApproveTools
  );
  document.getElementById("autoApprovePriority").value =
    sCfg.autoApprovePriority || "always_first";
  document.getElementById("autoApproveBlacklistEnabled").checked =
    sCfg.autoApproveBlacklistEnabled !== false;
  document.getElementById("autoApproveBlacklist").value =
    sCfg.autoApproveBlacklist ?? DEFAULT_APPROVAL_BLACKLIST_GENERAL;

  renderSessionBindingHeader();
  isHydrating = false;
}

function renderGitHubStatus(upd, rulesCache) {
  const curVer = chrome.runtime.getManifest().version || "2.5.0";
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

function loadGlobalAndStorage() {
  isHydrating = true;
  document.getElementById("versionTag").textContent = `v${
    chrome.runtime.getManifest().version || "2.5.0"
  }`;

  chrome.storage.local.get(null, (raw) => {
    const { config: cfg, patch } = migrateConfig(raw || {});
    if (Object.keys(patch).length > 0) chrome.storage.local.set(patch);

    allSessionConfigs =
      cfg.sessionConfigs && typeof cfg.sessionConfigs === "object"
        ? cfg.sessionConfigs
        : {};
    knownMountToolNames = Array.isArray(cfg.knownMountToolNames)
      ? cfg.knownMountToolNames
      : [];

    document.getElementById("autoUnstickEnabled").checked =
      cfg.autoUnstickEnabled !== false;
    document.getElementById("dotsStalledSec").value =
      Number(cfg.dotsStalledSec) >= 20 ? Number(cfg.dotsStalledSec) : 75;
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
    hydrateSessionFormFields();
  });
}

function selectSessionEntry(entry, manual = false) {
  if (!entry) return;
  selectedSessionKey =
    entry.sessionKey || makeSessionKey(entry.convId || "", entry.tabId || null);
  selectedTabId = entry.tabId || null;
  selectedConvId = entry.convId || "";
  selectedTitle = entry.title || "";
  if (manual) userManuallySelectedKey = true;
  hydrateSessionFormFields();
}

async function pollLiveStatus() {
  try {
    const [telRes, sessRes, anaRes] = await Promise.all([
      chrome.runtime.sendMessage({
        type: "GET_ACTIVE_TELEMETRY",
        tabId: userManuallySelectedKey ? selectedTabId : null
      }),
      chrome.runtime.sendMessage({ type: "GET_ALL_GEMINI_SESSIONS" }),
      chrome.runtime.sendMessage({ type: "GET_ANALYZER_STATUS" })
    ]);

    if (sessRes && sessRes.ok) {
      const sessions = sessRes.sessions || [];
      openChatSessions = sessions.filter((s) => !s.isAnalyzer);
      document.getElementById("sessionCountBadge").textContent = String(
        sessions.length
      );

      // 自动跟随当前活动标签页的会话 ID（除非用户手动从下拉切换了其他会话）
      const activeChat =
        openChatSessions.find((s) => s.active) || openChatSessions[0] || null;
      const activeKey = activeChat ? activeChat.sessionKey : "";
      if (activeKey && activeKey !== lastObservedActiveTabSessionKey) {
        lastObservedActiveTabSessionKey = activeKey;
        if (!userManuallySelectedKey || !selectedSessionKey) {
          selectSessionEntry(activeChat, false);
        }
      } else if (!selectedSessionKey && activeChat) {
        selectSessionEntry(activeChat, false);
      } else if (selectedSessionKey) {
        const matched = openChatSessions.find(
          (s) => s.sessionKey === selectedSessionKey
        );
        if (matched) {
          selectedTabId = matched.tabId;
          selectedConvId = matched.convId || "";
          selectedTitle = matched.title || "";
        }
        renderSessionBindingHeader();
      }

      const list = document.getElementById("sessionsList");
      while (list.firstChild) list.removeChild(list.firstChild);
      if (!sessions.length) {
        const empty = document.createElement("div");
        empty.className = "sub-hint";
        empty.style.margin = "0";
        empty.textContent = "尚未打开任何 gemini.google.com 标签页";
        list.appendChild(empty);
      } else {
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
          const sCfg = !s.isAnalyzer
            ? extractSessionConfig(allSessionConfigs, s.sessionKey)
            : null;
          const activeMountCnt = sCfg
            ? sCfg.mountTools.filter((m) => m.enabled).length
            : 0;
          const streamTag =
            (t.activeStreams || 0) > 0
              ? ` · 流${((t.upstreamBytes || 0) / 1024).toFixed(1)}KB`
              : "";
          sub.textContent = s.isAnalyzer
            ? `Tab#${s.tabId} · 后台选项分析专用`
            : `${t.phase || "IDLE"}${streamTag} · ${tok} · @${activeMountCnt} · ${
                s.convId ? s.convId.slice(0, 6) : "草稿"
              }`;
          meta.append(title, sub);

          const actions = document.createElement("div");
          actions.style.display = "flex";
          actions.style.gap = "4px";

          if (!s.isAnalyzer) {
            const editBtn = document.createElement("button");
            editBtn.type = "button";
            editBtn.className =
              s.sessionKey === selectedSessionKey ? "mini-btn primary" : "mini-btn";
            editBtn.textContent =
              s.sessionKey === selectedSessionKey ? "已绑定" : "配置";
            editBtn.addEventListener("click", () => {
              selectSessionEntry(s, true);
              showToast(`已切换配置面板到：${s.title.slice(0, 14)}`);
            });
            actions.appendChild(editBtn);
          }

          const jumpBtn = document.createElement("button");
          jumpBtn.type = "button";
          jumpBtn.className = "mini-btn";
          jumpBtn.textContent = "定位";
          jumpBtn.addEventListener("click", () => {
            chrome.runtime.sendMessage({ type: "FOCUS_GEMINI_TAB", tabId: s.tabId });
          });
          actions.appendChild(jumpBtn);

          row.append(meta, actions);
          list.appendChild(row);
        }
      }
    }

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
        ? `独立分析会话：运行中 (Tab#${anaRes.analyzerTabId} · 本轮已分析 ${
            anaRes.usageCount || 0
          } 次)`
        : "独立分析会话：待命（首次分析时自动在后台创建独立 Gemini 会话）";
      el.style.color = anaRes.alive ? "#86efac" : "#93c5fd";
    }
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  loadGlobalAndStorage();
  pollLiveStatus();
  setInterval(pollLiveStatus, 2000);

  document.getElementById("activeSessionSelect").addEventListener("change", (e) => {
    const key = e.target.value;
    if (!key) return;
    const found = openChatSessions.find((s) => s.sessionKey === key);
    if (found) {
      selectSessionEntry(found, true);
    } else {
      selectedSessionKey = key;
      selectedTabId = null;
      selectedConvId = key.startsWith("conv:") ? key.slice(5) : "";
      selectedTitle = (allSessionConfigs[key] && allSessionConfigs[key].title) || "";
      userManuallySelectedKey = true;
      hydrateSessionFormFields();
    }
  });

  document.getElementById("copySessionCfgBtn").addEventListener("click", () => {
    const srcKey = document.getElementById("copyFromSessionSelect").value;
    if (!srcKey || !selectedSessionKey) return;
    const srcCfg = extractSessionConfig(allSessionConfigs, srcKey);
    chrome.storage.local.get("sessionConfigs", (stored) => {
      const baseMap = (stored && stored.sessionConfigs) || allSessionConfigs || {};
      const nextMap = upsertSessionConfig(baseMap, selectedSessionKey, srcCfg, {
        convId: selectedConvId,
        title: selectedTitle
      });
      allSessionConfigs = nextMap;
      chrome.storage.local.set({ sessionConfigs: nextMap }, () => {
        hydrateSessionFormFields();
        showToast("已将所选会话配置复制到当前会话！", "#22c55e");
      });
    });
  });

  document.getElementById("resetSessionCfgBtn").addEventListener("click", () => {
    if (!selectedSessionKey) return;
    chrome.storage.local.get("sessionConfigs", (stored) => {
      const baseMap = (stored && stored.sessionConfigs) || allSessionConfigs || {};
      const nextMap = deleteSessionConfig(baseMap, selectedSessionKey);
      allSessionConfigs = nextMap;
      chrome.storage.local.set({ sessionConfigs: nextMap }, () => {
        hydrateSessionFormFields();
        showToast("已清空当前会话的独立配置", "#94a3b8");
      });
    });
  });

  document.getElementById("addToolBtn").addEventListener("click", addNewToolFromInput);
  document.getElementById("newToolInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addNewToolFromInput();
    }
  });

  // Tab 1: 会话级开关（仅保存至当前 sessionKey）
  [
    "autoMountToolsEnabled",
    "optionAnalyzerEnabled",
    "optionAnalyzerAutoPopup",
    "autoContinueEnabled",
    "autoApproveTools",
    "autoApprovePriority",
    "autoApproveBlacklistEnabled"
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", saveSessionFormNow);
  });

  [
    "analyzerModelName",
    "continueText",
    "continueTriggerKeywords",
    "autoApproveBlacklist"
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", () => scheduleSessionAutoSave());
  });

  // Tab 2: 全局级开关（保存至全局顶层配置）
  [
    "autoUnstickEnabled",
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
    if (el) el.addEventListener("change", saveGlobalFormNow);
  });

  document
    .getElementById("dotsStalledSec")
    .addEventListener("input", () => scheduleGlobalAutoSave());

  document.getElementById("analyzeNowBtn").addEventListener("click", async () => {
    showToast("已请求独立分析会话提炼当前回复选项...");
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      tabId: selectedTabId,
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
      tabId: selectedTabId,
      payload: { action: "UNSTICK_NOW" }
    });
    if (!res || !res.ok) {
      showToast((res && res.error) || "未找到打开的 Gemini 对话页", "#ef4444");
    }
  });

  document.getElementById("rescueNewSessionBtn").addEventListener("click", async () => {
    showToast("正在提取上下文与本会话配置并开启干净新会话...", "#f87171");
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      tabId: selectedTabId,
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
      tabId: selectedTabId,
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
    if (changes.sessionConfigs) {
      allSessionConfigs =
        changes.sessionConfigs.newValue &&
        typeof changes.sessionConfigs.newValue === "object"
          ? changes.sessionConfigs.newValue
          : {};
      hydrateSessionFormFields();
    }
    if (changes.knownMountToolNames) {
      knownMountToolNames = Array.isArray(changes.knownMountToolNames.newValue)
        ? changes.knownMountToolNames.newValue
        : [];
      renderKnownToolSuggestions();
    }
    if (changes.githubUpdateState || changes.remoteRulesCache) {
      chrome.storage.local.get(["githubUpdateState", "remoteRulesCache"], (d) =>
        renderGitHubStatus(d.githubUpdateState, d.remoteRulesCache)
      );
    }
  });
});
