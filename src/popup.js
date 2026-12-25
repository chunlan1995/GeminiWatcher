/**
 * GeminiWatcher v3.0.2 Smart Tab & High-Visibility Switch Controller
 * - 事件驱动（零 2s 轮询，监听 storage.session.onChanged）
 * - 记忆上次 Tab + Alt+1/2 键盘切 Tab + Tab 实时启用项角标 / 更新徽标
 * - 顶部 4 键秒开/秒关总览条 + 卡片高亮态 + 分段式 3 键选项模式选择器
 * - 稀疏存储 s:<convId> / d:<tabId>（脏检查 index 与 knownMountToolNames）
 */
const {
  EXTENSION_VERSION,
  DEFAULT_CONFIG,
  DEFAULT_SESSION_CONFIG,
  DEFAULT_APPROVAL_BLACKLIST_GENERAL,
  DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
  parseMountToken,
  formatMountToken,
  normalizeMountTools,
  mergeKnownToolNames,
  sessionKeyToStorageKey,
  deserializeSparseSession,
  serializeSparseSession,
  updateSessionIndex,
  migrateToV3Storage
} = globalThis.GW_SHARED;

let activeWindowId = null;
let openChatSessions = [];
let sessionIndex = {};
let knownMountToolNames = [];

let selectedSessionKey = "";
let selectedTabId = null;
let selectedConvId = "";
let selectedTitle = "";
let selectedOptionMode = "inline_skill";
let userManuallySelectedKey = false;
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
  el._timer = setTimeout(() => { el.style.display = "none"; }, 2300);
}

function flashSaved(label = "✓ 已保存") {
  const pill = document.getElementById("savePill");
  pill.textContent = label;
  pill.classList.add("show");
  clearTimeout(pill._timer);
  pill._timer = setTimeout(() => pill.classList.remove("show"), 1400);
}

function switchTab(tabName) {
  const target = tabName === "system" ? "system" : "main";
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === target));
  document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === `pane-${target}`));
  try { localStorage.setItem("gw_popup_tab", target); } catch (_) {}
}

function syncVisualSwitchStates() {
  const mountOn = document.getElementById("autoMountToolsEnabled").checked;
  const contOn = document.getElementById("autoContinueEnabled").checked;
  const approveOn = document.getElementById("autoApproveTools").checked;
  const activeToolsCnt = mountTools.filter((t) => t.enabled).length;
  const optMode = selectedOptionMode || "inline_skill";

  // 卡片高亮与状态胶囊
  const setCardTag = (cardId, tagId, isOn, text, blue = false) => {
    const card = document.getElementById(cardId);
    const tag = document.getElementById(tagId);
    if (card) {
      card.classList.toggle("is-on", Boolean(isOn && !blue));
      card.classList.toggle("is-on-blue", Boolean(isOn && blue));
    }
    if (tag) {
      tag.textContent = text;
      tag.className = "state-tag" + (isOn ? (blue ? " on-blue" : " on") : "");
    }
  };

  setCardTag("cardMount", "mountStateTag", mountOn, mountOn ? (activeToolsCnt ? `开 · ${activeToolsCnt}` : "已开启") : "关");
  setCardTag(
    "cardOption",
    "optionStateTag",
    optMode !== "off",
    optMode === "inline_skill" ? "主会话" : optMode === "separate_tab" ? "Hydrogen" : "关",
    optMode !== "off"
  );
  setCardTag("cardContinue", "continueStateTag", contOn, contOn ? "已开启" : "关");
  setCardTag("cardApprove", "approveStateTag", approveOn, approveOn ? "已开启" : "关");

  // 顶部 4 键秒开/秒关总览条
  const qMount = document.getElementById("quickMountBtn");
  qMount.className = "q-pill" + (mountOn ? " on" : "");
  qMount.lastElementChild.textContent = activeToolsCnt ? `挂载 ${activeToolsCnt}` : (mountOn ? "挂载开" : "挂载关");

  const qOpt = document.getElementById("quickOptBtn");
  qOpt.className = "q-pill" + (optMode !== "off" ? " on-blue" : "");
  qOpt.lastElementChild.textContent = optMode === "inline_skill" ? "主会话" : optMode === "separate_tab" ? "Hydro" : "选项关";

  const qCont = document.getElementById("quickContBtn");
  qCont.className = "q-pill" + (contOn ? " on" : "");
  qCont.lastElementChild.textContent = contOn ? "继续开" : "继续关";

  const qApp = document.getElementById("quickApproveBtn");
  qApp.className = "q-pill" + (approveOn ? " on" : "");
  qApp.lastElementChild.textContent = approveOn ? "审批开" : "审批关";

  // 分段式 3 按钮高亮
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.optMode === optMode);
  });
  document.getElementById("inlineModeOptions").style.display = optMode === "inline_skill" ? "block" : "none";
  document.getElementById("separateModeOptions").style.display = optMode === "separate_tab" ? "block" : "none";

  // 每个 switch-row 高亮
  document.querySelectorAll(".switch-row").forEach((row) => {
    const cb = row.querySelector('input[type="checkbox"]');
    row.classList.toggle("row-on", Boolean(cb && cb.checked));
  });

  // Tab 1 实时启用计数徽标
  const onCount =
    (mountOn && activeToolsCnt > 0 ? 1 : 0) +
    (optMode !== "off" ? 1 : 0) +
    (contOn ? 1 : 0) +
    (approveOn ? 1 : 0);
  const badge = document.getElementById("tabMainBadge");
  badge.textContent = `${onCount} 开`;
  badge.className = "tab-badge" + (onCount > 0 ? " on" : "");
}

