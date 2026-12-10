/**
 * GeminiWatcher v1.2 Content Engine & Shadow-DOM Telemetry HUD
 *
 * 新增 v1.2 五大长程工程适配能力：
 * 1. 单会话锁定隔离 (Per-Tab / convId Binding)：仅被锁定的主会话执行自动推进与自愈，副窗口自动进入 OBSERVE_ONLY 只读遥测
 * 2. 工具执行 / 深度思考 / 授权审批感知与分级超时：识别 Thinking 折叠块、工具进度条与「允许/始终允许」按钮，C++ 长编译绝不误刷新
 * 3. 分支规则作用域过滤 + 负向豁免词：支持 strip_code / code_only / tail_only / full 及 excludePattern，杜绝排错复盘与异常抛错代码误触发死循环
 * 4. 截图/里程碑人工核验检查点 (WAIT_REVIEW)：支持 pause_checkpoint 动作与 PNG/图像产物自动挂起，HUD 内置「核验通过 / 批注打回重修」审批栏
 * 5. M0 铁律周期锚点与高 Token 自动归档交接：周期性注入约束提醒，突破 Token 水位自动发送 AGENTS.md 归档交接单并优雅停机
 */
(() => {
  if (window.__GEMINI_WATCHER_CONTENT_ACTIVE__) return;
  window.__GEMINI_WATCHER_CONTENT_ACTIVE__ = true;

  const {
    DEFAULT_CONFIG,
    GENERAL_BRANCH_RULES,
    parseCommaTerms,
    renderTemplateVars,
    evaluateScopedBranchRules
  } = globalThis.GW_SHARED;

  let config = { ...DEFAULT_CONFIG };

  const runtime = {
    tabId: null,
    // PAUSED | OBSERVE_ONLY | IDLE | STREAMING | THINKING | SILENCE_WAIT | SENDING | WAITING_UPSTREAM | WAIT_APPROVAL | WAIT_REVIEW | NET_JITTER | RECOVERING | COMPLETED
    phase: "PAUSED",
    phaseDetail: "待命观察中",
    execSubstate: "NONE", // NONE | THINKING | TOOL_OR_THINKING | APPROVAL
    pendingApprovalLabel: "",
    lastAutoApproveAt: 0,
    lastApprovalNotifiedSig: "",

    replyCount: 0,
    mainStepSentCount: 0,
    reloadCount: 0,
    localRetryCount: 0,
    branchHitCount: 0,
    consecutiveBranchHits: 0,
    lastMatchedRuleName: "",
    handoffSentWaitingFinal: false,

    // 人工核验检查点状态
    reviewReason: "",
    reviewPendingSig: "",
    lastReviewedSignature: "",

    lastActivityAt: Date.now(),
    lastMutationAt: Date.now(),
    silenceDeadlineAt: 0,
    lastModelSignature: "",
    lastThoughtsLength: 0,
    lastSentPrompt: "",
    awaitingReplyForTurn: false,
    isSendingLock: false,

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
      return { authorized: false, reason: "自动推进未启用" };
    }
    if (!config.lockToSession) {
      return { authorized: true, reason: "全局推进模式" };
    }

    // 若尚未获取本页 tabId，暂不抢跑
    if (!runtime.tabId) {
      return { authorized: false, reason: "正在校验标签页身份..." };
    }

    // 情况 1：boundTabId 已指定且不是当前标签页
    if (config.boundTabId && config.boundTabId !== runtime.tabId) {
      return {
        authorized: false,
        reason: `只读观测 · 主推进已锁定在标签页 #${config.boundTabId}`
      };
    }

    // 情况 2：boundTabId 为空（例如绑定标签页曾重开），靠 boundConvId 匹配认领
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

    // 情况 3：当前就是 boundTabId，但用户在侧边栏切到了另一个不同的历史会话！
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

    // 情况 4：当前是 boundTabId，开启时还在 /app 新对话，现在首问落盘生成了 /app/<id>，自动补绑 convId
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

  // ==================== 1. 多重防休眠保活层 (Multi-Layer Anti-Sleep) ====================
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

  // ==================== 2. DOM 语义、思考/工具/审批态与分作用域文本扫描 ====================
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

  function isStopButtonVisible() {
    const candidates = document.querySelectorAll(
      'button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop, .stop-icon'
    );
    for (const el of candidates) {
      if (el && el.offsetParent !== null) return true;
    }
    const matStop = document.querySelector(
      'button mat-icon[data-mat-icon-name="stop"]'
    );
    if (matStop && matStop.offsetParent !== null) return true;
    return false;
  }

  /**
   * 检测工具权限审批按钮（如 MCP / Workspace 工具弹出的「允许 / 始终允许 / Allow / Always allow」）
   * 以及深度思考 (Thinking) / 工具执行加载态
   */
  function detectExecutionSubstate() {
    const hudHost = document.getElementById("gemini-watcher-hud-host");

    // 1. 扫描可见的工具授权确认按钮
    const buttons = document.querySelectorAll("button");
    const approvalRx =
      /^(始终允许|允许一次|允许运行|允许|Always allow|Allow once|Allow|Approve|Confirm tool)$/i;
    for (const btn of buttons) {
      if (hudHost && hudHost.contains(btn)) continue;
      if (!btn || btn.disabled || btn.offsetParent === null) continue;
      const txt = (btn.innerText || "").trim();
      if (txt && txt.length <= 18 && approvalRx.test(txt)) {
        return {
          mode: "APPROVAL",
          button: btn,
          label: txt
        };
      }
    }

    // 2. 扫描 Thinking 折叠思考块与工具运行 Spinner/Progress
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
        label: hasVisibleSpinner ? "工具链/思考组件运行中" : "深度思考推演中"
      };
    }

    return { mode: "NONE", button: null, label: "" };
  }

  /**
   * 从最新一条 model-response DOM 节点提取 4 种作用域文本（自动剔除内部 Thinking 思考草稿）
   */
  function extractLatestScopedTexts() {
    const models = queryModelElements();
    if (!models.length) {
      return { full: "", strip_code: "", code_only: "", tail_only: "" };
    }
    const lastEl = models[models.length - 1];
    const cloneFull = lastEl.cloneNode(true);

    // 剥离模型内部思考折叠块，防止思考草稿里的假设性词汇污染分支规则和完成暗号
    cloneFull
      .querySelectorAll(
        "model-thoughts, thought-view, [data-test-id*='thought' i], .thought-container"
      )
      .forEach((n) => n.remove());

    const full = (cloneFull.innerText || cloneFull.textContent || "").trim();

    // 提取纯代码块文本
    const codeParts = [];
    cloneFull
      .querySelectorAll("pre, code-block, .code-block")
      .forEach((codeNode) => {
        const cTxt = (codeNode.innerText || codeNode.textContent || "").trim();
        if (cTxt) codeParts.push(cTxt);
      });

    // 克隆并剥离所有代码块，得到纯正文结论文本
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

  /**
   * 检测最新一轮回复是否包含新生成的图像/截图产物（适配 UI / SDL2 肉眼核验铁律）
   */
  function detectVisualArtifactInLatestTurn(fullText) {
    const models = queryModelElements();
    if (!models.length) return { found: false, summary: "" };
    const lastEl = models[models.length - 1];

    const imgs = lastEl.querySelectorAll("img");
    for (const img of imgs) {
      const w = Math.max(img.naturalWidth || 0, img.width || 0);
      const hSize = Math.max(img.naturalHeight || 0, img.height || 0);
      const src = img.getAttribute("src") || "";
      if ((w >= 80 && hSize >= 60) || src.startsWith("blob:") || src.startsWith("data:image/")) {
        return {
          found: true,
          summary: `回复内嵌渲染图像 (${w || "auto"}x${hSize || "auto"})`
        };
      }
    }

    if (lastEl.querySelector("canvas")) {
      return { found: true, summary: "回复包含 Canvas 渲染画布" };
    }

    // 匹配本地工具输出的 PNG 截图路径汇报
    const pngMatch = (fullText || "").match(
      /([a-zA-Z0-9_./\\:-]+\.png)\b/i
    );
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
      if (btn && btn.offsetParent !== null && !btn.disabled) return btn;
    }
    return null;
  }

  function detectPageErrorBanner() {
    const snack = document.querySelector(
      "mat-snack-bar-container, simple-snack-bar, .error-banner"
    );
    if (snack && snack.offsetParent !== null) {
      const txt = (snack.innerText || "").trim();
      if (
        /something went wrong|error|failed|出了点问题|發生錯誤|无法|網路|网络|try again|重试/i.test(
          txt
        )
      ) {
        return txt.slice(0, 80);
      }
    }
    const models = queryModelElements();
    if (models.length) {
      const lastTxt = (models[models.length - 1].innerText || "").trim();
      if (
        lastTxt.length > 0 &&
        lastTxt.length < 140 &&
        /something went wrong|出了点问题|發生錯誤|请求失败|无法生成回复/i.test(lastTxt)
      ) {
        return lastTxt;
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
      reviewReason: runtime.reviewReason,
      convId: runtime.convId,
      replyCount: runtime.replyCount,
      mainStepSentCount: runtime.mainStepSentCount,
      maxReplies: config.maxReplies,
      reloadCount: runtime.reloadCount,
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

  // ==================== 3. 输入框注入与发送控制 ====================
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
      if (btn && btn.offsetParent !== null) return btn;
    }
    return null;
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

      let inserted = false;
      try {
        inserted = document.execCommand("insertText", false, promptText);
      } catch (_) {
        inserted = false;
      }

      if (!inserted || !(editor.innerText || "").trim()) {
        while (editor.firstChild) editor.removeChild(editor.firstChild);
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
      if (
        sendBtn &&
        !sendBtn.disabled &&
        sendBtn.getAttribute("aria-disabled") !== "true"
      ) {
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

  // ==================== 4. 人工核验检查点 (WAIT_REVIEW) 审批闭环 ====================
  function enterReviewCheckpoint(reason, sig) {
    clearSilenceTimer();
    runtime.reviewReason = reason;
    runtime.reviewPendingSig = sig;
    setPhase("WAIT_REVIEW", `待人工核验: ${reason}`);
    addLog("warn", `进入人工核验挂起点: ${reason}`);
    chrome.runtime.sendMessage({
      type: "NOTIFY_EVENT",
      title: "已挂起等待人工核验",
      message: `${reason}。请在右下角 HUD 或侧边栏确认通过或输入批注打回重修。`
    });
  }

  async function approveReviewAndContinue() {
    if (runtime.reviewPendingSig) {
      runtime.lastReviewedSignature = runtime.reviewPendingSig;
    }
    runtime.reviewReason = "";
    runtime.reviewPendingSig = "";
    runtime.consecutiveBranchHits = 0;
    addLog("ok", "人工核验通过，继续推进主线任务");

    const nextPlan = resolveNextMainPrompt();
    if (nextPlan.done) {
      setPhase("COMPLETED", nextPlan.reason);
      await chrome.storage.local.set({ enabled: false });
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

  async function rejectReviewAndHold(critiqueNote) {
    const cleanNote =
      (critiqueNote || "").trim() ||
      "肉眼核验未通过：请对照原版基线与工程铁律自检当前渲染/联机缺陷并彻底修正。";
    if (runtime.reviewPendingSig) {
      runtime.lastReviewedSignature = runtime.reviewPendingSig;
    }
    runtime.reviewReason = "";
    runtime.reviewPendingSig = "";

    const rejectPrompt = `【人工核验未通过 · 原地打回重修】\n核验发现以下缺陷或偏差：\n- ${cleanNote}\n\n请在不推进下一阶段的前提下直接修正上述问题，完成后重新给出实证截图/验证输出。`;
    addLog("warn", `人工打回重修 (保持步骤游标不变): ${cleanNote.slice(0, 36)}`);
    const sent = await injectAndSendPrompt(rejectPrompt, "核验打回重修");
    if (sent) {
      runtime.replyCount += 1;
      runtime.branchHitCount += 1;
      renderHud();
    }
  }

  // ==================== 5. 推进决策引擎（含铁律锚点、Token归档、作用域分支与检查点） ====================
  function checkStopKeywordsMatched(latestModelText) {
    if (!latestModelText) return "";
    const keywords = parseCommaTerms(config.stopKeywords);
    for (const kw of keywords) {
      if (kw && latestModelText.includes(kw)) return kw;
    }
    return "";
  }

  /**
   * 生成下一条主线指令，并按周期配置自动附带工程铁律抬头锚点
   */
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

    // 周期性工程铁律抬头锚点注入 (Periodic Pinning)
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
      runtime.phase === "WAIT_APPROVAL"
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
      !isStopButtonVisible()
    ) {
      setPhase("SILENCE_WAIT", `流静默确认中 (${(delay / 1000).toFixed(1)}s)...`);
    }

    silenceTimer = setTimeout(evaluateTurnAndAdvance, delay);
  }

  async function evaluateTurnAndAdvance() {
    runtime.silenceDeadlineAt = 0;

    // 0. 单会话锁定隔离校验
    const lockInfo = getSessionLockStatus();
    if (!lockInfo.authorized) {
      if (config.enabled) {
        setPhase("OBSERVE_ONLY", lockInfo.reason);
      }
      return;
    }

    // 1. 若当前正处于人工核验挂起，严禁自动越过
    if (runtime.phase === "WAIT_REVIEW") return;

    // 2. 网络在线检查
    if (!navigator.onLine || !runtime.probeOnline) {
      setPhase("NET_JITTER", "网络离线或抖动中，暂停推进等待恢复...");
      return;
    }

    // 3. 检测工具权限确认弹窗 / Thinking / 工具执行态
    const sub = detectExecutionSubstate();
    runtime.execSubstate = sub.mode;
    if (sub.mode === "APPROVAL") {
      if (
        config.autoApproveTools &&
        Date.now() - runtime.lastAutoApproveAt > 2000
      ) {
        runtime.lastAutoApproveAt = Date.now();
        addLog("ok", `已自动点击工具授权按钮: [${sub.label}]`);
        sub.button.click();
        runtime.lastActivityAt = Date.now();
        scheduleTurnEvaluation(2500);
        return;
      }
      runtime.pendingApprovalLabel = sub.label;
      setPhase("WAIT_APPROVAL", `等待手动点击工具授权 [${sub.label}]...`);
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

    // 4. 检测页面级错误横幅
    const errBanner = detectPageErrorBanner();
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

    // 确认模型完成了一轮全新回答
    runtime.lastModelSignature = sig;
    runtime.awaitingReplyForTurn = false;
    runtime.localRetryCount = 0;
    runtime.reloadCount = 0;

    // 5. 若上一轮发出的是「高水位自动归档交接指令」，此时归档已完成，优雅停机！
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

    // 6. 检查全局终止关键词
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

    // 7. 检查截图/图像产物自动挂起检查点 (适配 UI / SDL2 肉眼核验铁律)
    if (
      config.pauseOnImageArtifact &&
      runtime.latestHasVisualArtifact &&
      runtime.lastReviewedSignature !== sig
    ) {
      enterReviewCheckpoint(
        `检测到视觉产物: ${runtime.latestVisualSummary}`,
        sig
      );
      return;
    }

    // 8. 评估分作用域条件分支路由引擎 (Scoped Conditional Branching)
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
              sig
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

    // 9. 检查上下文高 Token 水位自动归档交接 (Context Handoff)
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

    // 10. 检查最大推进总轮数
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

    // 11. 未命中异常分支：重置连续修正计数，执行主线推进（自动按周期附带铁律锚点）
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

  // ==================== 6. 异常重试、网络恢复与失活自愈刷新 ====================
  async function handleDetectedError(reason, retryBtn = null) {
    if (!isSessionAuthorized()) return;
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
      if (runtime.lastSentPrompt) {
        addLog(
          "warn",
          `重新注入上一条指令 (${runtime.localRetryCount}/${maxLocalRetries})`
        );
        await injectAndSendPrompt(runtime.lastSentPrompt, "异常重发");
        return;
      }
    }

    await triggerSafeReload(reason);
  }

  async function triggerSafeReload(reason) {
    if (!config.autoReloadOnStall) {
      setPhase("PAUSED", `失活告警（未开启自动刷新）: ${reason}`);
      return;
    }
    if (!runtime.convId) {
      addLog(
        "warn",
        "当前 URL 尚未生成会话 ID (/app/<id>)，刷新会丢失上下文，仅尝试原地重发"
      );
      if (runtime.lastSentPrompt) {
        await injectAndSendPrompt(runtime.lastSentPrompt, "无ID保护重发");
      }
      return;
    }

    setPhase("RECOVERING", `准备安全刷新自愈: ${reason}`);
    addLog("warn", `请求后台安全刷新: ${reason}`);
    scanConversationContext();

    chrome.runtime.sendMessage({
      type: "REQUEST_SAFE_RELOAD",
      reason,
      snapshot: {
        reloadCount: runtime.reloadCount,
        replyCount: runtime.replyCount,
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
    runtime.replyCount = Number(record.replyCount) || 0;
    runtime.mainStepSentCount = Number(record.mainStepSentCount) || 0;
    runtime.branchHitCount = Number(record.branchHitCount) || 0;
    runtime.consecutiveBranchHits = Number(record.consecutiveBranchHits) || 0;
    runtime.handoffSentWaitingFinal = Boolean(record.handoffSentWaitingFinal);
    runtime.lastSentPrompt = record.lastSentPrompt || "";

    addLog(
      "warn",
      `自愈刷新后恢复会话 (第 ${runtime.reloadCount} 次刷新，原因为: ${record.reason})`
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

  // ==================== 7. 监听 MAIN-World 上游流与网络事件 ====================
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "GEMINI_WATCHER_NET") return;

    runtime.lastActivityAt = Date.now();

    switch (data.type) {
      case "UPSTREAM_START":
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
        runtime.upstreamHttpStatus = data.status || 200;
        if (data.ttfbMs) runtime.upstreamTtfbMs = data.ttfbMs;
        renderHud();
        break;

      case "UPSTREAM_CHUNK":
        runtime.upstreamState = "STREAMING";
        runtime.upstreamHttpStatus = data.status || 200;
        runtime.upstreamTtfbMs = data.ttfbMs || runtime.upstreamTtfbMs;
        runtime.upstreamBytes = data.totalBytes || runtime.upstreamBytes;
        runtime.upstreamLastChunkAt = Date.now();
        clearSilenceTimer();
        if (
          isSessionAuthorized() &&
          runtime.phase !== "STREAMING" &&
          runtime.phase !== "THINKING"
        ) {
          setPhase("STREAMING", "正在接收上游流式数据...");
        }
        break;

      case "UPSTREAM_END":
        runtime.upstreamState = "COMPLETED";
        runtime.upstreamHttpStatus = data.status || 200;
        if (data.totalBytes) runtime.upstreamBytes = data.totalBytes;
        addLog(
          "ok",
          `上游流结束 (HTTP ${runtime.upstreamHttpStatus}, ${(
            runtime.upstreamBytes / 1024
          ).toFixed(1)} KB, TTFB ${runtime.upstreamTtfbMs}ms)`
        );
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
              handleDetectedError(`上游连接中断 (HTTP ${data.status || 0})`);
            }, 1500);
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

  // ==================== 8. Shadow DOM 悬浮可视化感知 HUD（含核验审批栏与会话锁定提示） ====================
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
        width: 352px;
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

      /* 截图/里程碑人工核验审批栏 */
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
        title: "打开侧边栏预设档案与分支规则编辑器",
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
      h("div", { className: "hdr-btns" }, sidePanelBtn, collapseBtn)
    );

    const detailText = h("div", { className: "detail-text" }, "待命观察中");
    const progressFill = h("div", { className: "progress-fill" });
    const detailBar = h(
      "div",
      { className: "detail-bar" },
      detailText,
      h("div", { className: "progress-track" }, progressFill)
    );

    // 人工核验审批栏 (仅在 WAIT_REVIEW 阶段弹出)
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
    // 防止在输入框打字时触发外部快捷键
    reviewInput.addEventListener("keydown", (e) => e.stopPropagation());

    const reviewPassBtn = h(
      "button",
      {
        className: "btn-pass",
        onClick: () => {
          reviewInput.value = "";
          approveReviewAndContinue();
        }
      },
      "✓ 核验通过 · 继续"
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
    const reviewBox = h(
      "div",
      { className: "review-box" },
      reviewTitle,
      reviewInput,
      h("div", { className: "review-btns" }, reviewPassBtn, reviewRejectBtn)
    );

    const toggleBtn = h(
      "button",
      {
        className: "btn primary",
        onClick: async () => {
          const lockInfo = getSessionLockStatus();
          // 若当前已开启但锁定在其他窗口 -> 点击直接将锁定接管到当前会话！
          if (config.enabled && !lockInfo.authorized) {
            runtime.replyCount = 0;
            runtime.reloadCount = 0;
            runtime.localRetryCount = 0;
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

    const reloadBtn = h(
      "button",
      {
        className: "btn",
        title: "保存快照并安全刷新当前会话",
        onClick: () => triggerSafeReload("用户手动触发安全自愈刷新")
      },
      "安全刷新"
    );

    const connMetric = h("div", { className: "metric" }, "在线");
    const connSub = h("div", { className: "sub" }, "保活锁就绪");
    const upstreamMetric = h("div", { className: "metric" }, "IDLE");
    const upstreamSub = h("div", { className: "sub" }, "0 KB · TTFB --");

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
      reviewBox,
      h("div", { className: "controls" }, toggleBtn, stepNowBtn, reloadBtn),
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
          h("div", { className: "card-title" }, "上游 & 执行态"),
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
      detailText,
      progressFill,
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

  function phaseColor(phase) {
    switch (phase) {
      case "STREAMING":
        return "#f59e0b";
      case "THINKING":
        return "#06b6d4";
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
    const displayPhase =
      config.enabled && !lockInfo.authorized ? "OBSERVE_ONLY" : runtime.phase;
    const displayDetail =
      config.enabled && !lockInfo.authorized
        ? lockInfo.reason
        : runtime.phaseDetail;

    const color = phaseColor(displayPhase);
    hudRefs.dot.style.background = color;
    hudRefs.dot.style.color = color;
    hudRefs.phaseBadge.textContent = displayPhase;
    hudRefs.phaseBadge.style.background = color;
    hudRefs.detailText.textContent = displayDetail;

    // 人工核验审批栏显隐
    if (displayPhase === "WAIT_REVIEW") {
      hudRefs.reviewBox.style.display = "flex";
      hudRefs.reviewTitle.textContent = `🔍 ${
        runtime.reviewReason || "人工核验挂起：请肉眼确认截图或里程碑"
      }`;
    } else {
      hudRefs.reviewBox.style.display = "none";
    }

    // 进度条：区分静默确认倒计时 vs 分级看门狗（普通 75s / 工具思考 360s）
    if (runtime.silenceDeadlineAt > Date.now() && lockInfo.authorized) {
      const total = Math.max(1500, Number(config.silenceMs) || 3500);
      const remain = Math.max(0, runtime.silenceDeadlineAt - Date.now());
      const pct = Math.min(100, Math.max(0, ((total - remain) / total) * 100));
      hudRefs.progressFill.style.width = `${pct.toFixed(0)}%`;
      hudRefs.progressFill.style.background = "#3b82f6";
    } else if (
      lockInfo.authorized &&
      displayPhase !== "WAIT_REVIEW" &&
      displayPhase !== "WAIT_APPROVAL"
    ) {
      const idleSec = (Date.now() - runtime.lastActivityAt) / 1000;
      const limit =
        runtime.execSubstate === "TOOL_OR_THINKING"
          ? Math.max(60, Number(config.toolStalledSec) || 360)
          : Math.max(20, Number(config.stalledSec) || 75);
      const pct = Math.min(100, (idleSec / limit) * 100);
      hudRefs.progressFill.style.width = `${pct.toFixed(0)}%`;
      hudRefs.progressFill.style.background =
        pct > 75
          ? "#ef4444"
          : runtime.execSubstate === "TOOL_OR_THINKING"
          ? "#06b6d4"
          : "#10b981";
    } else {
      hudRefs.progressFill.style.width = "0%";
    }

    // 主按钮文案：支持一键接管锁定到本会话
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

    // 1. 连接与保活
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

    // 2. 上游与执行子状态
    const upCode = runtime.upstreamHttpStatus
      ? `(${runtime.upstreamHttpStatus})`
      : "";
    const subTag =
      runtime.execSubstate === "TOOL_OR_THINKING"
        ? " · 思考/工具"
        : runtime.execSubstate === "APPROVAL"
        ? " · 待授权"
        : "";
    hudRefs.upstreamMetric.textContent = `${runtime.upstreamState}${upCode}${subTag}`;
    hudRefs.upstreamMetric.style.color =
      runtime.upstreamState === "ERROR"
        ? "#f87171"
        : runtime.execSubstate === "TOOL_OR_THINKING"
        ? "#22d3ee"
        : runtime.upstreamState === "STREAMING"
        ? "#fbbf24"
        : "#f1f5f9";
    const kb = (runtime.upstreamBytes / 1024).toFixed(1);
    const ttfb = runtime.upstreamTtfbMs ? `${runtime.upstreamTtfbMs}ms` : "--";
    hudRefs.upstreamSub.textContent = `${kb} KB · TTFB ${ttfb}`;

    // 3. 上下文与归档水位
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

    // 4. 会话锁定与条件路由进度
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

  // ==================== 9. DOM MutationObserver & 分级超时看门狗循环 ====================
  function startDomObserver() {
    const hostEl = document.getElementById("gemini-watcher-hud-host");
    const observer = new MutationObserver((mutations) => {
      if (hostEl && mutations.every((m) => hostEl.contains(m.target))) return;
      runtime.lastMutationAt = Date.now();

      if (!isSessionAuthorized()) return;

      const generating = isStopButtonVisible();
      if (generating) {
        runtime.lastActivityAt = Date.now();
        if (runtime.phase !== "STREAMING" && runtime.phase !== "THINKING") {
          setPhase("STREAMING", "检测到模型正在渲染输出...");
        }
      }

      if (
        runtime.phase !== "RECOVERING" &&
        runtime.phase !== "WAIT_REVIEW" &&
        runtime.phase !== "WAIT_APPROVAL"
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

      // 实时刷新思考/工具/审批子状态
      const sub = detectExecutionSubstate();
      runtime.execSubstate = sub.mode;

      if (tickCounter % 4 === 0) {
        sendHeartbeat();
      }
      if (tickCounter % 15 === 0) {
        await checkBackendConnectivity();
      }

      const authorized = isSessionAuthorized();

      // 若检测到工具权限确认按钮挂起：豁免超时刷新并发送一次桌面提醒
      if (authorized && sub.mode === "APPROVAL") {
        runtime.lastActivityAt = Date.now();
        if (config.autoApproveTools && Date.now() - runtime.lastAutoApproveAt > 2000) {
          runtime.lastAutoApproveAt = Date.now();
          addLog("ok", `已自动点击工具授权按钮: [${sub.label}]`);
          sub.button.click();
        } else {
          if (runtime.phase !== "WAIT_APPROVAL") {
            setPhase("WAIT_APPROVAL", `等待点击工具授权 [${sub.label}] (已暂停超时刷新)`);
          }
          const notifySig = `${runtime.userTurns}:${sub.label}`;
          if (runtime.lastApprovalNotifiedSig !== notifySig) {
            runtime.lastApprovalNotifiedSig = notifySig;
            addLog("warn", `检测到工具授权挂起 [${sub.label}]，等待人工确认`);
            chrome.runtime.sendMessage({
              type: "NOTIFY_EVENT",
              title: "工具调用等待权限确认",
              message: `Gemini 页面正等待点击「${sub.label}」，看门狗已自动暂停刷新计时。`
            });
          }
        }
        renderHud();
        return;
      } else if (runtime.phase === "WAIT_APPROVAL" && sub.mode !== "APPROVAL") {
        // 用户刚刚手动点击了允许按钮，自动恢复监控状态！
        addLog("ok", "工具授权已完成，恢复自动推进监控");
        runtime.lastActivityAt = Date.now();
        setPhase("THINKING", "工具已授权执行中...");
        scheduleTurnEvaluation(2500);
      }

      // 分级失活看门狗：仅对已授权绑定的主会话生效，且排除人工核验与审批状态
      if (
        authorized &&
        runtime.phase !== "NET_JITTER" &&
        runtime.phase !== "RECOVERING" &&
        runtime.phase !== "COMPLETED" &&
        runtime.phase !== "WAIT_REVIEW" &&
        runtime.phase !== "WAIT_APPROVAL"
      ) {
        const idleSec = (Date.now() - runtime.lastActivityAt) / 1000;
        const stallLimit =
          sub.mode === "TOOL_OR_THINKING"
            ? Math.max(60, Number(config.toolStalledSec) || 360)
            : Math.max(20, Number(config.stalledSec) || 75);

        const bannerErr = detectPageErrorBanner();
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
            }停滞超过 ${Math.round(idleSec)}s`
          );
          return;
        }
      }

      renderHud();
    }, 1000);
  }

  // ==================== 10. 配置同步与外部命令监听 ====================
  function initConfigSync() {
    chrome.storage.local.get(DEFAULT_CONFIG, async (saved) => {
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
        setPhase("PAUSED", "监控已暂停（遥测面板仍实时更新）");
      }
      renderHud();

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

      const authorized = isSessionAuthorized();

      if (changes.audioKeepAlive || changes.boundTabId || changes.boundConvId || changes.lockToSession) {
        if (authorized && config.audioKeepAlive) ensureSilentAudioKeepAlive();
        else stopSilentAudioKeepAlive();
      }

      if (changes.enabled || changes.boundTabId || changes.boundConvId) {
        if (config.enabled && authorized) {
          runtime.lastActivityAt = Date.now();
          runtime.consecutiveBranchHits = 0;
          ensureSilentAudioKeepAlive();
          addLog("ok", "当前会话已激活为主推进目标");
          if (runtime.phase === "PAUSED" || runtime.phase === "OBSERVE_ONLY") {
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
          addLog("warn", "已暂停自动推进");
          setPhase("PAUSED", "自动推进已暂停");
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
        approveReviewAndContinue().then(() => sendResponse({ ok: true }));
        return true;
      }

      if (msg.action === "REVIEW_REJECT") {
        rejectReviewAndHold(msg.note || "").then(() =>
          sendResponse({ ok: true })
        );
        return true;
      }

      if (msg.action === "BIND_HERE") {
        bindAndEnableThisSession(Boolean(msg.enable ?? config.enabled)).then(
          () => sendResponse({ ok: true })
        );
        return true;
      }

      if (msg.action === "RESET_COUNTERS") {
        runtime.replyCount = 0;
        runtime.mainStepSentCount = 0;
        runtime.reloadCount = 0;
        runtime.localRetryCount = 0;
        runtime.branchHitCount = 0;
        runtime.consecutiveBranchHits = 0;
        runtime.handoffSentWaitingFinal = false;
        runtime.lastMatchedRuleName = "";
        runtime.awaitingReplyForTurn = false;
        runtime.lastModelSignature = "";
        addLog("info", "已重置轮次、分支修正与归档状态");
        renderHud();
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
  addLog("info", "GeminiWatcher v1.2 引擎已挂载");
  initConfigSync();
  startDomObserver();
  startLifecycleTicker();
})();
