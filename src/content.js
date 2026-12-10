/**
 * GeminiWatcher v1.2.4 Content Engine & Shadow-DOM Telemetry HUD
 *
 * 核心能力：
 * 1. 工具调用弹窗优先级自动审批 + 高危操作黑名单熔断拦截 (High-Risk Blacklist Guard)：
 *    - 约 180ms 极速响应，按「始终允许 > 允许 > 允许一次」打分选优
 *    - 在点击前提取授权弹窗/卡片上下文描述（工具名、参数、路径），一旦命中 delete_file、删除、覆盖、rm -rf、D:\BlueMS 等黑名单特征，
 *      立即中止自动点击、切换为高危拦截挂起态、冻结超时刷新看门狗并推送最高优先级桌面告警！
 * 2. 单会话锁定隔离 (Per-Tab / convId Binding) + 四重防休眠 (Anti-Sleep)
 * 3. 上下文压缩防误刷新保护 (COMPACTING) + 无限等待/会话死锁熔断 (DEADLOCKED) 与一键续接单
 * 4. 上下文用户核验自动暂停与居中提示框 (WAIT_REVIEW Modal) + 工具/思考态长超时保护 (THINKING) + 分作用域/豁免词分支路由 + M0 铁律周期锚点与高水位归档
 */
(() => {
  if (window.__GEMINI_WATCHER_CONTENT_ACTIVE__) return;
  window.__GEMINI_WATCHER_CONTENT_ACTIVE__ = true;

  const {
    DEFAULT_CONFIG,
    GENERAL_BRANCH_RULES,
    DEFAULT_APPROVAL_BLACKLIST_GENERAL,
    DEFAULT_APPROVAL_BLACKLIST_M0,
    DEFAULT_USER_VERIFICATION_KEYWORDS,
    classifyApprovalLabel,
    checkApprovalBlacklist,
    parseCommaTerms,
    renderTemplateVars,
    evaluateScopedBranchRules,
    detectCompactionText,
    isErrorBannerText,
    detectUserVerificationPrompt,
    parseAutoMountTools
  } = globalThis.GW_SHARED;

  let config = { ...DEFAULT_CONFIG };

  const runtime = {
    tabId: null,
    // PAUSED | OBSERVE_ONLY | IDLE | STREAMING | THINKING | COMPACTING | SILENCE_WAIT | SENDING | WAITING_UPSTREAM | WAIT_APPROVAL | WAIT_REVIEW | NET_JITTER | RECOVERING | DEADLOCKED | COMPLETED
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

    // 人工核验检查点状态
    reviewReason: "",
    reviewExcerpt: "",
    reviewPendingSig: "",
    reviewModalDismissed: false,
    lastReviewedSignature: "",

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
  let audioCtx = null;
  let wakeLockSentinel = null;

  // ==================== 工具函数（Trusted-Types 安全 DOM 构造器） ====================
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

  function addLog(level, text) {
    const now = new Date();
    const time = now.toTimeString().slice(0, 8);
    runtime.logs.unshift({ time, level, text });
    if (runtime.logs.length > 35) runtime.logs.length = 35;
    renderLogs();
  }

  function parseQueueSteps(queueText) {
    if (!queueText || !queueText.trim()) return [];
    if (queueText.includes("\n---")) {
      return queueText
        .split(/\n---+\n?/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return queueText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function hashSignature(count, text) {
    const clean = (text || "").trim();
    if (!clean) return "";
    const head = clean.slice(0, 48);
    const tail = clean.slice(-64);
    return `${count}:${clean.length}:${head}::${tail}`;
  }

  function extractConversationId() {
    const m = location.pathname.match(/\/app\/([a-zA-Z0-9_-]+)/);
    return m ? m[1] : "";
  }

  // ==================== 单会话锁定判定 (Per-Tab & convId Scope Isolation) ====================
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

  // ==================== 1. 工具授权按钮优先级扫描、上下文提取与高危黑名单拦截 ====================
  const EXCLUDED_APPROVAL_CONTAINERS =
    "#gemini-watcher-hud-host, nav, aside, [role='navigation'], bard-sidenav, side-nav, conversations-list, user-query, pre, code, code-block, rich-textarea";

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
        if (txt.length >= 8) {
          return txt.slice(0, 2800);
        }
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

      if (raw.length >= 20) {
        bestText = raw;
      }

      if (tag === "model-response") break;
      cur = cur.parentElement;
    }

    return bestText;
  }

  function collectCandidateButtons(rootNode, outList) {
    if (!rootNode || !rootNode.querySelectorAll) return;
    const nodes = rootNode.querySelectorAll("button, [role='button']");
    for (const node of nodes) {
      outList.push(node);
    }
    const allEls = rootNode.querySelectorAll("*");
    for (const el of allEls) {
      if (el.id === "gemini-watcher-hud-host") continue;
      if (el.shadowRoot) {
        collectCandidateButtons(el.shadowRoot, outList);
      }
    }
  }

  function findBestApprovalCandidate() {
    const rawButtons = [];
    collectCandidateButtons(document.body, rawButtons);
    if (!rawButtons.length) return null;

    const priorityMode = config.autoApprovePriority || "always_first";
    const candidates = [];
    const now = Date.now();

    for (const btn of rawButtons) {
      if (btn.closest && btn.closest(EXCLUDED_APPROVAL_CONTAINERS)) continue;
      if (!isButtonActuallyVisible(btn)) continue;

      const lastClickedTs =
        Number(btn.dataset && btn.dataset.gwApprovedTs) || 0;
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

    if (!candidates.length) return null;

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const cardContext = extractApprovalCardContext(best.button);

    return {
      best,
      allLabels: candidates.map((c) => c.label),
      cardContext
    };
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
    const found = findBestApprovalCandidate();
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
            message: `检测到敏感词「${blCheck.matched}」，已暂停自动点击「${best.label}」，请切回页面人工审查：\n${blCheck.snippet}`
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

  // ==================== 2. 多重防休眠保活层 (Multi-Layer Anti-Sleep) ====================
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

  function connectBackgroundPort() {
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
        setTimeout(connectBackgroundPort, 2000);
      });
    } catch (_) {
      runtime.swConnected = false;
      setTimeout(connectBackgroundPort, 3000);
    }
  }

  function sendHeartbeat() {
    if (!port) connectBackgroundPort();
    if (!port) return;
    try {
      port.postMessage({
        type: "HEARTBEAT",
        telemetry: buildTelemetrySummary()
      });
    } catch (_) {
      runtime.swConnected = false;
    }
  }

  // ==================== 3. DOM 语义、思考/工具态与分作用域文本扫描 ====================
  function queryUserElements() {
    const primary = document.querySelectorAll("user-query");
    if (primary.length) return Array.from(primary);
    return Array.from(
      document.querySelectorAll(".user-query-container, [data-test-id='user-query']")
    );
  }

  function queryModelElements() {
    const primary = document.querySelectorAll("model-response");
    if (primary.length) return Array.from(primary);
    return Array.from(
      document.querySelectorAll(".response-container, message-content")
    );
  }

  function findStopButton() {
    const candidates = document.querySelectorAll(
      'button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop'
    );
    for (const el of candidates) {
      if (el && isButtonActuallyVisible(el)) return el;
    }
    const matStop = document.querySelector(
      'button mat-icon[data-mat-icon-name="stop"]'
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
    if (stopIcon && stopIcon.offsetParent !== null) return true;
    return false;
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
    const selectors = [
      "mat-snack-bar-container",
      "simple-snack-bar",
      "[role='status']",
      "[aria-live='polite']",
      "[aria-live='assertive']",
      "[data-test-id*='compact' i]",
      "[class*='compact' i]",
      "[class*='summariz' i]",
      "model-thoughts",
      "thought-view",
      ".thought-container"
    ];

    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      for (const node of nodes) {
        if (!node || node.offsetParent === null) continue;
        if (
          node.closest &&
          node.closest("#gemini-watcher-hud-host, user-query, pre, code")
        ) {
          continue;
        }
        const txt = (node.innerText || node.textContent || "").trim();
        const hit = detectCompactionText(txt);
        if (hit) {
          return { active: true, label: hit };
        }
      }
    }

    const models = queryModelElements();
    if (models.length) {
      const lastModel = models[models.length - 1];
      const txt = (lastModel.innerText || lastModel.textContent || "").trim();
      if (txt.length > 0 && txt.length < 260) {
        const hit = detectCompactionText(txt);
        if (hit) {
          return { active: true, label: hit };
        }
      }
    }

    return { active: false, label: "" };
  }

  function detectExecutionSubstate() {
    const approvalFound = findBestApprovalCandidate();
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
    const lastModel = models.length ? models[models.length - 1] : document.body;

    const thoughtNodes = document.querySelectorAll(
      "model-thoughts, thought-view, [data-test-id*='thought' i], .thought-container"
    );
    let totalThoughtChars = 0;
    for (const tn of thoughtNodes) {
      totalThoughtChars += (tn.innerText || "").length;
    }
    if (totalThoughtChars !== runtime.lastThoughtsLength) {
      runtime.lastThoughtsLength = totalThoughtChars;
      runtime.lastActivityAt = Date.now();
    }

    const activeSpinners = lastModel
      ? lastModel.querySelectorAll(
          "mat-spinner, mat-progress-spinner, mat-progress-bar, [role='progressbar']"
        )
      : [];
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

  function extractLatestScopedTexts() {
    const models = queryModelElements();
    if (!models.length) {
      return { full: "", strip_code: "", code_only: "", tail_only: "" };
    }
    const lastEl = models[models.length - 1];
    const cloneFull = lastEl.cloneNode(true);
    cloneFull
      .querySelectorAll(
        "model-thoughts, thought-view, [data-test-id*='thought' i], .thought-container"
      )
      .forEach((n) => n.remove());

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

    return { full, strip_code, code_only, tail_only };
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
    const selectors = [
      'button[aria-label*="Retry" i]',
      'button[aria-label*="Try again" i]',
      'button[aria-label*="Regenerate" i]',
      'button[aria-label*="重试"]',
      'button[aria-label*="重試"]',
      'button[aria-label*="重新生成"]'
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && isButtonActuallyVisible(btn)) return btn;
    }
    return null;
  }

  function detectPageErrorBanner() {
    const snacks = document.querySelectorAll(
      "mat-snack-bar-container, simple-snack-bar, .error-banner"
    );
    for (const snack of snacks) {
      if (!snack || snack.offsetParent === null) continue;
      if (snack.closest && snack.closest("#gemini-watcher-hud-host")) continue;
      const txt = (snack.innerText || "").trim();
      if (isErrorBannerText(txt)) {
        return txt.slice(0, 80);
      }
    }
    const models = queryModelElements();
    if (models.length) {
      const lastTxt = (models[models.length - 1].innerText || "").trim();
      if (lastTxt.length > 0 && lastTxt.length < 200 && isErrorBannerText(lastTxt)) {
        return lastTxt.slice(0, 80);
      }
    }
    return "";
  }

  function scanConversationContext() {
    const currentId = extractConversationId();
    if (
      runtime.lastObservedConvId &&
      currentId &&
      runtime.lastObservedConvId !== currentId
    ) {
      addLog("info", `检测到会话路由切换 (${currentId.slice(0, 8)})`);
      runtime.awaitingReplyForTurn = false;
      runtime.consecutiveBranchHits = 0;
    }
    runtime.convId = currentId;
    if (currentId) runtime.lastObservedConvId = currentId;

    const users = queryUserElements();
    const models = queryModelElements();

    runtime.userTurns = users.length;
    runtime.modelTurns = models.length;

    let chars = 0;
    for (const u of users) chars += (u.innerText || "").length;
    for (const m of models) chars += (m.innerText || "").length;

    runtime.totalChars = chars;
    runtime.estTokens = Math.round(chars / 1.6);

    if (users.length) {
      const uTxt = (users[users.length - 1].innerText || "").trim();
      runtime.latestUserPreview = uTxt.slice(-100);
    } else {
      runtime.latestUserPreview = "";
    }

    const scoped = extractLatestScopedTexts();
    if (models.length) {
      const mTxt = scoped.full;
      const prevLen = runtime.latestModelChars;
      runtime.latestModelChars = mTxt.length;
      runtime.latestModelPreview = mTxt.replace(/\s+/g, " ").slice(-140);

      const vis = detectVisualArtifactInLatestTurn(mTxt);
      runtime.latestHasVisualArtifact = vis.found;
      runtime.latestVisualSummary = vis.summary;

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
    const steps = parseQueueSteps(config.queueText);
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

  // ==================== 4. 输入框注入与发送控制 ====================
  function findEditor() {
    return document.querySelector(
      'rich-textarea div.ql-editor[contenteditable="true"], rich-textarea div[contenteditable="true"], div[role="textbox"][contenteditable="true"]'
    );
  }

  function findSendButton() {
    const selectors = [
      "button.send-button",
      'button[aria-label*="Send" i]:not([aria-label*="Stop" i])',
      'button[aria-label*="发送"]',
      'button[aria-label*="傳送"]'
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && isButtonActuallyVisible(btn)) return btn;
    }
    return null;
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
        if (!el || el.closest("#gemini-watcher-hud-host") || el.closest("#gemini-watcher-review-modal-host")) {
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
        if (firstLineLower === targetLower || txtLower === targetLower || txtLower === `@${targetLower}`) {
          exactMatch = el;
          break;
        }
        if (!partialMatch && (txtLower.includes(targetLower) || targetLower.includes(firstLineLower))) {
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

      // 等待 Gemini 原生 @提及菜单弹出并点选对应工具芯片
      let clickedChip = false;
      const deadline = Date.now() + 420;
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
  }

  async function tryPrefillToolsForManualTurn() {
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
        addLog("info", `已为当前轮次自动预填挂载工具: ${mounted.map((t) => "@" + t).join(" ")}`);
      }
    } finally {
      runtime.isMountingToolsLock = false;
    }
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

      setPhase(
        "SENDING",
        statusPrefix
          ? `${statusPrefix} · 正在写入指令...`
          : "正在写入指令并触发发送..."
      );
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

      // 自动挂载配置的 @工具 / MCP 扩展（避免每轮手动 @）
      const toolsToMount = getToolsToMountNow(false).filter(
        (t) => !String(promptText || "").toLowerCase().includes(`@${t.toLowerCase()}`)
      );
      if (toolsToMount.length) {
        const mounted = await mountToolsIntoEditor(editor, toolsToMount, false);
        if (mounted.length) {
          addLog("info", `本轮已自动挂载工具: ${mounted.map((t) => "@" + t).join(" ")}`);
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

      await new Promise((r) => setTimeout(r, 380));

      const sendBtn = findSendButton();
      if (sendBtn) {
        sendBtn.click();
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
      }, 800);
    }
  }

  // ==================== 5. 人工核验检查点 (WAIT_REVIEW) 审批闭环 & 居中弹窗 ====================
  let reviewModalRefs = null;

  function playReviewAlertChime() {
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
        gain.gain.exponentialRampToValueAtTime(0.06, now + idx * 0.14 + 0.02);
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
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(2, 6, 23, 0.72);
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
        border: 1px solid rgba(245, 158, 11, 0.72);
        border-radius: 14px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(251, 191, 36, 0.16);
        overflow: hidden;
      }
      .modal-hdr {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 13px 16px;
        background: linear-gradient(90deg, rgba(120, 53, 15, 0.72), rgba(30, 41, 59, 0.92));
        border-bottom: 1px solid rgba(245, 158, 11, 0.35);
      }
      .modal-title {
        font-size: 14px;
        font-weight: 800;
        color: #fde68a;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .close-btn {
        background: rgba(15, 23, 42, 0.7);
        color: #cbd5e1;
        border: 1px solid rgba(148, 163, 184, 0.32);
        border-radius: 7px;
        padding: 4px 10px;
        font-size: 11.5px;
        cursor: pointer;
      }
      .close-btn:hover { background: #1e293b; color: #fff; }
      .modal-body {
        padding: 14px 16px;
        display: flex;
        flex-direction: column;
        gap: 10px;
        overflow-y: auto;
      }
      .reason-pill {
        font-size: 12px;
        font-weight: 700;
        color: #fcd34d;
        background: rgba(120, 53, 15, 0.35);
        border: 1px solid rgba(245, 158, 11, 0.45);
        border-radius: 8px;
        padding: 7px 10px;
        line-height: 1.45;
      }
      .excerpt-label {
        font-size: 11px;
        font-weight: 600;
        color: #94a3b8;
        margin-bottom: 4px;
      }
      .excerpt-box {
        background: rgba(2, 6, 23, 0.78);
        border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 8px;
        padding: 10px 12px;
        font-size: 12px;
        color: #e2e8f0;
        line-height: 1.55;
        max-height: 200px;
        overflow-y: auto;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .note-input {
        width: 100%;
        box-sizing: border-box;
        min-height: 64px;
        resize: vertical;
        background: rgba(15, 23, 42, 0.92);
        color: #f8fafc;
        border: 1px solid rgba(245, 158, 11, 0.45);
        border-radius: 8px;
        padding: 8px 10px;
        font-size: 12px;
        font-family: inherit;
        line-height: 1.45;
      }
      .note-input:focus {
        outline: none;
        border-color: #fbbf24;
        box-shadow: 0 0 0 2px rgba(251, 191, 36, 0.22);
      }
      .hint {
        font-size: 11px;
        color: #94a3b8;
        line-height: 1.45;
      }
      .modal-ftr {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        padding: 12px 16px;
        background: rgba(15, 23, 42, 0.96);
        border-top: 1px solid rgba(148, 163, 184, 0.16);
      }
      .mbtn {
        padding: 8px 12px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        border: 1px solid rgba(148, 163, 184, 0.3);
        background: #1e293b;
        color: #e2e8f0;
      }
      .mbtn:hover { background: #334155; }
      .mbtn.pass {
        flex: 1.4;
        background: #15803d;
        border-color: #22c55e;
        color: #fff;
      }
      .mbtn.pass:hover { background: #16a34a; }
      .mbtn.reject {
        flex: 1;
        background: #b45309;
        border-color: #f59e0b;
        color: #fff;
      }
      .mbtn.reject:hover { background: #d97706; }
      .mbtn.ghost {
        background: transparent;
        color: #94a3b8;
      }
      .mbtn.ghost:hover { background: rgba(148, 163, 184, 0.14); color: #f8fafc; }
    `;

    const reasonPill = h("div", { className: "reason-pill" }, "");
    const excerptBox = h("div", { className: "excerpt-box" }, "");
    const noteInput = h("textarea", {
      className: "note-input",
      placeholder:
        "可选：输入你的核验结果或修改意见（留空点「确认已处理 · 继续推进」将直接按主线继续；填写后点「打回重修」则原地要求修正）"
    });
    ["keydown", "keyup", "keypress"].forEach((evt) => {
      noteInput.addEventListener(evt, (e) => {
        if (evt === "keydown" && e.key === "Escape") {
          dismissReviewModalToHud();
        }
        e.stopPropagation();
      });
    });

    const closeBtn = h(
      "button",
      {
        className: "close-btn",
        title: "暂时隐藏弹窗去查看页面内容（仍保持暂停，可在右下角 HUD 重新打开）",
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
        title: "关闭弹窗并保持暂停，由你在页面手动输入回复",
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
          "自动推进与超时刷新看门狗均已冻结。你可以先点右上角「暂隐去查看页面」核对页面内容，再回右下角 HUD 或此处确认继续。"
        )
      ),
      h("div", { className: "modal-ftr" }, passBtn, rejectBtn, pauseOnlyBtn)
    );

    const backdrop = h("div", { className: "backdrop" }, modal);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) {
        dismissReviewModalToHud();
      }
    });

    shadow.appendChild(style);
    shadow.appendChild(backdrop);
    document.documentElement.appendChild(host);

    reviewModalRefs = {
      host,
      reasonPill,
      excerptBox,
      noteInput
    };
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
    if (reviewModalRefs) {
      reviewModalRefs.host.style.display = "none";
    }
  }

  function dismissReviewModalToHud() {
    runtime.reviewModalDismissed = true;
    closeReviewModal();
    if (hudCollapsed && hudRefs && hudRefs.panel) {
      hudCollapsed = false;
      hudRefs.panel.classList.remove("collapsed");
    }
    addLog("info", "已暂隐核验弹窗，页面仍处于暂停核验状态（可随时在 HUD 确认继续）");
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
    if (config.reviewModalPopupEnabled !== false) {
      openReviewModal();
    }
    playReviewAlertChime();
    chrome.runtime.sendMessage({
      type: "NOTIFY_EVENT",
      priority: 2,
      title: "上下文提示需要用户核验 · 已暂停推进",
      message: `${reason}。请在页面弹出的核验提示框中处理并确认后继续。`
    });
  }

  async function pauseOnlyFromReview() {
    if (runtime.reviewPendingSig) {
      runtime.lastReviewedSignature = runtime.reviewPendingSig;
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
      const steps = parseQueueSteps(config.queueText);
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
        stepLabel += " +铁律锚点";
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
      !isStopButtonVisible()
    ) {
      setPhase("SILENCE_WAIT", `流静默确认中 (${(delay / 1000).toFixed(1)}s)...`);
    }

    silenceTimer = setTimeout(evaluateTurnAndAdvance, delay);
  }

  async function evaluateTurnAndAdvance() {
    runtime.silenceDeadlineAt = 0;

    if (tryPerformFastAutoApproval()) {
      return;
    }

    const lockInfo = getSessionLockStatus();
    if (!lockInfo.authorized) {
      if (config.enabled) {
        setPhase("OBSERVE_ONLY", lockInfo.reason);
      }
      return;
    }

    if (runtime.phase === "WAIT_REVIEW" || runtime.phase === "DEADLOCKED") return;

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

    const scopedTexts = scanConversationContext();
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
      if (runtime.awaitingReplyForTurn) {
        setPhase("WAITING_UPSTREAM", "等待首轮上游响应...");
      } else {
        setPhase("IDLE", "会话已锁定，等待首轮对话开启...");
      }
      return;
    }

    const sig = hashSignature(runtime.modelTurns, latestModelText);
    if (sig === runtime.lastModelSignature) {
      if (runtime.awaitingReplyForTurn) {
        setPhase("WAITING_UPSTREAM", "已发送指令，等待上游响应流启动...");
      } else {
        setPhase("IDLE", "本轮已处理，等待新变化");
      }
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
        `高水位归档交接已完成 (${Math.round(runtime.estTokens / 1000)}k Tok)，请开新会话续接`
      );
      addLog("ok", "AGENTS.md 归档与冷启动交接摘要已生成，自动优雅停机");
      await chrome.storage.local.set({ enabled: false });
      chrome.runtime.sendMessage({
        type: "NOTIFY_EVENT",
        title: "高 Token 水位归档完成，已优雅停机",
        message: `已完成阶段归档（当前停在队列第 ${(Number(config.queueIndex) || 0) + 1} 步），请复制交接单开启新窗口续接。`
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
      const verifyHit = detectUserVerificationPrompt(
        scopedTexts,
        config.userVerificationKeywords || DEFAULT_USER_VERIFICATION_KEYWORDS
      );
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
        addLog(
          "info",
          `规则 [${ex.ruleName}] 命中成功豁免词 "${ex.exemptedBy}"，自动放行`
        );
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
              `分支 [${branchMatch.ruleName}] 连续原地修正达 ${maxHold} 次上限，已暂停防死循环`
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
            `命中 [${branchMatch.ruleName}] ("${branchMatch.matched}") -> 发送分支模板并推进步骤`
          );
          const sent = await injectAndSendPrompt(branchMatch.prompt, label);
          if (sent) {
            runtime.replyCount += 1;
            runtime.mainStepSentCount += 1;
            runtime.branchHitCount += 1;
            runtime.consecutiveBranchHits = 0;
            if (config.mode === "queue") {
              const steps = parseQueueSteps(config.queueText);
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
          const steps = parseQueueSteps(config.queueText);
          const targetIdx = Math.max(
            0,
            Math.min(Math.max(0, steps.length - 1), branchMatch.targetStep - 1)
          );
          const label = `分支跳至第${targetIdx + 1}步:${branchMatch.ruleName}`;
          addLog(
            "warn",
            `命中 [${branchMatch.ruleName}] -> 发送模板并跳转队列至第 ${
              targetIdx + 1
            } 步`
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

  // ==================== 7. 异常重试、上下文压缩防误刷新与会话死锁熔断 ====================
  function buildDeadlockHandoffText() {
    const steps = parseQueueSteps(config.queueText);
    const stepInfo =
      config.mode === "queue"
        ? `队列进度: 第 ${Math.min((Number(config.queueIndex) || 0) + 1, Math.max(1, steps.length))}/${steps.length} 步`
        : `循环进度: 第 ${runtime.replyCount}/${config.maxReplies} 轮`;
    const lastPrompt = (runtime.lastSentPrompt || "").trim().slice(0, 600);
    const lastReply = (runtime.latestModelPreview || "").trim().slice(0, 400);
    return [
      "【GeminiWatcher 会话死锁冷启动续接单】",
      `原卡死会话 URL: ${location.href}`,
      `${stepInfo} · 已估算上下文约 ${Math.round((runtime.estTokens || 0) / 1000)}k Tokens`,
      lastPrompt ? `最后一条待完成指令:\n${lastPrompt}` : "",
      lastReply ? `原会话最后一条模型输出摘要:\n${lastReply}` : "",
      "请直接承接上述最新状态继续执行，无需重复已完成部分。"
    ]
      .filter(Boolean)
      .join("\n\n");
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
      `🚨 触发会话死锁熔断 (${runtime.deadlockStrikes}次自愈均无新输出)，已停止刷新并暂停推进`
    );
    await chrome.storage.local.set({ enabled: false });
    chrome.runtime.sendMessage({
      type: "NOTIFY_EVENT",
      priority: 2,
      forceNotify: true,
      title: "🚨 检测到 Gemini 会话死锁，已熔断停机",
      message: `${reason}。连续 ${runtime.deadlockStrikes} 次自愈均无新回复产出，建议点击 HUD「复制续接单」并在新会话继续。`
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
      addLog(
        "warn",
        `上下文压缩保护生效中，已忽略瞬时异常 [${reason}]，防止反复刷新`
      );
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
              `检测到停滞且生成按钮卡死，已先点击停止按钮解卡 (${runtime.localRetryCount}/${maxLocalRetries})`
            );
            setPhase("RECOVERING", "已点击停止按钮尝试解除卡死，等待界面解锁...");
            await new Promise((r) => setTimeout(r, 2500));
          }
        }

        if (detectCompactionState().active) {
          runtime.compactingSinceAt = Date.now();
          runtime.compactionGraceUntil = Date.now() + 10000;
          setPhase("COMPACTING", "检测到上下文压缩启动，已中止重试等待完成...");
          return;
        }

        setPhase(
          "SENDING",
          `尝试原地重试 (${runtime.localRetryCount}/${maxLocalRetries})...`
        );
        const btn = retryBtn || findRetryButton();
        if (btn) {
          addLog(
            "warn",
            `点击页面原地重试按钮 (${runtime.localRetryCount}/${maxLocalRetries})`
          );
          runtime.awaitingReplyForTurn = true;
          runtime.lastActivityAt = Date.now();
          btn.click();
          return;
        }
        if (runtime.lastSentPrompt && !isStopButtonVisible()) {
          addLog(
            "warn",
            `重新注入上一条指令 (${runtime.localRetryCount}/${maxLocalRetries})`
          );
          await injectAndSendPrompt(runtime.lastSentPrompt, "异常重发");
          return;
        }
      }

      scanConversationContext();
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
      addLog("warn", `自动刷新冷却中，跳过重复刷新请求: ${reason}`);
      return;
    }
    if (!runtime.convId) {
      addLog(
        "warn",
        "当前 URL 尚未生成会话 ID (/app/<id>)，刷新会丢失上下文，仅尝试原地重发"
      );
      if (runtime.lastSentPrompt && !isStopButtonVisible()) {
        await injectAndSendPrompt(runtime.lastSentPrompt, "无ID保护重发");
      }
      return;
    }

    runtime.lastReloadRequestedAt = Date.now();
    setPhase("RECOVERING", `准备安全刷新自愈: ${reason}`);
    addLog("warn", `请求后台安全刷新: ${reason}`);
    scanConversationContext();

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
      `自愈刷新后恢复会话 (第 ${runtime.reloadCount} 次刷新，死锁计数 ${runtime.deadlockStrikes}，原因: ${record.reason})`
    );
    if (!isSessionAuthorized()) return;

    setPhase("RECOVERING", "等待 Gemini 历史对话 DOM 水合加载...");

    for (let i = 0; i < 18; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      scanConversationContext();
      if (findEditor() && (runtime.userTurns > 0 || runtime.modelTurns > 0)) {
        await new Promise((r) => setTimeout(r, 2000));
        break;
      }
    }

    const scoped = scanConversationContext();
    runtime.lastActivityAt = Date.now();

    const postCompaction = detectCompactionState();
    if (postCompaction.active) {
      runtime.compactingSinceAt = Date.now();
      runtime.compactionGraceUntil = Date.now() + 10000;
      setPhase(
        "COMPACTING",
        `刷新恢复后检测到上下文压缩 (${postCompaction.label})，静默等待完成...`
      );
      addLog("info", "恢复完成：检测到正在压缩上下文，已跳过补发静候完成");
      return;
    }

    const postSub = detectExecutionSubstate();
    if (isStopButtonVisible() || postSub.mode === "TOOL_OR_THINKING") {
      setPhase(
        postSub.mode === "TOOL_OR_THINKING" ? "THINKING" : "STREAMING",
        "刷新恢复后模型仍在运行中，继续监控不重复补发..."
      );
      addLog("info", "恢复完成：页面已在生成/执行中，继续监控");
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
        setPhase("WAITING_UPSTREAM", "已触发刷新后重试按钮，等待响应...");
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
      addLog("ok", "恢复完成：模型上一轮回复已就绪，即将评估分支与下一轮推进");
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
        if ((data.deltaBytes || 0) > 0) {
          runtime.lastActivityAt = Date.now();
        }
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
        if (isSessionAuthorized()) {
          scheduleTurnEvaluation();
        } else {
          renderHud();
        }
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
                addLog("warn", "上下文压缩期间忽略瞬时上游异常，避免反复刷新");
                return;
              }
              if (runtime.upstreamState === "STREAMING") {
                return;
              }
              handleDetectedError(`上游连接中断 (HTTP ${data.status || 0})`);
            }, 2600);
          } else {
            renderHud();
          }
        }
        break;

      case "UPSTREAM_ABORT":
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

  // ==================== 9. Shadow DOM 悬浮可视化感知 HUD ====================
  let hudRefs = {};
  let hudCollapsed = localStorage.getItem("gw_hud_collapsed") === "1";

  function mountHud() {
    const host = document.createElement("div");
    host.id = "gemini-watcher-hud-host";
    host.style.cssText =
      "position:fixed;right:18px;bottom:18px;z-index:2147483646;font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";
    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      .panel {
        width: 356px;
        background: rgba(15, 23, 42, 0.95);
        backdrop-filter: blur(12px);
        color: #e2e8f0;
        border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48);
        font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
        font-size: 12px;
        overflow: hidden;
        user-select: none;
      }
      .panel.collapsed { width: auto; border-radius: 999px; }
      .panel.collapsed .body { display: none; }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 12px;
        background: rgba(30, 41, 59, 0.88);
        border-bottom: 1px solid rgba(148, 163, 184, 0.15);
        cursor: move;
      }
      .panel.collapsed .header { border-bottom: none; padding: 6px 12px; }
      .brand { display: flex; align-items: center; gap: 6px; font-weight: 700; font-size: 12px; color: #f8fafc; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; box-shadow: 0 0 8px currentColor; }
      .badge {
        padding: 2px 7px;
        border-radius: 999px;
        font-size: 10.5px;
        font-weight: 700;
        background: #334155;
        color: #f8fafc;
      }
      .hdr-btns { display: flex; gap: 4px; }
      .icon-btn {
        background: transparent;
        border: 1px solid rgba(148, 163, 184, 0.25);
        color: #cbd5e1;
        border-radius: 6px;
        padding: 2px 6px;
        font-size: 11px;
        cursor: pointer;
      }
      .icon-btn:hover { background: rgba(148, 163, 184, 0.18); color: #fff; }
      .icon-btn.approve-on {
        border-color: rgba(34, 197, 94, 0.5);
        background: rgba(21, 128, 61, 0.28);
        color: #86efac;
      }
      .icon-btn.approve-blocked {
        border-color: rgba(239, 68, 68, 0.75);
        background: rgba(153, 27, 27, 0.45);
        color: #fecaca;
      }
      .body { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
      .detail-bar {
        display: flex;
        flex-direction: column;
        gap: 4px;
        background: rgba(30, 41, 59, 0.65);
        padding: 6px 8px;
        border-radius: 8px;
      }
      .detail-text { font-size: 11px; color: #93c5fd; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .progress-track { height: 3px; background: rgba(148, 163, 184, 0.18); border-radius: 2px; overflow: hidden; }
      .progress-fill { height: 100%; width: 0%; background: #3b82f6; transition: width 0.25s linear; }

      .danger-box {
        display: none;
        flex-direction: column;
        gap: 4px;
        background: rgba(127, 29, 29, 0.45);
        border: 1px solid rgba(239, 68, 68, 0.65);
        border-radius: 8px;
        padding: 7px 9px;
      }
      .danger-title { font-size: 11px; font-weight: 700; color: #fca5a5; }
      .danger-snippet { font-size: 10.5px; color: #fecaca; line-height: 1.35; max-height: 40px; overflow: hidden; }

      .deadlock-box {
        display: none;
        flex-direction: column;
        gap: 6px;
        background: rgba(136, 19, 55, 0.45);
        border: 1px solid rgba(244, 63, 94, 0.72);
        border-radius: 8px;
        padding: 8px 9px;
      }
      .deadlock-title { font-size: 11px; font-weight: 700; color: #fda4af; }
      .deadlock-desc { font-size: 10.5px; color: #ffe4e6; line-height: 1.35; }
      .deadlock-btns { display: flex; gap: 5px; }

      .review-box {
        display: none;
        flex-direction: column;
        gap: 6px;
        background: rgba(120, 53, 15, 0.35);
        border: 1px solid rgba(245, 158, 11, 0.55);
        border-radius: 8px;
        padding: 8px;
      }
      .review-title { font-size: 11px; font-weight: 700; color: #fcd34d; }
      .review-input {
        width: 100%;
        box-sizing: border-box;
        background: rgba(15, 23, 42, 0.85);
        color: #f8fafc;
        border: 1px solid rgba(245, 158, 11, 0.4);
        border-radius: 6px;
        padding: 5px 7px;
        font-size: 11px;
        font-family: inherit;
      }
      .review-btns { display: flex; gap: 6px; }
      .btn-pass {
        flex: 1;
        padding: 5px 8px;
        border-radius: 6px;
        border: 1px solid #22c55e;
        background: #15803d;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        cursor: pointer;
      }
      .btn-pass:hover { background: #16a34a; }
      .btn-reject {
        flex: 1;
        padding: 5px 8px;
        border-radius: 6px;
        border: 1px solid #f59e0b;
        background: #b45309;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        cursor: pointer;
      }
      .btn-reject:hover { background: #d97706; }

      .controls { display: flex; gap: 6px; }
      .btn {
        flex: 1;
        padding: 5px 8px;
        border-radius: 6px;
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: #1e293b;
        color: #e2e8f0;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .btn:hover { background: #334155; }
      .btn.primary { background: #2563eb; border-color: #3b82f6; color: #fff; }
      .btn.primary:hover { background: #1d4ed8; }
      .btn.warn { background: #b45309; border-color: #d97706; color: #fff; }
      .btn.takeover { background: #0f766e; border-color: #14b8a6; color: #fff; }
      .grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
      }
      .card {
        background: rgba(30, 41, 59, 0.55);
        border: 1px solid rgba(148, 163, 184, 0.12);
        border-radius: 8px;
        padding: 6px 8px;
      }
      .card-full { grid-column: 1 / -1; }
      .card-title { font-size: 10px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.4px; margin-bottom: 3px; }
      .metric { font-size: 11.5px; font-weight: 600; color: #f1f5f9; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .sub { font-size: 10.5px; color: #94a3b8; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .preview-box {
        font-size: 11px;
        color: #cbd5e1;
        line-height: 1.4;
        max-height: 46px;
        overflow: hidden;
        background: rgba(15, 23, 42, 0.65);
        padding: 5px 7px;
        border-radius: 6px;
        border-left: 2px solid #38bdf8;
        user-select: text;
      }
      .log-list {
        max-height: 76px;
        overflow-y: auto;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 10.5px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding-right: 2px;
      }
      .log-item { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #94a3b8; }
      .log-ok { color: #4ade80; }
      .log-warn { color: #fbbf24; }
      .log-error { color: #f87171; }
      .log-info { color: #60a5fa; }
    `;

    const dot = h("span", { className: "dot" });
    const phaseBadge = h("span", { className: "badge" }, "PAUSED");

    const approveQuickBtn = h(
      "button",
      {
        className: "icon-btn approve-on",
        title: "一键开关工具弹窗自动审批 (内置高危黑名单拦截保护)",
        onClick: async (e) => {
          e.stopPropagation();
          const next = !config.autoApproveTools;
          await chrome.storage.local.set({ autoApproveTools: next });
          addLog(
            next ? "ok" : "warn",
            next
              ? "已开启工具自动审批 (高危黑名单保护中)"
              : "已关闭工具自动审批"
          );
          if (next) scheduleFastApprovalCheck(80);
        }
      },
      "审批✓"
    );

    const collapseBtn = h(
      "button",
      {
        className: "icon-btn",
        title: "折叠 / 展开仪表盘",
        onClick: (e) => {
          e.stopPropagation();
          hudCollapsed = !hudCollapsed;
          localStorage.setItem("gw_hud_collapsed", hudCollapsed ? "1" : "0");
          panel.classList.toggle("collapsed", hudCollapsed);
          collapseBtn.textContent = hudCollapsed ? "展开" : "收起";
        }
      },
      hudCollapsed ? "展开" : "收起"
    );

    const sidePanelBtn = h(
      "button",
      {
        className: "icon-btn",
        title: "打开侧边栏预设档案、黑名单与分支规则编辑器",
        onClick: (e) => {
          e.stopPropagation();
          chrome.runtime.sendMessage({ type: "OPEN_SIDEPANEL" });
        }
      },
      "配置"
    );

    const header = h(
      "div",
      { className: "header" },
      h(
        "div",
        { className: "brand" },
        dot,
        h("span", {}, "GeminiWatcher"),
        phaseBadge
      ),
      h(
        "div",
        { className: "hdr-btns" },
        approveQuickBtn,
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

    const dangerTitle = h(
      "div",
      { className: "danger-title" },
      "🛑 高危工具操作已拦截，请人工在页面弹窗确认！"
    );
    const dangerSnippet = h("div", { className: "danger-snippet" }, "");
    const dangerBox = h(
      "div",
      { className: "danger-box" },
      dangerTitle,
      dangerSnippet
    );

    const deadlockTitle = h(
      "div",
      { className: "deadlock-title" },
      "🚨 会话疑似死锁：已停止自动刷新与推进"
    );
    const deadlockDesc = h("div", { className: "deadlock-desc" }, "");
    const copyHandoffBtn = h(
      "button",
      {
        className: "btn primary",
        onClick: async () => {
          const text = buildDeadlockHandoffText();
          try {
            await navigator.clipboard.writeText(text);
            addLog("ok", "已复制死锁会话续接摘要到剪贴板");
          } catch (_) {
            addLog("warn", "剪贴板写入受限，请通过控制台导出");
          }
        }
      },
      "📋 复制续接单"
    );
    const openNewChatBtn = h(
      "button",
      {
        className: "btn takeover",
        onClick: () => {
          chrome.runtime.sendMessage({ type: "OPEN_NEW_GEMINI_SESSION" });
        }
      },
      "✨ 新建会话"
    );
    const resetDeadlockBtn = h(
      "button",
      {
        className: "btn",
        onClick: () => clearDeadlockState()
      },
      "↻ 解除锁定"
    );
    const deadlockBox = h(
      "div",
      { className: "deadlock-box" },
      deadlockTitle,
      deadlockDesc,
      h("div", { className: "deadlock-btns" }, copyHandoffBtn, openNewChatBtn, resetDeadlockBtn)
    );

    const reviewTitle = h(
      "div",
      { className: "review-title" },
      "🔍 人工核验挂起：请确认截图或联机实证"
    );
    const reviewInput = h("input", {
      type: "text",
      className: "review-input",
      placeholder: "若发现瑕疵，输入批注点击「打回重修」(不跳步)..."
    });
    reviewInput.addEventListener("keydown", (e) => e.stopPropagation());

    const reviewPassBtn = h(
      "button",
      {
        className: "btn-pass",
        onClick: () => {
          const note = reviewInput.value;
          reviewInput.value = "";
          approveReviewAndContinue(note);
        }
      },
      "✓ 确认继续"
    );
    const reviewRejectBtn = h(
      "button",
      {
        className: "btn-reject",
        onClick: () => {
          const note = reviewInput.value;
          reviewInput.value = "";
          rejectReviewAndHold(note);
        }
      },
      "✕ 打回重修"
    );
    const reviewPopupBtn = h(
      "button",
      {
        className: "btn",
        style: "flex:0 0 auto;padding:5px 7px;",
        title: "重新弹出居中核验提示框",
        onClick: () => openReviewModal()
      },
      "🪟 弹窗"
    );
    const reviewBox = h(
      "div",
      { className: "review-box" },
      reviewTitle,
      reviewInput,
      h(
        "div",
        { className: "review-btns" },
        reviewPassBtn,
        reviewRejectBtn,
        reviewPopupBtn
      )
    );

    const toggleBtn = h(
      "button",
      {
        className: "btn primary",
        onClick: async () => {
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
            runtime.replyCount = 0;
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
      },
      "锁定并启动"
    );

    const stepNowBtn = h(
      "button",
      {
        className: "btn",
        title: "立即在本会话执行一次分支评估或主线推进",
        onClick: async () => {
          ensureSilentAudioKeepAlive();
          await executeManualSingleStep();
        }
      },
      "立即推进"
    );

    const mountToolsBtn = h(
      "button",
      {
        className: "btn",
        title: "立即在输入框挂载已配置的 @工具 / MCP 扩展",
        onClick: async () => {
          const tools = parseAutoMountTools(config.autoMountToolsList);
          if (!tools.length) {
            addLog("warn", "请先在扩展控制台填写要自动挂载的 @工具名称");
            return;
          }
          const editor = findEditor();
          if (!editor) {
            addLog("error", "未找到 Gemini 输入框");
            return;
          }
          const mounted = await mountToolsIntoEditor(editor, tools, false);
          if (mounted.length) {
            addLog("ok", `已手动挂载工具: ${mounted.map((t) => "@" + t).join(" ")}`);
          }
        }
      },
      "@挂载"
    );

    const reloadBtn = h(
      "button",
      {
        className: "btn",
        title: "保存快照并安全刷新当前会话",
        onClick: () => triggerSafeReload("用户手动触发安全自愈刷新", { manualForce: true })
      },
      "安全刷新"
    );

    const connMetric = h("div", { className: "metric" }, "在线");
    const connSub = h("div", { className: "sub" }, "保活锁就绪");
    const upstreamMetric = h("div", { className: "metric" }, "IDLE");
    const upstreamSub = h("div", { className: "sub" }, "0 KB · 审批:0");

    const ctxMetric = h("div", { className: "metric" }, "U:0 / M:0");
    const ctxSub = h("div", { className: "sub" }, "0 字 ≈ 0 Tok");
    const progMetric = h("div", { className: "metric" }, "0 / 25 轮");
    const progSub = h("div", { className: "sub" }, "路由: 就绪");

    const previewHeader = h("div", { className: "card-title" }, "上游最新回复摘要");
    const previewBox = h("div", { className: "preview-box" }, "等待模型输出...");
    const logList = h("div", { className: "log-list" });

    const body = h(
      "div",
      { className: "body" },
      detailBar,
      dangerBox,
      deadlockBox,
      reviewBox,
      h("div", { className: "controls" }, toggleBtn, stepNowBtn, mountToolsBtn, reloadBtn),
      h(
        "div",
        { className: "grid" },
        h(
          "div",
          { className: "card" },
          h("div", { className: "card-title" }, "连接 & 防休眠"),
          connMetric,
          connSub
        ),
        h(
          "div",
          { className: "card" },
          h("div", { className: "card-title" }, "上游 & 自动审批"),
          upstreamMetric,
          upstreamSub
        ),
        h(
          "div",
          { className: "card" },
          h("div", { className: "card-title" }, "上下文 & 水位"),
          ctxMetric,
          ctxSub
        ),
        h(
          "div",
          { className: "card" },
          h("div", { className: "card-title" }, "会话锁定 & 路由"),
          progMetric,
          progSub
        ),
        h("div", { className: "card card-full" }, previewHeader, previewBox),
        h(
          "div",
          { className: "card card-full" },
          h("div", { className: "card-title" }, "实时状态流日志"),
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

    hudRefs = {
      panel,
      dot,
      phaseBadge,
      approveQuickBtn,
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
      progMetric,
      progSub,
      previewHeader,
      previewBox,
      logList
    };
  }

  async function executeManualSingleStep() {
    if (tryPerformFastAutoApproval()) {
      return { ok: true, approved: true };
    }
    if (runtime.execSubstate === "APPROVAL_BLOCKED") {
      addLog(
        "error",
        `当前存在高危拦截弹窗 [${runtime.blockedApprovalKeyword}]，请先在页面手动处理授权`
      );
      return {
        ok: false,
        blocked: runtime.blockedApprovalKeyword
      };
    }
    if (runtime.phase === "WAIT_REVIEW") {
      await approveReviewAndContinue();
      return { ok: true, reviewed: true };
    }
    const scoped = scanConversationContext();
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
            const steps = parseQueueSteps(config.queueText);
            await chrome.storage.local.set({
              queueIndex: Math.min(steps.length, (Number(config.queueIndex) || 0) + 1)
            });
          } else if (bm.action === "goto_step" && config.mode === "queue") {
            const steps = parseQueueSteps(config.queueText);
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
      const nextRight = Math.max(
        6,
        Math.min(window.innerWidth - 120, origRight - dx)
      );
      const nextBottom = Math.max(
        6,
        Math.min(window.innerHeight - 60, origBottom - dy)
      );
      host.style.right = `${nextRight}px`;
      host.style.bottom = `${nextBottom}px`;
    });

    window.addEventListener("mouseup", () => {
      dragging = false;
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
    for (const item of runtime.logs.slice(0, 15)) {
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
      ? `🛑 高危黑名单拦截 (${runtime.blockedApprovalKeyword}) · 等待人工点击确认`
      : config.enabled && !lockInfo.authorized
      ? lockInfo.reason
      : runtime.phaseDetail;

    const color = phaseColor(displayPhase, isBlocked);
    hudRefs.dot.style.background = color;
    hudRefs.dot.style.color = color;
    hudRefs.phaseBadge.textContent = displayPhase;
    hudRefs.phaseBadge.style.background = color;
    hudRefs.detailText.textContent = displayDetail;

    const approveActiveHere = shouldAutoApproveHere();
    if (isBlocked) {
      hudRefs.approveQuickBtn.textContent = `🛑已拦截(${runtime.blockedApprovalCount})`;
      hudRefs.approveQuickBtn.className = "icon-btn approve-blocked";
      hudRefs.dangerBox.style.display = "flex";
      hudRefs.dangerTitle.textContent = `🛑 命中高危词「${runtime.blockedApprovalKeyword}」已暂停自动点击`;
      hudRefs.dangerSnippet.textContent =
        runtime.blockedApprovalSnippet || "请在聊天窗口手动检查该工具参数后点击允许或拒绝。";
    } else {
      hudRefs.approveQuickBtn.textContent = config.autoApproveTools
        ? `审批✓(${runtime.approvalCount})`
        : "审批×";
      hudRefs.approveQuickBtn.className = approveActiveHere
        ? "icon-btn approve-on"
        : "icon-btn";
      hudRefs.dangerBox.style.display = "none";
    }

    if (displayPhase === "DEADLOCKED") {
      hudRefs.deadlockBox.style.display = "flex";
      hudRefs.deadlockTitle.textContent = `🚨 会话死锁熔断 (连续 ${runtime.deadlockStrikes} 次零进展)`;
      hudRefs.deadlockDesc.textContent =
        runtime.deadlockReason ||
        "继续等待或刷新当前会话无效，建议复制续接单并新开干净会话。";
    } else {
      hudRefs.deadlockBox.style.display = "none";
    }

    if (displayPhase === "WAIT_REVIEW") {
      hudRefs.reviewBox.style.display = "flex";
      hudRefs.reviewTitle.textContent = `🔍 ${
        runtime.reviewReason || "人工核验挂起：请确认上下文提示后继续"
      }`;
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
      displayPhase !== "DEADLOCKED"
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
      hudRefs.toggleBtn.textContent = config.lockToSession
        ? "锁定本页并启动"
        : "启动自动推进";
      hudRefs.toggleBtn.className = "btn primary";
    } else if (!lockInfo.authorized) {
      hudRefs.toggleBtn.textContent = "接管锁定到此页";
      hudRefs.toggleBtn.className = "btn takeover";
    } else {
      hudRefs.toggleBtn.textContent = "暂停自动推进";
      hudRefs.toggleBtn.className = "btn warn";
    }

    const netOk = runtime.browserOnline && runtime.probeOnline;
    const rttStr = runtime.probeRttMs ? ` · ${runtime.probeRttMs}ms` : "";
    hudRefs.connMetric.textContent = netOk ? `在线${rttStr}` : "网络异常/离线";
    hudRefs.connMetric.style.color = netOk ? "#4ade80" : "#f87171";
    const locks = [
      runtime.swConnected ? "SW✓" : "SW×",
      runtime.webLockHeld ? "Lock✓" : "Lock×",
      runtime.audioLockRunning
        ? "Audio✓"
        : config.audioKeepAlive && lockInfo.authorized
        ? "Audio待点"
        : "Audio休眠"
    ].join(" ");
    hudRefs.connSub.textContent = locks;

    const upCode = runtime.upstreamHttpStatus
      ? `(${runtime.upstreamHttpStatus})`
      : "";
    const subTag =
      runtime.execSubstate === "APPROVAL_BLOCKED"
        ? " · 🛑高危拦截"
        : runtime.execSubstate === "COMPACTING"
        ? " · 压缩上下文"
        : runtime.execSubstate === "TOOL_OR_THINKING"
        ? " · 思考/工具"
        : runtime.execSubstate === "APPROVAL"
        ? " · 待授权"
        : "";
    hudRefs.upstreamMetric.textContent = `${runtime.upstreamState}${upCode}${subTag}`;
    hudRefs.upstreamMetric.style.color =
      runtime.execSubstate === "APPROVAL_BLOCKED" ||
      runtime.upstreamState === "ERROR"
        ? "#f87171"
        : runtime.execSubstate === "COMPACTING"
        ? "#c4b5fd"
        : runtime.execSubstate === "TOOL_OR_THINKING"
        ? "#22d3ee"
        : runtime.upstreamState === "STREAMING"
        ? "#fbbf24"
        : "#f1f5f9";
    const kb = (runtime.upstreamBytes / 1024).toFixed(1);
    const blockSuffix =
      runtime.blockedApprovalCount > 0
        ? ` · 拦:${runtime.blockedApprovalCount}`
        : "";
    const prioLabel = config.autoApproveTools
      ? (config.autoApprovePriority || "always_first") === "always_first"
        ? `放行:${runtime.approvalCount}${blockSuffix}`
        : `单次:${runtime.approvalCount}${blockSuffix}`
      : "审批已关";
    hudRefs.upstreamSub.textContent = `${kb}KB · ${prioLabel}`;

    hudRefs.ctxMetric.textContent = `U:${runtime.userTurns} / M:${runtime.modelTurns} 轮`;
    const kTok =
      runtime.estTokens >= 1000
        ? `${(runtime.estTokens / 1000).toFixed(1)}k`
        : String(runtime.estTokens);
    const handoffTag = config.tokenHandoffEnabled
      ? ` / 归档${Math.round((Number(config.tokenHandoffLimit) || 110000) / 1000)}k`
      : "";
    hudRefs.ctxSub.textContent = `~${kTok} Tok${handoffTag}`;
    hudRefs.ctxSub.style.color =
      runtime.estTokens > (Number(config.tokenHandoffLimit) || 110000) * 0.85
        ? "#fbbf24"
        : "#94a3b8";

    if (config.mode === "queue") {
      const steps = parseQueueSteps(config.queueText);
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

    if (!runtime.convId) {
      hudRefs.progSub.textContent = "⚠️新对话(未落盘URL)";
      hudRefs.progSub.style.color = "#fbbf24";
    } else if (config.enabled && !lockInfo.authorized) {
      hudRefs.progSub.textContent = "🔒 仅观测 (未绑定本页)";
      hudRefs.progSub.style.color = "#2dd4bf";
    } else if (runtime.consecutiveBranchHits > 0) {
      const maxHold = Math.max(1, Number(config.maxConsecutiveBranchHits) || 3);
      hudRefs.progSub.textContent = `修正 ${runtime.consecutiveBranchHits}/${maxHold}: ${runtime.lastMatchedRuleName}`;
      hudRefs.progSub.style.color = "#38bdf8";
    } else {
      const lockBadge = config.lockToSession ? "🔒已锁" : "全局";
      hudRefs.progSub.textContent = `${lockBadge} · 路由:${activeRules}(中${runtime.branchHitCount})`;
      hudRefs.progSub.style.color = "#94a3b8";
    }

    const speedInfo =
      runtime.upstreamState === "STREAMING" && runtime.streamCharsPerSec > 0
        ? ` · ${runtime.streamCharsPerSec} 字/s`
        : runtime.latestHasVisualArtifact
        ? " · 🖼️含图像"
        : "";
    hudRefs.previewHeader.textContent = `上游最新回复 (${runtime.latestModelChars} 字${speedInfo})`;
    hudRefs.previewBox.textContent =
      runtime.latestModelPreview || "暂无模型回复内容...";
  }

  // ==================== 10. DOM MutationObserver & 分级超时看门狗循环 ====================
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

      if (!isSessionAuthorized()) return;
      if (runtime.phase === "DEADLOCKED") return;

      const generating = isStopButtonVisible();
      if (generating) {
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
        runtime.phase !== "COMPACTING"
      ) {
        scheduleTurnEvaluation();
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  let tickCounter = 0;
  function startLifecycleTicker() {
    setInterval(async () => {
      tickCounter += 1;
      scanConversationContext();

      if (shouldAutoApproveHere() || runtime.blockedApprovalKeyword) {
        tryPerformFastAutoApproval();
      }
      tryPrefillToolsForManualTurn();

      const sub = detectExecutionSubstate();
      runtime.execSubstate = sub.mode;

      if (tickCounter % 4 === 0) {
        sendHeartbeat();
      }
      if (tickCounter % 15 === 0) {
        await checkBackendConnectivity();
      }

      const authorized = isSessionAuthorized();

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
            setPhase(
              "WAIT_APPROVAL",
              `等待点击工具授权 [${allText}] (已暂停超时刷新)`
            );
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
        addLog("ok", "工具授权弹窗已人工处理完毕，恢复监控状态");
        runtime.lastActivityAt = Date.now();
        if (authorized) {
          setPhase("THINKING", "工具已处理，继续监控执行中...");
          scheduleTurnEvaluation(2500);
        } else {
          setPhase(
            "PAUSED",
            config.autoApproveTools && config.autoApproveWhenPaused
              ? "自动追问已暂停（工具弹窗自动审批仍守护中）"
              : "监控已暂停"
          );
        }
      }

      // 上下文压缩保护态：压缩期间完全冻结误刷新与重发，仅超过 compactingStalledSec 才判定压缩卡死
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
        addLog("ok", "上下文压缩已完成，进入 10s 续接稳定缓冲期");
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
        runtime.phase !== "COMPACTING"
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

  // ==================== 11. 配置同步与外部命令监听 ====================
  function initConfigSync() {
    chrome.storage.local.get(null, async (rawSaved) => {
      const saved = rawSaved || {};
      const migrationPatch = {};

      if (!saved.migratedV121AutoApprove) {
        saved.autoApproveTools = true;
        saved.autoApprovePriority = "always_first";
        saved.autoApproveWhenPaused = true;
        saved.migratedV121AutoApprove = true;
        Object.assign(migrationPatch, {
          autoApproveTools: true,
          autoApprovePriority: "always_first",
          autoApproveWhenPaused: true,
          migratedV121AutoApprove: true
        });
      }

      if (!saved.migratedV122Blacklist) {
        saved.autoApproveBlacklistEnabled = true;
        if (!saved.autoApproveBlacklist || !String(saved.autoApproveBlacklist).trim()) {
          saved.autoApproveBlacklist =
            saved.activePresetId === "gms_v95_m0"
              ? DEFAULT_APPROVAL_BLACKLIST_M0
              : DEFAULT_APPROVAL_BLACKLIST_GENERAL;
        }
        saved.migratedV122Blacklist = true;
        Object.assign(migrationPatch, {
          autoApproveBlacklistEnabled: saved.autoApproveBlacklistEnabled,
          autoApproveBlacklist: saved.autoApproveBlacklist,
          migratedV122Blacklist: true
        });
      }

      if (!saved.migratedV123DeadlockCompaction) {
        if (!saved.compactingStalledSec) saved.compactingStalledSec = 240;
        if (!saved.maxDeadlockStrikes) saved.maxDeadlockStrikes = 2;
        if (!saved.reloadCooldownSec) saved.reloadCooldownSec = 25;
        saved.migratedV123DeadlockCompaction = true;
        Object.assign(migrationPatch, {
          compactingStalledSec: saved.compactingStalledSec,
          maxDeadlockStrikes: saved.maxDeadlockStrikes,
          reloadCooldownSec: saved.reloadCooldownSec,
          migratedV123DeadlockCompaction: true
        });
      }

      if (Object.keys(migrationPatch).length > 0) {
        chrome.storage.local.set(migrationPatch);
      }

      config = {
        ...DEFAULT_CONFIG,
        ...saved,
        branchRules: Array.isArray(saved.branchRules)
          ? saved.branchRules
          : GENERAL_BRANCH_RULES
      };

      try {
        const idRes = await chrome.runtime.sendMessage({
          type: "GET_TAB_IDENTITY"
        });
        if (idRes && idRes.ok && idRes.tabId) {
          runtime.tabId = idRes.tabId;
        }
      } catch (_) {}

      scanConversationContext();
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

      if (shouldAutoApproveHere()) {
        scheduleFastApprovalCheck(300);
      }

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

      if (msg.action === "STEP_NOW") {
        executeManualSingleStep().then((res) => sendResponse(res));
        return true;
      }

      if (msg.action === "REVIEW_APPROVE") {
        approveReviewAndContinue(msg.note || "").then(() =>
          sendResponse({ ok: true })
        );
        return true;
      }

      if (msg.action === "REVIEW_REJECT") {
        rejectReviewAndHold(msg.note || "").then(() =>
          sendResponse({ ok: true })
        );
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
        bindAndEnableThisSession(Boolean(msg.enable ?? config.enabled)).then(
          () => sendResponse({ ok: true })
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
        addLog("info", "已重置轮次、审批/拦截计数与分支状态");
        renderHud();
        sendResponse({ ok: true });
        return false;
      }

      if (msg.action === "GET_DEADLOCK_HANDOFF") {
        sendResponse({ ok: true, text: buildDeadlockHandoffText() });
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
  acquireWebLock();
  acquireScreenWakeLock();
  connectBackgroundPort();
  addLog("info", "GeminiWatcher v1.2.4 已挂载 (上下文核验弹窗 + 压缩保护 + 死锁熔断)");
  initConfigSync();
  startDomObserver();
  startLifecycleTicker();
})();