function renderSessionHeader() {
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
    opt.textContent = "未打开任何 Gemini 对话页";
    select.appendChild(opt);
    select.disabled = true;
    badge.textContent = "未连接";
    hint.textContent = "请打开一个 gemini.google.com 会话页面即可绑定配置。";
    copyBtn.disabled = true;
    resetBtn.disabled = true;
  } else {
    select.disabled = false;
    const seen = new Set();
    for (const s of openChatSessions) {
      if (!s.sessionKey || seen.has(s.sessionKey)) continue;
      seen.add(s.sessionKey);
      const opt = document.createElement("option");
      opt.value = s.sessionKey;
      opt.textContent = s.convId
        ? `${s.active ? "● " : ""}${s.title.slice(0, 24)} (${s.convId.slice(0, 6)})`
        : `${s.active ? "● " : ""}草稿 (Tab#${s.tabId})`;
      select.appendChild(opt);
    }
    if (selectedSessionKey && !seen.has(selectedSessionKey)) {
      const idxMeta = sessionIndex[selectedConvId] || {};
      const opt = document.createElement("option");
      opt.value = selectedSessionKey;
      opt.textContent = `[已存] ${(idxMeta.t || "历史会话").slice(0, 20)} (${selectedConvId.slice(0, 6)})`;
      select.appendChild(opt);
    }
    select.value = selectedSessionKey;
    badge.textContent = selectedConvId ? `ID:${selectedConvId.slice(0, 8)}` : "新会话草稿";
    hint.textContent = selectedConvId
      ? `稀疏独立键 s:${selectedConvId.slice(0, 10)}…，仅作用于本会话。`
      : "发送首条消息后自动持久绑定到新会话 ID。";
    resetBtn.disabled = !selectedSessionKey;
  }

  while (copySelect.firstChild) copySelect.removeChild(copySelect.firstChild);
  const otherIds = Object.keys(sessionIndex || {})
    .filter((id) => `conv:${id}` !== selectedSessionKey)
    .sort((a, b) => Number((sessionIndex[b] && sessionIndex[b].u) || 0) - Number((sessionIndex[a] && sessionIndex[a].u) || 0));

  if (!otherIds.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "暂无其他已保存会话";
    copySelect.appendChild(opt);
    copySelect.disabled = true;
    copyBtn.disabled = true;
  } else {
    copySelect.disabled = false;
    copyBtn.disabled = !selectedSessionKey;
    for (const id of otherIds.slice(0, 25)) {
      const m = sessionIndex[id] || {};
      const opt = document.createElement("option");
      opt.value = `conv:${id}`;
      opt.textContent = `${(m.t || "历史会话").slice(0, 16)} (${id.slice(0, 6)}) · ${m.mc || 0}项`;
      copySelect.appendChild(opt);
    }
  }
}

function renderKnownSuggestions() {
  const wrap = document.getElementById("knownToolsSuggestWrap");
  while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
  const cur = new Set(mountTools.map((t) => formatMountToken(t).toLowerCase()));
  const suggestions = (knownMountToolNames || []).filter((raw) => {
    const p = parseMountToken(raw);
    return p && !cur.has(`${p.prefix}${p.name}`.toLowerCase());
  });
  if (!suggestions.length) { wrap.style.display = "none"; return; }
  wrap.style.display = "flex";
  suggestions.slice(0, 8).forEach((raw) => {
    const p = parseMountToken(raw);
    if (!p) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "suggest-chip";
    btn.textContent = `+${p.prefix}${p.name}`;
    btn.addEventListener("click", () => {
      if (!selectedSessionKey) return;
      mountTools.push({ name: p.name, prefix: p.prefix, enabled: true });
      renderChips();
      syncVisualSwitchStates();
      saveSessionNow();
    });
    wrap.appendChild(btn);
  });
}

