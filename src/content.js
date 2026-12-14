/**
 * GeminiWatcher v2.5.0 Content Engine
 *
 * 两大运行角色：
 * A. 正常主对话模式：
 *    1. 真实流驱动状态机：监听当前会话本身的 Fetch/XHR 上游流 (activeStreamIds / 实时字节收包 / 辅助 RPC)，流活跃绝不误打断或重复发送
 *    2. 单会话 ID 独立绑定 (sessionConfigs[conv:<id>])：@挂载工具、自动继续、Hydrogen 分析、工具审批严格按单个会话隔离
 *    3. 输入框正上方悬浮 @挂载开关条 + 实时流状态提示 + 独立 Hydrogen 会话选项分析自动填充 UI（点击填入下方聊天框）
 *    4. 极简防卡死自愈：每回合至多自动恢复一次（优先原生「重试」或安全刷新，绝不自动重复发送消息），刷新仍卡死时一键换新会话自动续接
 *
 * B. 独立后台分析会话模式 (isAnalyzerTab = true)：
 *    接收主会话发来的最新回复 -> 切换至 Hydrogen 模型输出结构化可选回答 JSON -> 返回给主会话填充 UI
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
    makeSessionKey,
    pickSessionFields,
    extractSessionConfig,
    mergeKnownToolNames,
    upsertSessionConfig,
    promoteDraftSessionConfig,
    resolveEffectiveConfig,
    migrateConfig,
    mergeRemoteRules,
    normalizeMountTools,
    detectContinuePrompt,
    buildOptionAnalysisPrompt,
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

  let globalConfig = { ...DEFAULT_CONFIG };
  let allSessionConfigs = {};
  let knownMountToolNames = [];
  let currentSessionKey = makeSessionKey(
    (location.pathname.match(/\/app\/([a-zA-Z0-9_-]+)/) || [])[1] || "",
    null
  );
  let config = resolveEffectiveConfig(globalConfig, DEFAULT_SESSION_CONFIG);
  let activeRemoteRules = mergeRemoteRules(DEFAULT_REMOTE_RULES);
  let githubHasUpdate = false;
  let githubRemoteVersion = "";

  const activeStreamIds = new Set();

  const runtime = {
    tabId: null,
    sessionKey: currentSessionKey,
    isAnalyzerTab: false,
    // IDLE | STREAMING | THINKING | COMPACTING | ANALYZING | OPT_PICK | SENDING | WAIT_APPROVAL | USER_TYPING | STUCK_DOTS | RECOVERING | DEADLOCKED
    phase: "IDLE",
    phaseDetail: "守护就绪",
    execSubstate: "NONE",

    approvalCount: 0,
    blockedApprovalCount: 0,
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
    lastAnalyzedSig: "",
    lastAnalyzedResult: null,
    isAnalyzingOptions: false,

    isInternalSendDispatch: false,
    isProgrammaticEdit: false,
    isSendingLock: false,
    userComposing: false,
    lastUserEditAt: 0,

    compactingSinceAt: 0,
    compactionGraceUntil: 0,
    lastActivityAt: Date.now(),
    lastProgressAt: Date.now(),
    lastThoughtsAt: 0,
    lastThoughtsLength: 0,

    // 防卡死自愈与严格防重复重发状态
    awaitingReplyForTurn: false,
    localRetryCount: 0,
    reloadCount: 0,
    deadlockStrikes: 0,
    deadlockReason: "",
    lastStallProgressFp: "",
    lastSentPrompt: "",
    turnRecoveryAttemptedKey: "",
    lastHandledErrorSig: "",
    isHandlingStallLock: false,
    lastStallHandledAt: 0,
    lastReloadRequestedAt: 0,
    rescueBannerDismissed: false,
    dotsWaitingSec: 0,
    hasAutoMigrated: false,

    // 真实流式通道遥测（由 MAIN-world injected.js 透传）
    activeStreams: 0,
    streamStatus: "IDLE_EMPTY",
    upstreamState: "IDLE",
    upstreamStartAt: 0,
    upstreamLastChunkAt: 0,
    upstreamLastEndAt: 0,
    upstreamLastRpcAt: 0,
    upstreamBytes: 0,

    browserOnline: navigator.onLine,
    probeOnline: true,
    probeRttMs: 0,
    swConnected: false,
    webLockHeld: false,
    wakeLockHeld: false,
    audioLockRunning: false,

    convId: "",
    lastObservedConvId: "",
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
  let lifecycleTickerId = null;
  let extensionInvalidated = false;
  let audioCtx = null;
  let wakeLockSentinel = null;

  const turnLengthCache = new WeakMap();
  let latestScopedCache = {
    el: null,
    rawLen: -1,
    scoped: { full: "", strip_code: "", tail_only: "" }
  };
  let approvalScanCache = { ts: 0, result: null };

  // ==================== 基础工具函数 ====================
  function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined) continue;
      if (k === "className") node.className = v;
      else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
      else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(
        child instanceof Node ? child : document.createTextNode(String(child))
      );
    }
    return node;
  }

  function selList(key) {
    return (
      (activeRemoteRules &&
        activeRemoteRules.selectors &&
        activeRemoteRules.selectors[key]) ||
      DEFAULT_REMOTE_RULES.selectors[key] ||
      []
    );
  }

  function queryFirstByList(list, root = document) {
    for (const sel of list) {
      try {
        const el = root.querySelector(sel);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  }

  function queryAllByList(list, root = document) {
    for (const sel of list) {
      try {
        const nodes = root.querySelectorAll(sel);
        if (nodes && nodes.length) return Array.from(nodes);
      } catch (_) {}
    }
    return [];
  }

  function addLog(level, text) {
    const time = new Date().toTimeString().slice(0, 8);
    runtime.logs.unshift({ time, level, text });
    if (runtime.logs.length > 50) runtime.logs.length = 50;
  }

  function hashSignature(count, text) {
    const clean = (text || "").trim();
    if (!clean) return "";
    return `${count}:${clean.length}:${clean.slice(0, 48)}::${clean.slice(-64)}`;
  }

  function extractConversationId() {
    const m = location.pathname.match(/\/app\/([a-zA-Z0-9_-]+)/);
    return m ? m[1] : "";
  }

  function getActiveMountToolNames() {
    if (!config.autoMountToolsEnabled) return [];
    const list = normalizeMountTools(config.mountTools, config.autoMountToolsList);
    return list.filter((t) => t.enabled).map((t) => t.name);
  }

  function isExtensionContextValid() {
    try {
      return Boolean(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function handleExtensionContextInvalidated() {
    if (extensionInvalidated) return;
    extensionInvalidated = true;
    runtime.swConnected = false;
    clearSilenceTimer();
    if (lifecycleTickerId) {
      clearInterval(lifecycleTickerId);
      lifecycleTickerId = null;
    }
    stopSilentAudioKeepAlive();
    if (hudRefs.phaseBadge) {
      hudRefs.phaseBadge.textContent = "已更新";
      hudRefs.phaseBadge.style.background = "#2563eb";
    }
    if (hudRefs.reloadBtn) {
      hudRefs.reloadBtn.style.display = "inline-block";
    }
    if (mountBarRefs && mountBarRefs.statusText) {
      mountBarRefs.statusText.textContent = "✨ 插件已更新，刷新本页生效";
      mountBarRefs.statusText.style.color = "#60a5fa";
    }
  }

  // ==================== DOM 查找辅助 ====================
  function isButtonActuallyVisible(el, relaxedForBg = false) {
    if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number(style.opacity) === 0 ||
      style.pointerEvents === "none"
    ) {
      return false;
    }
    if (relaxedForBg) return true;
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width < 12 || rect.height < 12) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight + 60) return false;
    return true;
  }

  function queryUserElements() {
    return queryAllByList(selList("userQuery"));
  }

  function queryModelElements() {
    return queryAllByList(selList("modelResponse"));
  }

  function findEditor() {
    return queryFirstByList(selList("editor"));
  }

  function findComposerAnchor() {
    const editor = findEditor();
    if (editor) {
      for (const sel of selList("composerAnchor")) {
        const box = editor.closest && editor.closest(sel);
        if (box) return box;
      }
      if (editor.parentElement) return editor.parentElement;
    }
    return queryFirstByList(selList("composerAnchor"));
  }

  function findSendButton(relaxedForBg = false) {
    for (const sel of selList("sendButton")) {
      try {
        const btn = document.querySelector(sel);
        if (btn && isButtonActuallyVisible(btn, relaxedForBg)) return btn;
      } catch (_) {}
    }
    const matSend = document.querySelector(
      'button mat-icon[data-mat-icon-name="send"], button mat-icon[fonticon="send"]'
    );
    if (matSend) {
      const parentBtn = matSend.closest && matSend.closest("button");
      if (parentBtn && isButtonActuallyVisible(parentBtn, relaxedForBg)) {
        return parentBtn;
      }
    }
    return null;
  }

  function findStopButton(relaxedForBg = false) {
    for (const sel of selList("stopButton")) {
      try {
        const nodes = document.querySelectorAll(sel);
        for (const el of nodes) {
          if (el && isButtonActuallyVisible(el, relaxedForBg)) return el;
        }
      } catch (_) {}
    }
    const matStop = document.querySelector(
      'button mat-icon[data-mat-icon-name="stop"], button mat-icon[fonticon="stop"]'
    );
    if (matStop) {
      const parentBtn = matStop.closest && matStop.closest("button");
      if (parentBtn && isButtonActuallyVisible(parentBtn, relaxedForBg)) {
        return parentBtn;
      }
    }
    return null;
  }

  function isStopButtonVisible(relaxedForBg = false) {
    if (findStopButton(relaxedForBg)) return true;
    const stopIcon = document.querySelector(".stop-icon");
    if (!stopIcon) return false;
    return relaxedForBg
      ? window.getComputedStyle(stopIcon).display !== "none"
      : stopIcon.offsetParent !== null;
  }

  function triggerRobustButtonClick(btn) {
    try {
      const rect = btn.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const evInit = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: cx,
        clientY: cy
      };
      btn.dispatchEvent(new PointerEvent("pointerdown", evInit));
      btn.dispatchEvent(new MouseEvent("mousedown", evInit));
      btn.dispatchEvent(new PointerEvent("pointerup", evInit));
      btn.dispatchEvent(new MouseEvent("mouseup", evInit));
      btn.click();
      return true;
    } catch (_) {
      try {
        btn.click();
        return true;
      } catch (__) {
        return false;
      }
    }
  }

  function extractLatestScopedTexts(forceRefresh = false) {
    const models = queryModelElements();
    if (!models.length) {
      return { full: "", strip_code: "", tail_only: "" };
    }
    const lastEl = models[models.length - 1];
    const rawLen = (lastEl.textContent || "").length;
    if (
      !forceRefresh &&
      latestScopedCache.el === lastEl &&
      latestScopedCache.rawLen === rawLen
    ) {
      return latestScopedCache.scoped;
    }

    const cloneFull = lastEl.cloneNode(true);
    const thoughtSel = selList("thoughts").join(", ");
    if (thoughtSel) {
      cloneFull.querySelectorAll(thoughtSel).forEach((n) => n.remove());
    }
    const full = (cloneFull.innerText || cloneFull.textContent || "").trim();

    const cloneProse = cloneFull.cloneNode(true);
    cloneProse
      .querySelectorAll("pre, code, code-block, .code-block")
      .forEach((n) => n.remove());
    const strip_code = (cloneProse.innerText || cloneProse.textContent || "")
      .replace(/```[\s\S]*?```/g, " ")
      .trim();

    const tail_only = (strip_code || full).slice(-500);
    const scoped = { full, strip_code, tail_only };
    latestScopedCache = { el: lastEl, rawLen, scoped };
    return scoped;
  }

  function measureTurnCharLen(el, isTail) {
    if (!isTail && turnLengthCache.has(el)) return turnLengthCache.get(el);
    const len = (el.textContent || "").length;
    if (!isTail && len > 0) turnLengthCache.set(el, len);
    return len;
  }

  function measureLatestThoughtChars(models) {
    if (!models || !models.length) return 0;
    const lastModel = models[models.length - 1];
    let total = 0;
    const thoughtNodes = queryAllByList(selList("thoughts"), lastModel);
    for (const node of thoughtNodes) {
      total += (node.textContent || "").length;
    }
    return total;
  }

  function resetStallTrackingState(resetDeadline = true) {
    runtime.localRetryCount = 0;
    runtime.deadlockStrikes = 0;
    runtime.deadlockReason = "";
    runtime.lastStallProgressFp = "";
    runtime.turnRecoveryAttemptedKey = "";
    runtime.lastHandledErrorSig = "";
    runtime.dotsWaitingSec = 0;
    runtime.rescueBannerDismissed = false;
    runtime.hasAutoMigrated = false;
    if (resetDeadline) runtime.lastProgressAt = Date.now();
  }

  function getCleanPageTitle() {
    return (
      String(document.title || "")
        .replace(/\s*[-–—|]\s*Google Gemini.*$/i, "")
        .trim() || ""
    );
  }

  function refreshEffectiveConfigForCurrentSession() {
    const convId = runtime.convId || extractConversationId();
    currentSessionKey = makeSessionKey(convId, runtime.tabId);
    runtime.sessionKey = currentSessionKey;
    const sessionCfg = extractSessionConfig(allSessionConfigs, currentSessionKey);
    config = resolveEffectiveConfig(globalConfig, sessionCfg);
  }

  async function saveCurrentSessionPatch(patch, extraToolsForKnown = null) {
    const convId = runtime.convId || extractConversationId();
    currentSessionKey = makeSessionKey(convId, runtime.tabId);
    runtime.sessionKey = currentSessionKey;

    let latestStored = {};
    try {
      latestStored = await chrome.storage.local.get([
        "sessionConfigs",
        "knownMountToolNames"
      ]);
    } catch (_) {}

    const baseMap =
      (latestStored && latestStored.sessionConfigs) || allSessionConfigs || {};
    const nextMap = upsertSessionConfig(baseMap, currentSessionKey, patch, {
      convId,
      title: getCleanPageTitle()
    });

    const baseKnown =
      (latestStored && latestStored.knownMountToolNames) || knownMountToolNames || [];
    const nextKnown =
      extraToolsForKnown !== null
        ? mergeKnownToolNames(baseKnown, extraToolsForKnown)
        : patch && Array.isArray(patch.mountTools)
        ? mergeKnownToolNames(baseKnown, patch.mountTools)
        : baseKnown;

    allSessionConfigs = nextMap;
    knownMountToolNames = nextKnown;
    refreshEffectiveConfigForCurrentSession();

    try {
      await chrome.storage.local.set({
        sessionConfigs: nextMap,
        knownMountToolNames: nextKnown
      });
    } catch (_) {}

    renderMountBar();
    renderHud();
    sendHeartbeat();
  }

  let draftPromoteInFlight = false;
  async function promoteDraftToConvIfNeeded(newConvId) {
    if (!newConvId || draftPromoteInFlight || !runtime.tabId) return;
    const draftKey = makeSessionKey("", runtime.tabId);
    if (!allSessionConfigs || !allSessionConfigs[draftKey]) return;
    draftPromoteInFlight = true;
    try {
      const stored = await chrome.storage.local.get("sessionConfigs");
      const latestMap = (stored && stored.sessionConfigs) || allSessionConfigs || {};
      const { sessionConfigs: nextMap } = promoteDraftSessionConfig(
        latestMap,
        runtime.tabId,
        newConvId,
        getCleanPageTitle()
      );
      allSessionConfigs = nextMap;
      await chrome.storage.local.set({ sessionConfigs: nextMap });
      refreshEffectiveConfigForCurrentSession();
      renderMountBar();
      renderHud();
      sendHeartbeat();
    } catch (_) {
    } finally {
      draftPromoteInFlight = false;
    }
  }

  function resetPerConversationRuntime() {
    clearSilenceTimer();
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
    runtime.lastAnalyzedSig = "";
    runtime.lastAnalyzedResult = null;
    runtime.isAnalyzingOptions = false;
    runtime.awaitingReplyForTurn = false;
    runtime.reloadCount = 0;
    runtime.lastThoughtsLength = 0;
    runtime.lastThoughtsAt = 0;
    runtime.lastSentPrompt = "";
    optionsTrayDismissed = false;
    resetStallTrackingState(true);
    latestScopedCache = {
      el: null,
      rawLen: -1,
      scoped: { full: "", strip_code: "", tail_only: "" }
    };
    closeOptionModal();
    if (
      runtime.phase === "STUCK_DOTS" ||
      runtime.phase === "RECOVERING" ||
      runtime.phase === "DEADLOCKED" ||
      runtime.phase === "OPT_PICK" ||
      runtime.phase === "ANALYZING"
    ) {
      setPhase("IDLE", "守护就绪");
    }
  }

  function scanConversationContext(forceDeep = false) {
    const prevConvId = runtime.lastObservedConvId;
    const currentId = extractConversationId();

    if (prevConvId !== currentId) {
      if (!prevConvId && currentId) {
        // 从 /app 草稿进入 /app/<convId>：仅当本草稿确实发过消息（新建会话）时才将草稿绑定提升为该会话 ID
        const draftWasActive = Boolean(
          runtime.awaitingReplyForTurn ||
            runtime.lastSentPrompt ||
            runtime.userTurns > 0
        );
        runtime.convId = currentId;
        runtime.lastObservedConvId = currentId;
        if (draftWasActive) {
          promoteDraftToConvIfNeeded(currentId);
        } else {
          resetPerConversationRuntime();
        }
        refreshEffectiveConfigForCurrentSession();
        renderMountBar();
        renderHud();
      } else {
        // 会话 A -> 会话 B 或 会话 A -> 新建空白会话 (/app)：立即切换为目标会话专属配置，零跨会话污染
        runtime.convId = currentId;
        runtime.lastObservedConvId = currentId;
        resetPerConversationRuntime();
        refreshEffectiveConfigForCurrentSession();
        const postSwitchScoped = extractLatestScopedTexts(true);
        if (
          postSwitchScoped.full &&
          !isEmptyOrDotsOnlyText(postSwitchScoped.full)
        ) {
          runtime.lastProcessedModelSig = hashSignature(
            queryModelElements().length,
            postSwitchScoped.full
          );
        }
        renderMountBar();
        renderHud();
        sendHeartbeat();
      }
    } else {
      runtime.convId = currentId;
      const expectedKey = makeSessionKey(currentId, runtime.tabId);
      if (expectedKey !== currentSessionKey) {
        refreshEffectiveConfigForCurrentSession();
        renderMountBar();
        renderHud();
      }
    }

    const prevUserTurns = runtime.userTurns;
    const prevModelTurns = runtime.modelTurns;
    const users = queryUserElements();
    const models = queryModelElements();
    runtime.userTurns = users.length;
    runtime.modelTurns = models.length;

    if (users.length > prevUserTurns && prevUserTurns > 0) {
      runtime.awaitingReplyForTurn = true;
      runtime.lastProgressAt = Date.now();
      runtime.lastThoughtsLength = 0;
    }

    let chars = 0;
    for (let i = 0; i < users.length; i++) {
      chars += measureTurnCharLen(users[i], i >= users.length - 1);
    }
    for (let i = 0; i < models.length; i++) {
      chars += measureTurnCharLen(models[i], i >= models.length - 1);
    }
    runtime.estTokens = Math.round(chars / 1.6);

    const thoughtChars = measureLatestThoughtChars(models);
    if (thoughtChars > runtime.lastThoughtsLength) {
      runtime.lastThoughtsLength = thoughtChars;
      runtime.lastThoughtsAt = Date.now();
      runtime.lastProgressAt = Date.now();
      runtime.lastActivityAt = Date.now();
    } else if (models.length !== prevModelTurns) {
      runtime.lastThoughtsLength = thoughtChars;
    }

    const scoped = extractLatestScopedTexts(forceDeep);
    if (models.length) {
      const mTxt = scoped.full;
      const hasRealOutput = Boolean(mTxt && !isEmptyOrDotsOnlyText(mTxt));
      const realTextGrew =
        hasRealOutput &&
        (mTxt.length > runtime.latestModelChars || models.length > prevModelTurns);

      if (realTextGrew) {
        runtime.lastProgressAt = Date.now();
        runtime.lastActivityAt = Date.now();
        runtime.awaitingReplyForTurn = false;
        if (
          runtime.localRetryCount > 0 ||
          runtime.deadlockStrikes > 0 ||
          runtime.dotsWaitingSec > 0 ||
          runtime.phase === "STUCK_DOTS" ||
          runtime.phase === "RECOVERING" ||
          runtime.phase === "DEADLOCKED"
        ) {
          resetStallTrackingState(false);
          if (
            runtime.phase === "STUCK_DOTS" ||
            runtime.phase === "RECOVERING" ||
            runtime.phase === "DEADLOCKED"
          ) {
            setPhase("STREAMING", "已恢复正常输出...");
          }
          renderMountBar();
        }
      } else if (mTxt.length !== runtime.latestModelChars && hasRealOutput) {
        runtime.lastActivityAt = Date.now();
      }
      runtime.latestModelChars = hasRealOutput ? mTxt.length : 0;
      runtime.latestModelPreview = hasRealOutput
        ? mTxt.replace(/\s+/g, " ").slice(-140)
        : "";
    } else {
      runtime.latestModelChars = 0;
      runtime.latestModelPreview = "";
    }
    return scoped;
  }

  // ==================== 1. 工具调用弹窗自动审批 + 黑名单拦截 ====================
  const EXCLUDED_APPROVAL_CONTAINERS =
    "#gemini-watcher-hud-host, #gw-mount-bar-host, #gw-option-modal-host, nav, aside, [role='navigation'], bard-sidenav, side-nav, conversations-list, user-query, pre, code, code-block, rich-textarea";

  function extractCleanButtonLabel(btn) {
    const mdcLabel = btn.querySelector(
      ".mdc-button__label, .mat-mdc-button-touch-target + span"
    );
    if (mdcLabel) {
      const t = (mdcLabel.innerText || mdcLabel.textContent || "").trim();
      if (t) return t;
    }
    const clone = btn.cloneNode(true);
    clone
      .querySelectorAll(
        "mat-icon, .mat-icon, .google-symbols, .material-icons, svg, img, .mat-mdc-button-ripple, .mat-ripple"
      )
      .forEach((el) => el.remove());
    const text = (clone.innerText || clone.textContent || "").replace(/\s+/g, " ").trim();
    return text || (btn.getAttribute("aria-label") || "").trim();
  }

  function extractApprovalCardContext(btn) {
    if (!btn) return "";
    const explicitSelectors = [
      "mat-dialog-container",
      "[role='alertdialog']",
      "[role='dialog']",
      ".cdk-overlay-pane",
      "tool-confirmation",
      ".tool-confirmation",
      "action-confirmation",
      "permission-request",
      "mat-card",
      ".mat-mdc-card"
    ];
    for (const sel of explicitSelectors) {
      const box = btn.closest && btn.closest(sel);
      if (box) {
        const txt = (box.innerText || box.textContent || "").replace(/\s+/g, " ").trim();
        if (txt.length >= 8) return txt.slice(0, 2600);
      }
    }
    let cur = btn.parentElement;
    let bestText = "";
    for (let d = 0; d < 6 && cur; d++) {
      if (cur === document.body) break;
      const raw = (cur.innerText || cur.textContent || "").replace(/\s+/g, " ").trim();
      if (raw.length > 2800) break;
      if (raw.length >= 20) bestText = raw;
      if ((cur.tagName || "").toLowerCase() === "model-response") break;
      cur = cur.parentElement;
    }
    return bestText;
  }

  function findBestApprovalCandidate(useCache = false) {
    const now = Date.now();
    if (useCache && now - approvalScanCache.ts < 350) return approvalScanCache.result;

    const seen = new Set();
    const rawButtons = [];
    const addFromRoot = (root) => {
      if (!root || !root.querySelectorAll) return;
      for (const b of root.querySelectorAll("button, [role='button']")) {
        if (!seen.has(b)) {
          seen.add(b);
          rawButtons.push(b);
        }
      }
    };

    document
      .querySelectorAll(
        ".cdk-overlay-container, mat-dialog-container, [role='dialog'], [role='alertdialog'], tool-confirmation, action-confirmation, permission-request"
      )
      .forEach(addFromRoot);
    queryModelElements().slice(-2).forEach(addFromRoot);

    if (!rawButtons.length) {
      approvalScanCache = { ts: now, result: null };
      return null;
    }

    const priorityMode = config.autoApprovePriority || "always_first";
    const candidates = [];
    for (const btn of rawButtons) {
      if (btn.closest && btn.closest(EXCLUDED_APPROVAL_CONTAINERS)) continue;
      if (!isButtonActuallyVisible(btn)) continue;
      const lastTs = Number(btn.dataset && btn.dataset.gwApprovedTs) || 0;
      if (lastTs && now - lastTs < 3500) continue;

      const label = extractCleanButtonLabel(btn);
      const classified = classifyApprovalLabel(label, priorityMode);
      if (!classified) continue;

      const inOverlay = Boolean(
        btn.closest &&
          btn.closest(".cdk-overlay-container, mat-dialog-container, [role='dialog'], [role='alertdialog']")
      );
      candidates.push({
        button: btn,
        label: classified.label,
        score: classified.score + (inOverlay ? 10 : 0)
      });
    }

    if (!candidates.length) {
      approvalScanCache = { ts: now, result: null };
      return null;
    }

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const result = {
      best,
      allLabels: candidates.map((c) => c.label),
      cardContext: extractApprovalCardContext(best.button)
    };
    approvalScanCache = { ts: now, result };
    return result;
  }

  function tryPerformFastAutoApproval() {
    if (runtime.isAnalyzerTab) return false;
    const found = findBestApprovalCandidate(false);
    if (!found || !found.best) {
      if (runtime.blockedApprovalKeyword) {
        runtime.blockedApprovalKeyword = "";
        runtime.blockedApprovalSnippet = "";
        renderHud();
      }
      return false;
    }

    const { best, cardContext } = found;
    if (config.autoApproveBlacklistEnabled && config.autoApproveBlacklist) {
      const blCheck = checkApprovalBlacklist(cardContext, config.autoApproveBlacklist);
      if (blCheck.blocked) {
        runtime.execSubstate = "APPROVAL_BLOCKED";
        runtime.blockedApprovalKeyword = blCheck.matched;
        runtime.blockedApprovalSnippet = blCheck.snippet;
        runtime.lastActivityAt = Date.now();
        const blockSig = `${runtime.userTurns}:${blCheck.matched}:${cardContext.slice(0, 80)}`;
        if (runtime.lastBlockedNotifiedSig !== blockSig) {
          runtime.lastBlockedNotifiedSig = blockSig;
          runtime.blockedApprovalCount += 1;
          addLog("error", `🛑 高危黑名单拦截 [${blCheck.matched}]，已暂停自动点击`);
          setPhase("WAIT_APPROVAL", `🛑 高危拦截 (${blCheck.matched}) · 请人工确认`);
          chrome.runtime.sendMessage({
            type: "NOTIFY_EVENT",
            priority: 2,
            forceNotify: true,
            title: `🛑 高危工具操作已拦截 (${blCheck.matched})`,
            message: `已暂停自动点击「${best.label}」，请审查：\n${blCheck.snippet}`
          });
        }
        renderHud();
        return false;
      }
    }

    runtime.blockedApprovalKeyword = "";
    runtime.blockedApprovalSnippet = "";

    if (!config.autoApproveTools) return false;
    if (Date.now() - runtime.lastAutoApproveAt < 650) return false;

    best.button.dataset.gwApprovedTs = String(Date.now());
    if (triggerRobustButtonClick(best.button)) {
      approvalScanCache = { ts: 0, result: null };
      runtime.lastAutoApproveAt = Date.now();
      runtime.lastActivityAt = Date.now();
      runtime.approvalCount += 1;
      addLog("ok", `已自动审批 [${best.label}]`);
      renderHud();
      return true;
    }
    return false;
  }

  function scheduleFastApprovalCheck(delayMs = 180) {
    if (fastApprovalTimer || runtime.isAnalyzerTab) return;
    fastApprovalTimer = setTimeout(() => {
      fastApprovalTimer = null;
      tryPerformFastAutoApproval();
    }, delayMs);
  }

  // ==================== 2. 发送时自动前置挂载 @工具 & 发送引擎 ====================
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

  function execInsertTextSafe(editor, text) {
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch (_) {
      inserted = false;
    }
    if (!inserted) {
      editor.appendChild(document.createTextNode(text));
      moveCaretToEnd(editor);
      editor.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text
        })
      );
    }
  }

  function findMentionMenuOption(toolName) {
    const targetLower = String(toolName || "").trim().toLowerCase();
    if (!targetLower) return null;

    const selectors = [
      ".cdk-overlay-pane [role='option']",
      ".cdk-overlay-pane mat-option",
      ".cdk-overlay-pane [role='menuitem']",
      "[role='listbox'] [role='option']",
      "mat-autocomplete [role='option']",
      ".cdk-overlay-pane button",
      ".cdk-overlay-pane li"
    ];

    let exactMatch = null;
    let partialMatch = null;

    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      for (const el of nodes) {
        if (
          !el ||
          el.closest("#gemini-watcher-hud-host") ||
          el.closest("#gw-mount-bar-host") ||
          el.closest("#gw-option-modal-host")
        ) {
          continue;
        }
        if (!isButtonActuallyVisible(el)) continue;
        const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 140) continue;
        const txtLower = txt.toLowerCase();
        const firstLineLower = (el.innerText || "")
          .split("\n")[0]
          .replace(/^[@＠]+/, "")
          .trim()
          .toLowerCase();
        if (
          firstLineLower === targetLower ||
          txtLower === targetLower ||
          txtLower === `@${targetLower}`
        ) {
          exactMatch = el;
          break;
        }
        if (
          !partialMatch &&
          firstLineLower.length >= 2 &&
          (txtLower.includes(targetLower) || targetLower.includes(firstLineLower))
        ) {
          partialMatch = el;
        }
      }
      if (exactMatch) break;
    }

    return exactMatch || partialMatch;
  }

  async function mountToolsAtStartOfEditor(editor, tools) {
    if (!editor || !Array.isArray(tools) || !tools.length) return [];
    const mounted = [];
    runtime.isProgrammaticEdit = true;
    try {
      editor.focus();
      for (const toolName of tools) {
        moveCaretToEnd(editor);
        execInsertTextSafe(editor, `@${toolName}`);

        let clickedChip = false;
        const deadline = Date.now() + 480;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 65));
          const opt = findMentionMenuOption(toolName);
          if (opt) {
            triggerRobustButtonClick(opt);
            clickedChip = true;
            await new Promise((r) => setTimeout(r, 180));
            const closeWait = Date.now() + 260;
            while (Date.now() < closeWait && findMentionMenuOption(toolName)) {
              await new Promise((r) => setTimeout(r, 55));
            }
            break;
          }
        }

        moveCaretToEnd(editor);
        const afterText = editor.innerText || "";
        if (!clickedChip || !afterText.endsWith(" ")) {
          execInsertTextSafe(editor, " ");
        }
        mounted.push(toolName);
      }
      return mounted;
    } finally {
      runtime.isProgrammaticEdit = false;
    }
  }

  function clearEditorContents(editor) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
    try {
      document.execCommand("delete", false, null);
    } catch (_) {}
    if ((editor.innerText || "").trim().length > 0) {
      while (editor.firstChild) editor.removeChild(editor.firstChild);
    }
  }

  async function writePromptWithOptionalMount(editor, promptText, mountEnabledTools = true) {
    runtime.isProgrammaticEdit = true;
    try {
      editor.focus();
      clearEditorContents(editor);

      if (mountEnabledTools) {
        const activeTools = getActiveMountToolNames().filter(
          (t) => !String(promptText || "").toLowerCase().includes(`@${t.toLowerCase()}`)
        );
        if (activeTools.length) {
          await mountToolsAtStartOfEditor(editor, activeTools);
        }
      }

      moveCaretToEnd(editor);
      let inserted = false;
      try {
        inserted = document.execCommand("insertText", false, promptText);
      } catch (_) {
        inserted = false;
      }

      if (!inserted || !(editor.innerText || "").trim()) {
        const lines = String(promptText).split("\n");
        for (const line of lines) {
          const p = document.createElement("p");
          p.textContent = line || " ";
          editor.appendChild(p);
        }
        editor.classList.remove("ql-blank");
        editor.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            cancelable: true,
            inputType: "insertText",
            data: promptText
          })
        );
      }
    } finally {
      runtime.isProgrammaticEdit = false;
    }
  }

  async function waitForSendButtonReady(timeoutMs = 1500, relaxedForBg = false) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const btn = findSendButton(relaxedForBg);
      if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
        return btn;
      }
      await new Promise((r) => setTimeout(r, 110));
    }
    return findSendButton(relaxedForBg);
  }

  async function dispatchInternalSend(editor, relaxedForBg = false) {
    const beforeUsers = queryUserElements().length;
    runtime.isInternalSendDispatch = true;
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const sendBtn = await waitForSendButtonReady(
          attempt === 1 ? 1500 : 800,
          relaxedForBg
        );
        if (sendBtn) {
          triggerRobustButtonClick(sendBtn);
        } else {
          editor.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true
            })
          );
        }

        const verifyDeadline = Date.now() + 750;
        while (Date.now() < verifyDeadline) {
          await new Promise((r) => setTimeout(r, 110));
          const curDraft = (editor.innerText || "").trim();
          const curUsers = queryUserElements().length;
          if (
            curDraft.length === 0 ||
            curUsers > beforeUsers ||
            isStopButtonVisible(relaxedForBg) ||
            runtime.upstreamState === "STREAMING"
          ) {
            return true;
          }
        }
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return false;
    } finally {
      setTimeout(() => {
        runtime.isInternalSendDispatch = false;
      }, 200);
    }
  }

  function markPromptDispatched(promptText) {
    const clean = String(promptText || "").trim();
    if (clean) runtime.lastSentPrompt = clean.slice(0, 2000);
    runtime.awaitingReplyForTurn = true;
    runtime.lastProgressAt = Date.now();
    runtime.lastActivityAt = Date.now();
    runtime.lastThoughtsLength = 0;
    runtime.lastStableReplySig = "";
    runtime.lastStableReplySince = 0;
    runtime.turnRecoveryAttemptedKey = "";
    runtime.lastHandledErrorSig = "";
    runtime.dotsWaitingSec = 0;
    runtime.rescueBannerDismissed = false;
  }

  async function injectAndSendPrompt(promptText, statusPrefix = "") {
    if (runtime.isSendingLock) return false;
    runtime.isSendingLock = true;
    try {
      if (activeStreamIds.size > 0 || isStopButtonVisible()) {
        addLog("warn", "当前会话流仍在运行中，禁止插队或重复发送");
        return false;
      }
      const editor = findEditor();
      if (!editor) {
        addLog("error", "未找到 Gemini 输入框");
        return false;
      }

      setPhase("SENDING", statusPrefix || "正在发送...");
      await writePromptWithOptionalMount(editor, promptText, true);
      const delivered = await dispatchInternalSend(editor, false);
      if (delivered) {
        markPromptDispatched(promptText);
        runtime.lastUserEditAt = 0;
        setPhase("STREAMING", `${statusPrefix ? statusPrefix + " · " : ""}已发送，等待回复...`);
        addLog("ok", `${statusPrefix ? `[${statusPrefix}] ` : ""}已发送: ${promptText.slice(0, 40)}`);
      } else {
        setPhase("IDLE", "发送未确认，请检查输入框");
      }
      return delivered;
    } finally {
      setTimeout(() => {
        runtime.isSendingLock = false;
      }, 600);
    }
  }

  /**
   * 拦截用户手动发送（Enter 或 点击发送按钮）：
   * 若悬浮条中有开启的 @工具，且输入框最前方尚未挂载，则自动前置挂载 @工具 后再发送！
   */
  async function interceptManualSendAndPrependTools(editor) {
    if (runtime.isSendingLock || runtime.isInternalSendDispatch) return;
    const activeTools = getActiveMountToolNames();
    if (!activeTools.length) return;

    const rawDraft = (editor.innerText || "").trim();
    if (!rawDraft) return;

    const lowerDraft = rawDraft.toLowerCase();
    const missingTools = activeTools.filter(
      (t) => !lowerDraft.includes(`@${t.toLowerCase()}`)
    );
    if (!missingTools.length) return;

    runtime.isSendingLock = true;
    try {
      updateMountBarStatus(`🔗 正在前置挂载 ${missingTools.map((t) => "@" + t).join(" ")}...`);
      await writePromptWithOptionalMount(editor, rawDraft, true);
      const sent = await dispatchInternalSend(editor, false);
      if (sent) {
        resetStallTrackingState(true);
        markPromptDispatched(rawDraft);
        addLog("ok", `发送时已自动前置挂载: ${missingTools.map((t) => "@" + t).join(" ")}`);
        updateMountBarStatus(`✓ 已挂载 ${missingTools.length} 个 @工具并发送`);
      } else {
        updateMountBarStatus("挂载完成，请再按一次发送");
      }
    } finally {
      setTimeout(() => {
        runtime.isSendingLock = false;
      }, 500);
    }
  }

  function installManualSendInterceptors() {
    const isInsideEditor = (target) =>
      Boolean(
        target &&
          target.closest &&
          target.closest(
            'rich-textarea, div.ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"]'
          )
      );

    document.addEventListener(
      "compositionstart",
      (e) => {
        if (isInsideEditor(e.target)) runtime.userComposing = true;
      },
      true
    );
    document.addEventListener(
      "compositionend",
      (e) => {
        if (isInsideEditor(e.target)) {
          runtime.userComposing = false;
          runtime.lastUserEditAt = Date.now();
        }
      },
      true
    );

    // 捕获阶段拦截 Enter 发送
    document.addEventListener(
      "keydown",
      (e) => {
        if (runtime.isAnalyzerTab || runtime.isInternalSendDispatch || runtime.isProgrammaticEdit) {
          return;
        }
        if (!isInsideEditor(e.target)) return;

        if (
          e.key === "Enter" &&
          !e.shiftKey &&
          !e.ctrlKey &&
          !e.altKey &&
          !e.metaKey &&
          !e.isComposing &&
          e.keyCode !== 229 &&
          !runtime.userComposing
        ) {
          const editor = findEditor();
          const draft = editor ? (editor.innerText || "").trim() : "";
          const activeTools = getActiveMountToolNames();
          if (!activeTools.length) {
            runtime.lastUserEditAt = 0;
            if (draft) {
              resetStallTrackingState(true);
              markPromptDispatched(draft);
            }
            return;
          }
          if (!editor || !draft) return;
          const missing = activeTools.filter(
            (t) => !draft.toLowerCase().includes(`@${t.toLowerCase()}`)
          );
          if (!missing.length) {
            runtime.lastUserEditAt = 0;
            resetStallTrackingState(true);
            markPromptDispatched(draft);
            return;
          }
          e.preventDefault();
          e.stopImmediatePropagation();
          interceptManualSendAndPrependTools(editor);
          return;
        }

        runtime.lastUserEditAt = Date.now();
      },
      true
    );

    // 捕获阶段拦截点击发送按钮
    document.addEventListener(
      "click",
      (e) => {
        if (runtime.isAnalyzerTab || runtime.isInternalSendDispatch || runtime.isProgrammaticEdit) {
          return;
        }
        const sendBtn = findSendButton(false);
        if (!sendBtn || !e.target) return;
        if (e.target !== sendBtn && !sendBtn.contains(e.target)) return;

        const editor = findEditor();
        const draft = editor ? (editor.innerText || "").trim() : "";
        const activeTools = getActiveMountToolNames();
        if (!activeTools.length) {
          if (draft) {
            resetStallTrackingState(true);
            markPromptDispatched(draft);
          }
          return;
        }
        if (!editor || !draft) return;
        const missing = activeTools.filter(
          (t) => !draft.toLowerCase().includes(`@${t.toLowerCase()}`)
        );
        if (!missing.length) {
          resetStallTrackingState(true);
          markPromptDispatched(draft);
          return;
        }

        e.preventDefault();
        e.stopImmediatePropagation();
        interceptManualSendAndPrependTools(editor);
      },
      true
    );
  }

  // ==================== 3. 输入框上方悬浮 @挂载开关条 ====================
  let mountBarRefs = null;
  let mountBarAdding = false;
  let composerResizeObserver = null;
  let observedAnchorEl = null;
  let optionsTrayDismissed = false;

  async function fillOptionIntoChatBox(replyText, label = "") {
    const editor = findEditor();
    if (!editor) {
      updateMountBarStatus("未找到下方聊天输入框", "#f87171");
      return false;
    }
    await writePromptWithOptionalMount(editor, String(replyText || ""), false);
    runtime.lastUserEditAt = Date.now();
    editor.focus();
    moveCaretToEnd(editor);
    const activeCount = getActiveMountToolNames().length;
    updateMountBarStatus(
      activeCount > 0
        ? `✓ 已填入「${(label || "选项").slice(0, 14)}」，回车发送时自动挂载 ${activeCount} 个@`
        : `✓ 已填入「${(label || "选项").slice(0, 14)}」，可直接修改或回车发送`,
      "#4ade80"
    );
    return true;
  }

  function updateMountBarStatus(msg, color = "#93c5fd") {
    if (!mountBarRefs || !mountBarRefs.statusText) return;
    mountBarRefs.statusText.textContent = msg || "";
    mountBarRefs.statusText.style.color = color;
  }

  function hasVisibleInlineOptions() {
    return Boolean(
      !optionsTrayDismissed &&
        runtime.lastAnalyzedResult &&
        Array.isArray(runtime.lastAnalyzedResult.options) &&
        runtime.lastAnalyzedResult.options.length > 0
    );
  }

  function hasVisibleRescueBanner() {
    return Boolean(runtime.phase === "DEADLOCKED" && !runtime.rescueBannerDismissed);
  }

  function positionMountBar() {
    if (!mountBarRefs || !mountBarRefs.host) return;
    const shouldShow =
      !runtime.isAnalyzerTab &&
      (config.autoMountToolsEnabled ||
        hasVisibleInlineOptions() ||
        hasVisibleRescueBanner() ||
        runtime.dotsWaitingSec >= 12);
    if (!shouldShow) {
      mountBarRefs.host.style.display = "none";
      return;
    }
    const anchor = findComposerAnchor();
    if (!anchor) {
      mountBarRefs.host.style.display = "none";
      return;
    }

    if (anchor !== observedAnchorEl) {
      if (composerResizeObserver) composerResizeObserver.disconnect();
      observedAnchorEl = anchor;
      if (typeof ResizeObserver === "function") {
        composerResizeObserver = new ResizeObserver(() => positionMountBar());
        composerResizeObserver.observe(anchor);
      }
    }

    const rect = anchor.getBoundingClientRect();
    if (!rect || rect.width < 120 || rect.top < 40 || rect.top > window.innerHeight + 20) {
      mountBarRefs.host.style.display = "none";
      return;
    }

    mountBarRefs.host.style.display = "block";
    mountBarRefs.host.style.left = `${Math.max(12, Math.round(rect.left))}px`;
    mountBarRefs.host.style.bottom = `${Math.max(
      12,
      Math.round(window.innerHeight - rect.top + 8)
    )}px`;
    mountBarRefs.host.style.width = `${Math.min(
      window.innerWidth - 24,
      Math.round(rect.width)
    )}px`;
  }

  async function saveMountToolsList(nextTools) {
    await saveCurrentSessionPatch({ mountTools: nextTools }, nextTools);
  }

  function renderRescueBanner() {
    if (!mountBarRefs || !mountBarRefs.rescueBanner) return;
    if (!hasVisibleRescueBanner()) {
      mountBarRefs.rescueBanner.style.display = "none";
      return;
    }
    mountBarRefs.rescueBanner.style.display = "flex";
    mountBarRefs.rescueDetail.textContent =
      runtime.deadlockReason ||
      "检测到会话持续停留在加载点点点 (...) 且刷新仍无法推进，建议一键换新会话自动续接上下文。";
  }

  function renderInlineOptionsTray() {
    if (!mountBarRefs || !mountBarRefs.optionsTray) return;
    const tray = mountBarRefs.optionsTray;
    const listWrap = mountBarRefs.optionsList;
    const summaryEl = mountBarRefs.optionsSummary;

    if (!hasVisibleInlineOptions()) {
      tray.style.display = "none";
      return;
    }

    const res = runtime.lastAnalyzedResult;
    tray.style.display = "flex";
    const modelTag = (config.analyzerModelName || "Hydrogen").trim();
    summaryEl.textContent = res.summary
      ? `💡 ${modelTag} 建议：${res.summary}`
      : `💡 ${modelTag} 提炼了 ${res.options.length} 个可选回答（点击填入下方聊天框）`;

    while (listWrap.firstChild) listWrap.removeChild(listWrap.firstChild);

    res.options.forEach((opt, idx) => {
      const btn = h(
        "div",
        {
          className: opt.recommended ? "opt-pill rec" : "opt-pill",
          title: `点击填入下方聊天框：\n${opt.reply}`,
          onClick: () => {
            fillOptionIntoChatBox(opt.reply, opt.label);
          }
        },
        h("span", { className: "opt-idx" }, String(idx + 1)),
        h(
          "div",
          { className: "opt-texts" },
          h(
            "div",
            { className: "opt-lbl" },
            opt.label,
            opt.recommended ? h("span", { className: "opt-rec" }, "推荐") : null
          ),
          h("div", { className: "opt-sub" }, opt.reply)
        ),
        h(
          "button",
          {
            type: "button",
            className: "opt-send-btn",
            title: "直接发送此回答（含本会话开启的@挂载）",
            onClick: (e) => {
              e.stopPropagation();
              optionsTrayDismissed = true;
              renderMountBar();
              injectAndSendPrompt(opt.reply, `选答: ${opt.label}`);
            }
          },
          "↗"
        )
      );
      listWrap.appendChild(btn);
    });
  }

  function renderMountBar() {
    if (!mountBarRefs) return;
    positionMountBar();
    renderRescueBanner();
    renderInlineOptionsTray();

    const showBarRow =
      config.autoMountToolsEnabled ||
      runtime.dotsWaitingSec >= 12 ||
      runtime.phase === "STUCK_DOTS" ||
      runtime.phase === "RECOVERING";
    mountBarRefs.barRow.style.display = showBarRow ? "flex" : "none";

    if (mountBarRefs.barLabel) {
      const shortId = runtime.convId ? runtime.convId.slice(0, 6) : "草稿";
      mountBarRefs.barLabel.textContent = `🔒本会话@`;
      mountBarRefs.barLabel.title = runtime.convId
        ? `仅绑定当前会话 ID (${runtime.convId})，绝不污染其他会话`
        : "仅绑定当前新会话草稿，发送首条消息后自动绑定会话 ID";
      mountBarRefs.barLabel.dataset.sid = shortId;
    }

    const tools = normalizeMountTools(config.mountTools, config.autoMountToolsList);
    const chipsWrap = mountBarRefs.chipsWrap;
    while (chipsWrap.firstChild) chipsWrap.removeChild(chipsWrap.firstChild);

    if (!tools.length) {
      chipsWrap.appendChild(
        h("span", { className: "empty-tip" }, "本会话未挂载@（点 + 独立添加）")
      );
    } else {
      tools.forEach((tool, idx) => {
        const chip = h(
          "button",
          {
            type: "button",
            className: tool.enabled ? "chip on" : "chip off",
            title: tool.enabled
              ? `仅本会话开启：发送时自动前置挂载 @${tool.name}（点击关闭）`
              : `已关闭：本会话发送时不挂载 @${tool.name}（点击开启）`,
            onClick: async (e) => {
              e.stopPropagation();
              const next = tools.map((t, i) =>
                i === idx ? { ...t, enabled: !t.enabled } : { ...t }
              );
              await saveMountToolsList(next);
            }
          },
          h("span", { className: "chip-dot" }, tool.enabled ? "✓" : "○"),
          h("span", {}, `@${tool.name}`),
          h(
            "span",
            {
              className: "chip-del",
              title: "从本会话移除此 @工具",
              onClick: async (e) => {
                e.stopPropagation();
                const next = tools.filter((_, i) => i !== idx);
                await saveMountToolsList(next);
              }
            },
            "×"
          )
        );
        chipsWrap.appendChild(chip);
      });
    }

    // 渲染历史常用 @工具一键添加到本会话的快捷建议（仅在点击「+ 添加@」时显示，不污染其他会话）
    if (mountBarRefs.quickSuggestWrap) {
      const wrap = mountBarRefs.quickSuggestWrap;
      while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
      const curSet = new Set(tools.map((t) => t.name.toLowerCase()));
      const suggestions = (knownMountToolNames || []).filter(
        (n) => n && !curSet.has(n.toLowerCase())
      );
      if (mountBarAdding && suggestions.length > 0) {
        wrap.style.display = "inline-flex";
        suggestions.slice(0, 5).forEach((name) => {
          wrap.appendChild(
            h(
              "button",
              {
                type: "button",
                className: "suggest-chip",
                title: `将 @${name} 添加并开启到当前会话（不影响其他会话）`,
                onClick: async (e) => {
                  e.stopPropagation();
                  const cur = normalizeMountTools(config.mountTools, "");
                  if (!cur.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
                    cur.push({ name, enabled: true });
                    await saveMountToolsList(cur);
                    updateMountBarStatus(`✓ 已为本会话开启 @${name}`, "#4ade80");
                  }
                  mountBarAdding = false;
                  renderMountBar();
                }
              },
              `+${name}`
            )
          );
        });
      } else {
        wrap.style.display = "none";
      }
    }

    mountBarRefs.addInputWrap.style.display = mountBarAdding ? "inline-flex" : "none";
    mountBarRefs.addTriggerBtn.style.display = mountBarAdding ? "none" : "inline-flex";

    mountBarRefs.autoContBtn.className = config.autoContinueEnabled
      ? "ctrl-pill on"
      : "ctrl-pill";
    mountBarRefs.autoContBtn.textContent = config.autoContinueEnabled
      ? "⏩自动继续:开"
      : "⏩自动继续:关";

    mountBarRefs.optModeBtn.className = config.optionAnalyzerEnabled
      ? "ctrl-pill on-blue"
      : "ctrl-pill";
    mountBarRefs.optModeBtn.textContent = config.optionAnalyzerEnabled
      ? "🧠Hydrogen分析:开"
      : "🧠Hydrogen分析:关";

    if (runtime.isAnalyzingOptions) {
      mountBarRefs.analyzeNowBtn.textContent = "🧠 Hydrogen分析中...";
      mountBarRefs.analyzeNowBtn.disabled = true;
    } else if (
      optionsTrayDismissed &&
      runtime.lastAnalyzedResult &&
      runtime.lastAnalyzedResult.options &&
      runtime.lastAnalyzedResult.options.length > 0
    ) {
      mountBarRefs.analyzeNowBtn.textContent = `💡 展开选项(${runtime.lastAnalyzedResult.options.length})`;
      mountBarRefs.analyzeNowBtn.disabled = false;
    } else {
      mountBarRefs.analyzeNowBtn.textContent = "🔍 分析选项";
      mountBarRefs.analyzeNowBtn.disabled = false;
    }

    const showQuickUnstick =
      runtime.dotsWaitingSec >= 12 ||
      runtime.phase === "STUCK_DOTS" ||
      runtime.phase === "RECOVERING";
    mountBarRefs.quickUnstickBtn.style.display = showQuickUnstick
      ? "inline-flex"
      : "none";
    mountBarRefs.quickUnstickBtn.disabled = runtime.isHandlingStallLock;
  }

  function mountFloatingAtBar() {
    if (mountBarRefs || runtime.isAnalyzerTab) return;

    const host = document.createElement("div");
    host.id = "gw-mount-bar-host";
    host.style.cssText =
      "position:fixed;z-index:2147483644;display:none;pointer-events:auto;";

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; font-family: system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif; }
      .stack { display: flex; flex-direction: column; gap: 6px; width: 100%; }

      /* 死锁救援横幅：刷新仍卡在点点点时一键无损换新会话续接 */
      .rescue-banner {
        display: none;
        flex-direction: column;
        gap: 7px;
        padding: 9px 11px;
        background: rgba(69, 10, 10, 0.95);
        backdrop-filter: blur(14px);
        border: 1px solid rgba(248, 113, 113, 0.72);
        border-radius: 13px;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.5);
        color: #fee2e2;
      }
      .rescue-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .rescue-title { font-size: 12px; font-weight: 800; color: #fecaca; }
      .rescue-detail { font-size: 11px; color: #fca5a5; line-height: 1.4; }
      .rescue-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
      .rescue-btn {
        padding: 4px 10px;
        border-radius: 8px;
        border: 1px solid rgba(252, 165, 165, 0.45);
        background: rgba(127, 29, 29, 0.7);
        color: #fee2e2;
        font-size: 11.5px;
        font-weight: 700;
        cursor: pointer;
      }
      .rescue-btn:hover { background: rgba(153, 27, 27, 0.95); color: #fff; }
      .rescue-btn.primary {
        background: #dc2626;
        border-color: #f87171;
        color: #fff;
      }
      .rescue-btn.primary:hover { background: #b91c1c; }

      /* 内联可选回答托盘（自动填充在对话框上方，点击填入下方聊天框） */
      .options-tray {
        display: none;
        flex-direction: column;
        gap: 6px;
        padding: 8px 10px;
        background: rgba(15, 23, 42, 0.94);
        backdrop-filter: blur(14px);
        border: 1px solid rgba(96, 165, 250, 0.45);
        border-radius: 13px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
        color: #e2e8f0;
      }
      .tray-hdr {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .tray-summary {
        font-size: 11.5px;
        font-weight: 700;
        color: #bae6fd;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        flex: 1;
      }
      .tray-actions { display: flex; gap: 4px; flex: 0 0 auto; }
      .tray-btn {
        padding: 2px 7px;
        border-radius: 6px;
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(30, 41, 59, 0.8);
        color: #cbd5e1;
        font-size: 10.5px;
        font-weight: 600;
        cursor: pointer;
      }
      .tray-btn:hover { background: #334155; color: #fff; }
      .opt-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
        gap: 6px;
        max-height: 158px;
        overflow-y: auto;
      }
      .opt-pill {
        display: flex;
        align-items: flex-start;
        gap: 7px;
        padding: 7px 9px;
        border-radius: 10px;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(30, 41, 59, 0.72);
        cursor: pointer;
        transition: all 0.14s ease;
        min-width: 0;
      }
      .opt-pill:hover {
        border-color: #60a5fa;
        background: rgba(37, 99, 235, 0.24);
        transform: translateY(-1px);
      }
      .opt-pill.rec {
        border-color: rgba(34, 197, 94, 0.52);
        background: rgba(20, 83, 45, 0.24);
      }
      .opt-pill.rec:hover {
        border-color: #4ade80;
        background: rgba(21, 128, 61, 0.34);
      }
      .opt-idx {
        width: 18px;
        height: 18px;
        border-radius: 5px;
        background: rgba(15, 23, 42, 0.9);
        color: #93c5fd;
        font-size: 10.5px;
        font-weight: 800;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        margin-top: 1px;
      }
      .opt-texts { flex: 1; min-width: 0; }
      .opt-lbl {
        font-size: 12px;
        font-weight: 700;
        color: #f8fafc;
        display: flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .opt-rec {
        font-size: 9.5px;
        padding: 0 5px;
        border-radius: 999px;
        background: rgba(21, 128, 61, 0.45);
        border: 1px solid #22c55e;
        color: #86efac;
        flex: 0 0 auto;
      }
      .opt-sub {
        font-size: 10.5px;
        color: #94a3b8;
        margin-top: 2px;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        line-height: 1.35;
      }
      .opt-send-btn {
        flex: 0 0 auto;
        width: 22px;
        height: 22px;
        border-radius: 6px;
        border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(15, 23, 42, 0.78);
        color: #93c5fd;
        font-size: 11px;
        font-weight: 700;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .opt-send-btn:hover { background: #2563eb; border-color: #3b82f6; color: #fff; }

      .bar {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 5px 9px;
        background: rgba(15, 23, 42, 0.9);
        backdrop-filter: blur(12px);
        border: 1px solid rgba(148, 163, 184, 0.25);
        border-radius: 12px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
        color: #e2e8f0;
        font-size: 11.5px;
      }
      .bar-label { font-size: 11px; font-weight: 700; color: #93c5fd; white-space: nowrap; padding-right: 2px; cursor: help; }
      .chips { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; }
      .empty-tip { font-size: 11px; color: #64748b; }
      .chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 3px 8px;
        border-radius: 999px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(30, 41, 59, 0.72);
        color: #94a3b8;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.14s ease;
      }
      .chip:hover { border-color: rgba(148, 163, 184, 0.55); color: #e2e8f0; }
      .chip.on {
        background: rgba(21, 128, 61, 0.32);
        border-color: rgba(34, 197, 94, 0.72);
        color: #dcfce7;
        box-shadow: 0 0 0 1px rgba(34, 197, 94, 0.16);
      }
      .chip-dot { font-size: 10px; font-weight: 800; }
      .chip-del { margin-left: 2px; opacity: 0.45; font-size: 12px; line-height: 1; padding: 0 2px; border-radius: 50%; }
      .chip-del:hover { opacity: 1; color: #fca5a5; background: rgba(239, 68, 68, 0.2); }
      .add-btn {
        display: inline-flex;
        align-items: center;
        padding: 3px 8px;
        border-radius: 999px;
        border: 1px dashed rgba(96, 165, 250, 0.55);
        background: transparent;
        color: #93c5fd;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .add-btn:hover { background: rgba(59, 130, 246, 0.18); color: #fff; }
      .add-wrap { display: none; align-items: center; gap: 4px; }
      .add-input {
        width: 132px;
        padding: 3px 7px;
        border-radius: 7px;
        border: 1px solid #38bdf8;
        background: #020617;
        color: #f8fafc;
        font-size: 11.5px;
        outline: none;
      }
      .suggest-wrap { display: none; align-items: center; flex-wrap: wrap; gap: 4px; }
      .suggest-chip {
        padding: 2px 7px;
        border-radius: 999px;
        border: 1px dashed rgba(56, 189, 248, 0.48);
        background: rgba(14, 165, 233, 0.12);
        color: #7dd3fc;
        font-size: 10.5px;
        font-weight: 600;
        cursor: pointer;
      }
      .suggest-chip:hover { background: rgba(14, 165, 233, 0.28); color: #fff; }
      .sep { width: 1px; height: 14px; background: rgba(148, 163, 184, 0.22); margin: 0 2px; }
      .ctrl-pill {
        padding: 3px 8px;
        border-radius: 999px;
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(30, 41, 59, 0.65);
        color: #94a3b8;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .ctrl-pill:hover { color: #f8fafc; background: rgba(51, 65, 85, 0.85); }
      .ctrl-pill.on { background: rgba(15, 118, 110, 0.35); border-color: #14b8a6; color: #ccfbf1; }
      .ctrl-pill.on-blue { background: rgba(37, 99, 235, 0.32); border-color: #60a5fa; color: #dbeafe; }
      .ctrl-pill.warn { background: rgba(234, 88, 12, 0.34); border-color: #fb923c; color: #ffedd5; display: none; align-items: center; }
      .ctrl-pill.warn:hover { background: rgba(234, 88, 12, 0.58); color: #fff; }
      .ctrl-pill:disabled { opacity: 0.6; cursor: wait; }
      .status-txt { font-size: 11px; color: #93c5fd; margin-left: auto; white-space: nowrap; }
    `;

    // 最上层：死锁自愈救援横幅
    const rescueDetail = h("div", { className: "rescue-detail" }, "");
    const rescueBanner = h(
      "div",
      { className: "rescue-banner" },
      h(
        "div",
        { className: "rescue-top" },
        h("div", { className: "rescue-title" }, "🚑 检测到 Gemini 会话后端卡死（刷新仍停留在点点点）"),
        h(
          "button",
          {
            type: "button",
            className: "tray-btn",
            title: "收起提示并解除死锁标记",
            onClick: () => {
              runtime.rescueBannerDismissed = true;
              resetStallTrackingState(true);
              setPhase("IDLE", "守护就绪");
              renderMountBar();
            }
          },
          "× 解除"
        )
      ),
      rescueDetail,
      h(
        "div",
        { className: "rescue-actions" },
        h(
          "button",
          {
            type: "button",
            className: "rescue-btn primary",
            title: "自动提取最近有效上下文与最后一条提问，打开干净新会话并自动发送续接",
            onClick: () => rescueToFreshNewSession(true)
          },
          "🚑 一键新会话自动续接"
        ),
        h(
          "button",
          {
            type: "button",
            className: "rescue-btn",
            title: "尝试点击停止并在当前会话重新发送最后一条请求",
            onClick: () =>
              handleStuckOrError("用户手动触发停止重试", {
                manualForce: true,
                forceStage1: true
              })
          },
          "🛑 停止并重发"
        ),
        h(
          "button",
          {
            type: "button",
            className: "rescue-btn",
            title: "仅复制续接上下文到剪贴板，方便手动粘贴",
            onClick: async () => {
              const prompt = buildCurrentRescuePrompt();
              try {
                await navigator.clipboard.writeText(prompt);
                updateMountBarStatus("✓ 续接上下文已复制到剪贴板", "#4ade80");
              } catch (_) {
                updateMountBarStatus("复制失败，请直接点一键新会话续接", "#fbbf24");
              }
            }
          },
          "📋 复制续接内容"
        )
      )
    );

    // 中层：Hydrogen 可选回答内联托盘
    const optionsSummary = h("div", { className: "tray-summary" }, "");
    const optionsList = h("div", { className: "opt-grid" });
    const optionsTray = h(
      "div",
      { className: "options-tray" },
      h(
        "div",
        { className: "tray-hdr" },
        optionsSummary,
        h(
          "div",
          { className: "tray-actions" },
          h(
            "button",
            {
              type: "button",
              className: "tray-btn",
              title: "放大查看完整选项文本",
              onClick: () => {
                if (runtime.lastAnalyzedResult) openOptionModal(runtime.lastAnalyzedResult);
              }
            },
            "🪟 放大"
          ),
          h(
            "button",
            {
              type: "button",
              className: "tray-btn",
              title: "重新用 Hydrogen 分析当前回复",
              onClick: () => triggerOptionAnalysisForLatestReply(true)
            },
            "🔄"
          ),
          h(
            "button",
            {
              type: "button",
              className: "tray-btn",
              title: "收起选项栏",
              onClick: () => {
                optionsTrayDismissed = true;
                renderMountBar();
              }
            },
            "×"
          )
        )
      ),
      optionsList
    );

    // 下层：本会话独立 @挂载开关条
    const barLabel = h("span", { className: "bar-label" }, "🔒本会话@");
    const chipsWrap = h("div", { className: "chips" });
    const quickSuggestWrap = h("span", { className: "suggest-wrap" });
    const addInput = h("input", {
      type: "text",
      className: "add-input",
      placeholder: "输入工具名回车添加..."
    });
    const commitNewTool = async () => {
      const clean = addInput.value.replace(/^[@＠]+/, "").trim();
      addInput.value = "";
      mountBarAdding = false;
      if (clean) {
        const cur = normalizeMountTools(config.mountTools, config.autoMountToolsList);
        if (!cur.some((t) => t.name.toLowerCase() === clean.toLowerCase())) {
          cur.push({ name: clean, enabled: true });
          await saveMountToolsList(cur);
          updateMountBarStatus(`✓ 已为本会话开启 @${clean}`, "#4ade80");
        }
      }
      renderMountBar();
    };
    ["keydown", "keyup", "keypress"].forEach((evt) => {
      addInput.addEventListener(evt, (e) => {
        if (evt === "keydown" && e.key === "Enter") {
          e.preventDefault();
          commitNewTool();
        } else if (evt === "keydown" && e.key === "Escape") {
          mountBarAdding = false;
          addInput.value = "";
          renderMountBar();
        }
        e.stopPropagation();
      });
    });

    const addInputWrap = h(
      "span",
      { className: "add-wrap" },
      addInput,
      h("button", { type: "button", className: "ctrl-pill on", onClick: commitNewTool }, "确定"),
      h(
        "button",
        {
          type: "button",
          className: "ctrl-pill",
          onClick: () => {
            mountBarAdding = false;
            addInput.value = "";
            renderMountBar();
          }
        },
        "取消"
      )
    );

    const addTriggerBtn = h(
      "button",
      {
        type: "button",
        className: "add-btn",
        title: "仅向当前会话新增一个 @工具 开关",
        onClick: () => {
          mountBarAdding = true;
          renderMountBar();
          setTimeout(() => addInput.focus(), 20);
        }
      },
      "+ 添加@"
    );

    const autoContBtn = h(
      "button",
      {
        type: "button",
        className: "ctrl-pill",
        title: "仅对当前会话生效：回复要求输入「继续」时自动发送「继续」",
        onClick: async () => {
          const next = !config.autoContinueEnabled;
          await saveCurrentSessionPatch({ autoContinueEnabled: next });
          updateMountBarStatus(
            next ? "本会话已开启：识别继续时自动发送" : "本会话已关闭自动继续",
            next ? "#4ade80" : "#94a3b8"
          );
        }
      },
      "⏩自动继续:关"
    );

    const optModeBtn = h(
      "button",
      {
        type: "button",
        className: "ctrl-pill",
        title: "仅对当前会话生效：回复完成时自动用 Hydrogen 分析可选回答并填充到上方 UI",
        onClick: async () => {
          const next = !config.optionAnalyzerEnabled;
          await saveCurrentSessionPatch({ optionAnalyzerEnabled: next });
          updateMountBarStatus(
            next ? "本会话已开启：Hydrogen 自动分析选项" : "本会话已关闭自动选项分析",
            next ? "#60a5fa" : "#94a3b8"
          );
        }
      },
      "🧠Hydrogen分析:关"
    );

    const analyzeNowBtn = h(
      "button",
      {
        type: "button",
        className: "ctrl-pill",
        title: "使用 Hydrogen 独立后台会话分析当前最新回复的可选回答",
        onClick: () => {
          if (
            optionsTrayDismissed &&
            runtime.lastAnalyzedResult &&
            runtime.lastAnalyzedResult.options &&
            runtime.lastAnalyzedResult.options.length > 0
          ) {
            optionsTrayDismissed = false;
            renderMountBar();
            return;
          }
          triggerOptionAnalysisForLatestReply(true);
        }
      },
      "🔍 分析选项"
    );

    const quickUnstickBtn = h(
      "button",
      {
        type: "button",
        className: "ctrl-pill warn",
        title: "立即停止卡顿生成并重试/解卡",
        onClick: () =>
          handleStuckOrError("用户点击立即解卡", {
            manualForce: true,
            forceStage1: true
          })
      },
      "🛠️ 立即解卡"
    );

    const statusText = h("span", { className: "status-txt" }, "");

    const barRow = h(
      "div",
      { className: "bar" },
      barLabel,
      chipsWrap,
      addTriggerBtn,
      addInputWrap,
      quickSuggestWrap,
      h("span", { className: "sep" }),
      autoContBtn,
      optModeBtn,
      analyzeNowBtn,
      quickUnstickBtn,
      statusText
    );

    const stack = h("div", { className: "stack" }, rescueBanner, optionsTray, barRow);

    shadow.appendChild(style);
    shadow.appendChild(stack);
    document.documentElement.appendChild(host);

    mountBarRefs = {
      host,
      rescueBanner,
      rescueDetail,
      optionsTray,
      optionsSummary,
      optionsList,
      barRow,
      barLabel,
      chipsWrap,
      quickSuggestWrap,
      addTriggerBtn,
      addInputWrap,
      addInput,
      autoContBtn,
      optModeBtn,
      analyzeNowBtn,
      quickUnstickBtn,
      statusText
    };

    window.addEventListener("resize", positionMountBar, { passive: true });
    renderMountBar();
  }

  // ==================== 4. 独立会话选项分析 & 弹窗选择器 ====================
  let optionModalRefs = null;
  let optionModalVisible = false;

  function playGentleChime() {
    if (config.soundAlertEnabled === false) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      [523.25, 659.25].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + idx * 0.11);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.11);
        gain.gain.exponentialRampToValueAtTime(0.04, now + idx * 0.11 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.11);
        osc.stop(now + idx * 0.11 + 0.2);
      });
      setTimeout(() => ctx.close().catch(() => {}), 550);
    } catch (_) {}
  }

  function ensureOptionModalMounted() {
    if (optionModalRefs) return optionModalRefs;

    const host = document.createElement("div");
    host.id = "gw-option-modal-host";
    host.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;display:none;pointer-events:auto;";

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; font-family: system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif; }
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(2, 6, 23, 0.62);
        backdrop-filter: blur(4px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        box-sizing: border-box;
      }
      .modal {
        width: min(560px, 94vw);
        max-height: 86vh;
        display: flex;
        flex-direction: column;
        background: #0f172a;
        color: #f8fafc;
        border: 1px solid rgba(96, 165, 250, 0.55);
        border-radius: 16px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.72);
        overflow: hidden;
      }
      .hdr {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 13px 16px;
        background: linear-gradient(90deg, rgba(30, 58, 138, 0.65), rgba(15, 23, 42, 0.95));
        border-bottom: 1px solid rgba(148, 163, 184, 0.2);
      }
      .title { font-size: 14px; font-weight: 800; color: #dbeafe; }
      .close-btn {
        background: rgba(15, 23, 42, 0.7);
        border: 1px solid rgba(148, 163, 184, 0.3);
        color: #cbd5e1;
        border-radius: 8px;
        padding: 4px 10px;
        font-size: 11.5px;
        cursor: pointer;
      }
      .close-btn:hover { background: #1e293b; color: #fff; }
      .body {
        padding: 14px 16px;
        display: flex;
        flex-direction: column;
        gap: 10px;
        overflow-y: auto;
      }
      .summary {
        padding: 9px 11px;
        border-radius: 10px;
        background: rgba(30, 41, 59, 0.72);
        border-left: 3px solid #38bdf8;
        font-size: 12.5px;
        color: #e2e8f0;
        line-height: 1.5;
      }
      .opt-list { display: flex; flex-direction: column; gap: 8px; }
      .opt-card {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 12px;
        border-radius: 11px;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(15, 23, 42, 0.92);
        cursor: pointer;
        transition: all 0.14s ease;
        text-align: left;
      }
      .opt-card:hover {
        border-color: #60a5fa;
        background: rgba(30, 58, 138, 0.28);
        transform: translateY(-1px);
      }
      .opt-card.rec {
        border-color: rgba(34, 197, 94, 0.55);
        background: rgba(20, 83, 45, 0.18);
      }
      .opt-main { flex: 1; min-width: 0; }
      .opt-top { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
      .opt-num {
        width: 19px;
        height: 19px;
        border-radius: 6px;
        background: #1e293b;
        color: #93c5fd;
        font-size: 11px;
        font-weight: 800;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
      }
      .opt-label { font-size: 13px; font-weight: 700; color: #f8fafc; }
      .rec-badge {
        font-size: 10px;
        font-weight: 700;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(21, 128, 61, 0.4);
        border: 1px solid #22c55e;
        color: #86efac;
      }
      .opt-reply {
        font-size: 11.5px;
        color: #94a3b8;
        line-height: 1.42;
        word-break: break-word;
      }
      .fill-btn {
        flex: 0 0 auto;
        padding: 4px 8px;
        border-radius: 7px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background: #1e293b;
        color: #cbd5e1;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .fill-btn:hover { background: #334155; color: #fff; }
      .ftr {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 12px 16px;
        background: rgba(2, 6, 23, 0.65);
        border-top: 1px solid rgba(148, 163, 184, 0.16);
      }
      .custom-row { display: flex; gap: 6px; }
      .custom-input {
        flex: 1;
        background: #0f172a;
        border: 1px solid #334155;
        border-radius: 8px;
        padding: 7px 10px;
        color: #f8fafc;
        font-size: 12px;
        outline: none;
      }
      .custom-input:focus { border-color: #38bdf8; }
      .mbtn {
        padding: 7px 12px;
        border-radius: 8px;
        border: 1px solid #334155;
        background: #1e293b;
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
      }
      .mbtn:hover { background: #334155; }
      .mbtn.primary { background: #2563eb; border-color: #3b82f6; color: #fff; }
      .mbtn.primary:hover { background: #1d4ed8; }
      .mbtn.cont { background: #0f766e; border-color: #14b8a6; color: #fff; }
      .tip-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 11px;
        color: #64748b;
      }
    `;

    const summaryEl = h("div", { className: "summary" }, "");
    const optListEl = h("div", { className: "opt-list" });
    const customInput = h("input", {
      type: "text",
      className: "custom-input",
      placeholder: "或者输入自定义回复直接发送..."
    });

    const sendCustom = () => {
      const txt = customInput.value.trim();
      if (!txt) return;
      customInput.value = "";
      closeOptionModal();
      injectAndSendPrompt(txt, "自定义回复");
    };

    ["keydown", "keyup", "keypress"].forEach((evt) => {
      customInput.addEventListener(evt, (e) => {
        if (evt === "keydown" && e.key === "Enter") {
          e.preventDefault();
          sendCustom();
        } else if (evt === "keydown" && e.key === "Escape") {
          closeOptionModal();
        }
        e.stopPropagation();
      });
    });

    const modal = h(
      "div",
      { className: "modal" },
      h(
        "div",
        { className: "hdr" },
        h("div", { className: "title" }, "💡 独立会话已提炼可选回答 · 点击直接发送"),
        h(
          "button",
          { type: "button", className: "close-btn", onClick: () => closeOptionModal() },
          "暂隐看页面 (Esc)"
        )
      ),
      h("div", { className: "body" }, summaryEl, optListEl),
      h(
        "div",
        { className: "ftr" },
        h(
          "div",
          { className: "custom-row" },
          customInput,
          h("button", { type: "button", className: "mbtn primary", onClick: sendCustom }, "发送"),
          h(
            "button",
            {
              type: "button",
              className: "mbtn cont",
              onClick: () => {
                closeOptionModal();
                injectAndSendPrompt(config.continueText || "继续", "手动继续");
              }
            },
            `⏩ ${config.continueText || "继续"}`
          )
        ),
        h(
          "div",
          { className: "tip-row" },
          h("span", {}, "提示：点击任意选项将直接填入下方聊天框，按数字键 1~5 快速填入"),
          h("span", {}, "点右侧 ↗ 可直接发送")
        )
      )
    );

    const backdrop = h("div", { className: "backdrop" }, modal);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeOptionModal();
    });

    shadow.appendChild(style);
    shadow.appendChild(backdrop);
    document.documentElement.appendChild(host);

    document.addEventListener("keydown", (e) => {
      if (!optionModalVisible) return;
      if (e.key === "Escape") {
        closeOptionModal();
        return;
      }
      if (/^[1-5]$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const active = shadow.activeElement;
        if (active === customInput) return;
        const idx = Number(e.key) - 1;
        const opts =
          (runtime.lastAnalyzedResult && runtime.lastAnalyzedResult.options) || [];
        if (opts[idx]) {
          e.preventDefault();
          closeOptionModal();
          fillOptionIntoChatBox(opts[idx].reply, opts[idx].label);
        }
      }
    });

    optionModalRefs = { host, summaryEl, optListEl, customInput };
    return optionModalRefs;
  }

  function openOptionModal(analysisResult) {
    if (!analysisResult || !Array.isArray(analysisResult.options) || !analysisResult.options.length) {
      return;
    }
    const refs = ensureOptionModalMounted();
    refs.summaryEl.textContent =
      analysisResult.summary || "独立 Hydrogen 会话分析出以下可选回答，点击填入下方聊天框：";

    while (refs.optListEl.firstChild) refs.optListEl.removeChild(refs.optListEl.firstChild);

    analysisResult.options.forEach((opt, idx) => {
      const card = h(
        "div",
        {
          className: opt.recommended ? "opt-card rec" : "opt-card",
          onClick: () => {
            closeOptionModal();
            fillOptionIntoChatBox(opt.reply, opt.label);
          }
        },
        h(
          "div",
          { className: "opt-main" },
          h(
            "div",
            { className: "opt-top" },
            h("span", { className: "opt-num" }, String(idx + 1)),
            h("span", { className: "opt-label" }, opt.label),
            opt.recommended ? h("span", { className: "rec-badge" }, "推荐") : null
          ),
          h("div", { className: "opt-reply" }, opt.reply)
        ),
        h(
          "button",
          {
            type: "button",
            className: "fill-btn",
            title: "不经修改直接发送（自动前置挂载已开启的@工具）",
            onClick: (e) => {
              e.stopPropagation();
              closeOptionModal();
              optionsTrayDismissed = true;
              renderMountBar();
              injectAndSendPrompt(opt.reply, `选答: ${opt.label}`);
            }
          },
          "发送 ↗"
        )
      );
      refs.optListEl.appendChild(card);
    });

    optionModalVisible = true;
    refs.host.style.display = "block";
    setPhase("OPT_PICK", `已提炼 ${analysisResult.options.length} 个可选回答`);
  }

  function closeOptionModal() {
    optionModalVisible = false;
    if (optionModalRefs) optionModalRefs.host.style.display = "none";
    if (runtime.phase === "OPT_PICK") {
      setPhase("IDLE", "守护就绪");
    }
    renderMountBar();
  }

  async function triggerOptionAnalysisForLatestReply(manualTrigger = false) {
    if (runtime.isAnalyzerTab || runtime.isAnalyzingOptions) return;
    const scoped = scanConversationContext(true);
    const replyText = (scoped.strip_code || scoped.full || "").trim();
    if (replyText.length < 15) {
      if (manualTrigger) updateMountBarStatus("当前还没有可分析的回复内容", "#fbbf24");
      return;
    }

    const startUserTurns = runtime.userTurns;
    const startModelTurns = runtime.modelTurns;
    const targetSig = hashSignature(runtime.modelTurns, scoped.full);
    const modelName = (config.analyzerModelName || "Hydrogen").trim() || "Hydrogen";

    runtime.isAnalyzingOptions = true;
    setPhase("ANALYZING", `${modelName} 独立会话正在分析可选回答...`);
    updateMountBarStatus(`🧠 ${modelName} 独立会话分析选项中...`, "#60a5fa");
    renderMountBar();

    try {
      const res = await chrome.runtime.sendMessage({
        type: "ANALYZE_REPLY_OPTIONS",
        replyText: replyText.slice(-3000),
        modelName
      });

      // 仅在分析期间实际发生了新提问或新回复时才丢弃旧结果，避免 DOM 轻微变动误丢结果
      scanConversationContext(false);
      if (
        runtime.userTurns > startUserTurns ||
        runtime.modelTurns > startModelTurns
      ) {
        updateMountBarStatus("");
        return;
      }

      let result = res && res.ok && res.result ? res.result : null;
      if (!result) {
        result = extractLocalFallbackOptions(scoped);
        if (!result) {
          const errHint = (res && res.error) || "未返回有效 JSON 选项";
          addLog("warn", `选项分析未提取到有效 JSON: ${errHint}`);
          updateMountBarStatus(`分析未提取到选项: ${errHint.slice(0, 32)}`, "#fbbf24");
          setPhase("IDLE", "守护就绪");
          return;
        }
      }

      runtime.lastAnalyzedSig = targetSig;
      runtime.lastAnalyzedResult = result;

      if (
        !manualTrigger &&
        result.needsContinueOnly &&
        config.autoContinueEnabled &&
        !isUserTypingDraft() &&
        activeStreamIds.size === 0 &&
        !isStopButtonVisible() &&
        targetSig !== runtime.lastAutoContinuedSig &&
        Date.now() - runtime.lastAutoContinueAt >= 10000
      ) {
        const contText = (config.continueText || "继续").trim() || "继续";
        runtime.lastAutoContinuedSig = targetSig;
        runtime.lastAutoContinueAt = Date.now();
        updateMountBarStatus(`⏩ ${modelName} 判定等待继续，自动发送「${contText}」`, "#4ade80");
        const sent = await injectAndSendPrompt(contText, "自动继续");
        if (sent) runtime.autoContinueCount += 1;
        return;
      }

      if (Array.isArray(result.options) && result.options.length > 0) {
        optionsTrayDismissed = false;
        updateMountBarStatus(
          `💡 ${modelName} 已填充 ${result.options.length} 个选项（点击填入聊天框）`,
          "#4ade80"
        );
        setPhase("OPT_PICK", `已填充 ${result.options.length} 个可选回答`);
        renderMountBar();
        playGentleChime();

        if (config.optionAnalyzerAutoPopup === true) {
          openOptionModal(result);
        }
        chrome.runtime.sendMessage({
          type: "NOTIFY_EVENT",
          priority: 1,
          title: `${modelName} 已提炼 ${result.options.length} 个可选回答`,
          message: result.summary || "已自动填充到输入框上方，点击即可填入聊天框。"
        });
      } else {
        updateMountBarStatus(
          manualTrigger ? `${modelName} 判定当前无需额外选项` : "✓ 本轮已完结",
          "#94a3b8"
        );
        setPhase("IDLE", "守护就绪");
      }
    } catch (err) {
      updateMountBarStatus("分析异常: " + String(err.message || err), "#f87171");
      setPhase("IDLE", "守护就绪");
    } finally {
      runtime.isAnalyzingOptions = false;
      renderMountBar();
    }
  }

  // ==================== 5. 回合完成评估（极简：要求继续 -> 发继续；否则 -> 独立会话分析选项） ====================
  function isUserTypingDraft() {
    if (config.userTypingGuardEnabled === false) return false;
    const editor = findEditor();
    if (!editor) return false;
    const draft = (editor.innerText || "").trim();
    if (!draft) return false;
    return runtime.userComposing || Date.now() - runtime.lastUserEditAt < 10000;
  }

  function clearSilenceTimer() {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  }

  function scheduleTurnEvaluation(customDelayMs) {
    if (runtime.isAnalyzerTab) return;
    if (!config.autoContinueEnabled && !config.optionAnalyzerEnabled) return;
    // 只要当前会话流还开着或停止按钮可见，绝不排程推进判断
    if (activeStreamIds.size > 0 || isStopButtonVisible()) {
      clearSilenceTimer();
      return;
    }
    const delay = Math.max(1600, Number(customDelayMs || config.silenceMs) || 2800);
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(evaluateCompletedReply, delay);
  }

  async function evaluateCompletedReply() {
    if (runtime.isAnalyzerTab || runtime.isSendingLock || runtime.isHandlingStallLock) {
      return;
    }
    if (tryPerformFastAutoApproval()) return;

    const scoped = scanConversationContext(true);
    const health = computeCurrentStreamHealth(scoped);
    runtime.streamStatus = health.status;

    // 铁律：必须流已彻底关闭、停止按钮消失、无加载动画、无压缩且存在真实有效正文才允许推进！
    if (!health.allowAutoContinue) {
      return;
    }

    if (!scoped.full || runtime.modelTurns === 0 || runtime.userTurns > runtime.modelTurns) {
      return;
    }

    const sig = hashSignature(runtime.modelTurns, scoped.full);
    if (!sig || sig === runtime.lastProcessedModelSig) return;

    // 1.5s 正文稳定二次确认：防止多步工具调用或分段渲染间隙误判回复已完成
    const now = Date.now();
    if (runtime.lastStableReplySig !== sig) {
      runtime.lastStableReplySig = sig;
      runtime.lastStableReplySince = now;
      scheduleTurnEvaluation(1800);
      return;
    }
    if (now - runtime.lastStableReplySince < 1400) {
      scheduleTurnEvaluation(1600);
      return;
    }

    // 防误把报错提示当普通回复
    const hasRetry = Boolean(queryFirstByList(selList("retryButton")));
    if (isModelReplySystemError(scoped.full, hasRetry)) {
      return;
    }

    runtime.lastProcessedModelSig = sig;
    setPhase("IDLE", "回复完成");

    // 1. 优先识别：是否明确要求用户输入「继续」
    const extraCont = (activeRemoteRules.extraContinueKeywords || []).join(", ");
    const mergedKw = [
      config.continueTriggerKeywords || DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
      extraCont
    ]
      .filter(Boolean)
      .join(", ");

    const contCheck = detectContinuePrompt(scoped, mergedKw);
    if (contCheck.matched && config.autoContinueEnabled) {
      if (isUserTypingDraft()) {
        setPhase("USER_TYPING", "你在输入中，已跳过自动发「继续」");
        return;
      }
      // 防重复发送硬锁：同一回复签名绝不发第二次，且两次自动继续至少间隔 10s
      if (
        sig === runtime.lastAutoContinuedSig ||
        Date.now() - runtime.lastAutoContinueAt < 10000
      ) {
        return;
      }
      if (activeStreamIds.size > 0 || isStopButtonVisible()) {
        return;
      }
      const contText = (config.continueText || "继续").trim() || "继续";
      runtime.lastAutoContinuedSig = sig;
      runtime.lastAutoContinueAt = Date.now();
      addLog("ok", `流已完结且检测到要求继续 ("${contCheck.reason}") -> 自动发送「${contText}」`);
      updateMountBarStatus(`⏩ 检测到「${contCheck.reason}」，自动发送「${contText}」`, "#4ade80");
      const sent = await injectAndSendPrompt(contText, "自动继续");
      if (sent) runtime.autoContinueCount += 1;
      return;
    }

    // 2. 非单纯“继续” -> 若开启独立会话选项分析，交由后台独立 Hydrogen 会话提炼选项
    if (config.optionAnalyzerEnabled && health.allowOptionAnalyze) {
      await triggerOptionAnalysisForLatestReply(false);
    }
  }

  // ==================== 6. 独立后台分析会话模式执行器 (Analyzer Tab Role) ====================
  function mountAnalyzerBanner() {
    if (document.getElementById("gw-analyzer-banner")) return;
    const banner = document.createElement("div");
    banner.id = "gw-analyzer-banner";
    banner.style.cssText =
      "position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(15,23,42,0.92);color:#93c5fd;border:1px solid rgba(56,189,248,0.55);border-radius:999px;padding:5px 14px;font-size:12px;font-weight:700;font-family:system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,0.45);pointer-events:none;";
    banner.textContent = "🧠 GeminiWatcher 独立选项分析会话（后台专用，正在待命）";
    document.documentElement.appendChild(banner);
  }

  function setAnalyzerBannerText(txt) {
    const el = document.getElementById("gw-analyzer-banner");
    if (el) el.textContent = txt;
  }

  async function setEditorTextBackgroundSafe(editor, text) {
    runtime.isProgrammaticEdit = true;
    try {
      while (editor.firstChild) editor.removeChild(editor.firstChild);
      const lines = String(text).split("\n");
      for (const line of lines) {
        const p = document.createElement("p");
        p.textContent = line || " ";
        editor.appendChild(p);
      }
      editor.classList.remove("ql-blank");
      editor.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text
        })
      );
      editor.dispatchEvent(new Event("change", { bubbles: true }));
    } finally {
      runtime.isProgrammaticEdit = false;
    }
  }

  function findModelSwitcherButton() {
    for (const sel of selList("modelSwitcherButton")) {
      try {
        const nodes = document.querySelectorAll(sel);
        for (const el of nodes) {
          if (el && isButtonActuallyVisible(el, true)) return el;
        }
      } catch (_) {}
    }

    // 启发式回退：查找带下拉菜单且文本含模型名的按钮（适配 Gemini 界面改版）
    const modelNameRx =
      /(hydrogen|neon|carbon|argon|flash|pro|ultra|auto|thinking|fast|gemini\s*\d|自动|快速|思考|深度)/i;
    const btns = document.querySelectorAll(
      'button[aria-haspopup="menu"], button[aria-haspopup="listbox"], button.mat-mdc-menu-trigger, bard-mode-switcher button, header button'
    );
    for (const btn of btns) {
      if (!isButtonActuallyVisible(btn, true)) continue;
      const txt = (btn.textContent || "").replace(/\s+/g, " ").trim();
      if (txt.length >= 2 && txt.length <= 42 && modelNameRx.test(txt)) {
        return btn;
      }
    }
    return null;
  }

  async function ensureAnalyzerModelSelected(targetModel = "Hydrogen") {
    const wanted = String(targetModel || "Hydrogen").trim();
    if (!wanted) return { ok: false, modelUsed: "" };
    const wantedLower = wanted.toLowerCase();

    const trigger = findModelSwitcherButton();
    if (!trigger) {
      return { ok: false, modelUsed: "" };
    }

    const currentLabel = (trigger.textContent || "").replace(/\s+/g, " ").trim();
    if (currentLabel.toLowerCase().includes(wantedLower)) {
      return { ok: true, alreadySelected: true, modelUsed: currentLabel };
    }

    setAnalyzerBannerText(`🧠 正在切换独立分析会话模型至 ${wanted}...`);
    triggerRobustButtonClick(trigger);

    const menuDeadline = Date.now() + 2000;
    let chosenOption = null;
    while (Date.now() < menuDeadline && !chosenOption) {
      await new Promise((r) => setTimeout(r, 120));
      for (const sel of selList("modelMenuOption")) {
        let items;
        try {
          items = document.querySelectorAll(sel);
        } catch (_) {
          continue;
        }
        for (const item of items) {
          if (!isButtonActuallyVisible(item, true)) continue;
          const txt = (item.textContent || "").replace(/\s+/g, " ").trim();
          if (!txt || txt.length > 160) continue;
          if (txt.toLowerCase().includes(wantedLower)) {
            chosenOption = item;
            break;
          }
        }
        if (chosenOption) break;
      }
    }

    if (chosenOption) {
      triggerRobustButtonClick(chosenOption);
      await new Promise((r) => setTimeout(r, 450));
      const updatedLabel = (trigger.textContent || "").replace(/\s+/g, " ").trim();
      return { ok: true, modelUsed: updatedLabel || wanted };
    }

    // 未找到目标项时按 Esc 收起菜单避免遮挡发送
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })
    );
    await new Promise((r) => setTimeout(r, 150));
    return { ok: false, modelUsed: currentLabel };
  }

  /**
   * 精确从 Gemini 模型回复节点提取分析 JSON：
   * 1. 优先直接读取代码块 (<pre><code> / <pre> / <code>)，彻底绕开 "JSON Copy code" 顶栏和思考块干扰
   * 2. 回退读取剥离思考块后的完整正文与原始 textContent
   */
  function extractJsonFromModelElement(modelEl) {
    if (!modelEl) return { parsed: null, rawText: "" };
    const clone = modelEl.cloneNode(true);
    const thoughtSel = selList("thoughts").join(", ");
    if (thoughtSel) {
      clone.querySelectorAll(thoughtSel).forEach((n) => n.remove());
    }

    // 1. 优先检查所有代码块（倒序，优先最新完整代码块）
    const codeNodes = Array.from(clone.querySelectorAll("pre code, pre, code"));
    for (let i = codeNodes.length - 1; i >= 0; i--) {
      const codeTxt = (codeNodes[i].textContent || "").trim();
      if (codeTxt.length < 10) continue;
      const parsed = parseOptionAnalysisResponse(codeTxt);
      if (parsed) return { parsed, rawText: codeTxt };
    }

    // 2. 检查剥离思考块后的 textContent 与 innerText
    const cleanText = (clone.textContent || "").trim();
    const parsedFromClean = parseOptionAnalysisResponse(cleanText);
    if (parsedFromClean) return { parsed: parsedFromClean, rawText: cleanText };

    const liveText = (modelEl.innerText || "").trim();
    const parsedFromLive = parseOptionAnalysisResponse(liveText);
    if (parsedFromLive) return { parsed: parsedFromLive, rawText: liveText };

    return { parsed: null, rawText: cleanText || liveText };
  }

  async function executeOptionAnalysisInAnalyzerTab(replyText, modelName = "Hydrogen") {
    const wantedModel = String(modelName || "Hydrogen").trim() || "Hydrogen";
    const editor = findEditor();
    if (!editor) {
      return { ok: false, error: "分析会话输入框未就绪" };
    }

    // 1. 优先切换到 Hydrogen 模型再发起分析会话
    const modelRes = await ensureAnalyzerModelSelected(wantedModel);
    const activeModelTag = modelRes.modelUsed || wantedModel;
    setAnalyzerBannerText(`🧠 ${activeModelTag} 独立分析会话：正在分析主对话选项...`);

    const beforeModels = queryModelElements().length;
    const prompt = buildOptionAnalysisPrompt(replyText);

    await setEditorTextBackgroundSafe(editor, prompt);
    const sent = await dispatchInternalSend(editor, true);
    if (!sent) {
      setAnalyzerBannerText(`🧠 ${activeModelTag} 独立分析会话：发送失败`);
      return { ok: false, error: "分析会话未能触发发送" };
    }

    // 2. 等待新回复输出有效 JSON 并稳定（最长 60 秒；绝不在思考阶段过早失败退出）
    const startAt = Date.now();
    const deadline = startAt + 60000;
    let lastRaw = "";
    let rawStableSince = 0;
    let lastParsedJsonStr = "";
    let parsedStableSince = 0;
    let lastBestParsed = null;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 450));
      const models = queryModelElements();
      if (models.length <= beforeModels) continue;

      const lastModel = models[models.length - 1];
      const { parsed, rawText } = extractJsonFromModelElement(lastModel);
      const generating = isStopButtonVisible(true);
      const now = Date.now();

      if (rawText === lastRaw) {
        if (!rawStableSince) rawStableSince = now;
      } else {
        lastRaw = rawText;
        rawStableSince = 0;
      }

      if (parsed) {
        lastBestParsed = parsed;
        const pStr = JSON.stringify(parsed);
        if (pStr === lastParsedJsonStr) {
          if (!parsedStableSince) parsedStableSince = now;
        } else {
          lastParsedJsonStr = pStr;
          parsedStableSince = now;
        }

        // 成功条件：JSON 已解析且（生成结束并稳定 0.9s，或含选项并连续 2.4s 不再变化）
        if (
          (!generating && now - parsedStableSince >= 900) ||
          (parsed.options.length > 0 && now - parsedStableSince >= 2400)
        ) {
          setAnalyzerBannerText(
            `🧠 ${activeModelTag} 独立分析会话（已完成，提炼 ${parsed.options.length} 个选项）`
          );
          return { ok: true, result: parsed, modelUsed: activeModelTag };
        }
      } else if (
        !generating &&
        rawText.length > 20 &&
        now - startAt >= 4500 &&
        rawStableSince &&
        now - rawStableSince >= 6000
      ) {
        // 已经彻底停止生成 6 秒以上且仍然不是合法 JSON
        setAnalyzerBannerText(`🧠 ${activeModelTag} 独立分析会话（未识别出有效 JSON）`);
        return {
          ok: false,
          error: "未能从分析回复中解析出 JSON",
          raw: rawText.slice(0, 320),
          modelUsed: activeModelTag
        };
      }
    }

    if (lastBestParsed) {
      setAnalyzerBannerText(`🧠 ${activeModelTag} 独立分析会话（已完成）`);
      return { ok: true, result: lastBestParsed, modelUsed: activeModelTag };
    }

    setAnalyzerBannerText(`🧠 ${activeModelTag} 独立分析会话（分析超时，已待命）`);
    return {
      ok: false,
      error: "独立分析会话响应超时 (60s)",
      raw: lastRaw.slice(0, 260),
      modelUsed: activeModelTag
    };
  }

  function enterAnalyzerMode() {
    if (runtime.isAnalyzerTab) return;
    runtime.isAnalyzerTab = true;
    if (mountBarRefs && mountBarRefs.host) mountBarRefs.host.style.display = "none";
    if (hudRefs && hudRefs.host) hudRefs.host.style.display = "none";
    closeOptionModal();
    mountAnalyzerBanner();
  }

  // ==================== 7. 保活、防“点点点”卡死自愈引擎、上下文压缩检测与精简状态胶囊 HUD ====================
  function detectCompactionState() {
    const extraKw = activeRemoteRules.extraCompactionKeywords || [];
    for (const sel of selList("compaction")) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch (_) {
        continue;
      }
      for (const node of nodes) {
        if (!node || node.offsetParent === null) continue;
        if (node.closest && node.closest("#gemini-watcher-hud-host, #gw-mount-bar-host, #gw-option-modal-host, user-query, pre, code")) {
          continue;
        }
        const hit = detectCompactionText((node.textContent || "").trim(), extraKw);
        if (hit) return { active: true, label: hit };
      }
    }
    return { active: false, label: "" };
  }

  function hasVisibleSpinnerInLastModel() {
    const models = queryModelElements();
    const roots = models.length ? [models[models.length - 1]] : [document];
    const spinnerSels = selList("spinners");
    for (const root of roots) {
      for (const sel of spinnerSels) {
        let nodes;
        try {
          nodes = root.querySelectorAll(sel);
        } catch (_) {
          continue;
        }
        for (const el of nodes) {
          if (!el || (el.closest && el.closest("#gemini-watcher-hud-host, #gw-mount-bar-host, #gw-option-modal-host"))) {
            continue;
          }
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
            continue;
          }
          const rect = el.getBoundingClientRect();
          if (rect && rect.width >= 4 && rect.height >= 4) return true;
        }
      }
    }
    return false;
  }

  function findRetryButton() {
    const models = queryModelElements();
    const roots = models.length ? [models[models.length - 1], document] : [document];
    for (const root of roots) {
      for (const sel of selList("retryButton")) {
        let nodes;
        try {
          nodes = root.querySelectorAll(sel);
        } catch (_) {
          continue;
        }
        for (const btn of nodes) {
          if (btn.closest && btn.closest("#gemini-watcher-hud-host, #gw-mount-bar-host, #gw-option-modal-host")) {
            continue;
          }
          if (isButtonActuallyVisible(btn, false)) return btn;
        }
      }
    }
    const labelRx = /^(?:重试|重試|重新生成|retry|try\s+again|regenerate)$/i;
    for (const root of roots) {
      const btns = root.querySelectorAll("button, [role='button']");
      for (const btn of btns) {
        if (btn.closest && btn.closest("#gemini-watcher-hud-host, #gw-mount-bar-host, #gw-option-modal-host")) {
          continue;
        }
        if (!isButtonActuallyVisible(btn, false)) continue;
        const lbl = extractCleanButtonLabel(btn);
        if (lbl && labelRx.test(lbl)) return btn;
      }
    }
    return null;
  }

  async function tryClickStopButton() {
    const stopBtn = findStopButton(false);
    if (!stopBtn) return false;
    triggerRobustButtonClick(stopBtn);
    const deadline = Date.now() + 2400;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 180));
      if (!isStopButtonVisible(false)) return true;
    }
    return true;
  }

  function getLastUserPromptText() {
    const users = queryUserElements();
    if (users.length) {
      const lastEl = users[users.length - 1];
      const txt = (lastEl.innerText || lastEl.textContent || "").trim();
      if (txt) return txt.slice(0, 2000);
    }
    return String(runtime.lastSentPrompt || "").trim().slice(0, 2000);
  }

  function extractRecentValidTurnsForRescue(maxTurns = 4) {
    const users = queryUserElements();
    const models = queryModelElements();
    const turns = [];
    const maxPairs = Math.max(users.length, models.length);

    for (let i = 0; i < maxPairs; i++) {
      if (users[i]) {
        const uTxt = (users[i].innerText || users[i].textContent || "").trim();
        // 跳过最后一条待续接的用户提问，避免与 stuckUserPrompt 重复
        if (uTxt && i < users.length - 1) {
          turns.push({ role: "user", text: uTxt });
        }
      }
      if (models[i]) {
        const clone = models[i].cloneNode(true);
        const thoughtSel = selList("thoughts").join(", ");
        if (thoughtSel) {
          clone.querySelectorAll(thoughtSel).forEach((n) => n.remove());
        }
        const mTxt = (clone.innerText || clone.textContent || "").trim();
        if (
          mTxt &&
          !isEmptyOrDotsOnlyText(mTxt) &&
          !isModelReplySystemError(mTxt, false)
        ) {
          turns.push({ role: "model", text: mTxt });
        }
      }
    }
    return turns.slice(-maxTurns);
  }

  function buildCurrentRescuePrompt() {
    return buildDeadlockRescuePrompt({
      convUrl: location.href,
      recentTurns: extractRecentValidTurnsForRescue(4),
      stuckUserPrompt: getLastUserPromptText(),
      reason: runtime.deadlockReason || "原会话持续卡在加载点点点且刷新无法推进"
    });
  }

  function computeProgressFingerprint(scoped) {
    const full = String((scoped && scoped.full) || "");
    const hasReal = Boolean(full && !isEmptyOrDotsOnlyText(full));
    return `${runtime.modelTurns}:${hasReal ? full.length : 0}:${
      hasReal ? full.slice(-32) : "DOTS"
    }`;
  }

  function detectPageErrorBanner(scoped) {
    if (runtime.phase === "COMPACTING" || Date.now() < runtime.compactionGraceUntil) {
      return "";
    }
    const extraKw = activeRemoteRules.extraErrorBannerKeywords || [];
    for (const sel of selList("errorBanner")) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch (_) {
        continue;
      }
      for (const node of nodes) {
        if (!node || node.offsetParent === null) continue;
        if (node.closest && node.closest("#gemini-watcher-hud-host, #gw-mount-bar-host, #gw-option-modal-host")) {
          continue;
        }
        const txt = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
        if (isErrorBannerText(txt, extraKw)) return txt.slice(0, 120);
      }
    }
    if (scoped && scoped.full) {
      const hasRetry = Boolean(findRetryButton());
      if (isModelReplySystemError(scoped.full, hasRetry, extraKw)) {
        return scoped.full.replace(/\s+/g, " ").trim().slice(0, 120);
      }
    }
    return "";
  }

  function computeCurrentStreamHealth(scoped) {
    const now = Date.now();
    const full = String((scoped && scoped.full) || "");
    const hasRealModelText = Boolean(
      runtime.modelTurns > 0 && full && !isEmptyOrDotsOnlyText(full)
    );
    const stopButtonVisible = isStopButtonVisible(false);
    const spinnerVisible = hasVisibleSpinnerInLastModel();
    const isCompacting =
      runtime.phase === "COMPACTING" ||
      now < runtime.compactionGraceUntil ||
      detectCompactionState().active;

    // 仅在流未活跃且停止按钮未显示时才检测页面报错横幅，避免误杀正在思考/流式输出的会话
    const errText =
      activeStreamIds.size === 0 && !stopButtonVisible
        ? detectPageErrorBanner(scoped)
        : "";
    const errSig = errText ? `${runtime.userTurns}:${runtime.modelTurns}:${errText}` : "";
    const hasNewPageError = Boolean(errText && errSig !== runtime.lastHandledErrorSig);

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
      hasPageError: hasNewPageError,
      isCompacting,
      awaitingReplyForTurn: runtime.awaitingReplyForTurn,
      userTurns: runtime.userTurns,
      modelTurns: runtime.modelTurns,
      dotsStalledSec: Number(config.dotsStalledSec) || 75,
      streamFrozenSec: Number(config.stalledSec) || 120,
      toolStalledSec: Number(config.toolStalledSec) || 360
    });

    health.errText = errText;
    health.errSig = errSig;
    return health;
  }

  function detectStuckDotsState(scoped) {
    const health = computeCurrentStreamHealth(scoped);
    return {
      isStuckDots:
        health.status === "STREAM_ZOMBIE" ||
        health.status === "UI_STALLED" ||
        health.status === "DEAD_EMPTY" ||
        health.status === "STREAM_ERROR" ||
        health.status === "WAITING_SETTLE",
      isStreamingFrozen: health.status === "STREAM_ZOMBIE" || health.status === "UI_STALLED",
      isActiveThinkingOrTool:
        health.status === "STREAM_ALIVE" || health.status === "GENERATING",
      reason: health.recoveryReason || ""
    };
  }

  async function rescueToFreshNewSession(autoSend = true) {
    const rescuePrompt = buildCurrentRescuePrompt();
    try {
      await navigator.clipboard.writeText(rescuePrompt);
    } catch (_) {}

    updateMountBarStatus("🚑 正在开启全新干净会话并自动续接上下文...", "#fbbf24");
    addLog("ok", "触发死锁救援：开启全新干净会话续接");

    try {
      const res = await chrome.runtime.sendMessage({
        type: "RESCUE_TO_NEW_SESSION",
        rescuePrompt,
        autoSend: autoSend !== false,
        sourceUrl: location.href,
        sourceSessionConfig: pickSessionFields(config)
      });
      if (res && res.ok) {
        updateMountBarStatus("✓ 已开启新会话并自动带入续接上下文", "#4ade80");
        return { ok: true, tabId: res.tabId };
      }
      updateMountBarStatus(
        "开启新会话失败（续接文本已复制到剪贴板）",
        "#f87171"
      );
      return { ok: false, error: (res && res.error) || "unknown error" };
    } catch (err) {
      updateMountBarStatus(
        "开启新会话异常（续接文本已复制到剪贴板）",
        "#f87171"
      );
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  }

  function enterDeadlockState(reason) {
    runtime.deadlockReason =
      String(reason || "").trim() ||
      "会话持续无正文输出且自动恢复无效，已停止自动重试";
    runtime.rescueBannerDismissed = false;
    runtime.dotsWaitingSec = 0;
    setPhase("DEADLOCKED", runtime.deadlockReason);
    addLog("error", `🛑 触发死锁熔断: ${runtime.deadlockReason}`);
    updateMountBarStatus("🛑 已熔断停刷，请点上方一键新会话续接", "#f87171");
    renderMountBar();

    chrome.runtime.sendMessage({
      type: "NOTIFY_EVENT",
      priority: 2,
      forceNotify: true,
      title: "🚑 Gemini 会话疑似卡死，已停止自动重试",
      message: `${runtime.deadlockReason}\n请点击输入框上方「一键新会话自动续接」或手动重试。`
    });

    if (config.autoMigrateOnDeadlock === true && !runtime.hasAutoMigrated) {
      runtime.hasAutoMigrated = true;
      setTimeout(() => {
        if (runtime.phase === "DEADLOCKED") {
          rescueToFreshNewSession(true);
        }
      }, 1600);
    }
  }

  /**
   * 零重复发送自愈引擎 (v2.5.0 重构)：
   * - 自动模式 (manualForce=false)：
   *   1. 严格锁定每个回合至多自动干预 1 次（turnRecoveryAttemptedKey），彻底杜绝反复重发循环！
   *   2. 绝不自动向聊天框重复插入/发送用户提问！
   *      优先仅点击 Gemini 原生「重试」按钮；若无原生重试按钮且开启自动刷新，执行一次网络探测安全刷新；
   *      若仍无进展或再次卡死，立即熔断进入 DEADLOCKED 弹出救援横幅交由用户一键换新会话续接。
   * - 手动模式 (manualForce=true，用户主动点击「立即解卡 / 停止并重发」)：
   *   停止当前卡顿 -> 优先点击原生重试，若无重试按钮则重发最后一条请求。
   */
  async function handleStuckOrError(reason, opts = {}) {
    if (runtime.isAnalyzerTab) return { ok: false, skipped: "analyzer" };
    if (runtime.isHandlingStallLock || runtime.isSendingLock) {
      return { ok: false, skipped: "locked" };
    }

    const manualForce = Boolean(opts.manualForce);
    if (!manualForce) {
      if (config.autoUnstickEnabled === false) {
        return { ok: false, skipped: "autoUnstick_disabled" };
      }
      if (runtime.phase === "COMPACTING" || Date.now() < runtime.compactionGraceUntil) {
        return { ok: false, skipped: "compacting" };
      }
      if (
        runtime.phase === "WAIT_APPROVAL" ||
        runtime.phase === "OPT_PICK" ||
        runtime.phase === "ANALYZING" ||
        runtime.phase === "DEADLOCKED"
      ) {
        return { ok: false, skipped: `protected_${runtime.phase}` };
      }
      if (Date.now() - runtime.lastStallHandledAt < 12000) {
        return { ok: false, skipped: "debounce" };
      }
    }

    runtime.isHandlingStallLock = true;
    runtime.lastStallHandledAt = Date.now();
    renderMountBar();

    try {
      const scoped = scanConversationContext(true);
      const fp = computeProgressFingerprint(scoped);
      const lastPromptPreview = (getLastUserPromptText() || "").slice(0, 48);
      const turnKey = `${runtime.convId || currentSessionKey}:${runtime.userTurns}:${lastPromptPreview}`;

      if (opts.errSig) {
        runtime.lastHandledErrorSig = opts.errSig;
      }

      // ===== 手动模式：用户明确点击「立即解卡 / 停止并重发」=====
      if (manualForce) {
        setPhase("RECOVERING", "正在按你的指令停止并重试...");
        updateMountBarStatus("🛠️ 正在停止当前生成并触发重试...", "#fb923c");
        addLog("warn", `手动解卡: ${reason}`);

        if (isStopButtonVisible(false)) {
          await tryClickStopButton();
          await new Promise((r) => setTimeout(r, 1500));
        }

        const retryBtn = findRetryButton();
        if (retryBtn) {
          triggerRobustButtonClick(retryBtn);
          runtime.lastProgressAt = Date.now();
          runtime.awaitingReplyForTurn = true;
          runtime.dotsWaitingSec = 0;
          setPhase("STREAMING", "已点击原生重试，等待流响应...");
          updateMountBarStatus("🔄 已触发原生「重试」，等待流响应...", "#fbbf24");
          return { ok: true, stage: 1, method: "manual_retry_button" };
        }

        const lastPrompt = getLastUserPromptText();
        if (lastPrompt) {
          const sent = await injectAndSendPrompt(lastPrompt, "手动重发");
          if (sent) {
            updateMountBarStatus("🔄 已手动重发最后一条请求，等待回复...", "#fbbf24");
            return { ok: true, stage: 1, method: "manual_resend_prompt" };
          }
        }
        enterDeadlockState("手动重试未找到可发送内容，建议直接一键换新会话续接");
        return { ok: true, stage: 3, deadlocked: true };
      }

      // ===== 自动模式：每回合严格至多干预 1 次，绝不重复发送用户消息 =====
      if (runtime.turnRecoveryAttemptedKey === turnKey) {
        enterDeadlockState(`${reason}（本回合已自动尝试恢复一次但仍无进展，已熔断防反复重发）`);
        return { ok: true, stage: 3, deadlocked: true };
      }
      runtime.turnRecoveryAttemptedKey = turnKey;
      runtime.lastStallProgressFp = fp;

      // 优先检查是否有 Gemini 原生「重试」按钮（无重复气泡风险）
      if (activeStreamIds.size === 0 && !isStopButtonVisible(false)) {
        const retryBtn = findRetryButton();
        if (retryBtn) {
          setPhase("RECOVERING", "检测到流中断，正在点击原生「重试」...");
          updateMountBarStatus("🔄 流已中断，已自动点击原生「重试」（仅此 1 次）", "#fbbf24");
          triggerRobustButtonClick(retryBtn);
          runtime.lastProgressAt = Date.now();
          runtime.awaitingReplyForTurn = true;
          runtime.dotsWaitingSec = 0;
          addLog("ok", `自动恢复：已点击原生重试按钮 (${reason})`);
          return { ok: true, stage: 1, method: "auto_retry_button" };
        }
      }

      // 若是僵尸流且允许安全刷新：先停掉卡死流并做 1 次带快照的安全刷新（绝不重复发新消息）
      if (
        config.autoReloadOnStall &&
        runtime.convId &&
        runtime.reloadCount < Number(config.maxReloads || 3)
      ) {
        if (Date.now() - runtime.lastReloadRequestedAt < 20000) {
          return { ok: false, skipped: "reload_recent" };
        }
        if (isStopButtonVisible(false)) {
          await tryClickStopButton();
          await new Promise((r) => setTimeout(r, 800));
        }
        runtime.lastReloadRequestedAt = Date.now();
        runtime.deadlockStrikes += 1;
        setPhase("RECOVERING", "正在执行网络探测与安全刷新...");
        updateMountBarStatus("🔄 上游流长期无响应，正在安全刷新恢复...", "#fb923c");
        addLog("warn", `自动恢复：请求安全刷新 (${reason})`);

        const res = await chrome.runtime.sendMessage({
          type: "REQUEST_SAFE_RELOAD",
          reason,
          snapshot: {
            convId: runtime.convId,
            reloadCount: runtime.reloadCount,
            deadlockStrikes: runtime.deadlockStrikes,
            preReloadProgressFp: fp,
            lastUserPrompt: getLastUserPromptText(),
            preReloadUserCount: runtime.userTurns,
            preReloadModelCount: runtime.modelTurns
          }
        });
        if (res && res.ok) {
          return { ok: true, stage: 2, deferred: Boolean(res.deferredForNetwork) };
        }
      }

      // 未开启自动刷新 / 无 convId / 达到刷新上限 -> 熔断弹出救援横幅，绝不盲目重发
      enterDeadlockState(`${reason}（已停止自动重试，请按需一键换新会话续接）`);
      return { ok: true, stage: 3, deadlocked: true };
    } catch (err) {
      addLog("error", `解卡流程异常: ${String(err && err.message ? err.message : err)}`);
      return { ok: false, error: String(err) };
    } finally {
      runtime.isHandlingStallLock = false;
      renderMountBar();
    }
  }

  async function attemptPostReloadRecovery() {
    if (runtime.isAnalyzerTab) return;
    const keys = [];
    if (runtime.tabId) keys.push(`gw_recovery_tab_${runtime.tabId}`);
    const curConvId = extractConversationId();
    if (curConvId) keys.push(`gw_recovery_conv_${curConvId}`);
    if (!keys.length) return;

    let data = {};
    try {
      data = await chrome.storage.local.get(keys);
    } catch (_) {
      return;
    }

    const record =
      (runtime.tabId && data[`gw_recovery_tab_${runtime.tabId}`]) ||
      (curConvId && data[`gw_recovery_conv_${curConvId}`]) ||
      null;
    if (!record || !record.timestamp || Date.now() - record.timestamp > 180000) {
      return;
    }

    try {
      await chrome.storage.local.remove(keys);
    } catch (_) {}

    runtime.reloadCount = Number(record.reloadCount) || 1;
    runtime.deadlockStrikes = Number(record.deadlockStrikes) || 1;
    runtime.lastStallProgressFp = String(record.preReloadProgressFp || "");
    if (record.lastUserPrompt) runtime.lastSentPrompt = record.lastUserPrompt;

    setPhase("RECOVERING", "页面已刷新，正在等待对话加载并核验...");
    updateMountBarStatus("🔄 刷新完成，正在检查会话是否恢复...", "#fbbf24");

    // 等待 Gemini SPA 水合历史对话（最长 16 秒）
    const hydrateDeadline = Date.now() + 16000;
    while (Date.now() < hydrateDeadline) {
      await new Promise((r) => setTimeout(r, 600));
      if (queryUserElements().length > 0 || queryModelElements().length > 0) {
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 2400));

    const scoped = scanConversationContext(true);
    const stuck = detectStuckDotsState(scoped);
    const hasRealReply = Boolean(
      scoped.full &&
        !isEmptyOrDotsOnlyText(scoped.full) &&
        !isModelReplySystemError(scoped.full, Boolean(findRetryButton()))
    );

    if (
      !stuck.isStuckDots &&
      hasRealReply &&
      runtime.modelTurns >= Math.max(1, Number(record.preReloadUserCount) || 1)
    ) {
      resetStallTrackingState(true);
      setPhase("IDLE", "刷新后已恢复正常输出");
      updateMountBarStatus("✓ 刷新后对话已恢复正常！", "#4ade80");
      addLog("ok", "刷新后核验成功：回复已恢复正常");
      scheduleTurnEvaluation(1800);
      return;
    }

    // 刷新之后仍然卡在点点点 / 无回复 -> 直接触发死锁熔断，避免无限刷新死循环
    addLog("warn", "刷新后会话仍停留在点点点/无输出，判定为后端会话死锁");
    enterDeadlockState("页面安全刷新后依然卡在点点点 (...)，原会话后端疑似死锁，建议一键换新会话自动续接");
  }

  async function consumePendingRescueIfAny() {
    if (runtime.isAnalyzerTab) return false;
    let stored;
    try {
      stored = await chrome.storage.local.get("gw_pending_rescue");
    } catch (_) {
      return false;
    }
    const pending = stored && stored.gw_pending_rescue;
    if (!pending || !pending.rescuePrompt) return false;
    if (Date.now() - (pending.createdAt || 0) > 120000) {
      chrome.storage.local.remove("gw_pending_rescue").catch(() => {});
      return false;
    }
    if (pending.targetTabId && runtime.tabId && pending.targetTabId !== runtime.tabId) {
      return false;
    }

    try {
      await chrome.storage.local.remove("gw_pending_rescue");
    } catch (_) {}

    if (pending.sourceSessionConfig && typeof pending.sourceSessionConfig === "object") {
      await saveCurrentSessionPatch(pending.sourceSessionConfig);
    }

    updateMountBarStatus("🚑 正在全新会话中自动填入并续接原会话上下文...", "#fbbf24");

    const editorDeadline = Date.now() + 20000;
    let editor = findEditor();
    while (!editor && Date.now() < editorDeadline) {
      await new Promise((r) => setTimeout(r, 450));
      editor = findEditor();
    }
    if (!editor) {
      updateMountBarStatus("未检测到新会话输入框（续接文本已在剪贴板）", "#f87171");
      return false;
    }

    await new Promise((r) => setTimeout(r, 600));
    if (pending.autoSend !== false) {
      await injectAndSendPrompt(pending.rescuePrompt, "新会话自动续接");
    } else {
      await writePromptWithOptionalMount(editor, pending.rescuePrompt, false);
      updateMountBarStatus("✓ 已填入续接上下文，请检查后回车发送", "#4ade80");
    }
    return true;
  }

  function acquireWebLock() {
    if (runtime.webLockHeld || !navigator.locks || !navigator.locks.request) return;
    runtime.webLockHeld = true;
    navigator.locks
      .request("gemini_watcher_active_lock", () => new Promise(() => {}))
      .catch(() => {
        runtime.webLockHeld = false;
      });
  }

  async function acquireScreenWakeLock() {
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      runtime.wakeLockHeld = true;
      wakeLockSentinel.addEventListener("release", () => {
        runtime.wakeLockHeld = false;
      });
    } catch (_) {
      runtime.wakeLockHeld = false;
    }
  }

  function ensureSilentAudioKeepAlive() {
    if (!config.audioKeepAlive || runtime.isAnalyzerTab) {
      stopSilentAudioKeepAlive();
      return;
    }
    try {
      if (!audioCtx) {
        const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextCtor) return;
        audioCtx = new AudioContextCtor();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.value = 1;
        gain.gain.value = 0.00001;
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start();
      }
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      runtime.audioLockRunning = audioCtx.state === "running";
    } catch (_) {
      runtime.audioLockRunning = false;
    }
  }

  function stopSilentAudioKeepAlive() {
    if (audioCtx) {
      try {
        audioCtx.close();
      } catch (_) {}
      audioCtx = null;
    }
    runtime.audioLockRunning = false;
  }

  document.addEventListener(
    "click",
    () => {
      if (config.audioKeepAlive && !runtime.isAnalyzerTab) ensureSilentAudioKeepAlive();
    },
    { passive: true }
  );

  function buildTelemetrySummary() {
    return {
      phase: runtime.phase,
      phaseDetail: runtime.phaseDetail,
      execSubstate: runtime.execSubstate,
      isAnalyzerTab: runtime.isAnalyzerTab,
      sessionKey: runtime.sessionKey || currentSessionKey,
      approvalCount: runtime.approvalCount,
      blockedApprovalCount: runtime.blockedApprovalCount,
      blockedApprovalKeyword: runtime.blockedApprovalKeyword,
      autoContinueCount: runtime.autoContinueCount,
      autoContinueEnabled: Boolean(config.autoContinueEnabled),
      optionAnalyzerEnabled: Boolean(config.optionAnalyzerEnabled),
      autoApproveTools: Boolean(config.autoApproveTools),
      activeMountToolsCount: getActiveMountToolNames().length,
      reloadCount: runtime.reloadCount,
      deadlockStrikes: runtime.deadlockStrikes,
      deadlockReason: runtime.deadlockReason,
      dotsWaitingSec: runtime.dotsWaitingSec,
      activeStreams: activeStreamIds.size,
      streamStatus: runtime.streamStatus,
      upstreamBytes: runtime.upstreamBytes,
      convId: runtime.convId,
      userCount: runtime.userTurns,
      modelCount: runtime.modelTurns,
      estTokens: runtime.estTokens,
      upstreamState: runtime.upstreamState,
      latestModelPreview: runtime.latestModelPreview,
      browserOnline: runtime.browserOnline,
      probeOnline: runtime.probeOnline,
      probeRttMs: runtime.probeRttMs
    };
  }

  function connectBackgroundPort() {
    if (!isExtensionContextValid()) {
      handleExtensionContextInvalidated();
      return;
    }
    try {
      port = chrome.runtime.connect({ name: "gemini-watcher-keepalive" });
      runtime.swConnected = true;

      port.onMessage.addListener((msg) => {
        if (msg && msg.type === "HEARTBEAT_ACK") {
          if (msg.tabId && !runtime.tabId) runtime.tabId = msg.tabId;
          if (msg.isAnalyzerTab) enterAnalyzerMode();
        }
      });

      port.onDisconnect.addListener(() => {
        runtime.swConnected = false;
        port = null;
        if (!isExtensionContextValid()) {
          handleExtensionContextInvalidated();
          return;
        }
        setTimeout(connectBackgroundPort, 2000);
      });
    } catch (_) {
      runtime.swConnected = false;
      if (!isExtensionContextValid()) {
        handleExtensionContextInvalidated();
        return;
      }
      setTimeout(connectBackgroundPort, 3000);
    }
  }

  function sendHeartbeat() {
    if (!isExtensionContextValid()) {
      handleExtensionContextInvalidated();
      return;
    }
    if (!port) connectBackgroundPort();
    if (!port) return;
    try {
      port.postMessage({ type: "HEARTBEAT", telemetry: buildTelemetrySummary() });
    } catch (_) {
      runtime.swConnected = false;
      if (!isExtensionContextValid()) handleExtensionContextInvalidated();
    }
  }

  // ==================== 8. 轻量右下角状态胶囊 HUD ====================
  let hudRefs = {};
  let hudHidden = localStorage.getItem("gw_hud_hidden") === "1";

  function setPhase(phase, detail) {
    runtime.phase = phase;
    if (detail) runtime.phaseDetail = detail;
    renderHud();
  }

  function mountHud() {
    if (hudRefs.host || runtime.isAnalyzerTab) return;
    const host = document.createElement("div");
    host.id = "gemini-watcher-hud-host";
    host.style.cssText =
      "position:fixed;right:16px;bottom:14px;z-index:2147483645;font-family:system-ui,-apple-system,sans-serif;";

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      .pill-box {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 10px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.92);
        backdrop-filter: blur(10px);
        border: 1px solid rgba(148, 163, 184, 0.25);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
        color: #e2e8f0;
        font-family: system-ui, -apple-system, 'Segoe UI', 'PingFang SC', sans-serif;
        font-size: 11px;
        user-select: none;
      }
      .dot { width: 7px; height: 7px; border-radius: 50%; background: #22c55e; }
      .badge { padding: 1.5px 6px; border-radius: 999px; font-size: 10px; font-weight: 700; background: #334155; color: #fff; }
      .stat { color: #94a3b8; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10.5px; }
      .btn {
        background: transparent;
        border: 1px solid rgba(148, 163, 184, 0.25);
        color: #cbd5e1;
        border-radius: 6px;
        padding: 2px 6px;
        font-size: 10.5px;
        font-weight: 600;
        cursor: pointer;
      }
      .btn:hover { background: rgba(148, 163, 184, 0.18); color: #fff; }
      .btn.ok { border-color: rgba(34, 197, 94, 0.55); color: #86efac; background: rgba(21, 128, 61, 0.25); }
      .btn.danger { border-color: rgba(239, 68, 68, 0.75); color: #fecaca; background: rgba(153, 27, 27, 0.45); }
      .btn.upd { border-color: #60a5fa; color: #bae6fd; background: rgba(37, 99, 235, 0.35); display: none; }
      .btn.reload { border-color: #38bdf8; color: #fff; background: #2563eb; display: none; }
    `;

    const dot = h("span", { className: "dot" });
    const phaseBadge = h("span", { className: "badge" }, "IDLE");
    const statEl = h("span", { className: "stat" }, "0T");

    const approveBtn = h(
      "button",
      {
        className: "btn ok",
        title: "仅对当前会话生效：一键开关工具弹窗自动审批",
        onClick: async () => {
          await saveCurrentSessionPatch({
            autoApproveTools: !config.autoApproveTools
          });
        }
      },
      "审批×"
    );

    const updBtn = h(
      "button",
      {
        className: "btn upd",
        title: "GitHub 有新版本，点击打开自更新中心",
        onClick: () => chrome.runtime.sendMessage({ type: "OPEN_UPDATER_PAGE" })
      },
      "新版本"
    );

    const reloadBtn = h(
      "button",
      {
        className: "btn reload",
        onClick: () => location.reload()
      },
      "🔄 刷新生效"
    );

    const panelBtn = h(
      "button",
      {
        className: "btn",
        title: "打开侧边栏设置",
        onClick: () => chrome.runtime.sendMessage({ type: "OPEN_SIDEPANEL" })
      },
      "设置"
    );

    const box = h(
      "div",
      { className: "pill-box" },
      dot,
      phaseBadge,
      statEl,
      approveBtn,
      updBtn,
      reloadBtn,
      panelBtn
    );

    shadow.appendChild(style);
    shadow.appendChild(box);
    document.documentElement.appendChild(host);
    host.style.display = hudHidden ? "none" : "block";

    hudRefs = { host, dot, phaseBadge, statEl, approveBtn, updBtn, reloadBtn };
  }

  function renderHud() {
    if (!hudRefs.host || runtime.isAnalyzerTab) return;
    const isBlocked = Boolean(runtime.blockedApprovalKeyword);
    const phase = isBlocked ? "BLOCKED" : runtime.phase;
    const colorMap = {
      BLOCKED: "#dc2626",
      DEADLOCKED: "#dc2626",
      STUCK_DOTS: "#ea580c",
      RECOVERING: "#f97316",
      STREAMING: "#d97706",
      THINKING: "#0891b2",
      COMPACTING: "#7c3aed",
      ANALYZING: "#2563eb",
      OPT_PICK: "#2563eb",
      USER_TYPING: "#0284c7",
      IDLE: "#16a34a"
    };
    const c = colorMap[phase] || "#475569";
    hudRefs.dot.style.background = c;
    hudRefs.phaseBadge.textContent = phase;
    hudRefs.phaseBadge.style.background = c;

    const kTok =
      runtime.estTokens >= 1000
        ? `${(runtime.estTokens / 1000).toFixed(1)}kT`
        : `${runtime.estTokens}T`;
    hudRefs.statEl.textContent = kTok;

    if (isBlocked) {
      hudRefs.approveBtn.className = "btn danger";
      hudRefs.approveBtn.textContent = `🛑拦:${runtime.blockedApprovalKeyword.slice(0, 8)}`;
    } else if (config.autoApproveTools) {
      hudRefs.approveBtn.className = "btn ok";
      hudRefs.approveBtn.textContent = `审批✓(${runtime.approvalCount})`;
    } else {
      hudRefs.approveBtn.className = "btn";
      hudRefs.approveBtn.textContent = "审批×";
    }

    if (githubHasUpdate) {
      hudRefs.updBtn.style.display = "inline-block";
      hudRefs.updBtn.textContent = `新v${githubRemoteVersion}`;
    } else {
      hudRefs.updBtn.style.display = "none";
    }
  }

  // ==================== 9. 监听 MAIN-World 上游流 & DOM 观察器 ====================
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "GEMINI_WATCHER_NET") return;

    // 跨会话流事件隔离：如果切换到了另一个会话，忽略旧会话残留的流回调
    const curConv = runtime.convId || extractConversationId();
    if (data.convId && curConv && data.convId !== curConv) {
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
        runtime.lastActivityAt = now;
        runtime.lastProgressAt = now;
        runtime.awaitingReplyForTurn = true;
        clearSilenceTimer();
        if (!runtime.isAnalyzerTab) {
          runtime.lastAnalyzedResult = null;
          optionsTrayDismissed = false;
          closeOptionModal();
          if (runtime.phase !== "RECOVERING") {
            setPhase("STREAMING", "已连接会话流，等待首包...");
          }
          renderMountBar();
        }
        break;

      case "UPSTREAM_HEADERS":
        if (data.reqId) activeStreamIds.add(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        runtime.lastActivityAt = now;
        break;

      case "UPSTREAM_CHUNK":
        if (data.reqId) activeStreamIds.add(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        runtime.upstreamState = "STREAMING";
        runtime.upstreamBytes = Math.max(
          runtime.upstreamBytes,
          Number(data.totalBytes) || 0
        );
        if ((data.deltaBytes || 0) > 0) {
          runtime.upstreamLastChunkAt = now;
          runtime.lastActivityAt = now;
          runtime.lastProgressAt = now;
          if (runtime.dotsWaitingSec > 0) {
            runtime.dotsWaitingSec = 0;
          }
          if (
            runtime.phase === "STUCK_DOTS" ||
            runtime.phase === "RECOVERING" ||
            runtime.phase === "DEADLOCKED"
          ) {
            setPhase("STREAMING", "会话流恢复收包中...");
          }
        }
        clearSilenceTimer();
        break;

      case "UPSTREAM_RPC_ACTIVITY":
        runtime.upstreamLastRpcAt = now;
        runtime.lastActivityAt = now;
        break;

      case "UPSTREAM_END":
        if (data.reqId) activeStreamIds.delete(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        if (activeStreamIds.size > 0 || (data.activeStreams || 0) > 0) break;
        runtime.upstreamState = "COMPLETED";
        runtime.upstreamLastEndAt = now;
        runtime.lastActivityAt = now;
        if (!runtime.isAnalyzerTab) {
          scheduleFastApprovalCheck(200);
          scheduleTurnEvaluation(2200);
        }
        break;

      case "UPSTREAM_ERROR":
        if (data.reqId) activeStreamIds.delete(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        if (data.isChatStream !== false) {
          runtime.upstreamState = "ERROR";
          runtime.upstreamLastEndAt = now;
          if (!runtime.isAnalyzerTab) {
            addLog("warn", `当前会话流异常 (${data.status || data.reason || "ERR"})`);
          }
        }
        break;

      case "UPSTREAM_ABORT":
        if (data.reqId) activeStreamIds.delete(data.reqId);
        runtime.activeStreams = activeStreamIds.size;
        if (activeStreamIds.size > 0 || (data.activeStreams || 0) > 0) break;
        runtime.upstreamState = "ABORTED";
        runtime.upstreamLastEndAt = now;
        break;
    }
  });

  function startDomObserver() {
    const observer = new MutationObserver((mutations) => {
      if (runtime.isAnalyzerTab) return;
      if (
        mutations.every((m) => {
          const t = m.target;
          return (
            t &&
            t.closest &&
            (t.closest("#gemini-watcher-hud-host") ||
              t.closest("#gw-mount-bar-host") ||
              t.closest("#gw-option-modal-host"))
          );
        })
      ) {
        return;
      }

      if (
        (config.autoApproveTools || config.autoApproveBlacklistEnabled) &&
        mutations.some((m) => m.addedNodes && m.addedNodes.length > 0)
      ) {
        scheduleFastApprovalCheck(180);
      }

      if (mutationThrottleTimer) return;
      mutationThrottleTimer = setTimeout(() => {
        mutationThrottleTimer = null;
        if (runtime.isAnalyzerTab) return;
        positionMountBar();

        // 流仍打开或停止按钮仍可见时，绝不提前排程推进评估！
        if (activeStreamIds.size > 0 || isStopButtonVisible()) {
          clearSilenceTimer();
          if (
            runtime.phase !== "STREAMING" &&
            runtime.phase !== "COMPACTING" &&
            runtime.phase !== "STUCK_DOTS" &&
            runtime.phase !== "RECOVERING" &&
            runtime.phase !== "DEADLOCKED"
          ) {
            setPhase("STREAMING", "模型输出中...");
          }
          return;
        }

        if (
          runtime.phase === "STREAMING" ||
          runtime.upstreamState === "COMPLETED"
        ) {
          scheduleTurnEvaluation(2200);
        }
      }, 300);
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  let tickCounter = 0;
  function startLifecycleTicker() {
    lifecycleTickerId = setInterval(() => {
      if (!isExtensionContextValid()) {
        handleExtensionContextInvalidated();
        return;
      }
      tickCounter += 1;
      if (!runtime.isAnalyzerTab) {
        const scoped = scanConversationContext(false);
        positionMountBar();
        if (config.autoApproveTools || runtime.blockedApprovalKeyword) {
          tryPerformFastAutoApproval();
        }

        const compact = detectCompactionState();
        if (compact.active) {
          runtime.execSubstate = "COMPACTING";
          runtime.compactionGraceUntil = Date.now() + 10000;
          runtime.lastProgressAt = Date.now();
          runtime.dotsWaitingSec = 0;
          setPhase("COMPACTING", `上下文压缩中 (${compact.label})`);
        } else if (runtime.phase === "COMPACTING") {
          runtime.execSubstate = "NONE";
          setPhase("IDLE", "上下文压缩完成");
          scheduleTurnEvaluation(2500);
        } else if (
          !runtime.isHandlingStallLock &&
          !runtime.isSendingLock &&
          runtime.phase !== "DEADLOCKED" &&
          runtime.phase !== "WAIT_APPROVAL" &&
          runtime.phase !== "OPT_PICK" &&
          runtime.phase !== "ANALYZING" &&
          Date.now() >= runtime.compactionGraceUntil
        ) {
          const health = computeCurrentStreamHealth(scoped);
          runtime.streamStatus = health.status;

          if (health.status === "STREAM_ALIVE") {
            runtime.dotsWaitingSec = 0;
            const kb = (runtime.upstreamBytes / 1024).toFixed(1);
            if (runtime.phase !== "STREAMING") setPhase("STREAMING", `流活跃 (${kb}KB)`);
            updateMountBarStatus(`📡 会话流活跃 (${kb}KB)`, "#38bdf8");
          } else if (health.status === "STREAM_WAITING" || health.status === "GENERATING") {
            runtime.dotsWaitingSec = health.silentSec >= 20 ? health.silentSec : 0;
            if (health.silentSec >= 20) {
              updateMountBarStatus(
                `📡 等待流输出 ${health.silentSec}/${health.limitSec}s`,
                "#fbbf24"
              );
              renderMountBar();
            } else if (activeStreamIds.size > 0) {
              updateMountBarStatus(`📡 流已连接，等待响应 (${health.silentSec}s)`, "#93c5fd");
            }
          } else if (health.status === "WAITING_SETTLE") {
            runtime.dotsWaitingSec = health.silentSec >= 15 ? health.silentSec : 0;
            if (health.silentSec >= 15) {
              if (runtime.phase !== "STUCK_DOTS" && runtime.phase !== "RECOVERING") {
                setPhase("STUCK_DOTS", `流已闭无正文 ${health.silentSec}/${health.limitSec}s`);
              }
              updateMountBarStatus(
                `⏳ 流已闭且无正文 ${health.silentSec}/${health.limitSec}s`,
                "#fb923c"
              );
              renderMountBar();
            }
          } else if (health.shouldRecover) {
            runtime.dotsWaitingSec = Math.max(20, health.silentSec || 20);
            if (config.autoUnstickEnabled !== false) {
              handleStuckOrError(health.recoveryReason, {
                errSig: health.errSig || ""
              });
            } else {
              if (runtime.phase !== "STUCK_DOTS") {
                setPhase("STUCK_DOTS", health.recoveryReason);
              }
              updateMountBarStatus(
                `⚠️ ${health.recoveryReason.slice(0, 28)}（点左侧解卡）`,
                "#fb923c"
              );
              renderMountBar();
            }
          } else if (health.status === "IDLE_READY" || health.status === "IDLE_EMPTY") {
            if (runtime.dotsWaitingSec > 0 || runtime.phase === "STUCK_DOTS" || runtime.phase === "STREAMING") {
              runtime.dotsWaitingSec = 0;
              if (runtime.phase === "STUCK_DOTS" || runtime.phase === "STREAMING") {
                setPhase("IDLE", "守护就绪");
              }
              updateMountBarStatus("");
              renderMountBar();
            }
            if (health.allowAutoContinue && !silenceTimer) {
              const sig = hashSignature(runtime.modelTurns, scoped.full);
              if (sig && sig !== runtime.lastProcessedModelSig) {
                scheduleTurnEvaluation(1800);
              }
            }
          }
        }

        renderHud();
      }
      if (tickCounter % 4 === 0) sendHeartbeat();
    }, 1000);
  }

  // ==================== 10. 初始化与消息监听 ====================
  function initConfigAndMessages() {
    chrome.storage.local.get(null, async (rawSaved) => {
      const { config: migrated, patch } = migrateConfig(rawSaved);
      if (Object.keys(patch).length > 0) chrome.storage.local.set(patch);
      globalConfig = migrated;
      allSessionConfigs =
        (migrated && migrated.sessionConfigs && typeof migrated.sessionConfigs === "object"
          ? migrated.sessionConfigs
          : {}) || {};
      knownMountToolNames = Array.isArray(migrated.knownMountToolNames)
        ? migrated.knownMountToolNames
        : [];

      if (rawSaved && rawSaved.remoteRulesCache && rawSaved.remoteRulesCache.rules) {
        activeRemoteRules = mergeRemoteRules(rawSaved.remoteRulesCache.rules);
      }
      if (rawSaved && rawSaved.githubUpdateState) {
        githubHasUpdate = Boolean(rawSaved.githubUpdateState.hasUpdate);
        githubRemoteVersion = rawSaved.githubUpdateState.remoteVersion || "";
      }

      try {
        const idRes = await chrome.runtime.sendMessage({ type: "GET_TAB_IDENTITY" });
        if (idRes && idRes.ok) {
          runtime.tabId = idRes.tabId;
          if (idRes.probe) {
            runtime.probeOnline = idRes.probe.online;
            runtime.probeRttMs = idRes.probe.rttMs || 0;
          }
          if (idRes.isAnalyzerTab) {
            enterAnalyzerMode();
            return;
          }
        }
      } catch (_) {}

      runtime.convId = extractConversationId();
      runtime.lastObservedConvId = runtime.convId;
      refreshEffectiveConfigForCurrentSession();

      // 首次加载时仅当最新回复为完整真实正文时才锁定签名，若一打开就卡在点点点则允许自愈
      const initialScoped = scanConversationContext(true);
      if (initialScoped.full && !isEmptyOrDotsOnlyText(initialScoped.full)) {
        runtime.lastProcessedModelSig = hashSignature(
          runtime.modelTurns,
          initialScoped.full
        );
      }
      runtime.lastProgressAt = Date.now();

      mountFloatingAtBar();
      mountHud();
      renderMountBar();
      renderHud();
      if (config.audioKeepAlive) ensureSilentAudioKeepAlive();

      // 优先检查是否有待续接的死锁救援任务，其次检查是否为安全刷新后的恢复
      const rescued = await consumePendingRescueIfAny();
      if (!rescued) {
        await attemptPostReloadRecovery();
      }
    });

    chrome.storage.onChanged.addListener((changes) => {
      let needsRefresh = false;
      for (const k of Object.keys(changes)) {
        if (k === "sessionConfigs") {
          allSessionConfigs =
            changes.sessionConfigs.newValue &&
            typeof changes.sessionConfigs.newValue === "object"
              ? changes.sessionConfigs.newValue
              : {};
          needsRefresh = true;
        } else if (k === "knownMountToolNames") {
          knownMountToolNames = Array.isArray(changes.knownMountToolNames.newValue)
            ? changes.knownMountToolNames.newValue
            : [];
          needsRefresh = true;
        } else if (k in DEFAULT_CONFIG && !SESSION_SCOPED_KEYS.includes(k)) {
          globalConfig[k] = changes[k].newValue;
          needsRefresh = true;
        }
      }
      if (needsRefresh) {
        refreshEffectiveConfigForCurrentSession();
      }
      if (changes.remoteRulesCache && changes.remoteRulesCache.newValue && changes.remoteRulesCache.newValue.rules) {
        activeRemoteRules = mergeRemoteRules(changes.remoteRulesCache.newValue.rules);
      }
      if (changes.githubUpdateState) {
        const upd = changes.githubUpdateState.newValue;
        githubHasUpdate = Boolean(upd && upd.hasUpdate);
        githubRemoteVersion = (upd && upd.remoteVersion) || "";
      }
      if (changes.audioKeepAlive) {
        if (config.audioKeepAlive && !runtime.isAnalyzerTab) ensureSilentAudioKeepAlive();
        else stopSilentAudioKeepAlive();
      }
      renderMountBar();
      renderHud();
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
        executeOptionAnalysisInAnalyzerTab(
          msg.replyText,
          msg.modelName || config.analyzerModelName || "Hydrogen"
        ).then((res) => sendResponse(res));
        return true;
      }

      if (msg.action === "ANALYZE_NOW") {
        triggerOptionAnalysisForLatestReply(true).then(() =>
          sendResponse({ ok: true })
        );
        return true;
      }

      if (msg.action === "UNSTICK_NOW") {
        handleStuckOrError("用户从控制台触发立即停止重试解卡", {
          manualForce: true,
          forceStage1: true
        }).then((res) => sendResponse(res));
        return true;
      }

      if (msg.action === "RESCUE_NEW_SESSION") {
        rescueToFreshNewSession(msg.autoSend !== false).then((res) =>
          sendResponse(res)
        );
        return true;
      }

      if (msg.action === "GET_TELEMETRY") {
        scanConversationContext(false);
        sendResponse({ ok: true, telemetry: buildTelemetrySummary() });
        return false;
      }

      if (msg.action === "TOGGLE_AUTO_CONTINUE") {
        const next = !config.autoContinueEnabled;
        saveCurrentSessionPatch({ autoContinueEnabled: next }).then(() => {
          updateMountBarStatus(
            next ? "本会话已开启自动继续" : "本会话已暂停自动继续",
            next ? "#4ade80" : "#94a3b8"
          );
          sendResponse({ ok: true, autoContinueEnabled: next });
        });
        return true;
      }

      if (msg.action === "TOGGLE_HUD") {
        hudHidden = !hudHidden;
        localStorage.setItem("gw_hud_hidden", hudHidden ? "1" : "0");
        if (hudRefs.host) hudRefs.host.style.display = hudHidden ? "none" : "block";
        sendResponse({ ok: true });
        return false;
      }

      if (msg.action === "EXPORT_LOGS") {
        sendResponse({ ok: true, logs: runtime.logs, telemetry: buildTelemetrySummary() });
        return false;
      }
    });
  }

  // ==================== 启动入口 ====================
  installManualSendInterceptors();
  acquireWebLock();
  acquireScreenWakeLock();
  connectBackgroundPort();
  initConfigAndMessages();
  startDomObserver();
  startLifecycleTicker();
})();
