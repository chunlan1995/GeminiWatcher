/**
 * GeminiWatcher v3.0.0 Event-Driven Content Orchestrator
 * - 极简模块化：UI 交由 GW_UI，按需分析交由 GW_ANALYZER，纯逻辑来自 GW_SHARED
 * - 事件驱动零空转：空闲态 0 定时器 / 0 DOM 轮询；仅在流活跃或恢复中启动 1s 检测器
 * - 默认主会话内联选项块 (gw-options)：0 额外标签页，配合 SKILL.md 兼容官方 Gemini App
 * - 严格按会话 ID 稀疏存储 (s:<convId> / d:<tabId>)，单次写入仅 ~150B
 * - 零重复自动重发：每回合至多自动恢复一次（优先原生重试 / 1 次安全刷新）
 */
(() => {
  if (window.__GEMINI_WATCHER_CONTENT_ACTIVE__) return;
  window.__GEMINI_WATCHER_CONTENT_ACTIVE__ = true;

  const {
    SESSION_SCOPED_KEYS,
    DEFAULT_SESSION_CONFIG,
    DEFAULT_CONFIG,
    DEFAULT_REMOTE_RULES,
    DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
    INLINE_OPTION_HINT_TEXT,
    parseGeminiRoute,
    formatMountToken,
    normalizeMountTools,
    mergeKnownToolNames,
    makeSessionKey,
    sessionKeyToStorageKey,
    pickSessionFields,
    deserializeSparseSession,
    serializeSparseSession,
    updateSessionIndex,
    resolveEffectiveConfig,
    migrateToV3Storage,
    mergeRemoteRules,
    detectContinuePrompt,
    parseOptionAnalysisResponse,
    extractLocalFallbackOptions,
    classifyApprovalLabel,
    checkApprovalBlacklist,
    detectCompactionText,
    isErrorBannerText,
    isModelReplySystemError,
    isEmptyOrDotsOnlyText,
    buildDeadlockRescuePrompt,
    evaluateStreamHealth
  } = globalThis.GW_SHARED;

  const UI = globalThis.GW_UI;
  const ANALYZER = globalThis.GW_ANALYZER;

  const TARGET_ORIGIN =
    location.origin && location.origin !== "null" ? location.origin : "https://gemini.google.com";

  let globalConfig = { ...DEFAULT_CONFIG };
  let sessionIndex = {};
  let knownMountToolNames = [];
  let currentSessionCfg = { ...DEFAULT_SESSION_CONFIG, mountTools: [] };
  let currentRoute = parseGeminiRoute(location.pathname);
  let currentSessionKey = makeSessionKey(currentRoute.convId, null);
  let config = resolveEffectiveConfig(globalConfig, currentSessionCfg);
  let activeRemoteRules = mergeRemoteRules(DEFAULT_REMOTE_RULES);
  let githubHasUpdate = false;
  let githubRemoteVersion = "";

  const activeStreamIds = new Set();

  const runtime = {
    tabId: null,
    sessionKey: currentSessionKey,
    isAnalyzerTab: false,
    phase: "IDLE",
    execSubstate: "NONE",

    approvalCount: 0,
    blockedApprovalKeyword: "",
    blockedApprovalSnippet: "",
    lastBlockedNotifiedSig: "",
    lastAutoApproveAt: 0,

    autoContinueCount: 0,
    lastAutoContinueAt: 0,
    lastAutoContinuedSig: "",
    lastProcessedModelSig: "",
    lastStableReplySig: "",
    lastStableReplySince: 0,
    lastAnalyzedResult: null,
    isAnalyzingOptions: false,

    isInternalSendDispatch: false,
    isProgrammaticEdit: false,
    isSendingLock: false,
    userComposing: false,
    lastUserEditAt: 0,

    compactionGraceUntil: 0,
    lastProgressAt: Date.now(),
    lastThoughtsAt: 0,
    lastThoughtsLength: 0,

    awaitingReplyForTurn: false,
    reloadCount: 0,
    deadlockReason: "",
    lastSentPrompt: "",
    turnRecoveryAttemptedKey: "",
    lastHandledErrorSig: "",
    isHandlingStallLock: false,
    lastStallHandledAt: 0,
    lastReloadRequestedAt: 0,
    rescueBannerDismissed: false,
    dotsWaitingSec: 0,
    hasAutoMigrated: false,

    activeStreams: 0,
    streamStatus: "IDLE_EMPTY",
    upstreamState: "IDLE",
    upstreamStartAt: 0,
    upstreamLastChunkAt: 0,
    upstreamLastEndAt: 0,
    upstreamLastRpcAt: 0,
    upstreamBytes: 0,

    convId: currentRoute.convId,
    lastObservedConvId: currentRoute.convId,
    userTurns: 0,
    modelTurns: 0,
    estTokens: 0,
    latestModelChars: 0,
    latestModelPreview: "",

    logs: []
  };

  let port = null;
  let silenceTimer = null;
  let fastApprovalTimer = null;
  let mutationThrottleTimer = null;
  let activeTickerId = null;
  let domObserver = null;
  let observedRootEl = null;
  let resizeObserver = null;
  let observedAnchorEl = null;
  let optionsTrayDismissed = false;
  let extensionInvalidated = false;
  let audioCtx = null;
  let lastHeartbeatSig = "";
  let lastHeartbeatAt = 0;
  let hudHidden = false;
  try { hudHidden = localStorage.getItem("gw_hud_hidden") === "1"; } catch (_) {}

  const turnLengthCache = new WeakMap();
  let latestScopedCache = { el: null, rawLen: -1, scoped: { full: "", strip_code: "", gwOptionsRaw: "" } };

  // ==================== 基础工具 ====================
  function selList(key) {
    return (
      (activeRemoteRules && activeRemoteRules.selectors && activeRemoteRules.selectors[key]) ||
      DEFAULT_REMOTE_RULES.selectors[key] ||
      []
    );
  }

  function queryFirst(list, root = document) {
    for (const sel of list) {
      try {
        const el = root.querySelector(sel);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  }

  function queryAll(list, root = document) {
    for (const sel of list) {
      try {
        const nodes = root.querySelectorAll(sel);
        if (nodes && nodes.length) return Array.from(nodes);
      } catch (_) {}
    }
    return [];
  }

  function addLog(level, text) {
    runtime.logs.unshift({ time: new Date().toTimeString().slice(0, 8), level, text });
    if (runtime.logs.length > 50) runtime.logs.length = 50;
  }

  function hashSig(count, text) {
    const clean = (text || "").trim();
    return clean ? `${count}:${clean.length}:${clean.slice(0, 48)}::${clean.slice(-64)}` : "";
  }

  function getCleanTitle() {
    return String(document.title || "").replace(/\s*[-–—|]\s*Google Gemini.*$/i, "").trim();
  }

  function isExtValid() {
    try {
      return Boolean(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function handleInvalidated() {
    if (extensionInvalidated) return;
    extensionInvalidated = true;
    clearSilenceTimer();
    stopActiveTicker();
    stopObserver();
    stopAudioKeepAlive();
    renderHudNow();
    UI.setStatus("✨ 插件已更新，刷新本页生效", "#60a5fa");
  }

  function isBtnVisible(el, relaxedForBg = false) {
    if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0 || style.pointerEvents === "none") {
      return false;
    }
    if (relaxedForBg) return true;
    const rect = el.getBoundingClientRect();
    return Boolean(rect && rect.width >= 12 && rect.height >= 12 && rect.bottom >= 0 && rect.top <= window.innerHeight + 60);
  }

  const queryUsers = () => queryAll(selList("userQuery"));
  const queryModels = () => queryAll(selList("modelResponse"));
  const findEditor = () => queryFirst(selList("editor"));

  function findComposerAnchor() {
    const editor = findEditor();
    if (editor) {
      for (const sel of selList("composerAnchor")) {
        const box = editor.closest && editor.closest(sel);
        if (box) return box;
      }
      if (editor.parentElement) return editor.parentElement;
    }
    return queryFirst(selList("composerAnchor"));
  }

  function findSendButton(relaxed = false) {
    for (const sel of selList("sendButton")) {
      try {
        const btn = document.querySelector(sel);
        if (btn && isBtnVisible(btn, relaxed)) return btn;
      } catch (_) {}
    }
    const icon = document.querySelector('button mat-icon[data-mat-icon-name="send"], button mat-icon[fonticon="send"]');
    const parent = icon && icon.closest && icon.closest("button");
    return parent && isBtnVisible(parent, relaxed) ? parent : null;
  }

  function findStopButton(relaxed = false) {
    for (const sel of selList("stopButton")) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (el && isBtnVisible(el, relaxed)) return el;
        }
      } catch (_) {}
    }
    const icon = document.querySelector('button mat-icon[data-mat-icon-name="stop"], button mat-icon[fonticon="stop"]');
    const parent = icon && icon.closest && icon.closest("button");
    return parent && isBtnVisible(parent, relaxed) ? parent : null;
  }

  function isStopVisible(relaxed = false) {
    if (findStopButton(relaxed)) return true;
    const stopIcon = document.querySelector(".stop-icon");
    if (!stopIcon) return false;
    return relaxed ? window.getComputedStyle(stopIcon).display !== "none" : stopIcon.offsetParent !== null;
  }

  function clickRobust(btn) {
    try {
      const rect = btn.getBoundingClientRect();
      const init = { bubbles: true, cancelable: true, view: window, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
      btn.dispatchEvent(new PointerEvent("pointerdown", init));
      btn.dispatchEvent(new MouseEvent("mousedown", init));
      btn.dispatchEvent(new PointerEvent("pointerup", init));
      btn.dispatchEvent(new MouseEvent("mouseup", init));
      btn.click();
      return true;
    } catch (_) {
      try { btn.click(); return true; } catch (__) { return false; }
    }
  }

  // 单次 cloneNode(true) + 纯 textContent（修复分离节点 innerText 浪费与双重深拷贝）
  function extractLatestScopedTexts(force = false) {
    const models = queryModels();
    if (!models.length) return { full: "", strip_code: "", gwOptionsRaw: "" };
    const lastEl = models[models.length - 1];
    const rawLen = (lastEl.textContent || "").length;
    if (!force && latestScopedCache.el === lastEl && latestScopedCache.rawLen === rawLen) {
      return latestScopedCache.scoped;
    }

    const clone = lastEl.cloneNode(true);
    const thoughtSel = selList("thoughts").join(", ");
    if (thoughtSel) clone.querySelectorAll(thoughtSel).forEach((n) => n.remove());

    // 先单独捕获 gw-options 代码块文本（避开代码顶栏 Copy code 干扰）
    let gwOptionsRaw = "";
    const codeBlocks = clone.querySelectorAll("pre code, pre, code-block");
    for (let i = codeBlocks.length - 1; i >= 0; i--) {
      const txt = (codeBlocks[i].textContent || "").trim();
      if (txt.includes('"options"') || txt.includes('"needsContinueOnly"') || txt.includes("gw-options")) {
        gwOptionsRaw = txt;
        break;
      }
    }

    const full = (clone.textContent || "").trim();
    clone.querySelectorAll("pre, code, code-block, .code-block").forEach((n) => n.remove());
    const strip_code = (clone.textContent || "").replace(/```[\s\S]*?```/g, " ").trim();

    const scoped = { full, strip_code, gwOptionsRaw };
    latestScopedCache = { el: lastEl, rawLen, scoped };
    return scoped;
  }

  function measureTurnLen(el, isTail) {
    if (!isTail && turnLengthCache.has(el)) return turnLengthCache.get(el);
    const len = (el.textContent || "").length;
    if (!isTail && len > 0) turnLengthCache.set(el, len);
    return len;
  }

  function measureThoughtChars(models) {
    if (!models.length) return 0;
    let total = 0;
    for (const n of queryAll(selList("thoughts"), models[models.length - 1])) {
      total += (n.textContent || "").length;
    }
    return total;
  }

  // ==================== 会话稀疏存储读写 ====================
  function refreshEffectiveConfig() {
    config = resolveEffectiveConfig(globalConfig, currentSessionCfg);
  }

  async function loadCurrentSessionFromStorage() {
    currentRoute = parseGeminiRoute(location.pathname);
    runtime.convId = currentRoute.convId;
    currentSessionKey = makeSessionKey(currentRoute.convId, runtime.tabId);
    runtime.sessionKey = currentSessionKey;
    const sk = sessionKeyToStorageKey(currentSessionKey);
    if (!sk || !isExtValid()) {
      currentSessionCfg = { ...DEFAULT_SESSION_CONFIG, mountTools: [] };
      refreshEffectiveConfig();
      return;
    }
    try {
      const res = await chrome.storage.local.get(sk);
      currentSessionCfg = deserializeSparseSession(res && res[sk]);
    } catch (_) {
      currentSessionCfg = { ...DEFAULT_SESSION_CONFIG, mountTools: [] };
    }
    refreshEffectiveConfig();
  }

  async function saveCurrentSessionPatch(patch, extraKnownTools = null) {
    if (!isExtValid()) return;
    currentSessionKey = makeSessionKey(runtime.convId, runtime.tabId);
    runtime.sessionKey = currentSessionKey;
    const sk = sessionKeyToStorageKey(currentSessionKey);
    if (!sk) return;

    const merged = {
      ...currentSessionCfg,
      ...pickSessionFields(patch)
    };
    currentSessionCfg = merged;
    refreshEffectiveConfig();

    const sparse = serializeSparseSession(merged, { title: getCleanTitle() });
    const payload = { [sk]: sparse };

    if (extraKnownTools !== null || (patch && Array.isArray(patch.mountTools))) {
      const nextKnown = mergeKnownToolNames(
        knownMountToolNames,
        extraKnownTools !== null ? extraKnownTools : patch.mountTools
      );
      if (nextKnown.length !== knownMountToolNames.length || nextKnown.some((v, i) => v !== knownMountToolNames[i])) {
        knownMountToolNames = nextKnown;
        payload.knownMountToolNames = nextKnown;
      }
    }

    let evictedIds = [];
    if (currentSessionKey.startsWith("conv:")) {
      const cid = currentSessionKey.slice(5);
      const prevMeta = sessionIndex[cid];
      const nextTitle = getCleanTitle().slice(0, 60);
      const nextMc = normalizeMountTools(merged.mountTools).filter((t) => t.enabled).length;
      if (!prevMeta || prevMeta.mc !== nextMc || (nextTitle && prevMeta.t !== nextTitle)) {
        const idxRes = updateSessionIndex(sessionIndex, currentSessionKey, merged, { title: nextTitle });
        sessionIndex = idxRes.index;
        evictedIds = idxRes.evictedIds;
        payload.sessionIndex = idxRes.index;
      }
    }

    try {
      await chrome.storage.local.set(payload);
      if (evictedIds.length) {
        await chrome.storage.local.remove(evictedIds.map((id) => `s:${id}`));
      }
    } catch (_) {}

    renderBarNow();
    renderHudNow();
    sendHeartbeat(false);
  }

  let draftPromoteInFlight = false;
  async function promoteDraftIfNeeded(newConvId) {
    if (!newConvId || !runtime.tabId || draftPromoteInFlight || !isExtValid()) return;
    const dk = sessionKeyToStorageKey(makeSessionKey("", runtime.tabId));
    const ck = sessionKeyToStorageKey(makeSessionKey(newConvId, runtime.tabId));
    if (!dk || !ck) return;
    draftPromoteInFlight = true;
    try {
      const data = await chrome.storage.local.get([dk, ck]);
      if (!data || !data[dk]) return;
      if (!data[ck]) {
        const promotedCfg = deserializeSparseSession(data[dk]);
        const { index: nextIdx } = updateSessionIndex(
          sessionIndex,
          makeSessionKey(newConvId, runtime.tabId),
          promotedCfg,
          { title: getCleanTitle() }
        );
        sessionIndex = nextIdx;
        await chrome.storage.local.set({
          [ck]: serializeSparseSession(promotedCfg, { title: getCleanTitle() }),
          sessionIndex: nextIdx
        });
        currentSessionCfg = promotedCfg;
        refreshEffectiveConfig();
      }
      await chrome.storage.local.remove(dk);
    } catch (_) {
    } finally {
      draftPromoteInFlight = false;
    }
  }

  function resetStallState(resetDeadline = true) {
    runtime.deadlockReason = "";
    runtime.turnRecoveryAttemptedKey = "";
    runtime.lastHandledErrorSig = "";
    runtime.dotsWaitingSec = 0;
    runtime.rescueBannerDismissed = false;
    runtime.hasAutoMigrated = false;
    if (resetDeadline) runtime.lastProgressAt = Date.now();
  }

  function resetPerConvRuntime() {
    clearSilenceTimer();
    stopActiveTicker();
    activeStreamIds.clear();
    runtime.activeStreams = 0;
    runtime.streamStatus = "IDLE_EMPTY";
    runtime.upstreamState = "IDLE";
    runtime.upstreamStartAt = 0;
    runtime.upstreamLastChunkAt = 0;
    runtime.upstreamLastEndAt = 0;
    runtime.upstreamLastRpcAt = 0;
    runtime.upstreamBytes = 0;
    runtime.lastProcessedModelSig = "";
    runtime.lastStableReplySig = "";
    runtime.lastStableReplySince = 0;
    runtime.lastAutoContinuedSig = "";
    runtime.lastAnalyzedResult = null;
    runtime.isAnalyzingOptions = false;
    runtime.awaitingReplyForTurn = false;
    runtime.reloadCount = 0;
    runtime.lastThoughtsLength = 0;
    runtime.lastThoughtsAt = 0;
    runtime.lastSentPrompt = "";
    optionsTrayDismissed = false;
    resetStallState(true);
    latestScopedCache = { el: null, rawLen: -1, scoped: { full: "", strip_code: "", gwOptionsRaw: "" } };
    if (["STUCK_DOTS", "RECOVERING", "DEADLOCKED", "OPT_PICK", "ANALYZING"].includes(runtime.phase)) {
      setPhase("IDLE");
    }
  }

  async function handleRouteTransition() {
    const nextRoute = parseGeminiRoute(location.pathname);
    const prevConvId = runtime.lastObservedConvId;
    currentRoute = nextRoute;

    if (!nextRoute.isChat) {
      // 非聊天页（/agent, /tasks, /customize, /skills）：彻底休眠不干扰
      stopActiveTicker();
      stopObserver();
      stopAudioKeepAlive();
      UI.hideAll();
      return;
    }

    if (prevConvId !== nextRoute.convId) {
      const draftWasActive = Boolean(!prevConvId && nextRoute.convId && (runtime.awaitingReplyForTurn || runtime.lastSentPrompt || runtime.userTurns > 0));
      runtime.convId = nextRoute.convId;
      runtime.lastObservedConvId = nextRoute.convId;
      if (draftWasActive) {
        await promoteDraftIfNeeded(nextRoute.convId);
      } else {
        resetPerConvRuntime();
        await loadCurrentSessionFromStorage();
        const sc = extractLatestScopedTexts(true);
        if (sc.full && !isEmptyOrDotsOnlyText(sc.full)) {
          runtime.lastProcessedModelSig = hashSig(queryModels().length, sc.full);
        }
      }
    }

    ensureObserverAttached();
    renderBarNow();
    renderHudNow();
    sendHeartbeat(false);
  }

  function scanConversationContext(forceDeep = false) {
    if (!currentRoute.isChat) return { full: "", strip_code: "", gwOptionsRaw: "" };

    const prevUsers = runtime.userTurns;
    const prevModels = runtime.modelTurns;
    const users = queryUsers();
    const models = queryModels();
    runtime.userTurns = users.length;
    runtime.modelTurns = models.length;

    if (users.length > prevUsers && prevUsers > 0) {
      runtime.awaitingReplyForTurn = true;
      runtime.lastProgressAt = Date.now();
      runtime.lastThoughtsLength = 0;
    }

    let chars = 0;
    for (let i = 0; i < users.length; i++) chars += measureTurnLen(users[i], i === users.length - 1);
    for (let i = 0; i < models.length; i++) chars += measureTurnLen(models[i], i === models.length - 1);
    runtime.estTokens = Math.round(chars / 1.6);

    const thoughtChars = measureThoughtChars(models);
    if (thoughtChars > runtime.lastThoughtsLength) {
      runtime.lastThoughtsLength = thoughtChars;
      runtime.lastThoughtsAt = Date.now();
      runtime.lastProgressAt = Date.now();
    } else if (models.length !== prevModels) {
      runtime.lastThoughtsLength = thoughtChars;
    }

    const scoped = extractLatestScopedTexts(forceDeep);
    if (models.length) {
      const hasReal = Boolean(scoped.full && !isEmptyOrDotsOnlyText(scoped.full));
      const grew = hasReal && (scoped.full.length > runtime.latestModelChars || models.length > prevModels);
      if (grew) {
        runtime.lastProgressAt = Date.now();
        runtime.awaitingReplyForTurn = false;
        if (runtime.dotsWaitingSec > 0 || ["STUCK_DOTS", "RECOVERING", "DEADLOCKED"].includes(runtime.phase)) {
          resetStallState(false);
          if (["STUCK_DOTS", "RECOVERING", "DEADLOCKED"].includes(runtime.phase)) setPhase("STREAMING");
        }
      }
      runtime.latestModelChars = hasReal ? scoped.full.length : 0;
      runtime.latestModelPreview = hasReal ? scoped.full.replace(/\s+/g, " ").slice(-120) : "";
    } else {
      runtime.latestModelChars = 0;
      runtime.latestModelPreview = "";
    }
    return scoped;
  }

  // ==================== 工具调用弹窗审批 ====================
  const EXCLUDED_APPROVAL =
    "#gemini-watcher-hud-host, #gw-mount-bar-host, nav, aside, [role='navigation'], bard-sidenav, side-nav, conversations-list, user-query, pre, code, code-block, rich-textarea";

  function extractBtnLabel(btn) {
    const mdc = btn.querySelector(".mdc-button__label, .mat-mdc-button-touch-target + span");
    if (mdc) {
      const t = (mdc.textContent || "").trim();
      if (t) return t;
    }
    const clone = btn.cloneNode(true);
    clone.querySelectorAll("mat-icon, .mat-icon, .google-symbols, .material-icons, svg, img, .mat-mdc-button-ripple, .mat-ripple").forEach((n) => n.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim() || (btn.getAttribute("aria-label") || "").trim();
  }

  function extractCardContext(btn) {
    const box = btn.closest && btn.closest("mat-dialog-container, [role='alertdialog'], [role='dialog'], .cdk-overlay-pane, tool-confirmation, .tool-confirmation, action-confirmation, permission-request, mat-card");
    if (box) {
      const t = (box.textContent || "").replace(/\s+/g, " ").trim();
      if (t.length >= 8) return t.slice(0, 2200);
    }
    let cur = btn.parentElement;
    let best = "";
    for (let d = 0; d < 5 && cur && cur !== document.body; d++) {
      const raw = (cur.textContent || "").replace(/\s+/g, " ").trim();
      if (raw.length > 2600) break;
      if (raw.length >= 20) best = raw;
      if ((cur.tagName || "").toLowerCase() === "model-response") break;
      cur = cur.parentElement;
    }
    return best;
  }

  function tryFastAutoApproval() {
    if (runtime.isAnalyzerTab || !currentRoute.isChat) return false;
    const seen = new Set();
    const buttons = [];
    const collect = (root) => {
      if (!root || !root.querySelectorAll) return;
      for (const b of root.querySelectorAll("button, [role='button']")) {
        if (!seen.has(b)) { seen.add(b); buttons.push(b); }
      }
    };
    document.querySelectorAll(".cdk-overlay-container, mat-dialog-container, [role='dialog'], [role='alertdialog'], tool-confirmation, action-confirmation, permission-request").forEach(collect);
    queryModels().slice(-2).forEach(collect);
    if (!buttons.length) {
      if (runtime.blockedApprovalKeyword) {
        runtime.blockedApprovalKeyword = "";
        runtime.blockedApprovalSnippet = "";
        renderHudNow();
      }
      return false;
    }

    const now = Date.now();
    const candidates = [];
    for (const btn of buttons) {
      if (btn.closest && btn.closest(EXCLUDED_APPROVAL)) continue;
      if (!isBtnVisible(btn)) continue;
      const lastTs = Number(btn.dataset && btn.dataset.gwApprovedTs) || 0;
      if (lastTs && now - lastTs < 3500) continue;
      const classified = classifyApprovalLabel(extractBtnLabel(btn), config.autoApprovePriority || "always_first");
      if (!classified) continue;
      const inOverlay = Boolean(btn.closest && btn.closest(".cdk-overlay-container, mat-dialog-container, [role='dialog'], [role='alertdialog']"));
      candidates.push({ button: btn, label: classified.label, score: classified.score + (inOverlay ? 10 : 0) });
    }
    if (!candidates.length) return false;
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const ctx = extractCardContext(best.button);

    if (config.autoApproveBlacklistEnabled && config.autoApproveBlacklist) {
      const bl = checkApprovalBlacklist(ctx, config.autoApproveBlacklist);
      if (bl.blocked) {
        runtime.execSubstate = "APPROVAL_BLOCKED";
        runtime.blockedApprovalKeyword = bl.matched;
        runtime.blockedApprovalSnippet = bl.snippet;
        const sig = `${runtime.userTurns}:${bl.matched}:${ctx.slice(0, 60)}`;
        if (runtime.lastBlockedNotifiedSig !== sig) {
          runtime.lastBlockedNotifiedSig = sig;
          addLog("error", `高危黑名单拦截 [${bl.matched}]`);
          setPhase("WAIT_APPROVAL");
          chrome.runtime.sendMessage({
            type: "NOTIFY_EVENT",
            priority: 2,
            forceNotify: true,
            title: `高危操作已拦截 (${bl.matched})`,
            message: `已暂停自动点击「${best.label}」：\n${bl.snippet}`
          }).catch(() => {});
        }
        renderHudNow();
        return false;
      }
    }

    runtime.blockedApprovalKeyword = "";
    runtime.blockedApprovalSnippet = "";
    if (!config.autoApproveTools || now - runtime.lastAutoApproveAt < 650) return false;

    best.button.dataset.gwApprovedTs = String(now);
    if (clickRobust(best.button)) {
      runtime.lastAutoApproveAt = now;
      runtime.approvalCount += 1;
      addLog("ok", `已自动审批 [${best.label}]`);
      renderHudNow();
      return true;
    }
    return false;
  }

  function scheduleFastApproval(delayMs = 180) {
    if (fastApprovalTimer || runtime.isAnalyzerTab) return;
    fastApprovalTimer = setTimeout(() => {
      fastApprovalTimer = null;
      tryFastAutoApproval();
    }, delayMs);
  }

  // ==================== @插件 / /技能 前置挂载 & 选项提示词发送引擎 ====================
  function getActiveMountTools() {
    if (!config.autoMountToolsEnabled) return [];
    return normalizeMountTools(config.mountTools).filter((t) => t.enabled);
  }

  function shouldAppendInlineOptionHint(draftText) {
    if (config.optionMode !== "inline_skill") return false;
    if (config.skillInstalledMode) return false;
    if (config.autoAppendOptionHint === false) return false;
    return !String(draftText || "").includes("gw-options");
  }

  function moveCaretToEnd(editor) {
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) {}
  }

  function insertTextSafe(editor, text) {
    let ok = false;
    try { ok = document.execCommand("insertText", false, text); } catch (_) {}
    if (!ok) {
      editor.appendChild(document.createTextNode(text));
      moveCaretToEnd(editor);
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
    }
  }

  function findMentionOption(tool) {
    const targetLower = tool.name.toLowerCase();
    const tokenLower = formatMountToken(tool).toLowerCase();
    const selectors = [
      ".cdk-overlay-pane [role='option']",
      ".cdk-overlay-pane mat-option",
      ".cdk-overlay-pane [role='menuitem']",
      "[role='listbox'] [role='option']",
      "mat-autocomplete [role='option']",
      ".cdk-overlay-pane button"
    ];
    let partial = null;
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el || el.closest("#gemini-watcher-hud-host, #gw-mount-bar-host") || !isBtnVisible(el)) continue;
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 140) continue;
        const firstLine = txt.split("\n")[0].replace(/^[@＠\/／]+/, "").trim().toLowerCase();
        const lower = txt.toLowerCase();
        if (firstLine === targetLower || lower === targetLower || lower === tokenLower) return el;
        if (!partial && firstLine.length >= 2 && (lower.includes(targetLower) || targetLower.includes(firstLine))) {
          partial = el;
        }
      }
    }
    return partial;
  }

  async function mountTokensAtStart(editor, tools) {
    if (!editor || !tools.length) return;
    runtime.isProgrammaticEdit = true;
    try {
      editor.focus();
      for (const tool of tools) {
        moveCaretToEnd(editor);
        insertTextSafe(editor, formatMountToken(tool));
        let clicked = false;
        const deadline = Date.now() + 450;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 60));
          const opt = findMentionOption(tool);
          if (opt) {
            clickRobust(opt);
            clicked = true;
            await new Promise((r) => setTimeout(r, 150));
            break;
          }
        }
        moveCaretToEnd(editor);
        if (!clicked || !(editor.textContent || "").endsWith(" ")) insertTextSafe(editor, " ");
      }
    } finally {
      runtime.isProgrammaticEdit = false;
    }
  }

  function clearEditor(editor) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
    try { document.execCommand("delete", false, null); } catch (_) {}
    if ((editor.textContent || "").trim().length > 0) {
      while (editor.firstChild) editor.removeChild(editor.firstChild);
    }
  }

  async function writePrompt(editor, promptText, mountTools = true, appendOptionHint = false) {
    runtime.isProgrammaticEdit = true;
    try {
      editor.focus();
      clearEditor(editor);
      if (mountTools) {
        const lower = String(promptText || "").toLowerCase();
        const missing = getActiveMountTools().filter((t) => !lower.includes(formatMountToken(t).toLowerCase()));
        if (missing.length) await mountTokensAtStart(editor, missing);
      }
      const finalBody =
        appendOptionHint && shouldAppendInlineOptionHint(promptText)
          ? `${promptText}\n\n${INLINE_OPTION_HINT_TEXT}`
          : promptText;
      moveCaretToEnd(editor);
      let ok = false;
      try { ok = document.execCommand("insertText", false, finalBody); } catch (_) {}
      if (!ok || !(editor.textContent || "").trim()) {
        for (const line of String(finalBody).split("\n")) {
          const p = document.createElement("p");
          p.textContent = line || " ";
          editor.appendChild(p);
        }
        editor.classList.remove("ql-blank");
        editor.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: finalBody }));
      }
    } finally {
      runtime.isProgrammaticEdit = false;
    }
  }

  async function dispatchInternalSend(editor, relaxedForBg = false) {
    const beforeUsers = queryUsers().length;
    runtime.isInternalSendDispatch = true;
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const deadline = Date.now() + (attempt === 1 ? 1400 : 750);
        let btn = null;
        while (Date.now() < deadline) {
          btn = findSendButton(relaxedForBg);
          if (btn) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        if (btn) clickRobust(btn);
        else {
          editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
        const verifyEnd = Date.now() + 700;
        while (Date.now() < verifyEnd) {
          await new Promise((r) => setTimeout(r, 100));
          if (
            !(editor.textContent || "").trim() ||
            queryUsers().length > beforeUsers ||
            isStopVisible(relaxedForBg) ||
            runtime.upstreamState === "STREAMING"
          ) {
            return true;
          }
        }
      }
      return false;
    } finally {
      setTimeout(() => { runtime.isInternalSendDispatch = false; }, 180);
    }
  }

  function markDispatched(rawPromptText) {
    const clean = String(rawPromptText || "").trim();
    if (clean) runtime.lastSentPrompt = clean.slice(0, 2000);
    runtime.awaitingReplyForTurn = true;
    runtime.lastProgressAt = Date.now();
    runtime.lastThoughtsLength = 0;
    runtime.lastStableReplySig = "";
    runtime.lastStableReplySince = 0;
    runtime.turnRecoveryAttemptedKey = "";
    runtime.lastHandledErrorSig = "";
    runtime.dotsWaitingSec = 0;
    runtime.rescueBannerDismissed = false;
    ensureActiveTickerRunning();
  }

  async function injectAndSendPrompt(promptText, statusPrefix = "", includeOptionHint = true) {
    if (runtime.isSendingLock) return false;
    runtime.isSendingLock = true;
    try {
      if (activeStreamIds.size > 0 || isStopVisible()) {
        addLog("warn", "流仍在运行，禁止插队或重复发送");
        return false;
      }
      const editor = findEditor();
      if (!editor) return false;
      setPhase("SENDING");
      await writePrompt(editor, promptText, true, includeOptionHint);
      const sent = await dispatchInternalSend(editor, false);
      if (sent) {
        markDispatched(promptText);
        runtime.lastUserEditAt = 0;
        setPhase("STREAMING");
        UI.setStatus(`${statusPrefix ? statusPrefix + " · " : ""}已发送，等待回复...`);
        addLog("ok", `${statusPrefix ? `[${statusPrefix}] ` : ""}已发送: ${promptText.slice(0, 40)}`);
      } else {
        setPhase("IDLE");
      }
      return sent;
    } finally {
      setTimeout(() => { runtime.isSendingLock = false; }, 500);
    }
  }

  async function interceptManualSend(editor) {
    if (runtime.isSendingLock || runtime.isInternalSendDispatch) return;
    const rawDraft = (editor.textContent || "").trim();
    if (!rawDraft) return;
    const lower = rawDraft.toLowerCase();
    const missingTools = getActiveMountTools().filter((t) => !lower.includes(formatMountToken(t).toLowerCase()));
    const needHint = shouldAppendInlineOptionHint(rawDraft);
    if (!missingTools.length && !needHint) {
      resetStallState(true);
      markDispatched(rawDraft);
      return;
    }

    runtime.isSendingLock = true;
    try {
      if (missingTools.length) {
        UI.setStatus(`🔗 前置挂载 ${missingTools.map(formatMountToken).join(" ")}...`);
      }
      await writePrompt(editor, rawDraft, missingTools.length > 0, needHint);
      const sent = await dispatchInternalSend(editor, false);
      if (sent) {
        resetStallState(true);
        markDispatched(rawDraft);
        UI.setStatus(
          missingTools.length
            ? `✓ 已挂载 ${missingTools.length} 项并发送`
            : "✓ 已发送（主会话将附带选项块）",
          "#4ade80"
        );
      } else {
        UI.setStatus("已填充，请再按一次发送");
      }
    } finally {
      setTimeout(() => { runtime.isSendingLock = false; }, 450);
    }
  }

  function installSendInterceptors() {
    const insideEditor = (t) =>
      Boolean(t && t.closest && t.closest('rich-textarea, div.ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"]'));

    document.addEventListener("compositionstart", (e) => { if (insideEditor(e.target)) runtime.userComposing = true; }, true);
    document.addEventListener("compositionend", (e) => {
      if (insideEditor(e.target)) { runtime.userComposing = false; runtime.lastUserEditAt = Date.now(); }
    }, true);

    document.addEventListener("keydown", (e) => {
      if (runtime.isAnalyzerTab || runtime.isInternalSendDispatch || runtime.isProgrammaticEdit || !currentRoute.isChat) return;
      if (!insideEditor(e.target)) return;
      if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing && e.keyCode !== 229 && !runtime.userComposing) {
        const editor = findEditor();
        const draft = editor ? (editor.textContent || "").trim() : "";
        if (!draft) return;
        const lower = draft.toLowerCase();
        const missing = getActiveMountTools().filter((t) => !lower.includes(formatMountToken(t).toLowerCase()));
        const needHint = shouldAppendInlineOptionHint(draft);
        if (!missing.length && !needHint) {
          runtime.lastUserEditAt = 0;
          resetStallState(true);
          markDispatched(draft);
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        interceptManualSend(editor);
        return;
      }
      runtime.lastUserEditAt = Date.now();
    }, true);

    document.addEventListener("click", (e) => {
      if (runtime.isAnalyzerTab || runtime.isInternalSendDispatch || runtime.isProgrammaticEdit || !currentRoute.isChat) return;
      const sendBtn = findSendButton(false);
      if (!sendBtn || !e.target || (e.target !== sendBtn && !sendBtn.contains(e.target))) return;
      const editor = findEditor();
      const draft = editor ? (editor.textContent || "").trim() : "";
      if (!draft) return;
      const lower = draft.toLowerCase();
      const missing = getActiveMountTools().filter((t) => !lower.includes(formatMountToken(t).toLowerCase()));
      const needHint = shouldAppendInlineOptionHint(draft);
      if (!missing.length && !needHint) {
        resetStallState(true);
        markDispatched(draft);
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      interceptManualSend(editor);
    }, true);

    // 选项托盘数字快捷键 1~5（仅当输入框未聚焦且选项可见时生效）
    document.addEventListener("keydown", (e) => {
      if (!currentRoute.isChat || optionsTrayDismissed || !/^[1-5]$/.test(e.key) || e.ctrlKey || e.altKey || e.metaKey) return;
      if (insideEditor(document.activeElement) || (document.activeElement && /^(INPUT|TEXTAREA)$/i.test(document.activeElement.tagName))) return;
      const opts = runtime.lastAnalyzedResult && runtime.lastAnalyzedResult.options;
      const pick = opts && opts[Number(e.key) - 1];
      if (pick) {
        e.preventDefault();
        fillOptionIntoChat(pick.reply, pick.label);
      }
    });
  }

  // ==================== 选项填充、主会话提取与按需分析 ====================
  async function fillOptionIntoChat(replyText, label = "") {
    const editor = findEditor();
    if (!editor) {
      UI.setStatus("未找到聊天输入框", "#f87171");
      return false;
    }
    await writePrompt(editor, String(replyText || ""), false, false);
    runtime.lastUserEditAt = Date.now();
    editor.focus();
    moveCaretToEnd(editor);
    const activeCount = getActiveMountTools().length;
    UI.setStatus(
      activeCount ? `✓ 已填入「${label.slice(0, 12)}」，发送时自动挂载 ${activeCount} 项` : `✓ 已填入「${label.slice(0, 12)}」，可直接发送`,
      "#4ade80"
    );
    return true;
  }

  function applyAnalyzedOptions(result, sig, source = "inline", manualTrigger = false) {
    if (!result) return false;
    result.source = source;
    runtime.lastAnalyzedResult = result;

    if (
      !manualTrigger &&
      result.needsContinueOnly &&
      config.autoContinueEnabled &&
      !isUserTypingDraft() &&
      activeStreamIds.size === 0 &&
      !isStopVisible() &&
      sig !== runtime.lastAutoContinuedSig &&
      Date.now() - runtime.lastAutoContinueAt >= 10000
    ) {
      const contText = (config.continueText || "继续").trim() || "继续";
      runtime.lastAutoContinuedSig = sig;
      runtime.lastAutoContinueAt = Date.now();
      UI.setStatus(`⏩ 判定等待继续，自动发送「${contText}」`, "#4ade80");
      injectAndSendPrompt(contText, "自动继续", true).then((ok) => {
        if (ok) runtime.autoContinueCount += 1;
      });
      return true;
    }

    if (Array.isArray(result.options) && result.options.length > 0) {
      optionsTrayDismissed = false;
      setPhase("OPT_PICK");
      UI.setStatus(`💡 已填充 ${result.options.length} 个选项（点选填入 / 1-5 快捷）`, "#4ade80");
      renderBarNow();
      if (config.soundAlertEnabled) playGentleChime();
      return true;
    }
    return false;
  }

  async function runOnDemandHydrogenAnalysis(scoped, manualTrigger = false) {
    if (runtime.isAnalyzerTab || runtime.isAnalyzingOptions) return;
    const replyText = (scoped.strip_code || scoped.full || "").trim();
    if (replyText.length < 15) {
      if (manualTrigger) UI.setStatus("当前无可分析内容", "#fbbf24");
      return;
    }

    const startUsers = runtime.userTurns;
    const startModels = runtime.modelTurns;
    const sig = hashSig(runtime.modelTurns, scoped.full);
    runtime.isAnalyzingOptions = true;
    setPhase("ANALYZING");
    UI.setStatus("🧠 按需 Hydrogen 分析中...", "#60a5fa");
    renderBarNow();

    try {
      const res = await chrome.runtime.sendMessage({
        type: "ANALYZE_REPLY_OPTIONS",
        replyText: replyText.slice(-3000),
        modelName: config.analyzerModelName || "Hydrogen"
      });
      scanConversationContext(false);
      if (runtime.userTurns > startUsers || runtime.modelTurns > startModels) return;

      const parsed = (res && res.ok && res.result) || null;
      if (parsed && applyAnalyzedOptions(parsed, sig, "hydrogen", manualTrigger)) return;

      const fallback = extractLocalFallbackOptions(scoped);
      if (fallback && applyAnalyzedOptions(fallback, sig, "local", manualTrigger)) return;

      UI.setStatus((res && res.error) ? `分析失败: ${res.error.slice(0, 26)}` : "未提取到有效选项", "#fbbf24");
      setPhase("IDLE");
    } catch (err) {
      UI.setStatus("分析异常: " + String(err.message || err), "#f87171");
      setPhase("IDLE");
    } finally {
      runtime.isAnalyzingOptions = false;
      renderBarNow();
    }
  }

  function playGentleChime() {
    try {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      const now = ctx.currentTime;
      [523.25, 659.25].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.setValueAtTime(freq, now + i * 0.1);
        gain.gain.setValueAtTime(0.0001, now + i * 0.1);
        gain.gain.exponentialRampToValueAtTime(0.035, now + i * 0.1 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.1 + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.1);
        osc.stop(now + i * 0.1 + 0.2);
      });
      setTimeout(() => ctx.close().catch(() => {}), 450);
    } catch (_) {}
  }

  // ==================== 回合完成评估 & 防卡死自愈 ====================
  function isUserTypingDraft() {
    if (config.userTypingGuardEnabled === false) return false;
    const editor = findEditor();
    const draft = editor ? (editor.textContent || "").trim() : "";
    return Boolean(draft && (runtime.userComposing || Date.now() - runtime.lastUserEditAt < 10000));
  }

  function clearSilenceTimer() {
    if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
  }

  function scheduleTurnEval(delayMs) {
    if (runtime.isAnalyzerTab || !currentRoute.isChat) return;
    if (activeStreamIds.size > 0 || isStopVisible()) {
      clearSilenceTimer();
      return;
    }
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(evaluateCompletedReply, Math.max(1400, Number(delayMs || config.silenceMs) || 2400));
  }

  async function evaluateCompletedReply() {
    if (runtime.isAnalyzerTab || !currentRoute.isChat || runtime.isSendingLock || runtime.isHandlingStallLock) return;
    if (tryFastAutoApproval()) return;

    const scoped = scanConversationContext(true);
    const health = computeHealth(scoped);
    runtime.streamStatus = health.status;
    if (!health.allowAutoContinue) return;
    if (!scoped.full || !runtime.modelTurns || runtime.userTurns > runtime.modelTurns) return;

    const sig = hashSig(runtime.modelTurns, scoped.full);
    if (!sig || sig === runtime.lastProcessedModelSig) return;

    const now = Date.now();
    if (runtime.lastStableReplySig !== sig) {
      runtime.lastStableReplySig = sig;
      runtime.lastStableReplySince = now;
      scheduleTurnEval(1600);
      return;
    }
    if (now - runtime.lastStableReplySince < 1400) {
      scheduleTurnEval(1500);
      return;
    }

    if (isModelReplySystemError(scoped.full, Boolean(queryFirst(selList("retryButton"))))) return;

    runtime.lastProcessedModelSig = sig;
    setPhase("IDLE");
    if (health.idleSleepSafe) {
      stopAudioKeepAlive();
      stopActiveTicker();
    }

    // 1. 默认主会话原生选项块 (0 额外标签页，即时解析！)
    if (config.optionMode !== "off") {
      const inlineParsed =
        (scoped.gwOptionsRaw && parseOptionAnalysisResponse(scoped.gwOptionsRaw)) ||
        parseOptionAnalysisResponse(scoped.full);
      if (inlineParsed && applyAnalyzedOptions(inlineParsed, sig, "inline", false)) {
        return;
      }
    }

    // 2. 明确要求用户输入「继续」（已修复复盘/引用误判）
    const extraCont = (activeRemoteRules.extraContinueKeywords || []).join(", ");
    const mergedKw = [config.continueTriggerKeywords || DEFAULT_CONTINUE_TRIGGER_KEYWORDS, extraCont].filter(Boolean).join(", ");
    const contCheck = detectContinuePrompt(scoped, mergedKw);
    if (contCheck.matched && config.autoContinueEnabled) {
      if (isUserTypingDraft()) {
        setPhase("USER_TYPING");
        return;
      }
      if (sig === runtime.lastAutoContinuedSig || Date.now() - runtime.lastAutoContinueAt < 10000) return;
      if (activeStreamIds.size > 0 || isStopVisible()) return;
      const contText = (config.continueText || "继续").trim() || "继续";
      runtime.lastAutoContinuedSig = sig;
      runtime.lastAutoContinueAt = Date.now();
      UI.setStatus(`⏩ 检测到「${contCheck.reason}」，自动发送「${contText}」`, "#4ade80");
      if (await injectAndSendPrompt(contText, "自动继续", true)) runtime.autoContinueCount += 1;
      return;
    }

    // 3. 备选：用户显式切到 separate_tab 模式时才按需拉起独立 Hydrogen 标签页
    if (config.optionMode === "separate_tab" && health.allowOptionAnalyze) {
      await runOnDemandHydrogenAnalysis(scoped, false);
      return;
    }

    // 4. 零成本本地兜底提取「方案A / 方案B」
    if (config.optionMode === "inline_skill") {
      const localOpts = extractLocalFallbackOptions(scoped);
      if (localOpts) applyAnalyzedOptions(localOpts, sig, "local", false);
    }
  }

  function detectCompactionState() {
    const extraKw = activeRemoteRules.extraCompactionKeywords || [];
    for (const sel of selList("compaction")) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const node of nodes) {
        if (!node || node.offsetParent === null) continue;
        if (node.closest && node.closest("#gemini-watcher-hud-host, #gw-mount-bar-host, user-query, pre, code")) continue;
        const hit = detectCompactionText((node.textContent || "").trim(), extraKw);
        if (hit) return { active: true, label: hit };
      }
    }
    return { active: false, label: "" };
  }

  function hasVisibleSpinner() {
    const models = queryModels();
    const root = models.length ? models[models.length - 1] : document;
    for (const sel of selList("spinners")) {
      let nodes;
      try { nodes = root.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of nodes) {
        if (!el || (el.closest && el.closest("#gemini-watcher-hud-host, #gw-mount-bar-host"))) continue;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect && rect.width >= 4 && rect.height >= 4) return true;
      }
    }
    return false;
  }

  function findRetryButton() {
    const models = queryModels();
    const roots = models.length ? [models[models.length - 1], document] : [document];
    for (const root of roots) {
      for (const sel of selList("retryButton")) {
        try {
          for (const btn of root.querySelectorAll(sel)) {
            if (!btn.closest("#gemini-watcher-hud-host, #gw-mount-bar-host") && isBtnVisible(btn)) return btn;
          }
        } catch (_) {}
      }
    }
    return null;
  }

  function detectErrorBanner(scoped) {
    if (runtime.phase === "COMPACTING" || Date.now() < runtime.compactionGraceUntil) return "";
    const extraKw = activeRemoteRules.extraErrorBannerKeywords || [];
    for (const sel of selList("errorBanner")) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const node of nodes) {
        if (!node || node.offsetParent === null) continue;
        if (node.closest && node.closest("#gemini-watcher-hud-host, #gw-mount-bar-host")) continue;
        const txt = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (isErrorBannerText(txt, extraKw)) return txt.slice(0, 120);
      }
    }
    if (scoped && scoped.full && isModelReplySystemError(scoped.full, Boolean(findRetryButton()), extraKw)) {
      return scoped.full.replace(/\s+/g, " ").trim().slice(0, 120);
    }
    return "";
  }

  // 每 tick 仅调用一次 detectCompactionState（旧版重复调用 2 次）
  function computeHealth(scoped, preCompacting = null) {
    const now = Date.now();
    const full = String((scoped && scoped.full) || "");
    const hasRealModelText = Boolean(runtime.modelTurns > 0 && full && !isEmptyOrDotsOnlyText(full));
    const stopButtonVisible = isStopVisible(false);
    const isCompacting =
      preCompacting !== null
        ? preCompacting
        : runtime.phase === "COMPACTING" || now < runtime.compactionGraceUntil || detectCompactionState().active;
    const spinnerVisible = hasVisibleSpinner();

    const errText = activeStreamIds.size === 0 && !stopButtonVisible ? detectErrorBanner(scoped) : "";
    const errSig = errText ? `${runtime.userTurns}:${runtime.modelTurns}:${errText}` : "";
    const health = evaluateStreamHealth({
      activeStreams: activeStreamIds.size,
      upstreamState: runtime.upstreamState,
      streamBytes: runtime.upstreamBytes,
      msSinceStreamStart: runtime.upstreamStartAt ? now - runtime.upstreamStartAt : Number.MAX_SAFE_INTEGER,
      msSinceLastStreamByte: runtime.upstreamLastChunkAt ? now - runtime.upstreamLastChunkAt : Number.MAX_SAFE_INTEGER,
      msSinceLastStreamEnd: runtime.upstreamLastEndAt ? now - runtime.upstreamLastEndAt : Number.MAX_SAFE_INTEGER,
      msSinceLastDomProgress: runtime.lastProgressAt ? now - runtime.lastProgressAt : Number.MAX_SAFE_INTEGER,
      msSinceLastThought: runtime.lastThoughtsAt ? now - runtime.lastThoughtsAt : Number.MAX_SAFE_INTEGER,
      msSinceLastRpcActivity: runtime.upstreamLastRpcAt ? now - runtime.upstreamLastRpcAt : Number.MAX_SAFE_INTEGER,
      stopButtonVisible,
      spinnerVisible,
      hasRealModelText,
      hasPendingUserTurn: runtime.userTurns > runtime.modelTurns,
      hasPageError: Boolean(errText && errSig !== runtime.lastHandledErrorSig),
      isCompacting,
      awaitingReplyForTurn: runtime.awaitingReplyForTurn,
      userTurns: runtime.userTurns,
      modelTurns: runtime.modelTurns,
      dotsStalledSec: Number(config.dotsStalledSec) || 75,
      streamFrozenSec: Number(config.stalledSec) || 120,
      toolStalledSec: Number(config.toolStalledSec) || 360
    });
    health.errSig = errSig;
    return health;
  }

  function getLastUserPrompt() {
    const users = queryUsers();
    if (users.length) {
      const txt = (users[users.length - 1].textContent || "").trim();
      if (txt) return txt.slice(0, 2000);
    }
    return String(runtime.lastSentPrompt || "").trim().slice(0, 2000);
  }

  function buildRescuePrompt() {
    const users = queryUsers();
    const models = queryModels();
    const recentTurns = [];
    const maxPairs = Math.max(users.length, models.length);
    for (let i = 0; i < maxPairs; i++) {
      if (users[i] && i < users.length - 1) {
        const u = (users[i].textContent || "").trim();
        if (u) recentTurns.push({ role: "user", text: u });
      }
      if (models[i]) {
        const clone = models[i].cloneNode(true);
        const thoughtSel = selList("thoughts").join(", ");
        if (thoughtSel) clone.querySelectorAll(thoughtSel).forEach((n) => n.remove());
        const m = (clone.textContent || "").trim();
        if (m && !isEmptyOrDotsOnlyText(m) && !isModelReplySystemError(m, false)) {
          recentTurns.push({ role: "model", text: m });
        }
      }
    }
    return buildDeadlockRescuePrompt({
      convUrl: location.href,
      recentTurns: recentTurns.slice(-4),
      stuckUserPrompt: getLastUserPrompt(),
      reason: runtime.deadlockReason || "原会话持续卡在点点点且刷新无法推进"
    });
  }

  async function rescueToNewSession(autoSend = true) {
    const rescuePrompt = buildRescuePrompt();
    try { await navigator.clipboard.writeText(rescuePrompt); } catch (_) {}
    UI.setStatus("🚑 正在开启干净新会话续接...", "#fbbf24");
    try {
      const res = await chrome.runtime.sendMessage({
        type: "RESCUE_TO_NEW_SESSION",
        rescuePrompt,
        autoSend: autoSend !== false,
        sourceUrl: location.href,
        sourceSessionConfig: pickSessionFields(config)
      });
      if (res && res.ok) UI.setStatus("✓ 已开启新会话并带入续接上下文", "#4ade80");
      return res || { ok: false };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  }

  function enterDeadlock(reason) {
    runtime.deadlockReason = String(reason || "会话持续无正文输出，已熔断停止重试");
    runtime.rescueBannerDismissed = false;
    runtime.dotsWaitingSec = 0;
    stopActiveTicker();
    stopAudioKeepAlive();
    setPhase("DEADLOCKED");
    UI.setStatus("🛑 已熔断停刷，请一键新会话续接", "#f87171");
    renderBarNow();
    chrome.runtime.sendMessage({
      type: "NOTIFY_EVENT",
      priority: 2,
      forceNotify: true,
      title: "Gemini 会话疑似卡死",
      message: runtime.deadlockReason
    }).catch(() => {});

    if (config.autoMigrateOnDeadlock === true && !runtime.hasAutoMigrated) {
      runtime.hasAutoMigrated = true;
      setTimeout(() => { if (runtime.phase === "DEADLOCKED") rescueToNewSession(true); }, 1500);
    }
  }

  async function tryClickStop() {
    const btn = findStopButton(false);
    if (!btn) return false;
    clickRobust(btn);
    const deadline = Date.now() + 2200;
    while (Date.now() < deadline && isStopVisible(false)) {
      await new Promise((r) => setTimeout(r, 180));
    }
    return true;
  }

  async function handleStuckOrError(reason, opts = {}) {
    if (runtime.isAnalyzerTab || runtime.isHandlingStallLock || runtime.isSendingLock) return { ok: false, skipped: "busy" };
    const manualForce = Boolean(opts.manualForce);
    if (!manualForce) {
      if (config.autoUnstickEnabled === false) return { ok: false, skipped: "disabled" };
      if (["COMPACTING", "WAIT_APPROVAL", "OPT_PICK", "ANALYZING", "DEADLOCKED"].includes(runtime.phase)) return { ok: false, skipped: "protected" };
      if (Date.now() < runtime.compactionGraceUntil || Date.now() - runtime.lastStallHandledAt < 12000) return { ok: false, skipped: "debounce" };
    }

    runtime.isHandlingStallLock = true;
    runtime.lastStallHandledAt = Date.now();
    renderBarNow();
    try {
      scanConversationContext(true);
      const lastPrompt = getLastUserPrompt();
      const turnKey = `${runtime.convId || currentSessionKey}:${runtime.userTurns}:${lastPrompt.slice(0, 48)}`;
      if (opts.errSig) runtime.lastHandledErrorSig = opts.errSig;

      if (manualForce) {
        setPhase("RECOVERING");
        UI.setStatus("🛠️ 正在停止并触发重试...", "#fb923c");
        if (isStopVisible(false)) {
          await tryClickStop();
          await new Promise((r) => setTimeout(r, 1200));
        }
        const retryBtn = findRetryButton();
        if (retryBtn) {
          clickRobust(retryBtn);
          runtime.lastProgressAt = Date.now();
          runtime.awaitingReplyForTurn = true;
          runtime.dotsWaitingSec = 0;
          setPhase("STREAMING");
          ensureActiveTickerRunning();
          return { ok: true, method: "manual_retry" };
        }
        if (lastPrompt && (await injectAndSendPrompt(lastPrompt, "手动重发", false))) {
          return { ok: true, method: "manual_resend" };
        }
        enterDeadlock("手动重试失败，建议一键换新会话续接");
        return { ok: true, deadlocked: true };
      }

      if (runtime.turnRecoveryAttemptedKey === turnKey) {
        enterDeadlock(`${reason}（本回合已自动恢复 1 次，熔断防重复重发）`);
        return { ok: true, deadlocked: true };
      }
      runtime.turnRecoveryAttemptedKey = turnKey;

      if (activeStreamIds.size === 0 && !isStopVisible(false)) {
        const retryBtn = findRetryButton();
        if (retryBtn) {
          setPhase("RECOVERING");
          UI.setStatus("🔄 已自动点击原生「重试」（仅此 1 次）", "#fbbf24");
          clickRobust(retryBtn);
          runtime.lastProgressAt = Date.now();
          runtime.awaitingReplyForTurn = true;
          ensureActiveTickerRunning();
          return { ok: true, method: "auto_retry" };
        }
      }

      if (config.autoReloadOnStall && runtime.convId && runtime.reloadCount < Number(config.maxReloads || 3)) {
        if (Date.now() - runtime.lastReloadRequestedAt < 20000) return { ok: false, skipped: "reload_recent" };
        if (isStopVisible(false)) { await tryClickStop(); await new Promise((r) => setTimeout(r, 700)); }
        runtime.lastReloadRequestedAt = Date.now();
        setPhase("RECOVERING");
        UI.setStatus("🔄 正在安全刷新恢复...", "#fb923c");
        const res = await chrome.runtime.sendMessage({
          type: "REQUEST_SAFE_RELOAD",
          reason,
          snapshot: {
            convId: runtime.convId,
            reloadCount: runtime.reloadCount,
            preReloadProgressFp: `${runtime.modelTurns}:${runtime.latestModelChars}`,
            lastUserPrompt: lastPrompt,
            preReloadUserCount: runtime.userTurns
          }
        });
        if (res && res.ok) return { ok: true, reloaded: true };
      }

      enterDeadlock(`${reason}（已停止自动重试，请按需一键新会话续接）`);
      return { ok: true, deadlocked: true };
    } finally {
      runtime.isHandlingStallLock = false;
      renderBarNow();
    }
  }

  async function attemptPostReloadRecovery() {
    const keys = [];
    if (runtime.tabId) keys.push(`gw_recovery_tab_${runtime.tabId}`);
    if (runtime.convId) keys.push(`gw_recovery_conv_${runtime.convId}`);
    if (!keys.length) return;
    let data = {};
    try { data = await chrome.storage.local.get(keys); } catch (_) { return; }
    const rec = (runtime.tabId && data[`gw_recovery_tab_${runtime.tabId}`]) || (runtime.convId && data[`gw_recovery_conv_${runtime.convId}`]);
    if (!rec || !rec.timestamp || Date.now() - rec.timestamp > 180000) return;
    chrome.storage.local.remove(keys).catch(() => {});
    runtime.reloadCount = Number(rec.reloadCount) || 1;
    if (rec.lastUserPrompt) runtime.lastSentPrompt = rec.lastUserPrompt;

    setPhase("RECOVERING");
    const deadline = Date.now() + 14000;
    while (Date.now() < deadline && !queryUsers().length && !queryModels().length) {
      await new Promise((r) => setTimeout(r, 500));
    }
    await new Promise((r) => setTimeout(r, 1800));
    const scoped = scanConversationContext(true);
    const hasReal = Boolean(scoped.full && !isEmptyOrDotsOnlyText(scoped.full) && !isModelReplySystemError(scoped.full, Boolean(findRetryButton())));
    if (hasReal && runtime.modelTurns >= Math.max(1, Number(rec.preReloadUserCount) || 1)) {
      resetStallState(true);
      setPhase("IDLE");
      UI.setStatus("✓ 刷新后对话已恢复正常", "#4ade80");
      scheduleTurnEval(1600);
      return;
    }
    enterDeadlock("刷新后仍停留在点点点，建议一键新会话自动续接");
  }

  async function consumePendingRescue() {
    let stored;
    try { stored = await chrome.storage.local.get("gw_pending_rescue"); } catch (_) { return false; }
    const pending = stored && stored.gw_pending_rescue;
    if (!pending || !pending.rescuePrompt) return false;
    if (Date.now() - (pending.createdAt || 0) > 120000) {
      chrome.storage.local.remove("gw_pending_rescue").catch(() => {});
      return false;
    }
    if (pending.targetTabId && runtime.tabId && pending.targetTabId !== runtime.tabId) return false;
    chrome.storage.local.remove("gw_pending_rescue").catch(() => {});
    if (pending.sourceSessionConfig) {
      await saveCurrentSessionPatch(deserializeSparseSession(pending.sourceSessionConfig));
    }
    const deadline = Date.now() + 18000;
    let editor = findEditor();
    while (!editor && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      editor = findEditor();
    }
    if (!editor) return false;
    await new Promise((r) => setTimeout(r, 400));
    if (pending.autoSend !== false) await injectAndSendPrompt(pending.rescuePrompt, "新会话续接", true);
    else await writePrompt(editor, pending.rescuePrompt, false, false);
    return true;
  }

  // ==================== 仅流活跃时按需启用的保活 ====================
  function ensureAudioKeepAliveForStream() {
    if (!config.audioKeepAlive || runtime.isAnalyzerTab) return;
    try {
      if (!audioCtx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return;
        audioCtx = new Ctor();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = 1;
        gain.gain.value = 0.00001;
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start();
      }
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    } catch (_) {}
  }

  function stopAudioKeepAlive() {
    if (audioCtx) {
      try { audioCtx.close(); } catch (_) {}
      audioCtx = null;
    }
  }

  // ==================== 脏检查心跳 ====================
  function connectPort() {
    if (!isExtValid()) { handleInvalidated(); return; }
    try {
      port = chrome.runtime.connect({ name: "gemini-watcher-keepalive" });
      port.onDisconnect.addListener(() => {
        port = null;
        if (!isExtValid()) handleInvalidated();
      });
    } catch (_) {
      port = null;
    }
  }

  function sendHeartbeat(force = false) {
    if (!isExtValid()) { handleInvalidated(); return; }
    const activeCount = getActiveMountTools().length;
    const tokBucket = Math.round(runtime.estTokens / 500) * 500;
    const sig = `${runtime.phase}|${runtime.convId}|${activeStreamIds.size > 0 ? 1 : 0}|${tokBucket}|${activeCount}|${config.autoContinueEnabled ? 1 : 0}|${config.optionMode}|${config.autoApproveTools ? 1 : 0}|${runtime.blockedApprovalKeyword}`;
    const now = Date.now();
    if (!force && sig === lastHeartbeatSig && now - lastHeartbeatAt < 60000) return;
    lastHeartbeatSig = sig;
    lastHeartbeatAt = now;
    if (!port) connectPort();
    if (!port) return;
    try {
      port.postMessage({
        type: "HEARTBEAT",
        telemetry: {
          phase: runtime.phase,
          convId: runtime.convId,
          sessionKey: runtime.sessionKey,
          activeStreams: activeStreamIds.size,
          upstreamBytes: runtime.upstreamBytes,
          estTokens: runtime.estTokens,
          autoContinueEnabled: Boolean(config.autoContinueEnabled),
          optionMode: config.optionMode || "inline_skill",
          autoApproveTools: Boolean(config.autoApproveTools),
          activeMountToolsCount: activeCount,
          blockedApprovalKeyword: runtime.blockedApprovalKeyword,
          reloadCount: runtime.reloadCount
        }
      });
    } catch (_) {
      port = null;
    }
  }

  // ==================== UI 回调绑定 ====================
  const uiCallbacks = {
    onDismissRescue: () => {
      runtime.rescueBannerDismissed = true;
      resetStallState(true);
      setPhase("IDLE");
      renderBarNow();
    },
    onRescueNewSession: (auto) => rescueToNewSession(auto),
    onManualUnstick: () => handleStuckOrError("用户手动触发解卡", { manualForce: true }),
    onCopyRescuePrompt: async () => {
      try {
        await navigator.clipboard.writeText(buildRescuePrompt());
        UI.setStatus("✓ 续接上下文已复制", "#4ade80");
      } catch (_) {
        UI.setStatus("复制失败", "#fbbf24");
      }
    },
    onAnalyzeNow: () => {
      const scoped = scanConversationContext(true);
      const inline =
        (scoped.gwOptionsRaw && parseOptionAnalysisResponse(scoped.gwOptionsRaw)) ||
        parseOptionAnalysisResponse(scoped.full);
      if (inline && applyAnalyzedOptions(inline, hashSig(runtime.modelTurns, scoped.full), "inline", true)) return;
      if (config.optionMode === "separate_tab") runOnDemandHydrogenAnalysis(scoped, true);
      else {
        const local = extractLocalFallbackOptions(scoped);
        if (local) applyAnalyzedOptions(local, hashSig(runtime.modelTurns, scoped.full), "local", true);
        else UI.setStatus("未找到 gw-options，可切 Hydrogen 按需分析", "#fbbf24");
      }
    },
    onAnalyzeOrExpand: () => {
      if (optionsTrayDismissed && runtime.lastAnalyzedResult && runtime.lastAnalyzedResult.options && runtime.lastAnalyzedResult.options.length) {
        optionsTrayDismissed = false;
        renderBarNow();
        return;
      }
      uiCallbacks.onAnalyzeNow();
    },
    onDismissOptions: () => {
      optionsTrayDismissed = true;
      renderBarNow();
    },
    onFillOption: (reply, label) => fillOptionIntoChat(reply, label),
    onSendOption: (reply, label) => {
      optionsTrayDismissed = true;
      renderBarNow();
      injectAndSendPrompt(reply, `选答: ${label}`, true);
    },
    onToggleMountTool: async (idx) => {
      const tools = normalizeMountTools(config.mountTools);
      const next = tools.map((t, i) => (i === idx ? { ...t, enabled: !t.enabled } : { ...t }));
      await saveCurrentSessionPatch({ mountTools: next }, next);
    },
    onDeleteMountTool: async (idx) => {
      const tools = normalizeMountTools(config.mountTools);
      await saveCurrentSessionPatch({ mountTools: tools.filter((_, i) => i !== idx) });
    },
    onAddMountTool: async (parsed) => {
      const cur = normalizeMountTools(config.mountTools);
      if (!cur.some((t) => t.prefix === parsed.prefix && t.name.toLowerCase() === parsed.name.toLowerCase())) {
        cur.push({ name: parsed.name, prefix: parsed.prefix, enabled: true });
        await saveCurrentSessionPatch({ mountTools: cur }, cur);
        UI.setStatus(`✓ 已为本会话添加 ${formatMountToken(parsed)}`, "#4ade80");
      }
    },
    onToggleAutoContinue: async () => {
      const next = !config.autoContinueEnabled;
      await saveCurrentSessionPatch({ autoContinueEnabled: next });
      UI.setStatus(next ? "本会话已开启自动继续" : "本会话已关闭自动继续", next ? "#4ade80" : "#94a3b8");
    },
    onCycleOptionMode: async () => {
      const order = ["inline_skill", "separate_tab", "off"];
      const next = order[(order.indexOf(config.optionMode || "inline_skill") + 1) % order.length];
      await saveCurrentSessionPatch({ optionMode: next });
      const msg = { inline_skill: "主会话选项块（0 额外页）", separate_tab: "按需 Hydrogen 分析页", off: "已关闭选项提取" };
      UI.setStatus(`选项模式：${msg[next]}`, "#60a5fa");
    },
    onRequestRender: () => renderBarNow(),
    onToggleApprove: async () => saveCurrentSessionPatch({ autoApproveTools: !config.autoApproveTools }),
    onOpenUpdater: () => chrome.runtime.sendMessage({ type: "OPEN_UPDATER_PAGE" }).catch(() => {}),
    onOpenPanel: () => chrome.runtime.sendMessage({ type: "OPEN_SIDEPANEL" }).catch(() => {})
  };

  function setPhase(phase) {
    if (runtime.phase === phase) return;
    runtime.phase = phase;
    renderHudNow();
    sendHeartbeat(false);
  }

  function renderBarNow() {
    if (runtime.isAnalyzerTab || !currentRoute.isChat) return;
    const anchor = findComposerAnchor();
    if (anchor && anchor !== observedAnchorEl) {
      if (resizeObserver) resizeObserver.disconnect();
      observedAnchorEl = anchor;
      if (typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(() => UI.schedulePosition(findComposerAnchor, shouldShowBar()));
        resizeObserver.observe(anchor);
      }
    }
    UI.renderBar(
      {
        config,
        runtime,
        knownMountToolNames,
        optionsTrayDismissed,
        shouldShow: shouldShowBar(),
        findAnchorFn: findComposerAnchor
      },
      uiCallbacks
    );
  }

  function shouldShowBar() {
    const hasOpts = Boolean(!optionsTrayDismissed && runtime.lastAnalyzedResult && runtime.lastAnalyzedResult.options && runtime.lastAnalyzedResult.options.length > 0);
    return !runtime.isAnalyzerTab && currentRoute.isChat && (config.autoMountToolsEnabled || hasOpts || (runtime.phase === "DEADLOCKED" && !runtime.rescueBannerDismissed) || runtime.dotsWaitingSec >= 12);
  }

  function renderHudNow() {
    if (runtime.isAnalyzerTab || !currentRoute.isChat) return;
    UI.renderHud({ runtime, config, githubHasUpdate, githubRemoteVersion, extensionInvalidated });
  }

  // ==================== 事件驱动 Active Ticker（空闲时彻底停表 = 0/秒！） ====================
  function stopActiveTicker() {
    if (activeTickerId) {
      clearInterval(activeTickerId);
      activeTickerId = null;
    }
  }

  function ensureActiveTickerRunning() {
    if (activeTickerId || runtime.isAnalyzerTab || !currentRoute.isChat || extensionInvalidated) return;
    activeTickerId = setInterval(activeTick, 1000);
  }

  function activeTick() {
    if (!isExtValid()) { handleInvalidated(); return; }
    if (runtime.isAnalyzerTab || !currentRoute.isChat) { stopActiveTicker(); return; }

    const scoped = scanConversationContext(false);
    if (config.autoApproveTools || runtime.blockedApprovalKeyword) tryFastAutoApproval();

    const compact = detectCompactionState();
    if (compact.active) {
      runtime.compactionGraceUntil = Date.now() + 10000;
      runtime.lastProgressAt = Date.now();
      runtime.dotsWaitingSec = 0;
      setPhase("COMPACTING");
      renderHudNow();
      return;
    }
    if (runtime.phase === "COMPACTING") {
      setPhase("IDLE");
      scheduleTurnEval(2000);
    }

    if (runtime.isHandlingStallLock || runtime.isSendingLock || ["DEADLOCKED", "WAIT_APPROVAL", "OPT_PICK", "ANALYZING"].includes(runtime.phase)) {
      return;
    }

    const health = computeHealth(scoped, false);
    runtime.streamStatus = health.status;

    if (health.status === "STREAM_ALIVE") {
      runtime.dotsWaitingSec = 0;
      if (runtime.phase !== "STREAMING") setPhase("STREAMING");
      UI.setStatus(`📡 流活跃 (${(runtime.upstreamBytes / 1024).toFixed(1)}KB)`, "#38bdf8");
    } else if (health.status === "STREAM_WAITING" || health.status === "GENERATING") {
      runtime.dotsWaitingSec = health.silentSec >= 20 ? health.silentSec : 0;
      if (health.silentSec >= 20) {
        UI.setStatus(`📡 等待输出 ${health.silentSec}/${health.limitSec}s`, "#fbbf24");
        renderBarNow();
      }
    } else if (health.status === "WAITING_SETTLE") {
      runtime.dotsWaitingSec = health.silentSec >= 15 ? health.silentSec : 0;
      if (health.silentSec >= 15) {
        setPhase("STUCK_DOTS");
        UI.setStatus(`⏳ 流已闭无正文 ${health.silentSec}/${health.limitSec}s`, "#fb923c");
        renderBarNow();
      }
    } else if (health.shouldRecover) {
      runtime.dotsWaitingSec = Math.max(20, health.silentSec || 20);
      if (config.autoUnstickEnabled !== false) {
        handleStuckOrError(health.recoveryReason, { errSig: health.errSig || "" });
      } else {
        setPhase("STUCK_DOTS");
        UI.setStatus(`⚠️ ${health.recoveryReason.slice(0, 26)}`, "#fb923c");
        renderBarNow();
      }
    } else if (health.idleSleepSafe) {
      runtime.dotsWaitingSec = 0;
      if (runtime.phase === "STUCK_DOTS" || runtime.phase === "STREAMING") setPhase("IDLE");
      stopAudioKeepAlive();
      stopActiveTicker(); // 彻底停表：空闲 0 轮询！
      const sig = hashSig(runtime.modelTurns, scoped.full);
      if (sig && sig !== runtime.lastProcessedModelSig && !silenceTimer) scheduleTurnEval(1500);
    }

    renderHudNow();
    sendHeartbeat(false);
  }

  // ==================== 收窄作用域的 MutationObserver（去掉全局 characterData） ====================
  function stopObserver() {
    if (domObserver) { domObserver.disconnect(); domObserver = null; observedRootEl = null; }
  }

  function ensureObserverAttached() {
    if (runtime.isAnalyzerTab || !currentRoute.isChat) { stopObserver(); return; }
    const target = queryFirst(selList("chatContainer")) || document.body;
    if (!target || (domObserver && observedRootEl === target)) return;
    stopObserver();
    observedRootEl = target;
    domObserver = new MutationObserver((mutations) => {
      if (runtime.isAnalyzerTab || !currentRoute.isChat) return;
      if (mutations.every((m) => m.target && m.target.closest && m.target.closest("#gemini-watcher-hud-host, #gw-mount-bar-host"))) return;
      if ((config.autoApproveTools || config.autoApproveBlacklistEnabled) && mutations.some((m) => m.addedNodes && m.addedNodes.length)) {
        scheduleFastApproval(180);
      }
      if (mutationThrottleTimer) return;
      mutationThrottleTimer = setTimeout(() => {
        mutationThrottleTimer = null;
        UI.schedulePosition(findComposerAnchor, shouldShowBar());
        if (activeStreamIds.size > 0 || isStopVisible()) {
          clearSilenceTimer();
          ensureActiveTickerRunning();
          return;
        }
        if (runtime.phase === "STREAMING" || runtime.upstreamState === "COMPLETED") {
          scheduleTurnEval(1800);
        }
      }, 350);
    });
    domObserver.observe(target, { childList: true, subtree: true });
  }

  // ==================== MAIN-World 消息监听（精确 origin + 严格 convId 隔离） ====================
  window.addEventListener("message", (event) => {
    if (event.source !== window || (event.origin && event.origin !== TARGET_ORIGIN)) return;
    const data = event.data;
    if (!data || data.source !== "GEMINI_WATCHER_NET") return;

    if (data.type === "ROUTE_CHANGE") {
      if (!runtime.isAnalyzerTab) handleRouteTransition();
      return;
    }

    if (runtime.isAnalyzerTab) {
      if (data.type === "UPSTREAM_END" || data.type === "UPSTREAM_ERROR" || data.type === "UPSTREAM_ABORT") {
        ANALYZER.notifyStreamSettled();
      }
      return;
    }

    if (!currentRoute.isChat) return;

    // 严格跨会话隔离：若消息携带不同 convId（包括草稿页收到旧会话残留事件），直接丢弃
    const curConv = runtime.convId || parseGeminiRoute(location.pathname).convId;
    if (data.convId && data.convId !== curConv) {
      if (data.reqId) activeStreamIds.delete(data.reqId);
      runtime.activeStreams = activeStreamIds.size;
      return;
    }

    const now = Date.now();
    switch (data.type) {
      case "UPSTREAM_START":
        if (data.reqId) activeStreamIds.add(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        runtime.upstreamState = "STREAMING";
        runtime.upstreamStartAt = now;
        runtime.upstreamLastChunkAt = now;
        runtime.upstreamBytes = 0;
        runtime.lastProgressAt = now;
        runtime.awaitingReplyForTurn = true;
        runtime.lastAnalyzedResult = null;
        optionsTrayDismissed = false;
        clearSilenceTimer();
        ensureAudioKeepAliveForStream();
        ensureActiveTickerRunning();
        if (runtime.phase !== "RECOVERING") setPhase("STREAMING");
        renderBarNow();
        break;
      case "UPSTREAM_CHUNK":
        if (data.reqId) activeStreamIds.add(data.reqId);
        runtime.upstreamBytes = Math.max(runtime.upstreamBytes, Number(data.totalBytes) || 0);
        if ((data.deltaBytes || 0) > 0) {
          runtime.upstreamLastChunkAt = now;
          runtime.lastProgressAt = now;
          runtime.dotsWaitingSec = 0;
          if (["STUCK_DOTS", "RECOVERING", "DEADLOCKED"].includes(runtime.phase)) setPhase("STREAMING");
        }
        break;
      case "UPSTREAM_RPC_ACTIVITY":
        runtime.upstreamLastRpcAt = now;
        break;
      case "UPSTREAM_END":
        if (data.reqId) activeStreamIds.delete(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        if (activeStreamIds.size > 0 || (data.activeStreams || 0) > 0) break;
        runtime.upstreamState = "COMPLETED";
        runtime.upstreamLastEndAt = now;
        stopAudioKeepAlive();
        scheduleFastApproval(200);
        scheduleTurnEval(1800);
        break;
      case "UPSTREAM_ERROR":
        if (data.reqId) activeStreamIds.delete(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        if (data.isChatStream !== false) {
          runtime.upstreamState = "ERROR";
          runtime.upstreamLastEndAt = now;
          stopAudioKeepAlive();
          ensureActiveTickerRunning();
        }
        break;
      case "UPSTREAM_ABORT":
        if (data.reqId) activeStreamIds.delete(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        if (activeStreamIds.size > 0 || (data.activeStreams || 0) > 0) break;
        runtime.upstreamState = "ABORTED";
        runtime.upstreamLastEndAt = now;
        stopAudioKeepAlive();
        break;
    }
  });

  // ==================== 启动与按需分析角色切换 ====================
  function enterAnalyzerMode() {
    if (runtime.isAnalyzerTab) return;
    runtime.isAnalyzerTab = true;
    stopActiveTicker();
    stopObserver();
    stopAudioKeepAlive();
    UI.hideAll();
    ANALYZER.mountBanner();
  }

  function makeAnalyzerHelpers() {
    return {
      findEditor,
      queryModelElements: queryModels,
      isGenerating: () => isStopVisible(true),
      thoughtSelectors: selList("thoughts"),
      click: clickRobust,
      findModelSwitcherButton: () => {
        for (const sel of selList("modelSwitcherButton")) {
          try {
            for (const el of document.querySelectorAll(sel)) {
              if (isBtnVisible(el, true)) return el;
            }
          } catch (_) {}
        }
        const rx = /(hydrogen|neon|carbon|argon|flash|pro|ultra|auto|thinking|fast|gemini\s*\d|自动|快速|思考)/i;
        for (const btn of document.querySelectorAll('button[aria-haspopup="menu"], button[aria-haspopup="listbox"], bard-mode-switcher button, header button')) {
          const t = (btn.textContent || "").replace(/\s+/g, " ").trim();
          if (isBtnVisible(btn, true) && t.length >= 2 && t.length <= 42 && rx.test(t)) return btn;
        }
        return null;
      },
      findModelMenuOption: (wantedLower) => {
        for (const sel of selList("modelMenuOption")) {
          try {
            for (const item of document.querySelectorAll(sel)) {
              const t = (item.textContent || "").replace(/\s+/g, " ").trim();
              if (isBtnVisible(item, true) && t && t.length <= 160 && t.toLowerCase().includes(wantedLower)) return item;
            }
          } catch (_) {}
        }
        return null;
      },
      writeEditorBackgroundSafe: async (editor, text) => {
        runtime.isProgrammaticEdit = true;
        try {
          while (editor.firstChild) editor.removeChild(editor.firstChild);
          for (const line of String(text).split("\n")) {
            const p = document.createElement("p");
            p.textContent = line || " ";
            editor.appendChild(p);
          }
          editor.classList.remove("ql-blank");
          editor.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
          editor.dispatchEvent(new Event("change", { bubbles: true }));
        } finally {
          runtime.isProgrammaticEdit = false;
        }
      },
      dispatchSend: (editor) => dispatchInternalSend(editor, true)
    };
  }

  async function init() {
    if (!isExtValid()) return;
    // 先识别角色：如果是按需分析标签页，直接跳过所有主页面初始化、Observer、WebLock 与 UI！
    try {
      const idRes = await chrome.runtime.sendMessage({ type: "GET_TAB_IDENTITY" });
      if (idRes && idRes.ok) {
        runtime.tabId = idRes.tabId;
        if (idRes.isAnalyzerTab) {
          enterAnalyzerMode();
          return;
        }
      }
    } catch (_) {}

    const globalKeys = [...Object.keys(DEFAULT_CONFIG), "remoteRulesCache", "githubUpdateState", "sessionConfigs"];
    const raw = await chrome.storage.local.get(globalKeys);
    if (raw.sessionConfigs || (Number(raw.schemaVersion) || 0) < 3) {
      const all = await chrome.storage.local.get(null);
      const { config: mig, setPatch, removeKeys } = migrateToV3Storage(all);
      if (Object.keys(setPatch).length) await chrome.storage.local.set(setPatch);
      if (removeKeys.length) await chrome.storage.local.remove(removeKeys);
      globalConfig = mig;
    } else {
      globalConfig = { ...DEFAULT_CONFIG, ...raw };
    }
    sessionIndex = (globalConfig.sessionIndex && typeof globalConfig.sessionIndex === "object") ? globalConfig.sessionIndex : {};
    knownMountToolNames = Array.isArray(globalConfig.knownMountToolNames) ? globalConfig.knownMountToolNames : [];
    if (raw.remoteRulesCache && raw.remoteRulesCache.rules) activeRemoteRules = mergeRemoteRules(raw.remoteRulesCache.rules);
    if (raw.githubUpdateState) {
      githubHasUpdate = Boolean(raw.githubUpdateState.hasUpdate);
      githubRemoteVersion = raw.githubUpdateState.remoteVersion || "";
    }

    await loadCurrentSessionFromStorage();
    installSendInterceptors();
    connectPort();

    if (currentRoute.isChat) {
      UI.mountBar(uiCallbacks);
      UI.mountHud(hudHidden, uiCallbacks);
      window.addEventListener("resize", () => UI.schedulePosition(findComposerAnchor, shouldShowBar()), { passive: true });
      const sc = scanConversationContext(true);
      if (sc.full && !isEmptyOrDotsOnlyText(sc.full)) {
        runtime.lastProcessedModelSig = hashSig(runtime.modelTurns, sc.full);
        const inline = (sc.gwOptionsRaw && parseOptionAnalysisResponse(sc.gwOptionsRaw)) || parseOptionAnalysisResponse(sc.full);
        if (inline && inline.options && inline.options.length > 0) {
          inline.source = "inline";
          runtime.lastAnalyzedResult = inline;
        }
      }
      renderBarNow();
      renderHudNow();
      ensureObserverAttached();
      sendHeartbeat(true);
      const rescued = await consumePendingRescue();
      if (!rescued) await attemptPostReloadRecovery();
    }
  }

  chrome.storage.onChanged.addListener((changes) => {
    if (runtime.isAnalyzerTab) return;
    const curSk = sessionKeyToStorageKey(currentSessionKey);
    let needBar = false;
    let needHud = false;

    for (const k of Object.keys(changes)) {
      if (k === curSk) {
        currentSessionCfg = deserializeSparseSession(changes[k].newValue);
        refreshEffectiveConfig();
        needBar = true;
        needHud = true;
      } else if (k === "knownMountToolNames") {
        knownMountToolNames = Array.isArray(changes[k].newValue) ? changes[k].newValue : [];
        needBar = true;
      } else if (k === "sessionIndex") {
        sessionIndex = (changes[k].newValue && typeof changes[k].newValue === "object") ? changes[k].newValue : {};
      } else if (k === "remoteRulesCache" && changes[k].newValue && changes[k].newValue.rules) {
        activeRemoteRules = mergeRemoteRules(changes[k].newValue.rules);
      } else if (k === "githubUpdateState") {
        const u = changes[k].newValue;
        githubHasUpdate = Boolean(u && u.hasUpdate);
        githubRemoteVersion = (u && u.remoteVersion) || "";
        needHud = true;
      } else if (k in DEFAULT_CONFIG && !SESSION_SCOPED_KEYS.includes(k)) {
        globalConfig[k] = changes[k].newValue;
        refreshEffectiveConfig();
        needBar = true;
        needHud = true;
        if (k === "audioKeepAlive" && !changes[k].newValue) stopAudioKeepAlive();
      }
    }

    if (needBar) renderBarNow();
    if (needHud) renderHudNow();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.action) return;
    if (msg.action === "PING_ANALYZER") {
      if (msg.isAnalyzerTab) enterAnalyzerMode();
      sendResponse({ ok: true, ready: Boolean(findEditor()) });
      return false;
    }
    if (msg.action === "RUN_OPTION_ANALYSIS") {
      enterAnalyzerMode();
      ANALYZER.runAnalysis(msg.replyText, msg.modelName || "Hydrogen", makeAnalyzerHelpers()).then(sendResponse);
      return true;
    }
    if (msg.action === "ANALYZE_NOW") {
      uiCallbacks.onAnalyzeNow();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === "UNSTICK_NOW") {
      handleStuckOrError("用户从控制台触发解卡", { manualForce: true }).then(sendResponse);
      return true;
    }
    if (msg.action === "RESCUE_NEW_SESSION") {
      rescueToNewSession(msg.autoSend !== false).then(sendResponse);
      return true;
    }
    if (msg.action === "TOGGLE_AUTO_CONTINUE") {
      uiCallbacks.onToggleAutoContinue().then(() => sendResponse({ ok: true, autoContinueEnabled: config.autoContinueEnabled }));
      return true;
    }
    if (msg.action === "TOGGLE_HUD") {
      hudHidden = !hudHidden;
      try { localStorage.setItem("gw_hud_hidden", hudHidden ? "1" : "0"); } catch (_) {}
      UI.setHudVisible(!hudHidden);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === "EXPORT_LOGS") {
      sendResponse({ ok: true, logs: runtime.logs, convId: runtime.convId, phase: runtime.phase, estTokens: runtime.estTokens });
      return false;
    }
  });

  init();
})();