function renderChips() {
  const wrap = document.getElementById("mountToolsChipWrap");
  while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
  if (!mountTools.length) {
    const tip = document.createElement("span");
    tip.className = "sub-hint";
    tip.style.margin = "0";
    tip.textContent = "本会话未添加 @插件 或 /技能";
    wrap.appendChild(tip);
    renderKnownSuggestions();
    return;
  }
  mountTools.forEach((tool, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `chip${tool.prefix === "/" ? " skill" : ""}${tool.enabled ? " on" : ""}`;
    const dot = document.createElement("span");
    dot.textContent = tool.enabled ? "●" : "○";
    const name = document.createElement("span");
    name.textContent = formatMountToken(tool);
    const del = document.createElement("span");
    del.className = "chip-del";
    del.textContent = "×";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      mountTools.splice(idx, 1);
      renderChips();
      syncVisualSwitchStates();
      saveSessionNow();
    });
    btn.addEventListener("click", () => {
      tool.enabled = !tool.enabled;
      renderChips();
      syncVisualSwitchStates();
      saveSessionNow();
    });
    btn.append(dot, name, del);
    wrap.appendChild(btn);
  });
  renderKnownSuggestions();
}

function addNewTool() {
  if (!selectedSessionKey) { showToast("请先打开 Gemini 会话页", "#fbbf24"); return; }
  const input = document.getElementById("newToolInput");
  const parsed = parseMountToken(input.value);
  if (!parsed) return;
  input.value = "";
  if (mountTools.some((t) => t.prefix === parsed.prefix && t.name.toLowerCase() === parsed.name.toLowerCase())) {
    showToast(`${parsed.prefix}${parsed.name} 已存在`, "#fbbf24");
    return;
  }
  mountTools.push({ name: parsed.name, prefix: parsed.prefix, enabled: true });
  renderChips();
  syncVisualSwitchStates();
  saveSessionNow();
}

function buildSessionObj() {
  return {
    autoMountToolsEnabled: document.getElementById("autoMountToolsEnabled").checked,
    mountTools: mountTools.map((t) => ({ name: t.name, prefix: t.prefix, enabled: Boolean(t.enabled) })),
    optionMode: selectedOptionMode || "inline_skill",
    autoAppendOptionHint: document.getElementById("autoAppendOptionHint").checked,
    skillInstalledMode: document.getElementById("skillInstalledMode").checked,
    analyzerModelName: document.getElementById("analyzerModelName").value.trim() || "Hydrogen",
    autoContinueEnabled: document.getElementById("autoContinueEnabled").checked,
    continueText: document.getElementById("continueText").value.trim() || "继续",
    continueTriggerKeywords: document.getElementById("continueTriggerKeywords").value.trim(),
    autoApproveTools: document.getElementById("autoApproveTools").checked,
    autoApprovePriority: document.getElementById("autoApprovePriority").value,
    autoApproveBlacklistEnabled: document.getElementById("autoApproveBlacklistEnabled").checked,
    autoApproveBlacklist: document.getElementById("autoApproveBlacklist").value.trim()
  };
}

