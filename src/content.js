/**
 * GeminiWatcher v2.0.0 Content Engine & Shadow-DOM Telemetry HUD
 *
 * 核心升级：
 * 1. 长对话零卡顿扫描引擎：WeakMap 缓存历史轮次长度、定向审批弹窗扫描（彻底告别 querySelectorAll('*')）、节流 MutationObserver
 * 2. 舒适稳健的 Gemini Web 推进：防抢输入保护 (USER_TYPING)、不抢焦点预填 @工具、发送按钮就绪等待与投递校验、过期流状态自愈
 * 3. 长对话持续监控与无缝续接：按 convId 持久化遥测/日志/核验签名、SPA 切会话完整重置、新标签页一键承接续接单
 * 4. 云端选择器热更新 (remoteRulesCache) + 记住拖拽位置的富状态迷你 HUD 胶囊 + 快捷键控制
 */
(() => {
  if (window.__GEMINI_WATCHER_CONTENT_ACTIVE__) return;
  window.__GEMINI_WATCHER_CONTENT_ACTIVE__ = true;

  const {
    DEFAULT_CONFIG,
    GENERAL_BRANCH_RULES,
    BUILTIN_PRESETS,
    DEFAULT_REMOTE_RULES,
    DEFAULT_USER_VERIFICATION_KEYWORDS,
    DEFAULT_USER_VERIFICATION_EXCLUDE,
    migrateConfig,
    mergeRemoteRules,
    classifyApprovalLabel,
    checkApprovalBlacklist,
    parseCommaTerms,
    parseQueueStepsShared,
    renderTemplateVars,
    evaluateScopedBranchRules,
    detectCompactionText,
    isErrorBannerText,
    isModelReplySystemError,
    detectUserVerificationPrompt,
    parseAutoMountTools,
    buildSessionHandoffSummary
  } = globalThis.GW_SHARED;

  let config = { ...DEFAULT_CONFIG };
  let activeRemoteRules = mergeRemoteRules(DEFAULT_REMOTE_RULES);
  let githubHasUpdate = false;
  let githubRemoteVersion = "";

  const runtime = {
    tabId: null,
    // PAUSED | OBSERVE_ONLY | IDLE | USER_TYPING | STREAMING | THINKING | COMPACTING | SILENCE_WAIT | SENDING | WAITING_UPSTREAM | WAIT_APPROVAL | WAIT_REVIEW | NET_JITTER | RECOVERING | DEADLOCKED | COMPLETED
    phase: "PAUSED",
    phaseDetail: "待命观察中",
    execSubstate: "NONE", // NONE | TOOL_OR_THINKING | COMPACTING | APPROVAL | APPROVAL_BLOCKED
    pendingApprovalLabel: "",
    approvalCount: 0,
    blockedApprovalCount: 0,
    blockedApprovalKeyword: "",
    blockedApprovalSnippet: "",
    lastBlockedNotifiedSig: "",
    lastApprovedLabel: "",
    lastAutoApproveAt: 0,
    lastApprovalNotifiedSig: "",

    replyCount: 0,
    mainStepSentCount: 0,
    reloadCount: 0,
    localRetryCount: 0,
    deadlockStrikes: 0,
    deadlockReason: "",
    lastStallProgressFp: "",
    compactingDetectedLabel: "",
    compactingSinceAt: 0,
    compactionGraceUntil: 0,
    isHandlingErrorLock: false,
    lastErrorHandledAt: 0,
    lastReloadRequestedAt: 0,
    branchHitCount: 0,
    consecutiveBranchHits: 0,
    lastMatchedRuleName: "",
    handoffSentWaitingFinal: false,

    // 人工核验检查点
    reviewReason: "",
    reviewExcerpt: "",
    reviewPendingSig: "",
    reviewModalDismissed: false,
    lastReviewedSignature: "",

    // 舒适推进：防抢输入保护
    isProgrammaticEdit: false,
    lastUserEditAt: 0,
    userComposing: false,

    lastActivityAt: Date.now(),
    lastMutationAt: Date.now(),
    silenceDeadlineAt: 0,
    lastModelSignature: "",
    lastThoughtsLength: 0,
    lastSentPrompt: "",
    awaitingReplyForTurn: false,
    isSendingLock: false,
    isMountingToolsLock: false,
    lastPrefilledToolTurnKey: "",

    // 连接与保活遥测
    browserOnline: navigator.onLine,
    probeOnline: true,
    probeRttMs: 0,
    swConnected: false,
    swLastAckAt: 0,
    webLockHeld: false,
    wakeLockHeld: false,
    audioLockRunning: false,

    // 上游流式遥测
    upstreamState: "IDLE", // IDLE | STREAMING | COMPLETED | ERROR
    upstreamHttpStatus: 0,
    upstreamTtfbMs: 0,
    upstreamBytes: 0,
    upstreamStartAt: 0,
    upstreamLastChunkAt: 0,
    streamStartChars: 0,
    streamCharsPerSec: 0,

    // 上下文遥测
    convId: "",
    lastObservedConvId: "",
    userTurns: 0,
    modelTurns: 0,
    totalChars: 0,
    estTokens: 0,
    latestModelPreview: "",
    latestModelChars: 0,
    latestUserPreview: "",
    latestHasVisualArtifact: false,
    latestVisualSummary: "",

    // 事件日志
    logs: []
  };

  let port = null;
  let silenceTimer = null;
  let fastApprovalTimer = null;
  let mutationThrottleTimer = null;
  let persistStateTimer = null;
  let audioCtx = null;
  let wakeLockSentinel = null;

  // 高性能缓存（避免长对话每秒全量 innerText 触发回流）
  const turnLengthCache = new WeakMap();
  let latestScopedCache = {
    el: null,
    rawLen: -1,
    scoped: { full: "", strip_code: "", code_only: "", tail_only: "" }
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
    const now = new Date();
    const time = now.toTimeString().slice(0, 8);
    runtime.logs.unshift({ time, level, text });
    if (runtime.logs.length > 60) runtime.logs.length = 60;
    renderLogs();
    schedulePersistConvState();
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

  function getActivePresetName() {
    const pid = config.activePresetId || "default_general";
    if (BUILTIN_PRESETS[pid]) return BUILTIN_PRESETS[pid].name;
    if (Array.isArray(config.customPresets)) {
      const found = config.customPresets.find((p) => p && p.id === pid);
      if (found && found.name) return found.name;
    }
    return pid;
  }

  // ==================== 会话状态持久化 (按 convId 保持长对话连续性) ====================
  function schedulePersistConvState() {
    if (!runtime.convId) return;
    clearTimeout(persistStateTimer);
    persistStateTimer = setTimeout(() => {
      const cid = runtime.convId;
      if (!cid) return;
      const key = `gw_session_state_${cid}`;
      const snapshot = {
        convId: cid,
        updatedAt: Date.now(),
        replyCount: runtime.replyCount,
        mainStepSentCount: runtime.mainStepSentCount,
        approvalCount: runtime.approvalCount,
        blockedApprovalCount: runtime.blockedApprovalCount,
        branchHitCount: runtime.branchHitCount,
        lastReviewedSignature: runtime.lastReviewedSignature,
        lastSentPrompt: runtime.lastSentPrompt,
        logs: runtime.logs.slice(0, 40)
      };
      try {
        chrome.storage.local.set({ [key]: snapshot });
      } catch (_) {}
    }, 1200);
  }

  async function hydrateConvState(convId) {
    if (!convId) return;
    const key = `gw_session_state_${convId}`;
    try {
      const stored = await chrome.storage.local.get(key);
      const saved = stored && stored[key];
      if (!saved || Date.now() - (saved.updatedAt || 0) > 7 * 24 * 3600 * 1000) {
        return;
      }
      runtime.replyCount = Math.max(runtime.replyCount, Number(saved.replyCount) || 0);
      runtime.mainStepSentCount = Math.max(
        runtime.mainStepSentCount,
        Number(saved.mainStepSentCount) || 0
      );
      runtime.approvalCount = Math.max(
        runtime.approvalCount,
        Number(saved.approvalCount) || 0
      );
      runtime.blockedApprovalCount = Math.max(
        runtime.blockedApprovalCount,
        Number(saved.blockedApprovalCount) || 0
      );
      runtime.branchHitCount = Math.max(
        runtime.branchHitCount,
        Number(saved.branchHitCount) || 0
      );
      if (saved.lastReviewedSignature && !runtime.lastReviewedSignature) {
        runtime.lastReviewedSignature = saved.lastReviewedSignature;
      }
      if (saved.lastSentPrompt && !runtime.lastSentPrompt) {
        runtime.lastSentPrompt = saved.lastSentPrompt;
      }
      if (Array.isArray(saved.logs) && saved.logs.length && runtime.logs.length <= 2) {
        runtime.logs = [...runtime.logs, ...saved.logs].slice(0, 60);
        renderLogs();
      }
    } catch (_) {}
  }

  function resetTransientStateOnConvSwitch(newConvId) {
    clearSilenceTimer();
    runtime.awaitingReplyForTurn = false;
    runtime.consecutiveBranchHits = 0;
    runtime.localRetryCount = 0;
    runtime.deadlockStrikes = 0;
    runtime.deadlockReason = "";
    runtime.lastStallProgressFp = "";
    runtime.lastModelSignature = "";
    runtime.lastThoughtsLength = 0;
    runtime.latestModelChars = 0;
    runtime.upstreamState = "IDLE";
    runtime.reviewReason = "";
    runtime.reviewExcerpt = "";
    runtime.reviewPendingSig = "";
    runtime.lastReviewedSignature = "";
    runtime.blockedApprovalKeyword = "";
    runtime.blockedApprovalSnippet = "";
    runtime.lastPrefilledToolTurnKey = "";
    latestScopedCache = {
      el: null,
      rawLen: -1,
      scoped: { full: "", strip_code: "", code_only: "", tail_only: "" }
    };
    closeReviewModal();
    if (newConvId) {
      hydrateConvState(newConvId);
    }
  }

  // ==================== 单会话锁定判定 ====================
  function getSessionLockStatus() {
    if (!config.enabled) {
      return { authorized: false, reason: "自动追问未启用" };
    }
    if (!config.lockToSession) {
      return { authorized: true, reason: "全局推进模式" };
    }
    if (!runtime.tabId) {
      return { authorized: false, reason: "正在校验标签页身份..." };
    }
    if (config.boundTabId && config.boundTabId !== runtime.tabId) {
      return {
        authorized: false,
        reason: `只读观测 · 主推进已锁定在标签页 #${config.boundTabId}`
      };
    }
    if (!config.boundTabId && config.boundConvId) {
      if (runtime.convId === config.boundConvId) {
        chrome.storage.local.set({ boundTabId: runtime.tabId });
        return { authorized: true, reason: "已按会话 ID 自动认领锁定" };
      }
      return {
        authorized: false,
        reason: `只读观测 · 主推进已锁定在会话 ${config.boundConvId.slice(0, 8)}`
      };
    }
    if (
      config.boundConvId &&
      runtime.convId &&
      runtime.convId !== config.boundConvId
    ) {
      return {
        authorized: false,
        reason: `会话已切换 (锁定为 ${config.boundConvId.slice(0, 8)}，当前 ${runtime.convId.slice(0, 8)})`
      };
    }
    if (
      config.boundTabId === runtime.tabId &&
      !config.boundConvId &&
      runtime.convId
    ) {
      config.boundConvId = runtime.convId;
      chrome.storage.local.set({ boundConvId: runtime.convId });
      addLog("info", `已自动锁定持久化会话 ID: ${runtime.convId.slice(0, 8)}`);
    }
    return { authorized: true, reason: "当前会话已锁定为主推进目标" };
  }

  function isSessionAuthorized() {
    return getSessionLockStatus().authorized;
  }

  function shouldAutoApproveHere() {
    if (!config.autoApproveTools) return false;
    if (isSessionAuthorized()) return true;
    return Boolean(config.autoApproveWhenPaused);
  }

  async function bindAndEnableThisSession(enableFlag = true) {
    const convId = extractConversationId();
    if (!runtime.tabId) {
      try {
        const res = await chrome.runtime.sendMessage({ type: "GET_TAB_IDENTITY" });
        if (res && res.tabId) runtime.tabId = res.tabId;
      } catch (_) {}
    }
    await chrome.storage.local.set({
      enabled: enableFlag,
      boundTabId: runtime.tabId,
      boundConvId: convId
    });
    addLog(
      "ok",
      `已将主推进锁定到本会话 (${convId ? convId.slice(0, 8) : "新对话 Tab#" + runtime.tabId})`
    );
  }

  // ==================== 1. 定向高性能工具授权扫描 & 黑名单拦截 ====================
  const EXCLUDED_APPROVAL_CONTAINERS =
    "#gemini-watcher-hud-host, #gemini-watcher-review-modal-host, nav, aside, [role='navigation'], bard-sidenav, side-nav, conversations-list, user-query, pre, code, code-block, rich-textarea";

  function isButtonActuallyVisible(el) {
    if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width < 12 || rect.height < 12) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight + 40) return false;

    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number(style.opacity) === 0 ||
      style.pointerEvents === "none"
    ) {
      return false;
    }
    return true;
  }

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
      .forEach((iconEl) => iconEl.remove());

    const text = (clone.innerText || clone.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text;
    return (btn.getAttribute("aria-label") || "").trim();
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
        const txt = (box.innerText || box.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        if (txt.length >= 8) return txt.slice(0, 2800);
      }
    }

    let cur = btn.parentElement;
    let bestText = "";
    for (let depth = 0; depth < 7 && cur; depth++) {
      if (cur === document.body || cur === document.documentElement) break;
      const tag = (cur.tagName || "").toLowerCase();
      if (tag === "main" || tag === "chat-window" || tag === "infinite-scroller") {
        break;
      }
      const raw = (cur.innerText || cur.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      if (raw.length > 3200) {
        if (!bestText) bestText = raw.slice(-1600);
        break;
      }
      if (raw.length >= 20) bestText = raw;
      if (tag === "model-response") break;
      cur = cur.parentElement;
    }
    return bestText;
  }

  /**
   * 高性能定向收集授权按钮候选（仅扫描浮层弹窗、对话框与最新 2 条模型回复，杜绝全页 querySelectorAll('*') 卡顿）
   */
  function collectTargetedApprovalButtons() {
    const seen = new Set();
    const out = [];

    const addFromRoot = (root, scanShadow = true) => {
      if (!root || !root.querySelectorAll) return;
      const btns = root.querySelectorAll("button, [role='button']");
      for (const b of btns) {
        if (!seen.has(b)) {
          seen.add(b);
          out.push(b);
        }
      }
      if (scanShadow) {
        // 仅检查可能持有 shadowRoot 的自定义元素，而非全页遍历
        const customHosts = root.querySelectorAll(
          "tool-confirmation, action-confirmation, permission-request, mat-dialog-container, model-response"
        );
        for (const el of customHosts) {
          if (el.shadowRoot) addFromRoot(el.shadowRoot, false);
        }
      }
    };

    const overlayRoots = document.querySelectorAll(
      ".cdk-overlay-container, mat-dialog-container, [role='dialog'], [role='alertdialog'], tool-confirmation, action-confirmation, permission-request"
    );
    for (const r of overlayRoots) {
      addFromRoot(r, true);
    }

    const models = queryModelElements();
    const recentModels = models.slice(-2);
    for (const m of recentModels) {
      addFromRoot(m, true);
    }

    return out;
  }

  function findBestApprovalCandidate(useCache = false) {
    const now = Date.now();
    if (useCache && now - approvalScanCache.ts < 350) {
      return approvalScanCache.result;
    }

    const rawButtons = collectTargetedApprovalButtons();
    if (!rawButtons.length) {
      approvalScanCache = { ts: now, result: null };
      return null;
    }

    const priorityMode = config.autoApprovePriority || "always_first";
    const candidates = [];

    for (const btn of rawButtons) {
      if (btn.closest && btn.closest(EXCLUDED_APPROVAL_CONTAINERS)) continue;
      if (!isButtonActuallyVisible(btn)) continue;

      const lastClickedTs = Number(btn.dataset && btn.dataset.gwApprovedTs) || 0;
      if (lastClickedTs && now - lastClickedTs < 3500) continue;

      const label = extractCleanButtonLabel(btn);
      const classified = classifyApprovalLabel(label, priorityMode);
      if (!classified) continue;

      const inOverlayOrDialog = Boolean(
        btn.closest &&
          btn.closest(
            ".cdk-overlay-container, mat-dialog-container, [role='dialog'], [role='alertdialog']"
          )
      );

      candidates.push({
        button: btn,
        label: classified.label,
        tier: classified.tier,
        score: classified.score + (inOverlayOrDialog ? 10 : 0)
      });
    }

    if (!candidates.length) {
      approvalScanCache = { ts: now, result: null };
      return null;
    }

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const cardContext = extractApprovalCardContext(best.button);
    const result = {
      best,
      allLabels: candidates.map((c) => c.label),
      cardContext
    };
    approvalScanCache = { ts: now, result };
    return result;
  }

  function triggerRobustButtonClick(btn) {
    try {
      btn.dataset.gwApprovedTs = String(Date.now());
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

  function tryPerformFastAutoApproval() {
    const found = findBestApprovalCandidate(false);
    if (!found || !found.best) {
      if (runtime.blockedApprovalKeyword) {
        runtime.blockedApprovalKeyword = "";
        runtime.blockedApprovalSnippet = "";
      }
      return false;
    }

    const { best, allLabels, cardContext } = found;

    if (config.autoApproveBlacklistEnabled && config.autoApproveBlacklist) {
      const blCheck = checkApprovalBlacklist(
        cardContext,
        config.autoApproveBlacklist
      );
      if (blCheck.blocked) {
        runtime.execSubstate = "APPROVAL_BLOCKED";
        runtime.pendingApprovalLabel = best.label;
        runtime.blockedApprovalKeyword = blCheck.matched;
        runtime.blockedApprovalSnippet = blCheck.snippet;
        runtime.lastActivityAt = Date.now();

        const blockSig = `${runtime.userTurns}:${blCheck.matched}:${cardContext.slice(0, 90)}`;
        if (runtime.lastBlockedNotifiedSig !== blockSig) {
          runtime.lastBlockedNotifiedSig = blockSig;
          runtime.blockedApprovalCount += 1;

          addLog(
            "error",
            `🛑 高危黑名单拦截 [命中: ${blCheck.matched}]，已暂停自动点击 [${best.label}]`
          );

          setPhase(
            "WAIT_APPROVAL",
            `🛑 高危拦截 (${blCheck.matched}) · 请人工确认工具弹窗！`
          );

          chrome.runtime.sendMessage({
            type: "NOTIFY_EVENT",
            priority: 2,
            forceNotify: true,
            title: `🛑 高危工具操作已拦截 (${blCheck.matched})`,
            message: `检测到敏感词「${blCheck.matched}」，已暂停自动点击「${best.label}」，请切回页面审查：\n${blCheck.snippet}`
          });
        } else if (runtime.phase !== "WAIT_APPROVAL") {
          setPhase(
            "WAIT_APPROVAL",
            `🛑 高危拦截 (${blCheck.matched}) · 请人工确认工具弹窗！`
          );
        }

        renderHud();
        return false;
      }
    }

    runtime.blockedApprovalKeyword = "";
    runtime.blockedApprovalSnippet = "";

    if (!shouldAutoApproveHere()) {
      runtime.execSubstate = "APPROVAL";
      runtime.pendingApprovalLabel = best.label;
      if (isSessionAuthorized() && runtime.phase !== "WAIT_APPROVAL") {
        setPhase(
          "WAIT_APPROVAL",
          `等待点击工具授权 [${allLabels.join(" / ")}] (已暂停超时刷新)`
        );
      }
      return false;
    }

    if (Date.now() - runtime.lastAutoApproveAt < 650) return false;

    const clicked = triggerRobustButtonClick(best.button);
    if (clicked) {
      approvalScanCache = { ts: 0, result: null };
      runtime.lastAutoApproveAt = Date.now();
      runtime.lastActivityAt = Date.now();
      runtime.approvalCount += 1;
      runtime.lastApprovedLabel = best.label;

      const candidatesNote =
        allLabels.length > 1 ? ` (候选: ${allLabels.join(" / ")})` : "";
      addLog("ok", `自动审批已点击 [${best.label}]${candidatesNote}`);

      if (isSessionAuthorized()) {
        runtime.awaitingReplyForTurn = true;
        setPhase("THINKING", `已自动审批 [${best.label}]，工具继续执行中...`);
        scheduleTurnEvaluation(2500);
      } else {
        renderHud();
      }
      return true;
    }
    return false;
  }

  function scheduleFastApprovalCheck(delayMs = 180) {
    if (fastApprovalTimer) return;
    fastApprovalTimer = setTimeout(() => {
      fastApprovalTimer = null;
      tryPerformFastAutoApproval();
    }, delayMs);
  }

  // ==================== 2. 多重防休眠保活层 ====================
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
    if (!config.audioKeepAlive || !isSessionAuthorized()) {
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
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }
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
      if (isSessionAuthorized() && config.audioKeepAlive) {
        ensureSilentAudioKeepAlive();
      }
    },
    { passive: true }
  );

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      acquireScreenWakeLock();
      if (isSessionAuthorized() && config.audioKeepAlive) {
        ensureSilentAudioKeepAlive();
      }
    }
  });

  let extensionInvalidated = false;
  let lifecycleTickerId = null;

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
    if (hudRefs.detailText) {
      hudRefs.detailText.textContent = "✨ GeminiWatcher 已完成更新，请刷新本页启用新版本";
    }
    if (hudRefs.toggleBtn) {
      hudRefs.toggleBtn.textContent = "🔄 刷新页面生效";
      hudRefs.toggleBtn.className = "btn primary";
      hudRefs.toggleBtn.onclick = () => location.reload();
    }
    if (hudRefs.miniPlayBtn) {
      hudRefs.miniPlayBtn.textContent = "🔄";
      hudRefs.miniPlayBtn.title = "插件已更新，点击刷新页面启用新版本";
      hudRefs.miniPlayBtn.onclick = (e) => {
        e.stopPropagation();
        location.reload();
      };
    }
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
          runtime.swLastAckAt = Date.now();
          if (msg.tabId && !runtime.tabId) {
            runtime.tabId = msg.tabId;
            renderHud();
          }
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
      port.postMessage({
        type: "HEARTBEAT",
        telemetry: buildTelemetrySummary()
      });
    } catch (_) {
      runtime.swConnected = false;
      if (!isExtensionContextValid()) handleExtensionContextInvalidated();
    }
  }

  // ==================== 3. DOM 语义扫描（支持云端热更新选择器 + WeakMap 零卡顿缓存） ====================
  function queryUserElements() {
    return queryAllByList(selList("userQuery"));
  }

  function queryModelElements() {
    return queryAllByList(selList("modelResponse"));
  }

  function findStopButton() {
    for (const sel of selList("stopButton")) {
      try {
        const candidates = document.querySelectorAll(sel);
        for (const el of candidates) {
          if (el && isButtonActuallyVisible(el)) return el;
        }
      } catch (_) {}
    }
    const matStop = document.querySelector(
      'button mat-icon[data-mat-icon-name="stop"], button mat-icon[fonticon="stop"]'
    );
    if (matStop && matStop.offsetParent !== null) {
      const parentBtn = matStop.closest && matStop.closest("button");
      if (parentBtn && isButtonActuallyVisible(parentBtn)) return parentBtn;
    }
    return null;
  }

  function isStopButtonVisible() {
    if (findStopButton()) return true;
    const stopIcon = document.querySelector(".stop-icon");
    return Boolean(stopIcon && stopIcon.offsetParent !== null);
  }

  function tryClickStopButton() {
    const stopBtn = findStopButton();
    if (!stopBtn) return false;
    try {
      stopBtn.click();
      return true;
    } catch (_) {
      return false;
    }
  }

  function computeProgressFingerprint() {
    return `${runtime.modelTurns}:${runtime.latestModelChars}:${runtime.lastModelSignature || ""}`;
  }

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
        if (
          node.closest &&
          node.closest("#gemini-watcher-hud-host, #gemini-watcher-review-modal-host, user-query, pre, code")
        ) {
          continue;
        }
        const txt = (node.textContent || "").trim();
        const hit = detectCompactionText(txt, extraKw);
        if (hit) return { active: true, label: hit };
      }
    }

    const models = queryModelElements();
    if (models.length) {
      const lastModel = models[models.length - 1];
      const txt = (lastModel.textContent || "").trim();
      if (txt.length > 0 && txt.length < 260) {
        const hit = detectCompactionText(txt, extraKw);
        if (hit) return { active: true, label: hit };
      }
    }
    return { active: false, label: "" };
  }

  function detectExecutionSubstate() {
    const approvalFound = findBestApprovalCandidate(true);
    if (approvalFound && approvalFound.best) {
      if (config.autoApproveBlacklistEnabled && config.autoApproveBlacklist) {
        const blCheck = checkApprovalBlacklist(
          approvalFound.cardContext,
          config.autoApproveBlacklist
        );
        if (blCheck.blocked) {
          return {
            mode: "APPROVAL_BLOCKED",
            button: approvalFound.best.button,
            label: approvalFound.best.label,
            allLabels: approvalFound.allLabels,
            blockedKeyword: blCheck.matched,
            blockedSnippet: blCheck.snippet
          };
        }
      }
      return {
        mode: "APPROVAL",
        button: approvalFound.best.button,
        label: approvalFound.best.label,
        allLabels: approvalFound.allLabels
      };
    }

    const compaction = detectCompactionState();
    if (compaction.active) {
      runtime.compactingDetectedLabel = compaction.label;
      return {
        mode: "COMPACTING",
        button: null,
        label: compaction.label || "正在压缩上下文",
        allLabels: []
      };
    }
    runtime.compactingDetectedLabel = "";

    const models = queryModelElements();
    const lastModel = models.length ? models[models.length - 1] : null;

    const thoughtSel = selList("thoughts").join(", ");
    const thoughtNodes = lastModel && thoughtSel
      ? lastModel.querySelectorAll(thoughtSel)
      : thoughtSel
      ? document.querySelectorAll(thoughtSel)
      : [];
    let totalThoughtChars = 0;
    for (const tn of thoughtNodes) {
      totalThoughtChars += (tn.textContent || "").length;
    }
    if (totalThoughtChars !== runtime.lastThoughtsLength) {
      runtime.lastThoughtsLength = totalThoughtChars;
      runtime.lastActivityAt = Date.now();
    }

    const spinnerSel = selList("spinners").join(", ");
    const activeSpinners =
      lastModel && spinnerSel ? lastModel.querySelectorAll(spinnerSel) : [];
    let hasVisibleSpinner = false;
    for (const sp of activeSpinners) {
      if (sp && sp.offsetParent !== null) {
        hasVisibleSpinner = true;
        break;
      }
    }

    if (
      hasVisibleSpinner ||
      ((isStopButtonVisible() || runtime.upstreamState === "STREAMING") &&
        thoughtNodes.length > 0 &&
        runtime.latestModelChars < 40)
    ) {
      return {
        mode: "TOOL_OR_THINKING",
        button: null,
        label: hasVisibleSpinner ? "工具链/思考组件运行中" : "深度思考推演中",
        allLabels: []
      };
    }

    return { mode: "NONE", button: null, label: "", allLabels: [] };
  }

  function extractLatestScopedTexts(forceRefresh = false) {
    const models = queryModelElements();
    if (!models.length) {
      return { full: "", strip_code: "", code_only: "", tail_only: "" };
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

    const codeParts = [];
    cloneFull
      .querySelectorAll("pre, code-block, .code-block")
      .forEach((codeNode) => {
        const cTxt = (codeNode.innerText || codeNode.textContent || "").trim();
        if (cTxt) codeParts.push(cTxt);
      });

    const cloneProse = cloneFull.cloneNode(true);
    cloneProse
      .querySelectorAll("pre, code, code-block, .code-block")
      .forEach((n) => n.remove());

    const strip_code = (cloneProse.innerText || cloneProse.textContent || "")
      .replace(/```[\s\S]*?```/g, " ")
      .trim();

    const code_only = codeParts.join("\n\n");
    const tailSource = strip_code || full;
    const tail_only = tailSource.slice(-450);

    const scoped = { full, strip_code, code_only, tail_only };
    latestScopedCache = { el: lastEl, rawLen, scoped };
    return scoped;
  }

  function detectVisualArtifactInLatestTurn(fullText) {
    const models = queryModelElements();
    if (!models.length) return { found: false, summary: "" };
    const lastEl = models[models.length - 1];

    const imgs = lastEl.querySelectorAll("img");
    for (const img of imgs) {
      const w = Math.max(img.naturalWidth || 0, img.width || 0);
      const hSize = Math.max(img.naturalHeight || 0, img.height || 0);
      const src = img.getAttribute("src") || "";
      if (
        (w >= 80 && hSize >= 60) ||
        src.startsWith("blob:") ||
        src.startsWith("data:image/")
      ) {
        return {
          found: true,
          summary: `回复内嵌渲染图像 (${w || "auto"}x${hSize || "auto"})`
        };
      }
    }

    if (lastEl.querySelector("canvas")) {
      return { found: true, summary: "回复包含 Canvas 渲染画布" };
    }

    const pngMatch = (fullText || "").match(/([a-zA-Z0-9_./\\:-]+\.png)\b/i);
    if (
      pngMatch &&
      /(截图|渲染|画面|输出|生成|保存|核验|screenshot|rendered)/i.test(fullText)
    ) {
      return {
        found: true,
        summary: `生成截图产物 (${pngMatch[1].slice(-36)})`
      };
    }

    return { found: false, summary: "" };
  }

  function findRetryButton() {
    for (const sel of selList("retryButton")) {
      try {
        const btn = document.querySelector(sel);
        if (btn && isButtonActuallyVisible(btn)) return btn;
      } catch (_) {}
    }
    return null;
  }

  function detectPageErrorBanner() {
    const extraKw = activeRemoteRules.extraErrorBannerKeywords || [];
    for (const sel of selList("errorBanner")) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch (_) {
        continue;
      }
      for (const snack of nodes) {
        if (!snack || snack.offsetParent === null) continue;
        if (
          snack.closest &&
          snack.closest("#gemini-watcher-hud-host, #gemini-watcher-review-modal-host")
        ) {
          continue;
        }
        const txt = (snack.textContent || "").trim();
        if (isErrorBannerText(txt, extraKw)) {
          return txt.slice(0, 80);
        }
      }
    }
    const models = queryModelElements();
    if (models.length) {
      const lastEl = models[models.length - 1];
      const lastTxt = (lastEl.textContent || "").trim();
      const hasRetry = Boolean(findRetryButton());
      if (isModelReplySystemError(lastTxt, hasRetry, extraKw)) {
        return lastTxt.slice(0, 80);
      }
    }
    return "";
  }

  function measureTurnCharLen(el, isTail) {
    if (!isTail && turnLengthCache.has(el)) {
      return turnLengthCache.get(el);
    }
    const len = (el.textContent || "").length;
    if (!isTail && len > 0) {
      turnLengthCache.set(el, len);
    }
    return len;
  }

  function scanConversationContext(forceDeep = false) {
    const currentId = extractConversationId();
    if (
      runtime.lastObservedConvId &&
      currentId &&
      runtime.lastObservedConvId !== currentId
    ) {
      addLog("info", `检测到会话路由切换 (${currentId.slice(0, 8)})`);
      resetTransientStateOnConvSwitch(currentId);
    }
    runtime.convId = currentId;
    if (currentId) runtime.lastObservedConvId = currentId;

    const users = queryUserElements();
    const models = queryModelElements();

    runtime.userTurns = users.length;
    runtime.modelTurns = models.length;

    let chars = 0;
    for (let i = 0; i < users.length; i++) {
      chars += measureTurnCharLen(users[i], i >= users.length - 1);
    }
    for (let i = 0; i < models.length; i++) {
      chars += measureTurnCharLen(models[i], i >= models.length - 1);
    }

    runtime.totalChars = chars;
    runtime.estTokens = Math.round(chars / 1.6);

    if (users.length) {
      const uTxt = (users[users.length - 1].textContent || "").trim();
      runtime.latestUserPreview = uTxt.slice(-100);
    } else {
      runtime.latestUserPreview = "";
    }

    const scoped = extractLatestScopedTexts(forceDeep);
    if (models.length) {
      const mTxt = scoped.full;
      const prevLen = runtime.latestModelChars;
      runtime.latestModelChars = mTxt.length;
      runtime.latestModelPreview = mTxt.replace(/\s+/g, " ").slice(-140);

      if (mTxt.length !== prevLen || forceDeep) {
        const vis = detectVisualArtifactInLatestTurn(mTxt);
        runtime.latestHasVisualArtifact = vis.found;
        runtime.latestVisualSummary = vis.summary;
      }

      if (runtime.upstreamState === "STREAMING" && runtime.upstreamStartAt > 0) {
        const elapsedSec = Math.max(
          0.5,
          (Date.now() - runtime.upstreamStartAt) / 1000
        );
        const deltaChars = Math.max(0, mTxt.length - runtime.streamStartChars);
        runtime.streamCharsPerSec = Math.round(deltaChars / elapsedSec);
      }
      if (mTxt.length !== prevLen) {
        runtime.lastActivityAt = Date.now();
      }
      return scoped;
    } else {
      runtime.latestModelChars = 0;
      runtime.latestModelPreview = "";
      runtime.latestHasVisualArtifact = false;
      runtime.latestVisualSummary = "";
      return scoped;
    }
  }

  function buildTelemetrySummary() {
    const steps = parseQueueStepsShared(config.queueText);
    const activeRules = Array.isArray(config.branchRules)
      ? config.branchRules.filter((r) => r && r.enabled).length
      : 0;
    const lockInfo = getSessionLockStatus();
    return {
      monitoringActive: Boolean(config.enabled && lockInfo.authorized),
      sessionAuthorized: lockInfo.authorized,
      lockReason: lockInfo.reason,
      activePresetId: config.activePresetId || "default_general",
      phase: runtime.phase,
      phaseDetail: runtime.phaseDetail,
      execSubstate: runtime.execSubstate,
      approvalCount: runtime.approvalCount,
      blockedApprovalCount: runtime.blockedApprovalCount,
      blockedApprovalKeyword: runtime.blockedApprovalKeyword,
      lastApprovedLabel: runtime.lastApprovedLabel,
      autoApproveTools: Boolean(config.autoApproveTools),
      autoApprovePriority: config.autoApprovePriority || "always_first",
      reviewReason: runtime.reviewReason,
      reviewExcerpt: runtime.reviewExcerpt,
      convId: runtime.convId,
      replyCount: runtime.replyCount,
      mainStepSentCount: runtime.mainStepSentCount,
      maxReplies: config.maxReplies,
      reloadCount: runtime.reloadCount,
      deadlockStrikes: runtime.deadlockStrikes,
      deadlockReason: runtime.deadlockReason,
      progressFp: computeProgressFingerprint(),
      compactingDetectedLabel: runtime.compactingDetectedLabel,
      branchingEnabled: Boolean(config.branchingEnabled),
      activeBranchRules: activeRules,
      branchHitCount: runtime.branchHitCount,
      consecutiveBranchHits: runtime.consecutiveBranchHits,
      maxConsecutiveBranchHits: Number(config.maxConsecutiveBranchHits) || 3,
      lastMatchedRuleName: runtime.lastMatchedRuleName,
      handoffSentWaitingFinal: runtime.handoffSentWaitingFinal,
      mode: config.mode,
      queueIndex: config.queueIndex,
      queueTotal: steps.length,
      userCount: runtime.userTurns,
      modelCount: runtime.modelTurns,
      totalChars: runtime.totalChars,
      estTokens: runtime.estTokens,
      upstreamState: runtime.upstreamState,
      upstreamHttpStatus: runtime.upstreamHttpStatus,
      upstreamTtfbMs: runtime.upstreamTtfbMs,
      upstreamBytes: runtime.upstreamBytes,
      streamCharsPerSec: runtime.streamCharsPerSec,
      latestModelPreview: runtime.latestModelPreview,
      latestHasVisualArtifact: runtime.latestHasVisualArtifact,
      latestVisualSummary: runtime.latestVisualSummary,
      browserOnline: runtime.browserOnline,
      probeOnline: runtime.probeOnline,
      probeRttMs: runtime.probeRttMs,
      lastSentPrompt: runtime.lastSentPrompt
    };
  }

  // ==================== 4. 舒适稳健的输入与发送引擎（含防抢输入保护 & 投递确认） ====================
  function findEditor() {
    return queryFirstByList(selList("editor"));
  }

  function findSendButton() {
    for (const sel of selList("sendButton")) {
      try {
        const btn = document.querySelector(sel);
        if (btn && isButtonActuallyVisible(btn)) return btn;
      } catch (_) {}
    }
    const matSend = document.querySelector(
      'button mat-icon[data-mat-icon-name="send"], button mat-icon[fonticon="send"]'
    );
    if (matSend && matSend.offsetParent !== null) {
      const parentBtn = matSend.closest && matSend.closest("button");
      if (parentBtn && isButtonActuallyVisible(parentBtn)) return parentBtn;
    }
    return null;
  }

  function isUserActivelyComposingDraft() {
    if (config.userTypingGuardEnabled === false) return false;
    const editor = findEditor();
    if (!editor) return false;
    const draft = (editor.innerText || "").trim();
    if (!draft) return false;
    // 如果输入框内有用户手动输入的文本（非自动预填的纯 @工具），或最近 8 秒有手动按键/输入法合成，则礼貌礼让
    if (runtime.userComposing) return true;
    const recentlyEdited = Date.now() - runtime.lastUserEditAt < 10000;
    const editorFocused =
      document.activeElement === editor || editor.contains(document.activeElement);
    if (recentlyEdited || editorFocused) {
      // 若内容只是刚自动预填的 @工具，不算手动草稿
      const tools = parseAutoMountTools(config.autoMountToolsList);
      const onlyTools =
        tools.length > 0 &&
        draft
          .replace(/\s+/g, " ")
          .toLowerCase() === tools.map((t) => `@${t.toLowerCase()}`).join(" ");
      if (!onlyTools) return true;
    }
    return false;
  }

  function installEditorComfortListeners() {
    const isInsideEditor = (target) => {
      if (!target || !target.closest) return false;
      return Boolean(
        target.closest(
          'rich-textarea, div.ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"]'
        )
      );
    };

    document.addEventListener(
      "compositionstart",
      (e) => {
        if (isInsideEditor(e.target)) {
          runtime.userComposing = true;
          runtime.lastUserEditAt = Date.now();
        }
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

    ["keydown", "input", "paste"].forEach((evt) => {
      document.addEventListener(
        evt,
        (e) => {
          if (runtime.isProgrammaticEdit) return;
          if (!isInsideEditor(e.target)) return;
          if (evt === "keydown" && e.key === "Enter" && !e.shiftKey) {
            runtime.lastUserEditAt = 0;
            return;
          }
          runtime.lastUserEditAt = Date.now();
        },
        true
      );
    });

    // 仅在用户主动聚焦空输入框时温和预填 @工具，绝不后台抢焦点！
    document.addEventListener(
      "focusin",
      (e) => {
        if (runtime.isProgrammaticEdit) return;
        if (!isInsideEditor(e.target)) return;
        setTimeout(() => {
          tryPrefillToolsOnFocus();
        }, 120);
      },
      true
    );
  }

  function getToolsToMountNow(forceManual = false) {
    if (!forceManual && !config.autoMountToolsEnabled) return [];
    const tools = parseAutoMountTools(config.autoMountToolsList);
    if (!tools.length) return [];
    if (!forceManual && config.autoMountToolsScope === "first_turn_only") {
      if (runtime.userTurns > 0) return [];
    }
    return tools;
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
          el.closest("#gemini-watcher-review-modal-host")
        ) {
          continue;
        }
        if (!isButtonActuallyVisible(el)) continue;
        const txt = (el.innerText || el.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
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
          (txtLower.includes(targetLower) || targetLower.includes(firstLineLower))
        ) {
          if (firstLineLower.length >= 2) {
            partialMatch = el;
          }
        }
      }
      if (exactMatch) break;
    }

    return exactMatch || partialMatch;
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

  function execInsertTextSafe(editor, text) {
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch (_) {
      inserted = false;
    }
    if (!inserted) {
      const node = document.createTextNode(text);
      editor.appendChild(node);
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

  async function mountToolsIntoEditor(editor, tools, clearFirst = false) {
    if (!editor || !Array.isArray(tools) || !tools.length) return [];
    const mounted = [];
    runtime.isProgrammaticEdit = true;
    try {
      editor.focus();
      if (clearFirst) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
        try {
          document.execCommand("delete", false, null);
        } catch (_) {
          while (editor.firstChild) editor.removeChild(editor.firstChild);
        }
      } else {
        moveCaretToEnd(editor);
      }

      for (const toolName of tools) {
        const curTextLower = (editor.innerText || "").toLowerCase();
        if (curTextLower.includes(`@${toolName.toLowerCase()}`)) {
          mounted.push(toolName);
          continue;
        }

        moveCaretToEnd(editor);
        execInsertTextSafe(editor, `@${toolName}`);

        let clickedChip = false;
        const deadline = Date.now() + 450;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 70));
          const opt = findMentionMenuOption(toolName);
          if (opt) {
            triggerRobustButtonClick(opt);
            clickedChip = true;
            await new Promise((r) => setTimeout(r, 150));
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

  async function tryPrefillToolsOnFocus() {
    if (
      !config.autoMountToolsEnabled ||
      config.autoMountPrefillManual === false ||
      runtime.isSendingLock ||
      runtime.isMountingToolsLock ||
      isStopButtonVisible()
    ) {
      return;
    }
    const tools = getToolsToMountNow(false);
    if (!tools.length) return;

    const turnKey = `${runtime.convId || "new"}:${runtime.userTurns}:${tools.join(",")}`;
    if (runtime.lastPrefilledToolTurnKey === turnKey) return;

    const editor = findEditor();
    if (!editor) return;
    if ((editor.innerText || "").trim().length > 0) return;

    runtime.isMountingToolsLock = true;
    runtime.lastPrefilledToolTurnKey = turnKey;
    try {
      const mounted = await mountToolsIntoEditor(editor, tools, false);
      if (mounted.length) {
        addLog("info", `聚焦输入框已自动预填工具: ${mounted.map((t) => "@" + t).join(" ")}`);
      }
    } finally {
      runtime.isMountingToolsLock = false;
    }
  }

  async function writeTextIntoEditor(editor, promptText, mountTools = true) {
    runtime.isProgrammaticEdit = true;
    try {
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      try {
        document.execCommand("delete", false, null);
      } catch (_) {
        while (editor.firstChild) editor.removeChild(editor.firstChild);
      }

      if (mountTools) {
        const toolsToMount = getToolsToMountNow(false).filter(
          (t) => !String(promptText || "").toLowerCase().includes(`@${t.toLowerCase()}`)
        );
        if (toolsToMount.length) {
          const mounted = await mountToolsIntoEditor(editor, toolsToMount, false);
          if (mounted.length) {
            addLog("info", `本轮已自动挂载工具: ${mounted.map((t) => "@" + t).join(" ")}`);
          }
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

  async function waitForSendButtonReady(timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const btn = findSendButton();
      if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
        return btn;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    return findSendButton();
  }

  async function injectAndSendPrompt(promptText, statusPrefix = "") {
    if (runtime.isSendingLock) return false;
    runtime.isSendingLock = true;

    try {
      if (isStopButtonVisible()) {
        addLog("warn", "模型仍在生成，推迟发送");
        return false;
      }

      const editor = findEditor();
      if (!editor) {
        addLog("error", "未找到 Gemini 输入框 DOM");
        return false;
      }

      const beforeUserTurns = queryUserElements().length;
      setPhase(
        "SENDING",
        statusPrefix
          ? `${statusPrefix} · 正在写入指令...`
          : "正在写入指令并触发发送..."
      );

      await writeTextIntoEditor(editor, promptText, true);

      // 等待发送按钮就绪并做投递校验（最多 2 次点击确认，杜绝假发送却跳过队列步骤）
      let delivered = false;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const sendBtn = await waitForSendButtonReady(attempt === 1 ? 1500 : 800);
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

        // 校验 700ms 内输入框是否清空、对话轮次是否增长或生成流是否启动
        const verifyDeadline = Date.now() + 750;
        while (Date.now() < verifyDeadline) {
          await new Promise((r) => setTimeout(r, 120));
          const curDraft = (editor.innerText || "").trim();
          const curUsers = queryUserElements().length;
          if (
            curDraft.length === 0 ||
            curUsers > beforeUserTurns ||
            isStopButtonVisible() ||
            runtime.upstreamState === "STREAMING"
          ) {
            delivered = true;
            break;
          }
        }

        if (delivered) break;

        // 第一次点击未触发发送时，派发一次 input 事件唤醒 Angular 表单状态后重试
        editor.dispatchEvent(new Event("input", { bubbles: true }));
        addLog("warn", "发送按钮尚未响应，正在重试触发发送...");
      }

      if (!delivered) {
        addLog("error", "未能确认指令已提交（队列游标已保护未跳过），稍后重试");
        setPhase("IDLE", "指令写入完成但未触发提交，等待重试...");
        return false;
      }

      runtime.lastSentPrompt = promptText;
      runtime.awaitingReplyForTurn = true;
      runtime.lastActivityAt = Date.now();
      runtime.streamStartChars = 0;
      setPhase(
        "WAITING_UPSTREAM",
        statusPrefix
          ? `${statusPrefix} · 等待上游响应...`
          : "指令已发出，等待上游首包响应..."
      );
      const flatPreview = promptText.replace(/\s+/g, " ");
      addLog(
        "ok",
        `${statusPrefix ? `[${statusPrefix}] ` : ""}已发送 (${flatPreview.slice(
          0,
          34
        )}${flatPreview.length > 34 ? "..." : ""})`
      );
      return true;
    } finally {
      setTimeout(() => {
        runtime.isSendingLock = false;
      }, 700);
    }
  }

  // ==================== 5. 人工核验检查点与居中弹窗 ====================
  let reviewModalRefs = null;

  function playReviewAlertChime() {
    if (config.soundAlertEnabled === false) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const freqs = [587.33, 880];
      freqs.forEach((f, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(f, now + idx * 0.14);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.05, now + idx * 0.14 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.14 + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.14);
        osc.stop(now + idx * 0.14 + 0.24);
      });
      setTimeout(() => {
        ctx.close().catch(() => {});
      }, 650);
    } catch (_) {}
  }

  function ensureReviewModalMounted() {
    if (reviewModalRefs) return reviewModalRefs;

    const host = document.createElement("div");
    host.id = "gemini-watcher-review-modal-host";
    host.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;display:none;pointer-events:auto;";

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; }
      .backdrop { position: fixed; inset: 0; background: rgba(2, 6, 23, 0.72); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; }
      .modal { width: min(560px, 94vw); max-height: 86vh; display: flex; flex-direction: column; background: #0f172a; color: #f8fafc; border: 1px solid rgba(245, 158, 11, 0.72); border-radius: 14px; box-shadow: 0 24px 64px rgba(0,0,0,0.72); overflow: hidden; }
      .modal-hdr { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 13px 16px; background: linear-gradient(90deg, rgba(120, 53, 15, 0.72), rgba(30, 41, 59, 0.92)); border-bottom: 1px solid rgba(245, 158, 11, 0.35); }
      .modal-title { font-size: 14px; font-weight: 800; color: #fde68a; }
      .close-btn { background: rgba(15, 23, 42, 0.7); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.32); border-radius: 7px; padding: 4px 10px; font-size: 11.5px; cursor: pointer; }
      .close-btn:hover { background: #1e293b; color: #fff; }
      .modal-body { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; overflow-y: auto; }
      .reason-pill { font-size: 12px; font-weight: 700; color: #fcd34d; background: rgba(120, 53, 15, 0.35); border: 1px solid rgba(245, 158, 11, 0.45); border-radius: 8px; padding: 7px 10px; line-height: 1.45; }
      .excerpt-label { font-size: 11px; font-weight: 600; color: #94a3b8; margin-bottom: 4px; }
      .excerpt-box { background: rgba(2, 6, 23, 0.78); border: 1px solid rgba(148, 163, 184, 0.24); border-radius: 8px; padding: 10px 12px; font-size: 12px; color: #e2e8f0; line-height: 1.55; max-height: 200px; overflow-y: auto; white-space: pre-wrap; word-break: break-word; }
      .note-input { width: 100%; box-sizing: border-box; min-height: 64px; resize: vertical; background: rgba(15, 23, 42, 0.92); color: #f8fafc; border: 1px solid rgba(245, 158, 11, 0.45); border-radius: 8px; padding: 8px 10px; font-size: 12px; font-family: inherit; line-height: 1.45; }
      .note-input:focus { outline: none; border-color: #fbbf24; }
      .hint { font-size: 11px; color: #94a3b8; line-height: 1.45; }
      .modal-ftr { display: flex; flex-wrap: wrap; gap: 8px; padding: 12px 16px; background: rgba(15, 23, 42, 0.96); border-top: 1px solid rgba(148, 163, 184, 0.16); }
      .mbtn { padding: 8px 12px; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: #1e293b; color: #e2e8f0; }
      .mbtn:hover { background: #334155; }
      .mbtn.pass { flex: 1.4; background: #15803d; border-color: #22c55e; color: #fff; }
      .mbtn.pass:hover { background: #16a34a; }
      .mbtn.reject { flex: 1; background: #b45309; border-color: #f59e0b; color: #fff; }
      .mbtn.reject:hover { background: #d97706; }
      .mbtn.ghost { background: transparent; color: #94a3b8; }
      .mbtn.ghost:hover { background: rgba(148, 163, 184, 0.14); color: #f8fafc; }
    `;

    const reasonPill = h("div", { className: "reason-pill" }, "");
    const excerptBox = h("div", { className: "excerpt-box" }, "");
    const noteInput = h("textarea", {
      className: "note-input",
      placeholder:
        "可选：输入核验确认意见或修改批注（留空点「确认已处理 · 继续推进」将按主线继续）"
    });
    ["keydown", "keyup", "keypress"].forEach((evt) => {
      noteInput.addEventListener(evt, (e) => {
        if (evt === "keydown" && e.key === "Escape") dismissReviewModalToHud();
        e.stopPropagation();
      });
    });

    const closeBtn = h(
      "button",
      {
        className: "close-btn",
        onClick: () => dismissReviewModalToHud()
      },
      "👁 暂隐去查看页面 (Esc)"
    );
    const passBtn = h(
      "button",
      {
        className: "mbtn pass",
        onClick: () => {
          const note = noteInput.value;
          noteInput.value = "";
          approveReviewAndContinue(note);
        }
      },
      "✓ 确认已处理 · 继续推进"
    );
    const rejectBtn = h(
      "button",
      {
        className: "mbtn reject",
        onClick: () => {
          const note = noteInput.value;
          noteInput.value = "";
          rejectReviewAndHold(note);
        }
      },
      "✕ 打回重修 (不跳步)"
    );
    const pauseOnlyBtn = h(
      "button",
      {
        className: "mbtn ghost",
        onClick: () => {
          noteInput.value = "";
          pauseOnlyFromReview();
        }
      },
      "⏸ 仅暂停 (手动回复)"
    );

    const modal = h(
      "div",
      { className: "modal" },
      h(
        "div",
        { className: "modal-hdr" },
        h("div", { className: "modal-title" }, "🔍 上下文提示需要用户核验 · 自动推进已暂停"),
        closeBtn
      ),
      h(
        "div",
        { className: "modal-body" },
        reasonPill,
        h(
          "div",
          null,
          h("div", { className: "excerpt-label" }, "最新回复核验提示上下文："),
          excerptBox
        ),
        noteInput,
        h(
          "div",
          { className: "hint" },
          "自动推进与超时刷新看门狗均已冻结。点右上角可暂隐弹窗核对页面，再回右下角 HUD 确认继续。"
        )
      ),
      h("div", { className: "modal-ftr" }, passBtn, rejectBtn, pauseOnlyBtn)
    );

    const backdrop = h("div", { className: "backdrop" }, modal);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) dismissReviewModalToHud();
    });

    shadow.appendChild(style);
    shadow.appendChild(backdrop);
    document.documentElement.appendChild(host);

    reviewModalRefs = { host, reasonPill, excerptBox, noteInput };
    return reviewModalRefs;
  }

  function openReviewModal() {
    const refs = ensureReviewModalMounted();
    runtime.reviewModalDismissed = false;
    refs.reasonPill.textContent = `触发原因：${
      runtime.reviewReason || "上下文提示需要人工核验"
    }`;
    refs.excerptBox.textContent =
      runtime.reviewExcerpt ||
      runtime.latestModelPreview ||
      "请查看当前 Gemini 回复内容并核验后再继续。";
    refs.host.style.display = "block";
    setTimeout(() => {
      try {
        refs.noteInput.focus();
      } catch (_) {}
    }, 50);
  }

  function closeReviewModal() {
    if (reviewModalRefs) reviewModalRefs.host.style.display = "none";
  }

  function dismissReviewModalToHud() {
    runtime.reviewModalDismissed = true;
    closeReviewModal();
    if (hudCollapsed && hudRefs && hudRefs.panel) {
      hudCollapsed = false;
      hudRefs.panel.classList.remove("collapsed");
    }
    addLog("info", "已暂隐核验弹窗，页面仍处于暂停核验态");
    renderHud();
  }

  function enterReviewCheckpoint(reason, sig, excerpt = "") {
    clearSilenceTimer();
    runtime.reviewReason = reason;
    runtime.reviewExcerpt = (excerpt || runtime.latestModelPreview || "").trim();
    runtime.reviewPendingSig = sig;
    runtime.reviewModalDismissed = false;
    setPhase("WAIT_REVIEW", `待人工核验: ${reason}`);
    addLog("warn", `进入人工核验挂起点: ${reason}`);
    if (config.reviewModalPopupEnabled !== false) openReviewModal();
    playReviewAlertChime();
    chrome.runtime.sendMessage({
      type: "NOTIFY_EVENT",
      priority: 2,
      title: "上下文提示需要用户核验 · 已暂停推进",
      message: `${reason}。请在页面核验提示框中确认后继续。`
    });
  }

  async function pauseOnlyFromReview() {
    if (runtime.reviewPendingSig) {
      runtime.lastReviewedSignature = runtime.reviewPendingSig;
      schedulePersistConvState();
    }
    runtime.reviewReason = "";
    runtime.reviewExcerpt = "";
    runtime.reviewPendingSig = "";
    runtime.reviewModalDismissed = false;
    closeReviewModal();
    await chrome.storage.local.set({ enabled: false });
    setPhase("PAUSED", "已暂停自动推进，请在页面手动处理后重新启动");
    addLog("info", "用户选择从核验弹窗转入手动暂停模式");
    renderHud();
  }

  async function approveReviewAndContinue(userNote = "") {
    if (runtime.reviewPendingSig) {
      runtime.lastReviewedSignature = runtime.reviewPendingSig;
      schedulePersistConvState();
    }
    runtime.reviewReason = "";
    runtime.reviewExcerpt = "";
    runtime.reviewPendingSig = "";
    runtime.reviewModalDismissed = false;
    runtime.consecutiveBranchHits = 0;
    closeReviewModal();
    addLog("ok", "人工核验已确认，继续推进主线任务");

    const cleanUserNote = String(userNote || "").trim();
    const nextPlan = resolveNextMainPrompt();
    if (nextPlan.done && !cleanUserNote) {
      setPhase("COMPLETED", nextPlan.reason);
      await chrome.storage.local.set({ enabled: false });
      return;
    }

    const finalPrompt = nextPlan.done
      ? cleanUserNote
      : cleanUserNote
      ? `【用户已完成核验并确认】\n${cleanUserNote}\n\n${nextPlan.prompt}`
      : nextPlan.prompt;
    const stepLabel = nextPlan.done ? "核验确认反馈" : nextPlan.stepLabel;

    const sent = await injectAndSendPrompt(finalPrompt, stepLabel);
    if (sent) {
      runtime.replyCount += 1;
      runtime.mainStepSentCount += 1;
      if (!nextPlan.done && nextPlan.advanceQueueIndex !== null) {
        config.queueIndex = nextPlan.advanceQueueIndex;
        await chrome.storage.local.set({ queueIndex: nextPlan.advanceQueueIndex });
      }
      renderHud();
    }
  }

  async function rejectReviewAndHold(critiqueNote) {
    const cleanNote =
      (critiqueNote || "").trim() ||
      "人工核验未通过：请对照需求与当前上下文自检缺陷并彻底修正。";
    if (runtime.reviewPendingSig) {
      runtime.lastReviewedSignature = runtime.reviewPendingSig;
      schedulePersistConvState();
    }
    runtime.reviewReason = "";
    runtime.reviewExcerpt = "";
    runtime.reviewPendingSig = "";
    runtime.reviewModalDismissed = false;
    closeReviewModal();

    const rejectPrompt = `【人工核验未通过 · 原地打回重修】\n核验发现以下缺陷或偏差：\n- ${cleanNote}\n\n请在不推进下一阶段的前提下直接修正上述问题，完成后重新给出验证输出。`;
    addLog("warn", `人工打回重修 (保持步骤游标不变): ${cleanNote.slice(0, 36)}`);
    const sent = await injectAndSendPrompt(rejectPrompt, "核验打回重修");
    if (sent) {
      runtime.replyCount += 1;
      runtime.branchHitCount += 1;
      renderHud();
    }
  }

  // ==================== 6. 推进决策引擎 ====================
  function checkStopKeywordsMatched(latestModelText) {
    if (!latestModelText) return "";
    const keywords = parseCommaTerms(config.stopKeywords);
    for (const kw of keywords) {
      if (kw && latestModelText.includes(kw)) return kw;
    }
    return "";
  }

  function resolveNextMainPrompt() {
    let basePrompt = "";
    let advanceQueueIndex = null;
    let stepLabel = "";

    if (config.mode === "queue") {
      const steps = parseQueueStepsShared(config.queueText);
      const idx = Number(config.queueIndex) || 0;
      if (idx >= steps.length) {
        return {
          done: true,
          reason: `任务队列已全部执行完毕 (共 ${steps.length} 步)`
        };
      }
      basePrompt = steps[idx];
      advanceQueueIndex = idx + 1;
      stepLabel = `队列 ${idx + 1}/${steps.length}`;
    } else {
      basePrompt = (config.loopPrompt || DEFAULT_CONFIG.loopPrompt).trim();
      advanceQueueIndex = null;
      stepLabel = `循环 ${runtime.replyCount + 1}/${config.maxReplies}`;
    }

    if (
      config.periodicAnchorEnabled &&
      config.periodicAnchorText &&
      config.periodicAnchorText.trim()
    ) {
      const interval = Math.max(1, Number(config.periodicAnchorInterval) || 3);
      const nextMainCount = runtime.mainStepSentCount + 1;
      if (nextMainCount % interval === 0) {
        basePrompt = `${basePrompt}\n\n${config.periodicAnchorText.trim()}`;
        stepLabel += " +约束锚点";
      }
    }

    return {
      done: false,
      prompt: basePrompt,
      advanceQueueIndex,
      stepLabel
    };
  }

  function setPhase(phase, detail) {
    runtime.phase = phase;
    if (detail) runtime.phaseDetail = detail;
    renderHud();
  }

  function clearSilenceTimer() {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
    runtime.silenceDeadlineAt = 0;
  }

  function scheduleTurnEvaluation(customDelayMs) {
    if (!isSessionAuthorized()) return;
    if (
      runtime.phase === "RECOVERING" ||
      runtime.phase === "NET_JITTER" ||
      runtime.phase === "WAIT_REVIEW" ||
      runtime.phase === "WAIT_APPROVAL" ||
      runtime.phase === "DEADLOCKED"
    ) {
      return;
    }

    const delay = Math.max(
      1500,
      Number(customDelayMs || config.silenceMs) || 3500
    );
    clearTimeout(silenceTimer);
    runtime.silenceDeadlineAt = Date.now() + delay;

    if (
      runtime.phase !== "STREAMING" &&
      runtime.phase !== "THINKING" &&
      runtime.phase !== "WAITING_UPSTREAM" &&
      runtime.phase !== "COMPACTING" &&
      runtime.phase !== "USER_TYPING" &&
      !isStopButtonVisible()
    ) {
      setPhase("SILENCE_WAIT", `流静默确认中 (${(delay / 1000).toFixed(1)}s)...`);
    }

    silenceTimer = setTimeout(evaluateTurnAndAdvance, delay);
  }

  async function evaluateTurnAndAdvance() {
    runtime.silenceDeadlineAt = 0;

    if (tryPerformFastAutoApproval()) return;

    const lockInfo = getSessionLockStatus();
    if (!lockInfo.authorized) {
      if (config.enabled) setPhase("OBSERVE_ONLY", lockInfo.reason);
      return;
    }

    if (runtime.phase === "WAIT_REVIEW" || runtime.phase === "DEADLOCKED") return;

    // 防抢输入保护：用户在打字或有手写草稿时礼貌等待，绝不清空用户输入！
    if (isUserActivelyComposingDraft()) {
      setPhase("USER_TYPING", "检测到你正在手动输入，礼貌暂停推进（发送或清空后自动恢复）");
      scheduleTurnEvaluation(3000);
      return;
    }

    if (!navigator.onLine || !runtime.probeOnline) {
      setPhase("NET_JITTER", "网络离线或抖动中，暂停推进等待恢复...");
      return;
    }

    const sub = detectExecutionSubstate();
    runtime.execSubstate = sub.mode;
    if (sub.mode === "APPROVAL_BLOCKED") {
      tryPerformFastAutoApproval();
      return;
    }
    if (sub.mode === "APPROVAL") {
      if (shouldAutoApproveHere()) {
        tryPerformFastAutoApproval();
        return;
      }
      runtime.pendingApprovalLabel = sub.label;
      setPhase(
        "WAIT_APPROVAL",
        `等待手动点击工具授权 [${(sub.allLabels || [sub.label]).join(" / ")}]...`
      );
      return;
    }

    if (sub.mode === "COMPACTING") {
      if (!runtime.compactingSinceAt) runtime.compactingSinceAt = Date.now();
      runtime.compactionGraceUntil = Date.now() + 10000;
      setPhase(
        "COMPACTING",
        `正在压缩上下文 (${sub.label})，已冻结误刷新与重发...`
      );
      scheduleTurnEvaluation(4000);
      return;
    }

    // 过期 STREAMING 状态自愈：若超过 20s 无新流块且停止按钮已消失，不再死等
    if (
      runtime.upstreamState === "STREAMING" &&
      !isStopButtonVisible() &&
      sub.mode === "NONE" &&
      Date.now() - Math.max(runtime.upstreamLastChunkAt, runtime.upstreamStartAt) >
        20000
    ) {
      runtime.upstreamState = "COMPLETED";
      addLog("info", "检测到上游流状态滞留且停止按钮已消失，已自动校准为就绪态");
    }

    if (
      isStopButtonVisible() ||
      runtime.upstreamState === "STREAMING" ||
      sub.mode === "TOOL_OR_THINKING"
    ) {
      setPhase(
        sub.mode === "TOOL_OR_THINKING" ? "THINKING" : "STREAMING",
        sub.mode === "TOOL_OR_THINKING"
          ? `${sub.label} (长超时保护已激活)...`
          : "上游仍在流式输出中..."
      );
      scheduleTurnEvaluation();
      return;
    }

    const scopedTexts = scanConversationContext(true);
    const latestModelText = scopedTexts.full;

    const errBanner =
      Date.now() < runtime.compactionGraceUntil ? "" : detectPageErrorBanner();
    const retryBtn = findRetryButton();
    if (errBanner) {
      await handleDetectedError(`页面异常提示: ${errBanner}`, retryBtn);
      return;
    }

    if (runtime.userTurns > runtime.modelTurns) {
      setPhase("WAITING_UPSTREAM", "等待 Gemini 创建回复节点...");
      return;
    }

    if (!latestModelText || runtime.modelTurns === 0) {
      setPhase(
        runtime.awaitingReplyForTurn ? "WAITING_UPSTREAM" : "IDLE",
        runtime.awaitingReplyForTurn
          ? "等待首轮上游响应..."
          : "会话已锁定，等待首轮对话开启..."
      );
      return;
    }

    const sig = hashSignature(runtime.modelTurns, latestModelText);
    if (sig === runtime.lastModelSignature) {
      setPhase(
        runtime.awaitingReplyForTurn ? "WAITING_UPSTREAM" : "IDLE",
        runtime.awaitingReplyForTurn
          ? "已发送指令，等待上游响应流启动..."
          : "本轮已处理，等待新变化"
      );
      return;
    }

    runtime.lastModelSignature = sig;
    runtime.awaitingReplyForTurn = false;
    runtime.localRetryCount = 0;
    runtime.reloadCount = 0;
    runtime.deadlockStrikes = 0;
    runtime.deadlockReason = "";
    runtime.lastStallProgressFp = "";

    if (runtime.handoffSentWaitingFinal) {
      runtime.handoffSentWaitingFinal = false;
      setPhase(
        "COMPLETED",
        `高水位归档交接已完成 (${Math.round(runtime.estTokens / 1000)}k Tok)，可一键新开续接`
      );
      addLog("ok", "高水位归档与交接摘要已生成，自动优雅停机");
      await chrome.storage.local.set({ enabled: false });
      chrome.runtime.sendMessage({
        type: "NOTIFY_EVENT",
        title: "高 Token 水位归档完成，已优雅停机",
        message: `已完成阶段归档（队列第 ${(Number(config.queueIndex) || 0) + 1} 步），点击 HUD「✨续接」即可无缝开启新窗口。`
      });
      return;
    }

    const matchedStop = checkStopKeywordsMatched(latestModelText);
    if (matchedStop) {
      setPhase("COMPLETED", `命中完成标志 "${matchedStop}"，已自动停机`);
      addLog("ok", `命中终止词 [${matchedStop}]，圆满完成`);
      await chrome.storage.local.set({ enabled: false });
      chrome.runtime.sendMessage({
        type: "NOTIFY_EVENT",
        title: "检测到完成标志，自动停机",
        message: `最新回复包含 "${matchedStop}"，会话推进已完成。`
      });
      return;
    }

    if (
      config.pauseOnImageArtifact &&
      runtime.latestHasVisualArtifact &&
      runtime.lastReviewedSignature !== sig
    ) {
      enterReviewCheckpoint(
        `检测到视觉产物: ${runtime.latestVisualSummary}`,
        sig,
        runtime.latestModelPreview
      );
      return;
    }

    if (
      config.pauseOnUserVerification !== false &&
      runtime.lastReviewedSignature !== sig
    ) {
      const extraVer = (activeRemoteRules.extraVerificationKeywords || []).join(", ");
      const baseVer =
        config.userVerificationKeywords || DEFAULT_USER_VERIFICATION_KEYWORDS;
      const mergedVer = extraVer ? `${baseVer}, ${extraVer}` : baseVer;

      const extraEx = (activeRemoteRules.extraVerificationExclude || []).join(", ");
      const mergedEx = extraEx
        ? `${DEFAULT_USER_VERIFICATION_EXCLUDE}, ${extraEx}`
        : DEFAULT_USER_VERIFICATION_EXCLUDE;

      const verifyHit = detectUserVerificationPrompt(scopedTexts, mergedVer, mergedEx);
      if (verifyHit && verifyHit.matched) {
        enterReviewCheckpoint(
          `上下文提示用户核验 ("${verifyHit.matched}")`,
          sig,
          verifyHit.excerpt || verifyHit.snippet
        );
        return;
      }
    }

    if (config.branchingEnabled) {
      const curStepNum = (Number(config.queueIndex) || 0) + 1;
      const nextTurnNum = runtime.replyCount + 1;
      const evalRes = evaluateScopedBranchRules(
        scopedTexts,
        config.branchRules,
        curStepNum,
        nextTurnNum
      );

      if (evalRes.exempted && evalRes.exempted.length) {
        const ex = evalRes.exempted[0];
        addLog("info", `规则 [${ex.ruleName}] 命中豁免词 "${ex.exemptedBy}"，自动放行`);
      }

      const branchMatch = evalRes.match;
      if (branchMatch) {
        runtime.lastMatchedRuleName = branchMatch.ruleName;

        if (branchMatch.action === "stop") {
          runtime.branchHitCount += 1;
          setPhase(
            "COMPLETED",
            `命中红线停机规则 [${branchMatch.ruleName}] ("${branchMatch.matched}")`
          );
          addLog("error", `规则 [${branchMatch.ruleName}] 触发红线停机`);
          await chrome.storage.local.set({ enabled: false });
          chrome.runtime.sendMessage({
            type: "NOTIFY_EVENT",
            priority: 2,
            title: `红线规则触发停机: ${branchMatch.ruleName}`,
            message: `命中特征 "${branchMatch.matched}"，已立即熔断停机。`
          });
          return;
        }

        if (branchMatch.action === "pause_checkpoint") {
          if (runtime.lastReviewedSignature !== sig) {
            runtime.branchHitCount += 1;
            enterReviewCheckpoint(
              `命中检查点 [${branchMatch.ruleName}] ("${branchMatch.matched}")`,
              sig,
              branchMatch.snippet || runtime.latestModelPreview
            );
            return;
          }
        }

        if (branchMatch.action === "inject_hold") {
          const maxHold = Math.max(
            1,
            Number(config.maxConsecutiveBranchHits) || 3
          );
          if (runtime.consecutiveBranchHits >= maxHold) {
            setPhase(
              "PAUSED",
              `分支 [${branchMatch.ruleName}] 连续原地修正达 ${maxHold} 次上限，已暂停`
            );
            addLog(
              "error",
              `规则 [${branchMatch.ruleName}] 连续触发 ${maxHold} 次仍未消除 "${branchMatch.matched}"，自动暂停`
            );
            await chrome.storage.local.set({ enabled: false });
            chrome.runtime.sendMessage({
              type: "NOTIFY_EVENT",
              title: "分支修正达连续上限，已暂停",
              message: `规则 [${branchMatch.ruleName}] 连续触发 ${maxHold} 次仍命中 "${branchMatch.matched}"。`
            });
            return;
          }

          const nextHoldIdx = runtime.consecutiveBranchHits + 1;
          const label = `分支:${branchMatch.ruleName} (${nextHoldIdx}/${maxHold})`;
          addLog(
            "warn",
            `命中 [${branchMatch.ruleName}] (${branchMatch.matchScope}: "${branchMatch.matched}") -> 原地修正 (${nextHoldIdx}/${maxHold})`
          );

          const sent = await injectAndSendPrompt(branchMatch.prompt, label);
          if (sent) {
            runtime.replyCount += 1;
            runtime.branchHitCount += 1;
            runtime.consecutiveBranchHits = nextHoldIdx;
            renderHud();
          }
          return;
        }

        if (branchMatch.action === "inject_advance") {
          const label = `分支推进:${branchMatch.ruleName}`;
          addLog(
            "info",
            `命中 [${branchMatch.ruleName}] -> 发送分支模板并推进步骤`
          );
          const sent = await injectAndSendPrompt(branchMatch.prompt, label);
          if (sent) {
            runtime.replyCount += 1;
            runtime.mainStepSentCount += 1;
            runtime.branchHitCount += 1;
            runtime.consecutiveBranchHits = 0;
            if (config.mode === "queue") {
              const steps = parseQueueStepsShared(config.queueText);
              const nextIdx = Math.min(
                steps.length,
                (Number(config.queueIndex) || 0) + 1
              );
              config.queueIndex = nextIdx;
              await chrome.storage.local.set({ queueIndex: nextIdx });
            }
            renderHud();
          }
          return;
        }

        if (branchMatch.action === "goto_step") {
          const steps = parseQueueStepsShared(config.queueText);
          const targetIdx = Math.max(
            0,
            Math.min(Math.max(0, steps.length - 1), branchMatch.targetStep - 1)
          );
          const label = `分支跳至第${targetIdx + 1}步:${branchMatch.ruleName}`;
          addLog(
            "warn",
            `命中 [${branchMatch.ruleName}] -> 跳转队列至第 ${targetIdx + 1} 步`
          );
          const sent = await injectAndSendPrompt(branchMatch.prompt, label);
          if (sent) {
            runtime.replyCount += 1;
            runtime.branchHitCount += 1;
            runtime.consecutiveBranchHits = 0;
            if (config.mode === "queue") {
              config.queueIndex = targetIdx;
              await chrome.storage.local.set({ queueIndex: targetIdx });
            }
            renderHud();
          }
          return;
        }
      }
    }

    if (
      config.tokenHandoffEnabled &&
      runtime.estTokens >= Number(config.tokenHandoffLimit || 110000)
    ) {
      const curStepNum = (Number(config.queueIndex) || 0) + 1;
      const handoffPrompt = renderTemplateVars(
        config.tokenHandoffPrompt,
        {
          tokens: runtime.estTokens,
          step: curStepNum,
          turn: runtime.replyCount + 1
        },
        DEFAULT_CONFIG.tokenHandoffPrompt
      );
      addLog(
        "warn",
        `上下文已达 ${Math.round(runtime.estTokens / 1000)}k Tok 水位，自动发送阶段归档交接指令`
      );
      const sent = await injectAndSendPrompt(handoffPrompt, "高水位归档交接");
      if (sent) {
        runtime.handoffSentWaitingFinal = true;
        runtime.replyCount += 1;
        renderHud();
      }
      return;
    }

    if (runtime.replyCount >= Number(config.maxReplies || 25)) {
      setPhase(
        "COMPLETED",
        `已达到最大推进轮数 (${config.maxReplies})，自动停机`
      );
      addLog("warn", `达到最大轮数上限 ${config.maxReplies}，停止自动应答`);
      await chrome.storage.local.set({ enabled: false });
      chrome.runtime.sendMessage({
        type: "NOTIFY_EVENT",
        title: "已达最大推进轮数",
        message: `已完成 ${runtime.replyCount} 轮自动推进。`
      });
      return;
    }

    runtime.consecutiveBranchHits = 0;
    runtime.lastMatchedRuleName = "";

    const nextPlan = resolveNextMainPrompt();
    if (nextPlan.done) {
      setPhase("COMPLETED", nextPlan.reason);
      addLog("ok", nextPlan.reason);
      await chrome.storage.local.set({ enabled: false });
      chrome.runtime.sendMessage({
        type: "NOTIFY_EVENT",
        title: "任务队列执行完毕",
        message: nextPlan.reason
      });
      return;
    }

    const sent = await injectAndSendPrompt(nextPlan.prompt, nextPlan.stepLabel);
    if (sent) {
      runtime.replyCount += 1;
      runtime.mainStepSentCount += 1;
      if (nextPlan.advanceQueueIndex !== null) {
        config.queueIndex = nextPlan.advanceQueueIndex;
        await chrome.storage.local.set({ queueIndex: nextPlan.advanceQueueIndex });
      }
      renderHud();
    }
  }

  // ==================== 7. 异常重试、压缩保护、死锁熔断与无缝新会话续接 ====================
  function buildCurrentHandoffText(reason = "长对话上下文迁移续接") {
    return buildSessionHandoffSummary({
      reason,
      url: location.href,
      presetName: getActivePresetName(),
      mode: config.mode,
      queueText: config.queueText,
      queueIndex: config.queueIndex,
      replyCount: runtime.replyCount,
      maxReplies: config.maxReplies,
      estTokens: runtime.estTokens,
      lastSentPrompt: runtime.lastSentPrompt,
      latestModelPreview: runtime.latestModelPreview
    });
  }

  async function migrateToCleanNewSession(reason = "主动换窗续接") {
    const text = buildCurrentHandoffText(reason);
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {}
    await chrome.runtime.sendMessage({
      type: "OPEN_NEW_SESSION_AND_HANDOFF",
      handoffText: text,
      autoSend: Boolean(config.handoffAutoSend),
      bindNewTab: true,
      enableAfterHandoff: Boolean(config.enabled)
    });
    addLog("ok", "已开启干净新会话并移交续接单");
  }

  async function consumePendingHandoffIfAny() {
    try {
      const stored = await chrome.storage.local.get("gw_pending_handoff");
      const pending = stored && stored.gw_pending_handoff;
      if (!pending || !pending.text) return;
      if (Date.now() - (pending.createdAt || 0) > 3 * 60 * 1000) {
        await chrome.storage.local.remove("gw_pending_handoff");
        return;
      }
      if (pending.targetTabId && runtime.tabId && pending.targetTabId !== runtime.tabId) {
        return;
      }

      await chrome.storage.local.remove("gw_pending_handoff");
      addLog("ok", "收到来自旧会话的冷启动续接单，正在等待输入框就绪...");

      let editor = null;
      for (let i = 0; i < 20; i++) {
        editor = findEditor();
        if (editor) break;
        await new Promise((r) => setTimeout(r, 400));
      }
      if (!editor) {
        addLog("warn", "未能定位新会话输入框，续接单已保存在剪贴板");
        return;
      }

      if (pending.autoSend) {
        await injectAndSendPrompt(pending.text, "新会话自动续接");
      } else {
        await writeTextIntoEditor(editor, pending.text, true);
        runtime.lastUserEditAt = Date.now();
        addLog("ok", "已自动预填续接单与 @工具，核对无误后按 Enter 即可发送！");
        setPhase("IDLE", "✨ 续接单已自动填入输入框，按 Enter 发送即可续接");
      }
    } catch (_) {}
  }

  async function enterDeadlockState(reason) {
    clearSilenceTimer();
    runtime.awaitingReplyForTurn = false;
    runtime.deadlockReason = reason;
    setPhase(
      "DEADLOCKED",
      `🚨 会话疑似死锁 (${runtime.deadlockStrikes}次零进展): ${reason}`
    );
    addLog(
      "error",
      `🚨 触发会话死锁熔断 (${runtime.deadlockStrikes}次自愈均无新输出)，已停机保护`
    );
    await chrome.storage.local.set({ enabled: false });
    chrome.runtime.sendMessage({
      type: "NOTIFY_EVENT",
      priority: 2,
      forceNotify: true,
      title: "🚨 检测到 Gemini 会话死锁，已熔断停机",
      message: `${reason}。点击 HUD「✨ 一键续接」可自动新开干净会话并带入进度。`
    });
    renderHud();
  }

  function clearDeadlockState() {
    runtime.deadlockStrikes = 0;
    runtime.deadlockReason = "";
    runtime.lastStallProgressFp = "";
    runtime.reloadCount = 0;
    runtime.localRetryCount = 0;
    runtime.lastActivityAt = Date.now();
    setPhase("PAUSED", "已手动解除死锁标记，可重新启动或新开会话");
    addLog("info", "已手动清除会话死锁熔断标记");
    renderHud();
  }

  async function handleDetectedError(reason, retryBtn = null, opts = {}) {
    if (!isSessionAuthorized()) return;
    if (runtime.phase === "DEADLOCKED") return;

    const now = Date.now();
    if (runtime.isHandlingErrorLock) return;
    if (now - runtime.lastErrorHandledAt < 6000) return;

    const compactionNow = detectCompactionState();
    if (
      !opts.compactionTimedOut &&
      (compactionNow.active ||
        runtime.phase === "COMPACTING" ||
        now < runtime.compactionGraceUntil)
    ) {
      addLog("warn", `上下文压缩保护生效中，忽略瞬时异常 [${reason}]`);
      runtime.lastActivityAt = now;
      return;
    }

    runtime.isHandlingErrorLock = true;
    runtime.lastErrorHandledAt = now;

    try {
      addLog("error", reason);

      const conn = await checkBackendConnectivity();
      if (!conn.online) {
        setPhase("NET_JITTER", "检测到网络断开，退避等待网络恢复...");
        addLog("warn", "网络不可达，进入退避等待模式");
        return;
      }

      const maxLocalRetries = Number(config.retryBeforeReload ?? 1);
      if (runtime.localRetryCount < maxLocalRetries) {
        runtime.localRetryCount += 1;

        if (isStopButtonVisible()) {
          const stopped = tryClickStopButton();
          if (stopped) {
            addLog(
              "warn",
              `生成按钮卡死，已先点击停止按钮解卡 (${runtime.localRetryCount}/${maxLocalRetries})`
            );
            setPhase("RECOVERING", "已点击停止按钮尝试解卡...");
            await new Promise((r) => setTimeout(r, 2500));
          }
        }

        if (detectCompactionState().active) {
          runtime.compactingSinceAt = Date.now();
          runtime.compactionGraceUntil = Date.now() + 10000;
          setPhase("COMPACTING", "检测到上下文压缩启动，静候完成...");
          return;
        }

        setPhase(
          "SENDING",
          `尝试原地重试 (${runtime.localRetryCount}/${maxLocalRetries})...`
        );
        const btn = retryBtn || findRetryButton();
        if (btn) {
          addLog("warn", `点击页面原地重试按钮 (${runtime.localRetryCount}/${maxLocalRetries})`);
          runtime.awaitingReplyForTurn = true;
          runtime.lastActivityAt = Date.now();
          btn.click();
          return;
        }
        if (runtime.lastSentPrompt && !isStopButtonVisible()) {
          addLog("warn", `重新注入上一条指令 (${runtime.localRetryCount}/${maxLocalRetries})`);
          await injectAndSendPrompt(runtime.lastSentPrompt, "异常重发");
          return;
        }
      }

      scanConversationContext(true);
      const currentFp = computeProgressFingerprint();
      if (runtime.lastStallProgressFp && currentFp === runtime.lastStallProgressFp) {
        runtime.deadlockStrikes += 1;
      } else {
        runtime.lastStallProgressFp = currentFp;
        runtime.deadlockStrikes = Math.max(1, runtime.deadlockStrikes);
      }

      const maxStrikes = Math.max(1, Number(config.maxDeadlockStrikes) || 2);
      if (runtime.deadlockStrikes >= maxStrikes) {
        await enterDeadlockState(reason);
        return;
      }

      await triggerSafeReload(reason, {
        compactionTimedOut: Boolean(opts.compactionTimedOut)
      });
    } finally {
      runtime.isHandlingErrorLock = false;
    }
  }

  async function triggerSafeReload(reason, opts = {}) {
    const manualForce = Boolean(opts.manualForce);
    if (!manualForce && !config.autoReloadOnStall) {
      setPhase("PAUSED", `失活告警（未开启自动刷新）: ${reason}`);
      return;
    }
    if (
      !manualForce &&
      !opts.compactionTimedOut &&
      (runtime.phase === "COMPACTING" || detectCompactionState().active)
    ) {
      addLog("warn", `上下文压缩进行中，已拦截自动刷新: ${reason}`);
      return;
    }
    const cooldownMs = Math.max(10, Number(config.reloadCooldownSec) || 25) * 1000;
    if (
      !manualForce &&
      runtime.lastReloadRequestedAt &&
      Date.now() - runtime.lastReloadRequestedAt < cooldownMs
    ) {
      addLog("warn", `自动刷新冷却中，跳过重复刷新: ${reason}`);
      return;
    }
    if (!runtime.convId) {
      addLog("warn", "当前 URL 尚未生成会话 ID，刷新会丢失上下文，仅尝试原地重发");
      if (runtime.lastSentPrompt && !isStopButtonVisible()) {
        await injectAndSendPrompt(runtime.lastSentPrompt, "无ID保护重发");
      }
      return;
    }

    runtime.lastReloadRequestedAt = Date.now();
    setPhase("RECOVERING", `准备安全刷新自愈: ${reason}`);
    addLog("warn", `请求后台安全刷新: ${reason}`);
    scanConversationContext(true);

    chrome.runtime.sendMessage({
      type: "REQUEST_SAFE_RELOAD",
      reason,
      snapshot: {
        manualForce,
        compactionTimedOut: Boolean(opts.compactionTimedOut),
        reloadCount: runtime.reloadCount,
        deadlockStrikes: runtime.deadlockStrikes,
        progressFp: computeProgressFingerprint(),
        replyCount: runtime.replyCount,
        approvalCount: runtime.approvalCount,
        blockedApprovalCount: runtime.blockedApprovalCount,
        mainStepSentCount: runtime.mainStepSentCount,
        branchHitCount: runtime.branchHitCount,
        consecutiveBranchHits: runtime.consecutiveBranchHits,
        handoffSentWaitingFinal: runtime.handoffSentWaitingFinal,
        lastSentPrompt: runtime.lastSentPrompt,
        userCount: runtime.userTurns,
        modelCount: runtime.modelTurns
      }
    });
  }

  async function checkBackendConnectivity() {
    runtime.browserOnline = navigator.onLine;
    if (!navigator.onLine) {
      runtime.probeOnline = false;
      return { online: false, rttMs: 0 };
    }
    try {
      const res = await chrome.runtime.sendMessage({ type: "CHECK_CONNECTIVITY" });
      if (res && res.ok && res.probe) {
        runtime.probeOnline = res.probe.online;
        runtime.probeRttMs = res.probe.rttMs || 0;
        return res.probe;
      }
    } catch (_) {}
    return { online: navigator.onLine, rttMs: 0 };
  }

  async function attemptPostReloadRecovery() {
    try {
      const idRes = await chrome.runtime.sendMessage({ type: "GET_TAB_IDENTITY" });
      if (idRes && idRes.ok) {
        runtime.tabId = idRes.tabId;
        if (idRes.probe) {
          runtime.probeOnline = idRes.probe.online;
          runtime.probeRttMs = idRes.probe.rttMs || 0;
        }
      }
    } catch (_) {}

    const convId = extractConversationId();
    const tabKey = runtime.tabId ? `gw_recovery_tab_${runtime.tabId}` : null;
    const convKey = convId ? `gw_recovery_conv_${convId}` : null;
    const keysToFetch = [tabKey, convKey].filter(Boolean);
    if (!keysToFetch.length) return;

    const stored = await chrome.storage.local.get(keysToFetch);
    const record = (tabKey && stored[tabKey]) || (convKey && stored[convKey]);
    if (!record) return;

    await chrome.storage.local.remove(keysToFetch);
    if (Date.now() - (record.timestamp || 0) > 10 * 60 * 1000) return;

    runtime.reloadCount = Number(record.reloadCount) || 1;
    runtime.deadlockStrikes = Number(record.deadlockStrikes) || 0;
    runtime.lastStallProgressFp = record.preReloadProgressFp || "";
    runtime.replyCount = Number(record.replyCount) || 0;
    runtime.approvalCount = Number(record.approvalCount) || 0;
    runtime.blockedApprovalCount = Number(record.blockedApprovalCount) || 0;
    runtime.mainStepSentCount = Number(record.mainStepSentCount) || 0;
    runtime.branchHitCount = Number(record.branchHitCount) || 0;
    runtime.consecutiveBranchHits = Number(record.consecutiveBranchHits) || 0;
    runtime.handoffSentWaitingFinal = Boolean(record.handoffSentWaitingFinal);
    runtime.lastSentPrompt = record.lastSentPrompt || "";

    addLog(
      "warn",
      `自愈刷新后恢复会话 (第 ${runtime.reloadCount} 次刷新，死锁计数 ${runtime.deadlockStrikes})`
    );
    if (!isSessionAuthorized()) return;

    setPhase("RECOVERING", "等待 Gemini 历史对话 DOM 水合加载...");
    for (let i = 0; i < 18; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      scanConversationContext();
      if (findEditor() && (runtime.userTurns > 0 || runtime.modelTurns > 0)) {
        await new Promise((r) => setTimeout(r, 1800));
        break;
      }
    }

    const scoped = scanConversationContext(true);
    runtime.lastActivityAt = Date.now();

    const postCompaction = detectCompactionState();
    if (postCompaction.active) {
      runtime.compactingSinceAt = Date.now();
      runtime.compactionGraceUntil = Date.now() + 10000;
      setPhase(
        "COMPACTING",
        `刷新恢复后检测到上下文压缩 (${postCompaction.label})，静候完成...`
      );
      return;
    }

    const postSub = detectExecutionSubstate();
    if (isStopButtonVisible() || postSub.mode === "TOOL_OR_THINKING") {
      setPhase(
        postSub.mode === "TOOL_OR_THINKING" ? "THINKING" : "STREAMING",
        "刷新恢复后模型仍在运行，继续监控不重复补发..."
      );
      return;
    }

    const currentFp = computeProgressFingerprint();
    if (
      record.preReloadProgressFp &&
      currentFp !== record.preReloadProgressFp &&
      runtime.modelTurns >= (record.preReloadModelCount || 0) &&
      scoped.full
    ) {
      runtime.deadlockStrikes = 0;
      runtime.reloadCount = 0;
      runtime.lastStallProgressFp = "";
    }

    const needResendLast =
      runtime.userTurns > runtime.modelTurns ||
      (record.preReloadUserCount > runtime.userTurns && runtime.lastSentPrompt);

    if (needResendLast) {
      const retryBtn = findRetryButton();
      if (retryBtn) {
        addLog("ok", "恢复完成：检测到未完成提问，触发重新生成");
        runtime.awaitingReplyForTurn = true;
        setPhase("WAITING_UPSTREAM", "已触发刷新后重试按钮...");
        retryBtn.click();
        return;
      }
      if (runtime.lastSentPrompt) {
        addLog("ok", "恢复完成：补发刷新前中断的指令");
        await injectAndSendPrompt(runtime.lastSentPrompt, "刷新续发");
        return;
      }
    }

    if (scoped.full) {
      addLog("ok", "恢复完成：模型回复已就绪，即将评估下一轮推进");
      scheduleTurnEvaluation(2200);
    } else {
      setPhase("IDLE", "会话已恢复，等待指令");
    }
  }

  // ==================== 8. 监听 MAIN-World 上游流与网络事件 ====================
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "GEMINI_WATCHER_NET") return;

    switch (data.type) {
      case "UPSTREAM_START":
        runtime.lastActivityAt = Date.now();
        runtime.upstreamState = "STREAMING";
        runtime.upstreamHttpStatus = 0;
        runtime.upstreamBytes = 0;
        runtime.upstreamTtfbMs = 0;
        runtime.upstreamStartAt = Date.now();
        runtime.upstreamLastChunkAt = Date.now();
        runtime.streamStartChars = runtime.latestModelChars;
        runtime.streamCharsPerSec = 0;
        clearSilenceTimer();
        if (isSessionAuthorized()) {
          setPhase("STREAMING", "已发起上游 StreamGenerate 请求...");
        }
        addLog("info", `上游请求发起 (${data.transport})`);
        renderHud();
        break;

      case "UPSTREAM_HEADERS":
        runtime.lastActivityAt = Date.now();
        runtime.upstreamHttpStatus = data.status || 200;
        if (data.ttfbMs) runtime.upstreamTtfbMs = data.ttfbMs;
        renderHud();
        break;

      case "UPSTREAM_CHUNK":
        if ((data.deltaBytes || 0) > 0) runtime.lastActivityAt = Date.now();
        runtime.upstreamState = "STREAMING";
        runtime.upstreamHttpStatus = data.status || 200;
        runtime.upstreamTtfbMs = data.ttfbMs || runtime.upstreamTtfbMs;
        runtime.upstreamBytes = data.totalBytes || runtime.upstreamBytes;
        runtime.upstreamLastChunkAt = Date.now();
        clearSilenceTimer();
        if (
          isSessionAuthorized() &&
          runtime.phase !== "STREAMING" &&
          runtime.phase !== "THINKING" &&
          runtime.phase !== "COMPACTING"
        ) {
          setPhase("STREAMING", "正在接收上游流式数据...");
        }
        break;

      case "UPSTREAM_END":
        if ((data.activeStreams || 0) > 0) break;
        runtime.lastActivityAt = Date.now();
        runtime.upstreamState = "COMPLETED";
        runtime.upstreamHttpStatus = data.status || 200;
        if (data.totalBytes) runtime.upstreamBytes = data.totalBytes;
        addLog(
          "ok",
          `上游流结束 (HTTP ${runtime.upstreamHttpStatus}, ${(
            runtime.upstreamBytes / 1024
          ).toFixed(1)} KB, TTFB ${runtime.upstreamTtfbMs}ms)`
        );
        scheduleFastApprovalCheck(220);
        if (isSessionAuthorized()) scheduleTurnEvaluation();
        else renderHud();
        break;

      case "UPSTREAM_ERROR":
        if (data.isChatStream !== false) {
          runtime.upstreamState = "ERROR";
          runtime.upstreamHttpStatus = data.status || 0;
          addLog(
            "error",
            `上游流异常 (HTTP ${data.status || 0} ${data.reason || ""})`
          );
          if (isSessionAuthorized()) {
            setTimeout(() => {
              if (
                runtime.phase === "COMPACTING" ||
                detectCompactionState().active ||
                Date.now() < runtime.compactionGraceUntil
              ) {
                addLog("warn", "上下文压缩期间忽略瞬时上游异常");
                return;
              }
              if (runtime.upstreamState === "STREAMING") return;
              handleDetectedError(`上游连接中断 (HTTP ${data.status || 0})`);
            }, 2600);
          } else {
            renderHud();
          }
        }
        break;

      case "UPSTREAM_ABORT":
        if ((data.activeStreams || 0) > 0) break;
        runtime.upstreamState = "IDLE";
        runtime.awaitingReplyForTurn = false;
        addLog("warn", "上游生成流已被中止 (Abort)");
        renderHud();
        break;
    }
  });

  window.addEventListener("offline", () => {
    runtime.browserOnline = false;
    runtime.probeOnline = false;
    clearSilenceTimer();
    addLog("error", "浏览器检测到网络断开 (Offline)");
    if (isSessionAuthorized()) {
      setPhase("NET_JITTER", "网络已断开，挂起自动推进等待重连...");
    } else {
      renderHud();
    }
  });

  window.addEventListener("online", async () => {
    runtime.browserOnline = true;
    addLog("ok", "浏览器网络已重连，正在探测 Gemini 可达性...");
    const probe = await checkBackendConnectivity();
    if (probe.online) {
      addLog("ok", `Gemini 连通性恢复 (RTT ${probe.rttMs}ms)`);
      runtime.lastActivityAt = Date.now();
      if (isSessionAuthorized()) {
        if (runtime.awaitingReplyForTurn) {
          await handleDetectedError("网络恢复后续接未完成提问");
        } else {
          setPhase("IDLE", "网络已恢复，重新评估当前轮次...");
          scheduleTurnEvaluation(2000);
        }
      }
    }
    renderHud();
  });

  // ==================== 9. 舒适轻量可记忆位置的 Shadow-DOM 悬浮 HUD ====================
  let hudRefs = {};
  let hudCollapsed = localStorage.getItem("gw_hud_collapsed") === "1";
  let hudLogsOpen = localStorage.getItem("gw_hud_logs_open") === "1";

  async function handleToggleWatcherAction() {
    const lockInfo = getSessionLockStatus();
    if (config.enabled && !lockInfo.authorized) {
      runtime.replyCount = 0;
      runtime.reloadCount = 0;
      runtime.localRetryCount = 0;
      runtime.deadlockStrikes = 0;
      runtime.deadlockReason = "";
      runtime.consecutiveBranchHits = 0;
      runtime.lastActivityAt = Date.now();
      await bindAndEnableThisSession(true);
      ensureSilentAudioKeepAlive();
      return;
    }

    const next = !config.enabled;
    if (next) {
      runtime.reloadCount = 0;
      runtime.localRetryCount = 0;
      runtime.deadlockStrikes = 0;
      runtime.deadlockReason = "";
      runtime.consecutiveBranchHits = 0;
      runtime.handoffSentWaitingFinal = false;
      runtime.lastActivityAt = Date.now();
      await bindAndEnableThisSession(true);
      ensureSilentAudioKeepAlive();
    } else {
      await chrome.storage.local.set({ enabled: false });
    }
  }

  function restoreHudPosition(host) {
    try {
      const saved = JSON.parse(localStorage.getItem("gw_hud_pos") || "null");
      if (saved && typeof saved.right === "number" && typeof saved.bottom === "number") {
        const clampedRight = Math.max(8, Math.min(window.innerWidth - 140, saved.right));
        const clampedBottom = Math.max(8, Math.min(window.innerHeight - 60, saved.bottom));
        host.style.right = `${clampedRight}px`;
        host.style.bottom = `${clampedBottom}px`;
      }
    } catch (_) {}
  }

  function mountHud() {
    const host = document.createElement("div");
    host.id = "gemini-watcher-hud-host";
    host.style.cssText =
      "position:fixed;right:18px;bottom:18px;z-index:2147483646;font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";
    restoreHudPosition(host);

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      .panel { width: 348px; background: rgba(11, 18, 32, 0.94); backdrop-filter: blur(12px); color: #e2e8f0; border: 1px solid rgba(148, 163, 184, 0.24); border-radius: 13px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48); font-family: system-ui, -apple-system, 'Segoe UI', 'PingFang SC', sans-serif; font-size: 12px; overflow: hidden; user-select: none; }
      .panel.collapsed { width: auto; border-radius: 999px; }
      .panel.collapsed .body { display: none; }
      .header { display: flex; align-items: center; justify-content: space-between; gap: 7px; padding: 7px 11px; background: rgba(23, 33, 54, 0.92); border-bottom: 1px solid rgba(148, 163, 184, 0.14); cursor: move; }
      .panel.collapsed .header { border-bottom: none; padding: 6px 10px; }
      .brand { display: flex; align-items: center; gap: 6px; font-weight: 700; font-size: 11.5px; color: #f8fafc; min-width: 0; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; box-shadow: 0 0 8px currentColor; flex: 0 0 auto; }
      .badge { padding: 1.5px 7px; border-radius: 999px; font-size: 10px; font-weight: 700; background: #334155; color: #f8fafc; flex: 0 0 auto; }
      .mini-stat { font-size: 10.5px; color: #94a3b8; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; display: none; white-space: nowrap; }
      .panel.collapsed .mini-stat { display: inline; }
      .panel.collapsed .brand-text { display: none; }
      .hdr-btns { display: flex; gap: 4px; flex: 0 0 auto; }
      .icon-btn { background: transparent; border: 1px solid rgba(148, 163, 184, 0.25); color: #cbd5e1; border-radius: 6px; padding: 2px 6px; font-size: 10.5px; cursor: pointer; font-weight: 600; }
      .icon-btn:hover { background: rgba(148, 163, 184, 0.18); color: #fff; }
      .icon-btn.approve-on { border-color: rgba(34, 197, 94, 0.5); background: rgba(21, 128, 61, 0.28); color: #86efac; }
      .icon-btn.approve-blocked { border-color: rgba(239, 68, 68, 0.75); background: rgba(153, 27, 27, 0.45); color: #fecaca; }
      .icon-btn.upd-btn { border-color: rgba(56, 189, 248, 0.65); background: rgba(37, 99, 235, 0.35); color: #bae6fd; display: none; }
      .icon-btn.play-on { border-color: rgba(245, 158, 11, 0.55); background: rgba(180, 83, 9, 0.35); color: #fde68a; }
      .body { padding: 9px 11px; display: flex; flex-direction: column; gap: 7px; }
      .detail-bar { display: flex; flex-direction: column; gap: 4px; background: rgba(30, 41, 59, 0.65); padding: 6px 8px; border-radius: 8px; }
      .detail-text { font-size: 11px; color: #93c5fd; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .progress-track { height: 3px; background: rgba(148, 163, 184, 0.18); border-radius: 2px; overflow: hidden; }
      .progress-fill { height: 100%; width: 0%; background: #3b82f6; transition: width 0.25s linear; }
      .danger-box, .deadlock-box, .review-box { display: none; flex-direction: column; gap: 5px; border-radius: 8px; padding: 7px 8px; }
      .danger-box { background: rgba(127, 29, 29, 0.45); border: 1px solid rgba(239, 68, 68, 0.65); }
      .danger-title { font-size: 11px; font-weight: 700; color: #fca5a5; }
      .danger-snippet { font-size: 10.5px; color: #fecaca; line-height: 1.35; max-height: 40px; overflow: hidden; }
      .deadlock-box { background: rgba(136, 19, 55, 0.45); border: 1px solid rgba(244, 63, 94, 0.72); }
      .deadlock-title { font-size: 11px; font-weight: 700; color: #fda4af; }
      .deadlock-desc { font-size: 10.5px; color: #ffe4e6; line-height: 1.35; }
      .review-box { background: rgba(120, 53, 15, 0.35); border: 1px solid rgba(245, 158, 11, 0.55); }
      .review-title { font-size: 11px; font-weight: 700; color: #fcd34d; }
      .review-input { width: 100%; box-sizing: border-box; background: rgba(15, 23, 42, 0.85); color: #f8fafc; border: 1px solid rgba(245, 158, 11, 0.4); border-radius: 6px; padding: 5px 7px; font-size: 11px; font-family: inherit; }
      .row-btns { display: flex; gap: 5px; }
      .btn { flex: 1; padding: 5px 7px; border-radius: 6px; border: 1px solid rgba(148, 163, 184, 0.25); background: #1e293b; color: #e2e8f0; font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap; }
      .btn:hover { background: #334155; }
      .btn.primary { background: #2563eb; border-color: #3b82f6; color: #fff; }
      .btn.warn { background: #b45309; border-color: #d97706; color: #fff; }
      .btn.takeover { background: #0f766e; border-color: #14b8a6; color: #fff; }
      .btn.pass { background: #15803d; border-color: #22c55e; color: #fff; }
      .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
      .card { background: rgba(30, 41, 59, 0.52); border: 1px solid rgba(148, 163, 184, 0.12); border-radius: 8px; padding: 5px 7px; }
      .card-full { grid-column: 1 / -1; }
      .card-title { font-size: 10px; color: #94a3b8; margin-bottom: 2px; display: flex; justify-content: space-between; align-items: center; }
      .metric { font-size: 11px; font-weight: 600; color: #f1f5f9; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .sub { font-size: 10px; color: #94a3b8; margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .tok-track { height: 4px; background: rgba(15, 23, 42, 0.85); border-radius: 999px; overflow: hidden; margin-top: 3px; }
      .tok-fill { height: 100%; width: 0%; background: #22c55e; transition: width 0.3s; }
      .log-list { max-height: 82px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
      .log-list.hidden { display: none; }
      .log-item { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #94a3b8; }
      .log-ok { color: #4ade80; }
      .log-warn { color: #fbbf24; }
      .log-error { color: #f87171; }
      .log-info { color: #60a5fa; }
    `;

    const dot = h("span", { className: "dot" });
    const phaseBadge = h("span", { className: "badge" }, "PAUSED");
    const miniStat = h("span", { className: "mini-stat" }, "0T");

    const miniPlayBtn = h(
      "button",
      {
        className: "icon-btn",
        title: "一键启动 / 暂停 (Alt+Shift+G)",
        onClick: (e) => {
          e.stopPropagation();
          handleToggleWatcherAction();
        }
      },
      "▶"
    );

    const approveQuickBtn = h(
      "button",
      {
        className: "icon-btn approve-on",
        title: "一键开关工具弹窗自动审批",
        onClick: async (e) => {
          e.stopPropagation();
          const next = !config.autoApproveTools;
          await chrome.storage.local.set({ autoApproveTools: next });
          addLog(next ? "ok" : "warn", next ? "已开启工具自动审批" : "已关闭工具自动审批");
          if (next) scheduleFastApprovalCheck(80);
        }
      },
      "审批✓"
    );

    const updQuickBtn = h(
      "button",
      {
        className: "icon-btn upd-btn",
        title: "GitHub 发现新版本，点击打开自更新中心",
        onClick: (e) => {
          e.stopPropagation();
          chrome.runtime.sendMessage({ type: "OPEN_UPDATER_PAGE" });
        }
      },
      "新版本"
    );

    const sidePanelBtn = h(
      "button",
      {
        className: "icon-btn",
        title: "打开侧边栏控制台",
        onClick: (e) => {
          e.stopPropagation();
          chrome.runtime.sendMessage({ type: "OPEN_SIDEPANEL" });
        }
      },
      "面板"
    );

    const collapseBtn = h(
      "button",
      {
        className: "icon-btn",
        title: "折叠 / 展开 HUD (Alt+Shift+H)",
        onClick: (e) => {
          e.stopPropagation();
          toggleHudCollapsed();
        }
      },
      hudCollapsed ? "展开" : "收起"
    );

    const header = h(
      "div",
      { className: "header" },
      h(
        "div",
        { className: "brand" },
        dot,
        h("span", { className: "brand-text" }, "GW"),
        phaseBadge,
        miniStat
      ),
      h(
        "div",
        { className: "hdr-btns" },
        miniPlayBtn,
        approveQuickBtn,
        updQuickBtn,
        sidePanelBtn,
        collapseBtn
      )
    );

    const detailText = h("div", { className: "detail-text" }, "待命观察中");
    const progressFill = h("div", { className: "progress-fill" });
    const detailBar = h(
      "div",
      { className: "detail-bar" },
      detailText,
      h("div", { className: "progress-track" }, progressFill)
    );

    const dangerTitle = h("div", { className: "danger-title" }, "🛑 高危拦截");
    const dangerSnippet = h("div", { className: "danger-snippet" }, "");
    const dangerBox = h("div", { className: "danger-box" }, dangerTitle, dangerSnippet);

    const deadlockTitle = h("div", { className: "deadlock-title" }, "🚨 会话死锁熔断");
    const deadlockDesc = h("div", { className: "deadlock-desc" }, "");
    const deadlockBox = h(
      "div",
      { className: "deadlock-box" },
      deadlockTitle,
      deadlockDesc,
      h(
        "div",
        { className: "row-btns" },
        h(
          "button",
          {
            className: "btn takeover",
            onClick: () => migrateToCleanNewSession("会话死锁熔断迁移")
          },
          "✨ 一键新开续接"
        ),
        h(
          "button",
          {
            className: "btn",
            onClick: () => clearDeadlockState()
          },
          "↻ 解除"
        )
      )
    );

    const reviewTitle = h("div", { className: "review-title" }, "🔍 人工核验挂起");
    const reviewInput = h("input", {
      type: "text",
      className: "review-input",
      placeholder: "可选：输入核验说明或打回批注..."
    });
    reviewInput.addEventListener("keydown", (e) => e.stopPropagation());
    const reviewBox = h(
      "div",
      { className: "review-box" },
      reviewTitle,
      reviewInput,
      h(
        "div",
        { className: "row-btns" },
        h(
          "button",
          {
            className: "btn pass",
            onClick: () => {
              const note = reviewInput.value;
              reviewInput.value = "";
              approveReviewAndContinue(note);
            }
          },
          "✓ 确认继续"
        ),
        h(
          "button",
          {
            className: "btn warn",
            onClick: () => {
              const note = reviewInput.value;
              reviewInput.value = "";
              rejectReviewAndHold(note);
            }
          },
          "✕ 打回"
        ),
        h(
          "button",
          {
            className: "btn",
            style: "flex:0 0 auto;",
            onClick: () => openReviewModal()
          },
          "🪟"
        )
      )
    );

    const toggleBtn = h(
      "button",
      { className: "btn primary", onClick: () => handleToggleWatcherAction() },
      "锁定并启动"
    );
    const stepNowBtn = h(
      "button",
      {
        className: "btn",
        title: "立即评估分支并推进一次",
        onClick: async () => {
          ensureSilentAudioKeepAlive();
          await executeManualSingleStep();
        }
      },
      "推进"
    );
    const handoffBtn = h(
      "button",
      {
        className: "btn takeover",
        title: "一键新开干净会话并自动带入续接单",
        onClick: () => migrateToCleanNewSession("长对话换窗续接")
      },
      "✨续接"
    );
    const mountToolsBtn = h(
      "button",
      {
        className: "btn",
        title: "挂载已配置的 @工具",
        onClick: () => executeManualMountTools()
      },
      "@挂载"
    );

    const connMetric = h("div", { className: "metric" }, "在线");
    const connSub = h("div", { className: "sub" }, "保活就绪");
    const upstreamMetric = h("div", { className: "metric" }, "IDLE");
    const upstreamSub = h("div", { className: "sub" }, "0 KB · 审批:0");

    const ctxMetric = h("div", { className: "metric" }, "U:0 / M:0");
    const ctxSub = h("div", { className: "sub" }, "~0 Tok");
    const tokFill = h("div", { className: "tok-fill" });
    const progMetric = h("div", { className: "metric" }, "0 / 25 轮");
    const progSub = h("div", { className: "sub" }, "路由就绪");

    const logList = h("div", {
      className: hudLogsOpen ? "log-list" : "log-list hidden"
    });
    const logToggleBtn = h(
      "button",
      {
        className: "icon-btn",
        onClick: () => {
          hudLogsOpen = !hudLogsOpen;
          localStorage.setItem("gw_hud_logs_open", hudLogsOpen ? "1" : "0");
          logList.classList.toggle("hidden", !hudLogsOpen);
          logToggleBtn.textContent = hudLogsOpen ? "收起" : "展开";
        }
      },
      hudLogsOpen ? "收起" : "展开"
    );

    const body = h(
      "div",
      { className: "body" },
      detailBar,
      dangerBox,
      deadlockBox,
      reviewBox,
      h("div", { className: "row-btns" }, toggleBtn, stepNowBtn, handoffBtn, mountToolsBtn),
      h(
        "div",
        { className: "grid" },
        h("div", { className: "card" }, h("div", { className: "card-title" }, "连接 & 保活"), connMetric, connSub),
        h("div", { className: "card" }, h("div", { className: "card-title" }, "上游 & 审批"), upstreamMetric, upstreamSub),
        h(
          "div",
          { className: "card" },
          h("div", { className: "card-title" }, "上下文水位"),
          ctxMetric,
          ctxSub,
          h("div", { className: "tok-track" }, tokFill)
        ),
        h("div", { className: "card" }, h("div", { className: "card-title" }, "进度 & 路由"), progMetric, progSub),
        h(
          "div",
          { className: "card card-full" },
          h("div", { className: "card-title" }, h("span", {}, "实时状态流日志"), logToggleBtn),
          logList
        )
      )
    );

    const panel = h(
      "div",
      { className: hudCollapsed ? "panel collapsed" : "panel" },
      header,
      body
    );
    shadow.appendChild(style);
    shadow.appendChild(panel);
    document.documentElement.appendChild(host);

    enableDrag(host, header);
    window.addEventListener("resize", () => restoreHudPosition(host));

    hudRefs = {
      host,
      panel,
      dot,
      phaseBadge,
      miniStat,
      miniPlayBtn,
      approveQuickBtn,
      updQuickBtn,
      collapseBtn,
      detailText,
      progressFill,
      dangerBox,
      dangerTitle,
      dangerSnippet,
      deadlockBox,
      deadlockTitle,
      deadlockDesc,
      reviewBox,
      reviewTitle,
      reviewInput,
      toggleBtn,
      connMetric,
      connSub,
      upstreamMetric,
      upstreamSub,
      ctxMetric,
      ctxSub,
      tokFill,
      progMetric,
      progSub,
      logList
    };
  }

  function toggleHudCollapsed() {
    hudCollapsed = !hudCollapsed;
    localStorage.setItem("gw_hud_collapsed", hudCollapsed ? "1" : "0");
    if (hudRefs.panel) hudRefs.panel.classList.toggle("collapsed", hudCollapsed);
    if (hudRefs.collapseBtn) {
      hudRefs.collapseBtn.textContent = hudCollapsed ? "展开" : "收起";
    }
  }

  async function executeManualMountTools() {
    const tools = parseAutoMountTools(config.autoMountToolsList);
    if (!tools.length) {
      addLog("warn", "请先在控制台「推进」页配置 @工具名称");
      return { ok: false, error: "未配置 @工具名称" };
    }
    const editor = findEditor();
    if (!editor) {
      addLog("error", "未找到 Gemini 输入框");
      return { ok: false, error: "未找到输入框" };
    }
    const mounted = await mountToolsIntoEditor(editor, tools, false);
    if (mounted.length) {
      addLog("ok", `已手动挂载工具: ${mounted.map((t) => "@" + t).join(" ")}`);
    }
    return { ok: true, mounted };
  }

  async function executeManualSingleStep() {
    if (tryPerformFastAutoApproval()) return { ok: true, approved: true };
    if (runtime.execSubstate === "APPROVAL_BLOCKED") {
      addLog("error", `存在高危拦截弹窗 [${runtime.blockedApprovalKeyword}]，请手动处理`);
      return { ok: false, blocked: runtime.blockedApprovalKeyword };
    }
    if (runtime.phase === "WAIT_REVIEW") {
      await approveReviewAndContinue();
      return { ok: true, reviewed: true };
    }
    const scoped = scanConversationContext(true);
    if (config.branchingEnabled && scoped.full) {
      const evalRes = evaluateScopedBranchRules(
        scoped,
        config.branchRules,
        (Number(config.queueIndex) || 0) + 1,
        runtime.replyCount + 1
      );
      const bm = evalRes.match;
      if (bm && bm.action !== "stop" && bm.action !== "pause_checkpoint") {
        const ok = await injectAndSendPrompt(bm.prompt, `手动分支:${bm.ruleName}`);
        if (ok) {
          runtime.branchHitCount += 1;
          if (bm.action === "inject_advance" && config.mode === "queue") {
            const steps = parseQueueStepsShared(config.queueText);
            await chrome.storage.local.set({
              queueIndex: Math.min(steps.length, (Number(config.queueIndex) || 0) + 1)
            });
          } else if (bm.action === "goto_step" && config.mode === "queue") {
            const steps = parseQueueStepsShared(config.queueText);
            const targetIdx = Math.max(
              0,
              Math.min(Math.max(0, steps.length - 1), bm.targetStep - 1)
            );
            await chrome.storage.local.set({ queueIndex: targetIdx });
          }
        }
        return { ok, branched: bm.ruleName };
      }
    }

    const plan = resolveNextMainPrompt();
    if (plan.done) {
      addLog("warn", plan.reason);
      return { ok: false, reason: plan.reason };
    }
    const ok = await injectAndSendPrompt(plan.prompt, plan.stepLabel);
    if (ok) {
      runtime.mainStepSentCount += 1;
      if (plan.advanceQueueIndex !== null) {
        await chrome.storage.local.set({ queueIndex: plan.advanceQueueIndex });
      }
    }
    return { ok };
  }

  function enableDrag(host, handle) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origRight = 18;
    let origBottom = 18;

    handle.addEventListener("mousedown", (e) => {
      if (e.target && e.target.tagName === "BUTTON") return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = host.getBoundingClientRect();
      origRight = window.innerWidth - rect.right;
      origBottom = window.innerHeight - rect.bottom;
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const nextRight = Math.max(8, Math.min(window.innerWidth - 140, origRight - dx));
      const nextBottom = Math.max(8, Math.min(window.innerHeight - 60, origBottom - dy));
      host.style.right = `${nextRight}px`;
      host.style.bottom = `${nextBottom}px`;
    });

    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      const rect = host.getBoundingClientRect();
      try {
        localStorage.setItem(
          "gw_hud_pos",
          JSON.stringify({
            right: Math.round(window.innerWidth - rect.right),
            bottom: Math.round(window.innerHeight - rect.bottom)
          })
        );
      } catch (_) {}
    });
  }

  function phaseColor(phase, isBlockedApproval = false) {
    if (isBlockedApproval) return "#dc2626";
    switch (phase) {
      case "STREAMING":
        return "#f59e0b";
      case "THINKING":
        return "#06b6d4";
      case "COMPACTING":
        return "#8b5cf6";
      case "USER_TYPING":
        return "#0284c7";
      case "DEADLOCKED":
        return "#e11d48";
      case "WAIT_REVIEW":
      case "WAIT_APPROVAL":
        return "#d97706";
      case "SILENCE_WAIT":
      case "SENDING":
      case "WAITING_UPSTREAM":
        return "#3b82f6";
      case "IDLE":
        return "#10b981";
      case "OBSERVE_ONLY":
        return "#0d9488";
      case "NET_JITTER":
      case "RECOVERING":
        return "#a855f7";
      case "COMPLETED":
        return "#22c55e";
      default:
        return "#64748b";
    }
  }

  function renderLogs() {
    if (!hudRefs.logList) return;
    while (hudRefs.logList.firstChild) {
      hudRefs.logList.removeChild(hudRefs.logList.firstChild);
    }
    for (const item of runtime.logs.slice(0, 18)) {
      hudRefs.logList.appendChild(
        h(
          "div",
          { className: `log-item log-${item.level || "info"}` },
          `[${item.time}] ${item.text}`
        )
      );
    }
  }

  function renderHud() {
    if (!hudRefs.panel) return;
    const lockInfo = getSessionLockStatus();
    const isBlocked = Boolean(runtime.blockedApprovalKeyword);
    const displayPhase = isBlocked
      ? "BLOCKED"
      : config.enabled && !lockInfo.authorized
      ? "OBSERVE_ONLY"
      : runtime.phase;
    const displayDetail = isBlocked
      ? `🛑 高危黑名单拦截 (${runtime.blockedApprovalKeyword}) · 等待人工确认`
      : config.enabled && !lockInfo.authorized
      ? lockInfo.reason
      : runtime.phaseDetail;

    const color = phaseColor(displayPhase, isBlocked);
    hudRefs.dot.style.background = color;
    hudRefs.dot.style.color = color;
    hudRefs.phaseBadge.textContent = displayPhase;
    hudRefs.phaseBadge.style.background = color;
    hudRefs.detailText.textContent = displayDetail;

    const kTok =
      runtime.estTokens >= 1000
        ? `${(runtime.estTokens / 1000).toFixed(1)}kT`
        : `${runtime.estTokens}T`;
    const steps = parseQueueStepsShared(config.queueText);
    const miniProg =
      config.mode === "queue"
        ? `Q${Math.min(config.queueIndex, steps.length)}/${steps.length}`
        : `R${runtime.replyCount}`;
    hudRefs.miniStat.textContent = `${miniProg} · ${kTok}`;

    if (config.enabled && lockInfo.authorized) {
      hudRefs.miniPlayBtn.textContent = "⏸";
      hudRefs.miniPlayBtn.className = "icon-btn play-on";
    } else {
      hudRefs.miniPlayBtn.textContent = "▶";
      hudRefs.miniPlayBtn.className = "icon-btn";
    }

    if (githubHasUpdate) {
      hudRefs.updQuickBtn.style.display = "inline-block";
      hudRefs.updQuickBtn.textContent = `新v${githubRemoteVersion}`;
    } else {
      hudRefs.updQuickBtn.style.display = "none";
    }

    const approveActiveHere = shouldAutoApproveHere();
    if (isBlocked) {
      hudRefs.approveQuickBtn.textContent = `🛑拦(${runtime.blockedApprovalCount})`;
      hudRefs.approveQuickBtn.className = "icon-btn approve-blocked";
      hudRefs.dangerBox.style.display = "flex";
      hudRefs.dangerTitle.textContent = `🛑 命中高危词「${runtime.blockedApprovalKeyword}」已暂停自动点击`;
      hudRefs.dangerSnippet.textContent =
        runtime.blockedApprovalSnippet || "请在页面手动审查工具参数后允许或拒绝。";
    } else {
      hudRefs.approveQuickBtn.textContent = config.autoApproveTools
        ? `审✓(${runtime.approvalCount})`
        : "审×";
      hudRefs.approveQuickBtn.className = approveActiveHere
        ? "icon-btn approve-on"
        : "icon-btn";
      hudRefs.dangerBox.style.display = "none";
    }

    if (displayPhase === "DEADLOCKED") {
      hudRefs.deadlockBox.style.display = "flex";
      hudRefs.deadlockTitle.textContent = `🚨 会话死锁熔断 (连续 ${runtime.deadlockStrikes} 次零进展)`;
      hudRefs.deadlockDesc.textContent =
        runtime.deadlockReason || "建议点击下方「一键新开续接」自动带入当前进度。";
    } else {
      hudRefs.deadlockBox.style.display = "none";
    }

    if (displayPhase === "WAIT_REVIEW") {
      hudRefs.reviewBox.style.display = "flex";
      hudRefs.reviewTitle.textContent = `🔍 ${runtime.reviewReason || "待人工核验"}`;
    } else {
      hudRefs.reviewBox.style.display = "none";
      closeReviewModal();
    }

    if (runtime.silenceDeadlineAt > Date.now() && lockInfo.authorized && !isBlocked) {
      const total = Math.max(1500, Number(config.silenceMs) || 3500);
      const remain = Math.max(0, runtime.silenceDeadlineAt - Date.now());
      const pct = Math.min(100, Math.max(0, ((total - remain) / total) * 100));
      hudRefs.progressFill.style.width = `${pct.toFixed(0)}%`;
      hudRefs.progressFill.style.background = "#3b82f6";
    } else if (
      lockInfo.authorized &&
      !isBlocked &&
      displayPhase !== "WAIT_REVIEW" &&
      displayPhase !== "WAIT_APPROVAL" &&
      displayPhase !== "DEADLOCKED" &&
      displayPhase !== "USER_TYPING"
    ) {
      const isCompacting =
        displayPhase === "COMPACTING" || runtime.execSubstate === "COMPACTING";
      const idleSec = isCompacting
        ? (Date.now() - (runtime.compactingSinceAt || Date.now())) / 1000
        : (Date.now() - runtime.lastActivityAt) / 1000;
      const limit = isCompacting
        ? Math.max(90, Number(config.compactingStalledSec) || 240)
        : runtime.execSubstate === "TOOL_OR_THINKING"
        ? Math.max(60, Number(config.toolStalledSec) || 360)
        : Math.max(20, Number(config.stalledSec) || 75);
      const pct = Math.min(100, (idleSec / limit) * 100);
      hudRefs.progressFill.style.width = `${pct.toFixed(0)}%`;
      hudRefs.progressFill.style.background = isCompacting
        ? "#8b5cf6"
        : pct > 75
        ? "#ef4444"
        : runtime.execSubstate === "TOOL_OR_THINKING"
        ? "#06b6d4"
        : "#10b981";
    } else {
      hudRefs.progressFill.style.width = "0%";
    }

    if (!config.enabled) {
      hudRefs.toggleBtn.textContent = config.lockToSession ? "锁定启动" : "启动推进";
      hudRefs.toggleBtn.className = "btn primary";
    } else if (!lockInfo.authorized) {
      hudRefs.toggleBtn.textContent = "接管本页";
      hudRefs.toggleBtn.className = "btn takeover";
    } else {
      hudRefs.toggleBtn.textContent = "暂停推进";
      hudRefs.toggleBtn.className = "btn warn";
    }

    const netOk = runtime.browserOnline && runtime.probeOnline;
    const rttStr = runtime.probeRttMs ? ` · ${runtime.probeRttMs}ms` : "";
    hudRefs.connMetric.textContent = netOk ? `在线${rttStr}` : "网络异常";
    hudRefs.connMetric.style.color = netOk ? "#4ade80" : "#f87171";
    hudRefs.connSub.textContent = [
      runtime.swConnected ? "SW✓" : "SW×",
      runtime.webLockHeld ? "Lock✓" : "Lock×",
      runtime.audioLockRunning ? "Audio✓" : "Audio待"
    ].join(" ");

    const upCode = runtime.upstreamHttpStatus ? `(${runtime.upstreamHttpStatus})` : "";
    const subTag =
      runtime.execSubstate === "APPROVAL_BLOCKED"
        ? " · 🛑拦截"
        : runtime.execSubstate === "COMPACTING"
        ? " · 压缩"
        : runtime.execSubstate === "TOOL_OR_THINKING"
        ? " · 思考"
        : "";
    hudRefs.upstreamMetric.textContent = `${runtime.upstreamState}${upCode}${subTag}`;
    hudRefs.upstreamSub.textContent = `${(runtime.upstreamBytes / 1024).toFixed(
      1
    )}KB · 放行:${runtime.approvalCount}`;

    const tokLimit = Math.max(20000, Number(config.tokenHandoffLimit) || 110000);
    const tokPct = Math.min(100, Math.round((runtime.estTokens / tokLimit) * 100));
    hudRefs.ctxMetric.textContent = `U:${runtime.userTurns} / M:${runtime.modelTurns}`;
    hudRefs.ctxSub.textContent = `~${kTok} / ${Math.round(tokLimit / 1000)}k (${tokPct}%)`;
    hudRefs.tokFill.style.width = `${tokPct}%`;
    hudRefs.tokFill.style.background =
      tokPct >= 85 ? "#ef4444" : tokPct >= 60 ? "#f59e0b" : "#22c55e";

    if (config.mode === "queue") {
      hudRefs.progMetric.textContent = `队列 ${Math.min(
        config.queueIndex,
        steps.length
      )}/${steps.length} · 轮${runtime.replyCount}`;
    } else {
      hudRefs.progMetric.textContent = `循环 ${runtime.replyCount}/${config.maxReplies}`;
    }

    const activeRules = Array.isArray(config.branchRules)
      ? config.branchRules.filter((r) => r && r.enabled).length
      : 0;
    hudRefs.progSub.textContent = !runtime.convId
      ? "⚠️ 新对话(未落盘URL)"
      : config.enabled && !lockInfo.authorized
      ? "🔒 只读观测模式"
      : `${config.lockToSession ? "🔒已锁" : "全局"} · 规则:${activeRules}(中${
          runtime.branchHitCount
        })`;
  }

  // ==================== 10. 节流 MutationObserver & 生命周期看门狗 ====================
  function startDomObserver() {
    const hostEl = document.getElementById("gemini-watcher-hud-host");
    const observer = new MutationObserver((mutations) => {
      if (hostEl && mutations.every((m) => hostEl.contains(m.target))) return;
      runtime.lastMutationAt = Date.now();

      if (
        (shouldAutoApproveHere() || config.autoApproveBlacklistEnabled) &&
        mutations.some((m) => m.addedNodes && m.addedNodes.length > 0)
      ) {
        scheduleFastApprovalCheck(180);
      }

      if (!isSessionAuthorized() || runtime.phase === "DEADLOCKED") return;

      // 节流高频流式变更，大幅降低长对话流式渲染期间的 CPU 占用
      if (mutationThrottleTimer) return;
      mutationThrottleTimer = setTimeout(() => {
        mutationThrottleTimer = null;
        if (!isSessionAuthorized() || runtime.phase === "DEADLOCKED") return;

        if (isStopButtonVisible()) {
          if (
            runtime.phase !== "STREAMING" &&
            runtime.phase !== "THINKING" &&
            runtime.phase !== "COMPACTING"
          ) {
            setPhase("STREAMING", "检测到模型正在渲染输出...");
          }
        }

        if (
          runtime.phase !== "RECOVERING" &&
          runtime.phase !== "WAIT_REVIEW" &&
          runtime.phase !== "WAIT_APPROVAL" &&
          runtime.phase !== "COMPACTING" &&
          runtime.phase !== "USER_TYPING"
        ) {
          scheduleTurnEvaluation();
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
    lifecycleTickerId = setInterval(async () => {
      if (!isExtensionContextValid()) {
        handleExtensionContextInvalidated();
        return;
      }
      tickCounter += 1;
      scanConversationContext(false);

      if (shouldAutoApproveHere() || runtime.blockedApprovalKeyword) {
        tryPerformFastAutoApproval();
      }

      const sub = detectExecutionSubstate();
      runtime.execSubstate = sub.mode;

      if (tickCounter % 4 === 0) sendHeartbeat();
      if (tickCounter % 15 === 0) await checkBackendConnectivity();

      const authorized = isSessionAuthorized();

      // 若之前因用户打字而礼让，一旦用户清空或发出消息，立刻恢复调度
      if (authorized && runtime.phase === "USER_TYPING") {
        runtime.lastActivityAt = Date.now();
        if (!isUserActivelyComposingDraft()) {
          setPhase("IDLE", "用户输入已完成，恢复监控...");
          scheduleTurnEvaluation(2000);
        }
        renderHud();
        return;
      }

      if (sub.mode === "APPROVAL_BLOCKED") {
        runtime.lastActivityAt = Date.now();
        tryPerformFastAutoApproval();
        renderHud();
        return;
      }

      if (authorized && sub.mode === "APPROVAL") {
        runtime.lastActivityAt = Date.now();
        if (shouldAutoApproveHere()) {
          tryPerformFastAutoApproval();
        } else {
          const allText = (sub.allLabels || [sub.label]).join(" / ");
          if (runtime.phase !== "WAIT_APPROVAL") {
            setPhase("WAIT_APPROVAL", `等待点击工具授权 [${allText}] (已暂停超时刷新)`);
          }
          const notifySig = `${runtime.userTurns}:${allText}`;
          if (runtime.lastApprovalNotifiedSig !== notifySig) {
            runtime.lastApprovalNotifiedSig = notifySig;
            addLog("warn", `检测到工具授权挂起 [${allText}]，等待人工确认`);
            chrome.runtime.sendMessage({
              type: "NOTIFY_EVENT",
              title: "工具调用等待权限确认",
              message: `Gemini 页面正等待点击「${allText}」，看门狗已自动暂停刷新计时。`
            });
          }
        }
        renderHud();
        return;
      } else if (
        runtime.phase === "WAIT_APPROVAL" &&
        sub.mode !== "APPROVAL" &&
        sub.mode !== "APPROVAL_BLOCKED"
      ) {
        runtime.blockedApprovalKeyword = "";
        runtime.blockedApprovalSnippet = "";
        addLog("ok", "工具授权弹窗已人工处理完毕，恢复监控");
        runtime.lastActivityAt = Date.now();
        if (authorized) {
          setPhase("THINKING", "工具已处理，继续监控执行中...");
          scheduleTurnEvaluation(2500);
        } else {
          setPhase("PAUSED", "监控已暂停");
        }
      }

      if (authorized && sub.mode === "COMPACTING" && runtime.phase !== "DEADLOCKED") {
        if (!runtime.compactingSinceAt) {
          runtime.compactingSinceAt = Date.now();
          addLog("info", `检测到上下文压缩 (${sub.label})，已启用防误刷新保护`);
        }
        runtime.compactionGraceUntil = Date.now() + 10000;
        runtime.lastActivityAt = Date.now();
        const compactSec = (Date.now() - runtime.compactingSinceAt) / 1000;
        const compactLimit = Math.max(90, Number(config.compactingStalledSec) || 240);
        if (runtime.phase !== "COMPACTING") {
          setPhase("COMPACTING", `上下文压缩中 (${sub.label})，防刷新保护已开启...`);
        }
        if (compactSec >= compactLimit) {
          runtime.compactingSinceAt = Date.now();
          await handleDetectedError(
            `上下文压缩持续卡死超过 ${Math.round(compactSec)}s`,
            null,
            { isStall: true, compactionTimedOut: true }
          );
        }
        renderHud();
        return;
      } else if (runtime.phase === "COMPACTING" && sub.mode !== "COMPACTING") {
        runtime.compactingSinceAt = 0;
        runtime.compactionGraceUntil = Date.now() + 10000;
        runtime.lastActivityAt = Date.now();
        addLog("ok", "上下文压缩已完成，进入 10s 稳定缓冲期");
        if (authorized) {
          setPhase("THINKING", "上下文压缩完毕，等待模型继续输出...");
          scheduleTurnEvaluation(3500);
        } else {
          setPhase("PAUSED", "上下文压缩完毕");
        }
      }

      if (
        authorized &&
        runtime.phase !== "NET_JITTER" &&
        runtime.phase !== "RECOVERING" &&
        runtime.phase !== "COMPLETED" &&
        runtime.phase !== "WAIT_REVIEW" &&
        runtime.phase !== "WAIT_APPROVAL" &&
        runtime.phase !== "DEADLOCKED" &&
        runtime.phase !== "COMPACTING" &&
        runtime.phase !== "USER_TYPING"
      ) {
        const idleSec = (Date.now() - runtime.lastActivityAt) / 1000;
        const stallLimit =
          sub.mode === "TOOL_OR_THINKING"
            ? Math.max(60, Number(config.toolStalledSec) || 360)
            : Math.max(20, Number(config.stalledSec) || 75);

        const inCompactionGrace = Date.now() < runtime.compactionGraceUntil;
        const bannerErr = inCompactionGrace ? "" : detectPageErrorBanner();
        if (bannerErr && runtime.phase !== "SENDING") {
          await handleDetectedError(`检测到报错提示: ${bannerErr}`);
          return;
        }

        const isWaitingTurn =
          runtime.awaitingReplyForTurn ||
          runtime.phase === "WAITING_UPSTREAM" ||
          runtime.phase === "STREAMING" ||
          runtime.phase === "THINKING" ||
          runtime.userTurns > runtime.modelTurns ||
          isStopButtonVisible();

        if (isWaitingTurn && idleSec >= stallLimit) {
          runtime.lastActivityAt = Date.now();
          await handleDetectedError(
            `${
              sub.mode === "TOOL_OR_THINKING" ? "工具/思考长任务" : "上游响应"
            }停滞无新输出超过 ${Math.round(idleSec)}s`,
            null,
            { isStall: true }
          );
          return;
        }
      }

      renderHud();
    }, 1000);
  }

  // ==================== 11. 配置同步、云端规则热生效与消息监听 ====================
  function applyRemoteRulesCache(cache) {
    if (cache && cache.rules) {
      activeRemoteRules = mergeRemoteRules(cache.rules);
    }
  }

  function applyGitHubUpdateState(upd) {
    githubHasUpdate = Boolean(upd && upd.hasUpdate);
    githubRemoteVersion = (upd && upd.remoteVersion) || "";
    renderHud();
  }

  function initConfigSync() {
    chrome.storage.local.get(null, async (rawSaved) => {
      const { config: migrated, patch } = migrateConfig(rawSaved);
      if (Object.keys(patch).length > 0) {
        chrome.storage.local.set(patch);
      }
      config = migrated;
      if (rawSaved && rawSaved.remoteRulesCache) {
        applyRemoteRulesCache(rawSaved.remoteRulesCache);
      }
      if (rawSaved && rawSaved.githubUpdateState) {
        applyGitHubUpdateState(rawSaved.githubUpdateState);
      }

      try {
        const idRes = await chrome.runtime.sendMessage({ type: "GET_TAB_IDENTITY" });
        if (idRes && idRes.ok && idRes.tabId) runtime.tabId = idRes.tabId;
      } catch (_) {}

      const initialConv = extractConversationId();
      if (initialConv) await hydrateConvState(initialConv);

      scanConversationContext(true);
      const lockInfo = getSessionLockStatus();
      if (config.enabled) {
        if (lockInfo.authorized) {
          setPhase("IDLE", "监控已锁定本会话，正在评估状态...");
          ensureSilentAudioKeepAlive();
        } else {
          setPhase("OBSERVE_ONLY", lockInfo.reason);
        }
      } else {
        setPhase(
          "PAUSED",
          config.autoApproveTools && config.autoApproveWhenPaused
            ? "自动追问已暂停（自动审批+高危黑名单仍守护中）"
            : "监控已暂停（遥测面板仍实时更新）"
        );
      }
      renderHud();

      if (shouldAutoApproveHere()) scheduleFastApprovalCheck(300);

      await consumePendingHandoffIfAny();
      await attemptPostReloadRecovery();
      if (isSessionAuthorized() && runtime.phase === "IDLE") {
        scheduleTurnEvaluation(2000);
      }
    });

    chrome.storage.onChanged.addListener((changes) => {
      for (const k of Object.keys(changes)) {
        if (k in DEFAULT_CONFIG) {
          config[k] = changes[k].newValue;
        }
      }

      if (changes.remoteRulesCache && changes.remoteRulesCache.newValue) {
        applyRemoteRulesCache(changes.remoteRulesCache.newValue);
        addLog("ok", "已热更新云端选择器与规则配置");
      }
      if (changes.githubUpdateState) {
        applyGitHubUpdateState(changes.githubUpdateState.newValue);
      }

      if (
        changes.autoApproveTools ||
        changes.autoApproveBlacklistEnabled ||
        changes.autoApproveBlacklist
      ) {
        scheduleFastApprovalCheck(100);
      }

      const authorized = isSessionAuthorized();
      if (
        changes.audioKeepAlive ||
        changes.boundTabId ||
        changes.boundConvId ||
        changes.lockToSession
      ) {
        if (authorized && config.audioKeepAlive) ensureSilentAudioKeepAlive();
        else stopSilentAudioKeepAlive();
      }

      if (changes.enabled || changes.boundTabId || changes.boundConvId) {
        if (config.enabled && authorized) {
          runtime.lastActivityAt = Date.now();
          runtime.consecutiveBranchHits = 0;
          ensureSilentAudioKeepAlive();
          addLog("ok", "当前会话已激活为主推进目标");
          if (
            runtime.phase === "PAUSED" ||
            runtime.phase === "OBSERVE_ONLY" ||
            runtime.phase === "DEADLOCKED"
          ) {
            runtime.deadlockStrikes = 0;
            runtime.deadlockReason = "";
            setPhase("IDLE", "已锁定本会话，正在检查当前对话轮次...");
            scheduleTurnEvaluation(1500);
          }
        } else if (config.enabled && !authorized) {
          clearSilenceTimer();
          runtime.awaitingReplyForTurn = false;
          stopSilentAudioKeepAlive();
          setPhase("OBSERVE_ONLY", getSessionLockStatus().reason);
        } else {
          clearSilenceTimer();
          runtime.awaitingReplyForTurn = false;
          stopSilentAudioKeepAlive();
          addLog("warn", "已暂停自动追问");
          if (runtime.phase !== "DEADLOCKED") {
            setPhase(
              "PAUSED",
              config.autoApproveTools && config.autoApproveWhenPaused
                ? "自动追问已暂停（自动审批+高危黑名单仍守护中）"
                : "自动推进已暂停"
            );
          }
        }
      }
      renderHud();
    });

    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.action) return;

      if (msg.action === "GET_TELEMETRY") {
        scanConversationContext(false);
        sendResponse({ ok: true, telemetry: buildTelemetrySummary() });
        return false;
      }

      if (msg.action === "TOGGLE_WATCHER") {
        handleToggleWatcherAction().then(() => sendResponse({ ok: true }));
        return true;
      }

      if (msg.action === "TOGGLE_HUD") {
        toggleHudCollapsed();
        sendResponse({ ok: true });
        return false;
      }

      if (msg.action === "STEP_NOW") {
        executeManualSingleStep().then((res) => sendResponse(res));
        return true;
      }

      if (msg.action === "MOUNT_TOOLS_NOW") {
        executeManualMountTools().then((res) => sendResponse(res));
        return true;
      }

      if (msg.action === "REVIEW_APPROVE") {
        approveReviewAndContinue(msg.note || "").then(() =>
          sendResponse({ ok: true })
        );
        return true;
      }

      if (msg.action === "REVIEW_REJECT") {
        rejectReviewAndHold(msg.note || "").then(() => sendResponse({ ok: true }));
        return true;
      }

      if (msg.action === "REVIEW_PAUSE_ONLY") {
        pauseOnlyFromReview().then(() => sendResponse({ ok: true }));
        return true;
      }

      if (msg.action === "OPEN_REVIEW_MODAL") {
        if (runtime.phase === "WAIT_REVIEW") {
          openReviewModal();
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false, reason: "not in WAIT_REVIEW" });
        }
        return false;
      }

      if (msg.action === "BIND_HERE") {
        bindAndEnableThisSession(Boolean(msg.enable ?? config.enabled)).then(() =>
          sendResponse({ ok: true })
        );
        return true;
      }

      if (msg.action === "RESET_COUNTERS") {
        runtime.replyCount = 0;
        runtime.approvalCount = 0;
        runtime.blockedApprovalCount = 0;
        runtime.blockedApprovalKeyword = "";
        runtime.blockedApprovalSnippet = "";
        runtime.mainStepSentCount = 0;
        runtime.reloadCount = 0;
        runtime.localRetryCount = 0;
        runtime.deadlockStrikes = 0;
        runtime.deadlockReason = "";
        runtime.lastStallProgressFp = "";
        runtime.branchHitCount = 0;
        runtime.consecutiveBranchHits = 0;
        runtime.handoffSentWaitingFinal = false;
        runtime.lastMatchedRuleName = "";
        runtime.awaitingReplyForTurn = false;
        runtime.lastModelSignature = "";
        addLog("info", "已重置当前会话计数器与分支状态");
        renderHud();
        sendResponse({ ok: true });
        return false;
      }

      if (msg.action === "GET_DEADLOCK_HANDOFF" || msg.action === "GET_SESSION_HANDOFF") {
        sendResponse({
          ok: true,
          text: buildCurrentHandoffText(msg.reason || "长对话冷启动续接")
        });
        return false;
      }

      if (msg.action === "CLEAR_DEADLOCK") {
        clearDeadlockState();
        sendResponse({ ok: true });
        return false;
      }

      if (msg.action === "EXPORT_LOGS") {
        sendResponse({
          ok: true,
          logs: runtime.logs,
          telemetry: buildTelemetrySummary()
        });
        return false;
      }
    });
  }

  // ==================== 启动入口 ====================
  mountHud();
  installEditorComfortListeners();
  acquireWebLock();
  acquireScreenWakeLock();
  connectBackgroundPort();
  addLog("info", "GeminiWatcher v2.0.0 已就绪 (防抢输入 + 零卡顿扫描 + GitHub自更新)");
  initConfigSync();
  startDomObserver();
  startLifecycleTicker();
})();