function buildGlobalObj() {
  const dotsVal = Number(document.getElementById("dotsStalledSec").value);
  return {
    autoUnstickEnabled: document.getElementById("autoUnstickEnabled").checked,
    dotsStalledSec: Number.isFinite(dotsVal) && dotsVal >= 20 ? Math.min(300, dotsVal) : 75,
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

function saveSessionNow() {
  if (isHydrating || !selectedSessionKey) return;
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = null;
  syncVisualSwitchStates();
  const sk = sessionKeyToStorageKey(selectedSessionKey);
  if (!sk) return;

  const fullCfg = buildSessionObj();
  const sparse = serializeSparseSession(fullCfg, { title: selectedTitle });
  const payload = { [sk]: sparse };
  const nextKnown = mergeKnownToolNames(knownMountToolNames, fullCfg.mountTools);
  if (nextKnown.length !== knownMountToolNames.length || nextKnown.some((v, i) => v !== knownMountToolNames[i])) {
    knownMountToolNames = nextKnown;
    payload.knownMountToolNames = nextKnown;
  }

  let evictedIds = [];
  if (selectedSessionKey.startsWith("conv:")) {
    const cid = selectedSessionKey.slice(5);
    const prevMeta = sessionIndex[cid];
    const nextTitle = (selectedTitle || "").slice(0, 60);
    const nextMc = normalizeMountTools(fullCfg.mountTools).filter((t) => t.enabled).length;
    if (!prevMeta || prevMeta.mc !== nextMc || (nextTitle && prevMeta.t !== nextTitle)) {
      const idxRes = updateSessionIndex(sessionIndex, selectedSessionKey, fullCfg, { title: nextTitle });
      sessionIndex = idxRes.index;
      evictedIds = idxRes.evictedIds;
      payload.sessionIndex = idxRes.index;
    }
  }

  chrome.storage.local.set(payload, () => {
    if (evictedIds.length) chrome.storage.local.remove(evictedIds.map((id) => `s:${id}`));
    renderSessionHeader();
    renderKnownSuggestions();
    flashSaved("✓ 已保存到本会话");
  });
}

function scheduleSessionSave() {
  if (isHydrating) return;
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(saveSessionNow, 350);
}

function saveGlobalNow() {
  if (isHydrating) return;
  clearTimeout(globalSaveTimer);
  globalSaveTimer = null;
  syncVisualSwitchStates();
  chrome.storage.local.set(buildGlobalObj(), () => flashSaved("✓ 全局已保存"));
}

function scheduleGlobalSave() {
  if (isHydrating) return;
  clearTimeout(globalSaveTimer);
  globalSaveTimer = setTimeout(saveGlobalNow, 350);
}

async function hydrateSessionForm(respectActiveInput = false) {
  const sk = selectedSessionKey ? sessionKeyToStorageKey(selectedSessionKey) : "";
  let sCfg = { ...DEFAULT_SESSION_CONFIG, mountTools: [] };
  if (sk) {
    const res = await chrome.storage.local.get(sk);
    sCfg = deserializeSparseSession(res && res[sk]);
  }
  const activeId = respectActiveInput && document.activeElement ? document.activeElement.id : "";

  isHydrating = true;
  mountTools = normalizeMountTools(sCfg.mountTools);
  selectedOptionMode = sCfg.optionMode || "inline_skill";
  document.getElementById("autoMountToolsEnabled").checked = sCfg.autoMountToolsEnabled !== false;
  renderChips();

  document.getElementById("autoAppendOptionHint").checked = sCfg.autoAppendOptionHint !== false;
  document.getElementById("skillInstalledMode").checked = Boolean(sCfg.skillInstalledMode);
  if (activeId !== "analyzerModelName") document.getElementById("analyzerModelName").value = sCfg.analyzerModelName || "Hydrogen";
  document.getElementById("autoContinueEnabled").checked = Boolean(sCfg.autoContinueEnabled);
  if (activeId !== "continueText") document.getElementById("continueText").value = sCfg.continueText || "继续";
  if (activeId !== "continueTriggerKeywords") document.getElementById("continueTriggerKeywords").value = sCfg.continueTriggerKeywords ?? DEFAULT_CONTINUE_TRIGGER_KEYWORDS;
  document.getElementById("autoApproveTools").checked = Boolean(sCfg.autoApproveTools);
  document.getElementById("autoApprovePriority").value = sCfg.autoApprovePriority || "always_first";
  document.getElementById("autoApproveBlacklistEnabled").checked = sCfg.autoApproveBlacklistEnabled !== false;
  if (activeId !== "autoApproveBlacklist") document.getElementById("autoApproveBlacklist").value = sCfg.autoApproveBlacklist ?? DEFAULT_APPROVAL_BLACKLIST_GENERAL;
  renderSessionHeader();
  syncVisualSwitchStates();
  isHydrating = false;
}

function renderGitHubStatus(upd, rulesCache) {
  const curVer = chrome.runtime.getManifest().version || EXTENSION_VERSION;
  const strip = document.getElementById("updateStrip");
  const topBtn = document.getElementById("openUpdaterTopBtn");
  const badge = document.getElementById("sysUpdateBadge");
  const tabSysBadge = document.getElementById("tabSysBadge");
  if (upd && upd.hasUpdate) {
    strip.style.display = "flex";
    document.getElementById("updateStripText").textContent = `✨ 新版本 v${upd.remoteVersion} 可用（当前 v${curVer}）`;
    topBtn.classList.add("has-upd");
    topBtn.textContent = `新v${upd.remoteVersion}`;
    badge.textContent = `可更新 v${upd.remoteVersion}`;
    tabSysBadge.style.display = "inline-block";
    tabSysBadge.textContent = `v${upd.remoteVersion}`;
  } else {
    strip.style.display = "none";
    topBtn.classList.remove("has-upd");
    topBtn.textContent = "更新";
    badge.textContent = `最新 v${curVer}`;
    tabSysBadge.style.display = "none";
  }
  const ruleText = rulesCache && rulesCache.syncedAt ? `规则 ${new Date(rulesCache.syncedAt).toLocaleTimeString().slice(0, 5)}` : "内置基线";
  const chkText = upd && upd.checkedAt ? `检查 ${new Date(upd.checkedAt).toLocaleTimeString().slice(0, 5)}` : "未检查";
  document.getElementById("sysUpdateSummary").textContent = `${chkText} · ${ruleText}。SHA-256 增量防 503 更新。`;
}

async function refreshLiveStatus() {
  try {
    const [telRes, sessRes, anaRes] = await Promise.all([
      chrome.runtime.sendMessage({ type: "GET_ACTIVE_TELEMETRY", tabId: userManuallySelectedKey ? selectedTabId : null }),
      chrome.runtime.sendMessage({ type: "GET_ALL_GEMINI_SESSIONS" }),
      chrome.runtime.sendMessage({ type: "GET_ANALYZER_STATUS" })
    ]);

    if (sessRes && sessRes.ok) {
      const sessions = sessRes.sessions || [];
      openChatSessions = sessions.filter((s) => !s.isAnalyzer);
      document.getElementById("sessionCountBadge").textContent = String(sessions.length);

      const activeChat = openChatSessions.find((s) => s.active) || openChatSessions[0] || null;
      if (!userManuallySelectedKey && activeChat && activeChat.sessionKey !== selectedSessionKey) {
        selectedSessionKey = activeChat.sessionKey;
        selectedTabId = activeChat.tabId;
        selectedConvId = activeChat.convId || "";
        selectedTitle = activeChat.title || "";
        await hydrateSessionForm(true);
      } else {
        renderSessionHeader();
      }

      const list = document.getElementById("sessionsList");
      while (list.firstChild) list.removeChild(list.firstChild);
      if (!sessions.length) {
        const empty = document.createElement("div");
        empty.className = "sub-hint";
        empty.style.margin = "0";
        empty.textContent = "未检测到 Gemini 对话页";
        list.appendChild(empty);
      } else {
        for (const s of sessions) {
          const isBound = !s.isAnalyzer && s.sessionKey === selectedSessionKey;
          const row = document.createElement("div");
          row.className = "session-row" + (s.isAnalyzer ? " analyzer" : isBound ? " bound" : "");
          const t = s.telemetry || {};
          const dot = document.createElement("span");
          const ph = t.blockedApprovalKeyword ? "BLOCKED" : (t.phase || "IDLE");
          dot.className = "s-dot" + (ph === "STREAMING" || ph === "ANALYZING" ? " streaming" : ph === "DEADLOCKED" || ph === "BLOCKED" ? " err" : ph === "OPT_PICK" ? " opt" : "");

          const meta = document.createElement("div");
          meta.className = "session-meta";
          const title = document.createElement("div");
          title.className = "session-title";
          title.textContent = s.isAnalyzer ? "🧠 按需分析页（闲置自动关）" : `${s.active ? "● " : ""}${s.title}`;
          const sub = document.createElement("div");
          sub.className = "session-sub";
          const tok = t.estTokens >= 1000 ? `${(t.estTokens / 1000).toFixed(1)}kT` : `${t.estTokens || 0}T`;
          const flags = [];
          if (t.activeMountToolsCount) flags.push(`@${t.activeMountToolsCount}`);
          if (t.autoContinueEnabled) flags.push("续");
          if (t.autoApproveTools) flags.push("审");
          sub.textContent = s.isAnalyzer ? `Tab#${s.tabId}` : `${ph} · ${tok}${flags.length ? " · " + flags.join(" ") : ""} · ${s.convId ? s.convId.slice(0, 6) : "草稿"}`;
          meta.append(title, sub);

          const actions = document.createElement("div");
          actions.style.cssText = "display:flex;gap:4px;";
          if (!s.isAnalyzer) {
            const bindSession = async () => {
              selectedSessionKey = s.sessionKey;
              selectedTabId = s.tabId;
              selectedConvId = s.convId || "";
              selectedTitle = s.title || "";
              userManuallySelectedKey = true;
              await hydrateSessionForm(false);
              refreshLiveStatus();
            };
            row.addEventListener("click", bindSession);
            const editBtn = document.createElement("button");
            editBtn.className = isBound ? "mini-btn primary" : "mini-btn";
            editBtn.textContent = isBound ? "当前" : "绑定";
            editBtn.addEventListener("click", (e) => { e.stopPropagation(); bindSession(); });
            actions.appendChild(editBtn);
          }
          const jumpBtn = document.createElement("button");
          jumpBtn.className = "mini-btn";
          jumpBtn.textContent = "定位";
          jumpBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            chrome.runtime.sendMessage({ type: "FOCUS_GEMINI_TAB", tabId: s.tabId });
          });
          actions.appendChild(jumpBtn);
          row.append(dot, meta, actions);
          list.appendChild(row);
        }
      }
    }

    if (telRes && telRes.ok) {
      activeWindowId = telRes.windowId;
      const pill = document.getElementById("livePhase");
      const phase = (telRes.telemetry && (telRes.telemetry.blockedApprovalKeyword ? "BLOCKED" : telRes.telemetry.phase)) || "IDLE";
      pill.textContent = phase;
      const colors = { BLOCKED: "#dc2626", DEADLOCKED: "#dc2626", STUCK_DOTS: "#ea580c", RECOVERING: "#f97316", ANALYZING: "#2563eb", OPT_PICK: "#2563eb", STREAMING: "#d97706", COMPACTING: "#7c3aed", IDLE: "#16a34a" };
      pill.style.background = colors[phase] || "#334155";
    }

    if (anaRes && anaRes.ok) {
      document.getElementById("analyzerStatusLine").textContent = anaRes.alive
        ? `按需分析页：运行中 (Tab#${anaRes.analyzerTabId} · ${anaRes.usageCount || 0}次，5分钟闲置自动关)`
        : "按需分析页：未启动（0 额外进程内存）";
    }
  } catch (_) {}
}

async function copyOrDownloadSkillMd(mode) {
  try {
    const text = await (await fetch(chrome.runtime.getURL("config/geminiwatcher-SKILL.md"))).text();
    if (mode === "copy") {
      await navigator.clipboard.writeText(text);
      showToast("SKILL.md 已复制到剪贴板", "#22c55e");
    } else {
      const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "SKILL.md";
      a.click();
      URL.revokeObjectURL(url);
      showToast("已下载 SKILL.md，可上传至 Gemini App", "#22c55e");
    }
  } catch (err) {
    showToast("操作失败: " + String(err.message || err), "#ef4444");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  document.getElementById("versionTag").textContent = `v${chrome.runtime.getManifest().version || EXTENSION_VERSION}`;
  document.querySelectorAll(".tab-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  try {
    const lastTab = localStorage.getItem("gw_popup_tab");
    if (lastTab === "system") switchTab("system");
  } catch (_) {}

  document.addEventListener("keydown", (e) => {
    if (e.altKey && e.key === "1") { e.preventDefault(); switchTab("main"); }
    else if (e.altKey && e.key === "2") { e.preventDefault(); switchTab("system"); }
  });

  // 分段式选项模式按钮
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedOptionMode = btn.dataset.optMode || "inline_skill";
      saveSessionNow();
    });
  });

  // 顶部 4 键秒开/秒关总览条
  document.getElementById("quickMountBtn").addEventListener("click", () => {
    const cb = document.getElementById("autoMountToolsEnabled");
    cb.checked = !cb.checked;
    saveSessionNow();
    showToast(cb.checked ? "已开启本会话挂载" : "已关闭本会话挂载", cb.checked ? "#22c55e" : "#94a3b8");
  });
  document.getElementById("quickOptBtn").addEventListener("click", () => {
    const order = ["inline_skill", "separate_tab", "off"];
    selectedOptionMode = order[(order.indexOf(selectedOptionMode) + 1) % order.length];
    saveSessionNow();
    const label = { inline_skill: "主会话选项块", separate_tab: "Hydrogen 按需", off: "关闭选项" }[selectedOptionMode];
    showToast(`选项模式：${label}`, "#60a5fa");
  });
  document.getElementById("quickContBtn").addEventListener("click", () => {
    const cb = document.getElementById("autoContinueEnabled");
    cb.checked = !cb.checked;
    saveSessionNow();
    showToast(cb.checked ? "已开启自动继续" : "已关闭自动继续", cb.checked ? "#22c55e" : "#94a3b8");
  });
  document.getElementById("quickApproveBtn").addEventListener("click", () => {
    const cb = document.getElementById("autoApproveTools");
    cb.checked = !cb.checked;
    saveSessionNow();
    showToast(cb.checked ? "已开启工具自动审批" : "已关闭自动审批", cb.checked ? "#22c55e" : "#94a3b8");
  });

  const raw = await chrome.storage.local.get(null);
  const { config: cfg, setPatch, removeKeys } = migrateToV3Storage(raw || {});
  if (Object.keys(setPatch).length) await chrome.storage.local.set(setPatch);
  if (removeKeys.length) await chrome.storage.local.remove(removeKeys);

  sessionIndex = cfg.sessionIndex || {};
  knownMountToolNames = Array.isArray(cfg.knownMountToolNames) ? cfg.knownMountToolNames : [];

  isHydrating = true;
  document.getElementById("autoUnstickEnabled").checked = cfg.autoUnstickEnabled !== false;
  document.getElementById("dotsStalledSec").value = Number(cfg.dotsStalledSec) >= 20 ? Number(cfg.dotsStalledSec) : 75;
  document.getElementById("autoReloadOnStall").checked = cfg.autoReloadOnStall !== false;
  document.getElementById("autoMigrateOnDeadlock").checked = Boolean(cfg.autoMigrateOnDeadlock);
  document.getElementById("userTypingGuardEnabled").checked = cfg.userTypingGuardEnabled !== false;
  document.getElementById("audioKeepAlive").checked = Boolean(cfg.audioKeepAlive);
  document.getElementById("notifyOnEvents").checked = cfg.notifyOnEvents !== false;
  document.getElementById("soundAlertEnabled").checked = cfg.soundAlertEnabled !== false;
  document.getElementById("githubAutoCheckUpdate").checked = cfg.githubAutoCheckUpdate !== false;
  document.getElementById("githubAutoSyncRules").checked = cfg.githubAutoSyncRules !== false;
  isHydrating = false;

  renderGitHubStatus(raw.githubUpdateState, raw.remoteRulesCache);
  await refreshLiveStatus();
  if (selectedSessionKey) await hydrateSessionForm(false);
  else syncVisualSwitchStates();

  if (chrome.storage.session && chrome.storage.session.onChanged) {
    chrome.storage.session.onChanged.addListener(() => refreshLiveStatus());
  }

  document.getElementById("activeSessionSelect").addEventListener("change", async (e) => {
    const key = e.target.value;
    if (!key) return;
    const found = openChatSessions.find((s) => s.sessionKey === key);
    selectedSessionKey = key;
    selectedTabId = found ? found.tabId : null;
    selectedConvId = found ? found.convId : (key.startsWith("conv:") ? key.slice(5) : "");
    selectedTitle = found ? found.title : ((sessionIndex[selectedConvId] && sessionIndex[selectedConvId].t) || "");
    userManuallySelectedKey = true;
    await hydrateSessionForm(false);
  });

  document.getElementById("copySessionCfgBtn").addEventListener("click", async () => {
    const srcKey = document.getElementById("copyFromSessionSelect").value;
    const srcSk = sessionKeyToStorageKey(srcKey);
    const dstSk = sessionKeyToStorageKey(selectedSessionKey);
    if (!srcSk || !dstSk) return;
    const res = await chrome.storage.local.get(srcSk);
    const srcCfg = deserializeSparseSession(res && res[srcSk]);
    const { index: nextIdx } = updateSessionIndex(sessionIndex, selectedSessionKey, srcCfg, { title: selectedTitle });
    sessionIndex = nextIdx;
    await chrome.storage.local.set({ [dstSk]: serializeSparseSession(srcCfg, { title: selectedTitle }), sessionIndex: nextIdx });
    await hydrateSessionForm(false);
    showToast("已复制到当前会话", "#22c55e");
  });

  document.getElementById("resetSessionCfgBtn").addEventListener("click", async () => {
    const dstSk = sessionKeyToStorageKey(selectedSessionKey);
    if (!dstSk) return;
    await chrome.storage.local.remove(dstSk);
    await hydrateSessionForm(false);
    showToast("已恢复本会话默认设置", "#94a3b8");
  });

  document.getElementById("addToolBtn").addEventListener("click", addNewTool);
  document.getElementById("newToolInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addNewTool(); }
  });

  ["autoMountToolsEnabled", "autoAppendOptionHint", "skillInstalledMode", "autoContinueEnabled", "autoApproveTools", "autoApprovePriority", "autoApproveBlacklistEnabled"].forEach((id) => {
    document.getElementById(id).addEventListener("change", saveSessionNow);
  });
  ["analyzerModelName", "continueText", "continueTriggerKeywords", "autoApproveBlacklist"].forEach((id) => {
    document.getElementById(id).addEventListener("input", scheduleSessionSave);
  });

  ["autoUnstickEnabled", "autoReloadOnStall", "autoMigrateOnDeadlock", "userTypingGuardEnabled", "audioKeepAlive", "notifyOnEvents", "soundAlertEnabled", "githubAutoCheckUpdate", "githubAutoSyncRules"].forEach((id) => {
    document.getElementById(id).addEventListener("change", saveGlobalNow);
  });
  document.getElementById("dotsStalledSec").addEventListener("input", scheduleGlobalSave);

  document.getElementById("copySkillMdBtn").addEventListener("click", () => copyOrDownloadSkillMd("copy"));
  document.getElementById("downloadSkillMdBtn").addEventListener("click", () => copyOrDownloadSkillMd("download"));
  document.getElementById("analyzeNowBtn").addEventListener("click", () =>
    chrome.runtime.sendMessage({ type: "DISPATCH_TO_GEMINI_TAB", tabId: selectedTabId, payload: { action: "ANALYZE_NOW" } })
  );
  document.getElementById("closeAnalyzerBtn").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "CLOSE_ANALYZER_TAB" });
    showToast("已关闭分析页并释放内存", "#22c55e");
    refreshLiveStatus();
  });
  document.getElementById("unstickNowBtn").addEventListener("click", () =>
    chrome.runtime.sendMessage({ type: "DISPATCH_TO_GEMINI_TAB", tabId: selectedTabId, payload: { action: "UNSTICK_NOW" } })
  );
  document.getElementById("rescueNewSessionBtn").addEventListener("click", () =>
    chrome.runtime.sendMessage({ type: "DISPATCH_TO_GEMINI_TAB", tabId: selectedTabId, payload: { action: "RESCUE_NEW_SESSION", autoSend: true } })
  );
  document.getElementById("refreshSessionsBtn").addEventListener("click", refreshLiveStatus);
  document.getElementById("openSidePanelBtn").addEventListener("click", () => chrome.runtime.sendMessage({ type: "OPEN_SIDEPANEL", windowId: activeWindowId }));

  const openUpdater = () => chrome.runtime.sendMessage({ type: "OPEN_UPDATER_PAGE" });
  document.getElementById("openUpdaterTopBtn").addEventListener("click", openUpdater);
  document.getElementById("openUpdaterBtn").addEventListener("click", openUpdater);
  document.getElementById("updateStripBtn").addEventListener("click", openUpdater);

  document.getElementById("checkUpdateBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "CHECK_GITHUB_UPDATE", force: true });
    if (res && res.ok && res.state) {
      const d = await chrome.storage.local.get("remoteRulesCache");
      renderGitHubStatus(res.state, d && d.remoteRulesCache);
      showToast(res.state.hasUpdate ? `发现新版本 v${res.state.remoteVersion}` : `已是最新 v${res.state.currentVersion}`);
    }
  });
  document.getElementById("syncRulesBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "SYNC_REMOTE_RULES" });
    if (res && res.ok) {
      const d = await chrome.storage.local.get("githubUpdateState");
      renderGitHubStatus(d && d.githubUpdateState, res.cache);
      showToast("云端选择器热同步成功", "#22c55e");
    }
  });
  document.getElementById("exportBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "DISPATCH_TO_GEMINI_TAB", tabId: selectedTabId, payload: { action: "EXPORT_LOGS" } });
    if (!res || !res.ok || !res.resp) { showToast("未连接到 Gemini 标签页", "#ef4444"); return; }
    const url = URL.createObjectURL(new Blob([JSON.stringify(res.resp, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `gemini-watcher-log-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  chrome.storage.onChanged.addListener((changes) => {
    const curSk = sessionKeyToStorageKey(selectedSessionKey);
    if (curSk && changes[curSk] && !sessionSaveTimer) hydrateSessionForm(true);
    if (changes.knownMountToolNames) {
      knownMountToolNames = Array.isArray(changes.knownMountToolNames.newValue) ? changes.knownMountToolNames.newValue : [];
      renderKnownSuggestions();
    }
    if (changes.sessionIndex) {
      sessionIndex = (changes.sessionIndex.newValue && typeof changes.sessionIndex.newValue === "object") ? changes.sessionIndex.newValue : {};
      renderSessionHeader();
    }
    if (changes.githubUpdateState || changes.remoteRulesCache) {
      chrome.storage.local.get(["githubUpdateState", "remoteRulesCache"], (d) =>
        renderGitHubStatus(d.githubUpdateState, d.remoteRulesCache)
      );
    }
  });
});
