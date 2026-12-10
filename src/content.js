/**
 * GeminiWatcher Content Engine & Shadow-DOM Telemetry HUD
 *
 * 核心能力：
 * 1. 多重防休眠 (Anti-Sleep)：Web Locks + Screen WakeLock + 极低增益静音 WebAudio + SW 长连接心跳
 * 2. 状态机与网络抗抖动：融合 MAIN-world 上游 HTTP 流事件 + DOM MutationObserver，识别网络抖动、报错横幅与假死
 * 3. 条件分支路由引擎 (Conditional Branching)：根据上游最新回复的关键词组合或正则特征动态选择追问模板、原地拦截修正、跳步或停机
 * 4. 失活自愈与无缝续接：刷新前保存会话进度快照，刷新加载后自动校验最后一条消息并续接未完成轮次
 * 5. Shadow DOM 实时仪表盘：零 TrustedHTML 冲突（纯 DOM 构建），直观展示状态、分支命中、上下文规模、连接/RTT、上游流速率与日志
 */
(() => {
  if (window.__GEMINI_WATCHER_CONTENT_ACTIVE__) return;
  window.__GEMINI_WATCHER_CONTENT_ACTIVE__ = true;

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
    mode: "loop", // "loop" | "queue"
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

  let config = { ...DEFAULT_CONFIG };

  const runtime = {
    tabId: null,
    phase: "PAUSED", // PAUSED | IDLE | STREAMING | SILENCE_WAIT | SENDING | WAITING_UPSTREAM | NET_JITTER | RECOVERING | COMPLETED
    phaseDetail: "待命观察中",
    replyCount: 0,
    reloadCount: 0,
    localRetryCount: 0,
    branchHitCount: 0,
    consecutiveBranchHits: 0,
    lastMatchedRuleName: "",
    lastActivityAt: Date.now(),
    lastMutationAt: Date.now(),
    silenceDeadlineAt: 0,
    lastModelSignature: "",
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
    if (runtime.logs.length > 30) runtime.logs.length = 30;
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

  function parseCommaTerms(raw) {
    if (!raw || !raw.trim()) return [];
    return raw
      .split(/[,，\n]/)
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

  function extractContextSnippet(fullText, index, matchLen) {
    const start = Math.max(0, index - 60);
    const end = Math.min(fullText.length, index + matchLen + 80);
    const prefix = start > 0 ? "..." : "";
    const suffix = end < fullText.length ? "..." : "";
    return (
      prefix +
      fullText
        .slice(start, end)
        .replace(/\s+/g, " ")
        .trim() +
      suffix
    );
  }

  function compileSafeRegex(patternStr) {
    const raw = (patternStr || "").trim();
    if (!raw) return null;
    try {
      const slashMatch = raw.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
      if (slashMatch) {
        const cleanFlags = slashMatch[2].replace(/g/g, "");
        return new RegExp(slashMatch[1], cleanFlags || "i");
      }
      return new RegExp(raw, "i");
    } catch (err) {
      addLog("warn", `正则语法无效 (${raw.slice(0, 24)}): ${err.message}`);
      return null;
    }
  }

  function renderBranchTemplate(templateStr, vars) {
    const raw = (templateStr || "").trim();
    if (!raw) return DEFAULT_CONFIG.loopPrompt;
    return raw.replace(
      /\{\{\s*(matched|snippet|step|turn|rule)\s*\}\}/g,
      (_full, key) => {
        const val = vars[key];
        return val !== undefined && val !== null ? String(val) : "";
      }
    );
  }

  /**
   * 评估上游最新回复是否命中条件分支规则
   * 按规则列表从上到下按优先级匹配第一条命中的启用规则
   */
  function evaluateBranchRules(latestModelText) {
    if (!config.branchingEnabled || !latestModelText) return null;
    const rules = Array.isArray(config.branchRules) ? config.branchRules : [];
    if (!rules.length) return null;

    const lowerText = latestModelText.toLowerCase();
    const currentStepNum = (Number(config.queueIndex) || 0) + 1;
    const nextTurnNum = runtime.replyCount + 1;

    for (const rule of rules) {
      if (!rule || !rule.enabled || !rule.pattern || !String(rule.pattern).trim()) {
        continue;
      }

      const matchType = rule.matchType || "keywords";
      let hit = null;

      if (matchType === "keywords") {
        const terms = parseCommaTerms(rule.pattern);
        for (const term of terms) {
          const idx = lowerText.indexOf(term.toLowerCase());
          if (idx !== -1) {
            const actualMatched = latestModelText.slice(idx, idx + term.length);
            hit = {
              matched: actualMatched,
              snippet: extractContextSnippet(latestModelText, idx, term.length)
            };
            break;
          }
        }
      } else if (matchType === "all_keywords") {
        const terms = parseCommaTerms(rule.pattern);
        if (terms.length > 0) {
          let allFound = true;
          let firstIdx = -1;
          let firstLen = 0;
          for (const term of terms) {
            const idx = lowerText.indexOf(term.toLowerCase());
            if (idx === -1) {
              allFound = false;
              break;
            }
            if (firstIdx === -1) {
              firstIdx = idx;
              firstLen = term.length;
            }
          }
          if (allFound) {
            hit = {
              matched: terms.join(" + "),
              snippet: extractContextSnippet(latestModelText, firstIdx, firstLen)
            };
          }
        }
      } else if (matchType === "regex") {
        const rx = compileSafeRegex(rule.pattern);
        if (rx) {
          const m = rx.exec(latestModelText);
          if (m && m[0]) {
            hit = {
              matched: m[0].slice(0, 80),
              snippet: extractContextSnippet(latestModelText, m.index, m[0].length)
            };
          }
        }
      }

      if (hit) {
        const ruleName = (rule.name || "未命名规则").trim();
        const action = rule.action || "inject_hold";
        const renderedPrompt = renderBranchTemplate(rule.template, {
          matched: hit.matched,
          snippet: hit.snippet,
          step: currentStepNum,
          turn: nextTurnNum,
          rule: ruleName
        });

        return {
          rule,
          ruleName,
          action,
          targetStep: Math.max(1, Number(rule.targetStep) || 1),
          matched: hit.matched,
          snippet: hit.snippet,
          prompt: renderedPrompt
        };
      }
    }

    return null;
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
    if (!config.audioKeepAlive) {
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
      if (config.enabled && config.audioKeepAlive) {
        ensureSilentAudioKeepAlive();
      }
    },
    { passive: true }
  );

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      acquireScreenWakeLock();
      if (config.enabled && config.audioKeepAlive) ensureSilentAudioKeepAlive();
    }
  });

  function connectBackgroundPort() {
    try {
      port = chrome.runtime.connect({ name: "gemini-watcher-keepalive" });
      runtime.swConnected = true;

      port.onMessage.addListener((msg) => {
        if (msg && msg.type === "HEARTBEAT_ACK") {
          runtime.swLastAckAt = Date.now();
          if (msg.tabId) runtime.tabId = msg.tabId;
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

  // ==================== 2. DOM 语义与上下文扫描 ====================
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

    if (models.length) {
      const mTxt = (models[models.length - 1].innerText || "").trim();
      const prevLen = runtime.latestModelChars;
      runtime.latestModelChars = mTxt.length;
      runtime.latestModelPreview = mTxt.replace(/\s+/g, " ").slice(-140);

      if (runtime.upstreamState === "STREAMING" && runtime.upstreamStartAt > 0) {
        const elapsedSec = Math.max(0.5, (Date.now() - runtime.upstreamStartAt) / 1000);
        const deltaChars = Math.max(0, mTxt.length - runtime.streamStartChars);
        runtime.streamCharsPerSec = Math.round(deltaChars / elapsedSec);
      }
      if (mTxt.length !== prevLen) {
        runtime.lastActivityAt = Date.now();
      }
      return mTxt;
    } else {
      runtime.latestModelChars = 0;
      runtime.latestModelPreview = "";
      return "";
    }
  }

  function buildTelemetrySummary() {
    const steps = parseQueueSteps(config.queueText);
    const activeRules = Array.isArray(config.branchRules)
      ? config.branchRules.filter((r) => r && r.enabled).length
      : 0;
    return {
      monitoringActive: Boolean(config.enabled),
      phase: runtime.phase,
      phaseDetail: runtime.phaseDetail,
      convId: runtime.convId,
      replyCount: runtime.replyCount,
      maxReplies: config.maxReplies,
      reloadCount: runtime.reloadCount,
      branchingEnabled: Boolean(config.branchingEnabled),
      activeBranchRules: activeRules,
      branchHitCount: runtime.branchHitCount,
      consecutiveBranchHits: runtime.consecutiveBranchHits,
      maxConsecutiveBranchHits: Number(config.maxConsecutiveBranchHits) || 3,
      lastMatchedRuleName: runtime.lastMatchedRuleName,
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
        statusPrefix ? `${statusPrefix} · 正在写入指令...` : "正在写入指令并触发发送..."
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
        `${statusPrefix ? `[${statusPrefix}] ` : ""}已发送 (${flatPreview.slice(0, 34)}${
          flatPreview.length > 34 ? "..." : ""
        })`
      );
      return true;
    } finally {
      setTimeout(() => {
        runtime.isSendingLock = false;
      }, 800);
    }
  }

  // ==================== 4. 推进决策引擎（含条件分支路由与终止守卫） ====================
  function checkStopKeywordsMatched(latestModelText) {
    if (!latestModelText) return "";
    const keywords = parseCommaTerms(config.stopKeywords);
    for (const kw of keywords) {
      if (kw && latestModelText.includes(kw)) return kw;
    }
    return "";
  }

  function resolveNextPrompt() {
    if (config.mode === "queue") {
      const steps = parseQueueSteps(config.queueText);
      const idx = Number(config.queueIndex) || 0;
      if (idx >= steps.length) {
        return {
          done: true,
          reason: `任务队列已全部执行完毕 (共 ${steps.length} 步)`
        };
      }
      return {
        done: false,
        prompt: steps[idx],
        advanceQueueIndex: idx + 1,
        stepLabel: `队列 ${idx + 1}/${steps.length}`
      };
    }
    return {
      done: false,
      prompt: (config.loopPrompt || DEFAULT_CONFIG.loopPrompt).trim(),
      advanceQueueIndex: null,
      stepLabel: `循环 ${runtime.replyCount + 1}/${config.maxReplies}`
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
    if (!config.enabled) return;
    if (runtime.phase === "RECOVERING" || runtime.phase === "NET_JITTER") return;

    const delay = Math.max(1500, Number(customDelayMs || config.silenceMs) || 3500);
    clearTimeout(silenceTimer);
    runtime.silenceDeadlineAt = Date.now() + delay;

    if (
      runtime.phase !== "STREAMING" &&
      runtime.phase !== "WAITING_UPSTREAM" &&
      !isStopButtonVisible()
    ) {
      setPhase("SILENCE_WAIT", `流静默确认中 (${(delay / 1000).toFixed(1)}s)...`);
    }

    silenceTimer = setTimeout(evaluateTurnAndAdvance, delay);
  }

  async function evaluateTurnAndAdvance() {
    runtime.silenceDeadlineAt = 0;
    if (!config.enabled) return;

    // 1. 网络在线检查
    if (!navigator.onLine || !runtime.probeOnline) {
      setPhase("NET_JITTER", "网络离线或抖动中，暂停推进等待恢复...");
      return;
    }

    // 2. 若仍在流式输出，顺延等待
    if (isStopButtonVisible() || runtime.upstreamState === "STREAMING") {
      setPhase("STREAMING", "上游仍在流式输出中...");
      scheduleTurnEvaluation();
      return;
    }

    const latestModelText = scanConversationContext();

    // 3. 检测页面错误提示或重试按钮
    const errBanner = detectPageErrorBanner();
    const retryBtn = findRetryButton();
    if (errBanner) {
      await handleDetectedError(`页面异常提示: ${errBanner}`, retryBtn);
      return;
    }

    // 4. 若用户消息数 > 模型消息数，说明刚发出去还在等回复
    if (runtime.userTurns > runtime.modelTurns) {
      setPhase("WAITING_UPSTREAM", "等待 Gemini 创建回复节点...");
      return;
    }

    if (!latestModelText || runtime.modelTurns === 0) {
      if (runtime.awaitingReplyForTurn) {
        setPhase("WAITING_UPSTREAM", "等待首轮上游响应...");
      } else {
        setPhase("IDLE", "等待首轮对话开启...");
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

    // 确认模型完成了一轮全新回答：解除等待标记并清零连续网络错误/刷新计数
    runtime.lastModelSignature = sig;
    runtime.awaitingReplyForTurn = false;
    runtime.localRetryCount = 0;
    runtime.reloadCount = 0;

    // 5. 检查全局终止关键词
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

    // 6. 检查最大推进总轮数
    if (runtime.replyCount >= Number(config.maxReplies || 20)) {
      setPhase("COMPLETED", `已达到最大推进轮数 (${config.maxReplies})，自动停机`);
      addLog("warn", `达到最大轮数上限 ${config.maxReplies}，停止自动应答`);
      await chrome.storage.local.set({ enabled: false });
      chrome.runtime.sendMessage({
        type: "NOTIFY_EVENT",
        title: "已达最大推进轮数",
        message: `已完成 ${runtime.replyCount} 轮自动推进。`
      });
      return;
    }

    // 7. 评估条件分支路由引擎 (Conditional Branching)
    const branchMatch = evaluateBranchRules(latestModelText);
    if (branchMatch) {
      runtime.lastMatchedRuleName = branchMatch.ruleName;

      if (branchMatch.action === "stop") {
        runtime.branchHitCount += 1;
        setPhase(
          "COMPLETED",
          `命中条件停机规则 [${branchMatch.ruleName}] ("${branchMatch.matched}")`
        );
        addLog("ok", `分支规则 [${branchMatch.ruleName}] 触发自动停机`);
        await chrome.storage.local.set({ enabled: false });
        chrome.runtime.sendMessage({
          type: "NOTIFY_EVENT",
          title: `分支规则触发停机: ${branchMatch.ruleName}`,
          message: `命中特征 "${branchMatch.matched}"，已自动结束推进。`
        });
        return;
      }

      if (branchMatch.action === "inject_hold") {
        const maxHold = Math.max(1, Number(config.maxConsecutiveBranchHits) || 3);
        if (runtime.consecutiveBranchHits >= maxHold) {
          setPhase(
            "PAUSED",
            `分支 [${branchMatch.ruleName}] 连续原地修正达 ${maxHold} 次上限，已暂停防死循环`
          );
          addLog(
            "error",
            `规则 [${branchMatch.ruleName}] 连续触发 ${maxHold} 次仍未消除特征 "${branchMatch.matched}"，自动暂停请求人工介入`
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
          `命中 [${branchMatch.ruleName}] ("${branchMatch.matched}") -> 原地追问修正 (${nextHoldIdx}/${maxHold})`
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
          runtime.branchHitCount += 1;
          runtime.consecutiveBranchHits = 0;
          if (config.mode === "queue") {
            const steps = parseQueueSteps(config.queueText);
            const nextIdx = Math.min(steps.length, (Number(config.queueIndex) || 0) + 1);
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
          `命中 [${branchMatch.ruleName}] ("${branchMatch.matched}") -> 发送模板并将队列游标跳转至第 ${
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

    // 8. 未命中任何分支拦截规则：重置连续修正计数，执行常规队列/循环推进
    runtime.consecutiveBranchHits = 0;
    runtime.lastMatchedRuleName = "";

    const nextPlan = resolveNextPrompt();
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
      if (nextPlan.advanceQueueIndex !== null) {
        config.queueIndex = nextPlan.advanceQueueIndex;
        await chrome.storage.local.set({ queueIndex: nextPlan.advanceQueueIndex });
      }
      renderHud();
    }
  }

  // ==================== 5. 异常重试、网络恢复与失活自愈刷新 ====================
  async function handleDetectedError(reason, retryBtn = null) {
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
        branchHitCount: runtime.branchHitCount,
        consecutiveBranchHits: runtime.consecutiveBranchHits,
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
    let idRes = null;
    try {
      idRes = await chrome.runtime.sendMessage({ type: "GET_TAB_IDENTITY" });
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
    runtime.branchHitCount = Number(record.branchHitCount) || 0;
    runtime.consecutiveBranchHits = Number(record.consecutiveBranchHits) || 0;
    runtime.lastSentPrompt = record.lastSentPrompt || "";

    addLog(
      "warn",
      `自愈刷新后恢复会话 (第 ${runtime.reloadCount} 次刷新，原因为: ${record.reason})`
    );
    if (!config.enabled) return;

    setPhase("RECOVERING", "等待 Gemini 历史对话 DOM 水合加载...");

    for (let i = 0; i < 18; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      scanConversationContext();
      if (findEditor() && (runtime.userTurns > 0 || runtime.modelTurns > 0)) {
        await new Promise((r) => setTimeout(r, 2000));
        break;
      }
    }

    const latestModelText = scanConversationContext();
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

    if (latestModelText) {
      addLog("ok", "恢复完成：模型上一轮回复已就绪，即将评估分支与下一轮推进");
      scheduleTurnEvaluation(2200);
    } else {
      setPhase("IDLE", "会话已恢复，等待指令");
    }
  }

  // ==================== 6. 监听 MAIN-World 上游流与网络事件 ====================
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
        if (config.enabled) setPhase("STREAMING", "已发起上游 StreamGenerate 请求...");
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
        if (config.enabled && runtime.phase !== "STREAMING") {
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
        if (config.enabled) {
          scheduleTurnEvaluation();
        } else {
          renderHud();
        }
        break;

      case "UPSTREAM_ERROR":
        if (data.isChatStream !== false) {
          runtime.upstreamState = "ERROR";
          runtime.upstreamHttpStatus = data.status || 0;
          addLog("error", `上游流异常 (HTTP ${data.status || 0} ${data.reason || ""})`);
          if (config.enabled) {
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
    if (config.enabled) {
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
      if (config.enabled) {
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

  // ==================== 7. Shadow DOM 悬浮可视化感知 HUD ====================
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
        width: 344px;
        background: rgba(15, 23, 42, 0.94);
        backdrop-filter: blur(12px);
        color: #e2e8f0;
        border: 1px solid rgba(148, 163, 184, 0.22);
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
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
        background: rgba(30, 41, 59, 0.85);
        border-bottom: 1px solid rgba(148, 163, 184, 0.15);
        cursor: move;
      }
      .panel.collapsed .header { border-bottom: none; padding: 6px 12px; }
      .brand { display: flex; align-items: center; gap: 7px; font-weight: 700; font-size: 12px; color: #f8fafc; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; box-shadow: 0 0 8px currentColor; }
      .badge {
        padding: 2px 7px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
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
        title: "打开侧边栏配置与条件分支编辑器",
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
      h("div", { className: "brand" }, dot, h("span", {}, "GeminiWatcher"), phaseBadge),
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

    const toggleBtn = h(
      "button",
      {
        className: "btn primary",
        onClick: async () => {
          const next = !config.enabled;
          if (next) {
            runtime.replyCount = 0;
            runtime.reloadCount = 0;
            runtime.localRetryCount = 0;
            runtime.consecutiveBranchHits = 0;
            runtime.lastActivityAt = Date.now();
            ensureSilentAudioKeepAlive();
          }
          await chrome.storage.local.set({ enabled: next });
        }
      },
      "启动自动推进"
    );

    const stepNowBtn = h(
      "button",
      {
        className: "btn",
        title: "立即评估分支规则或发送下一条推进指令",
        onClick: async () => {
          ensureSilentAudioKeepAlive();
          const latestText = scanConversationContext();
          const branchMatch = evaluateBranchRules(latestText);
          if (branchMatch && branchMatch.action !== "stop") {
            const ok = await injectAndSendPrompt(
              branchMatch.prompt,
              `手动分支:${branchMatch.ruleName}`
            );
            if (ok) {
              runtime.branchHitCount += 1;
              if (branchMatch.action === "inject_advance" && config.mode === "queue") {
                const steps = parseQueueSteps(config.queueText);
                await chrome.storage.local.set({
                  queueIndex: Math.min(steps.length, (Number(config.queueIndex) || 0) + 1)
                });
              } else if (branchMatch.action === "goto_step" && config.mode === "queue") {
                const steps = parseQueueSteps(config.queueText);
                const targetIdx = Math.max(
                  0,
                  Math.min(Math.max(0, steps.length - 1), branchMatch.targetStep - 1)
                );
                await chrome.storage.local.set({ queueIndex: targetIdx });
              }
            }
            return;
          }

          const plan = resolveNextPrompt();
          if (plan.done) {
            addLog("warn", plan.reason);
            return;
          }
          const ok = await injectAndSendPrompt(plan.prompt, plan.stepLabel);
          if (ok && plan.advanceQueueIndex !== null) {
            await chrome.storage.local.set({ queueIndex: plan.advanceQueueIndex });
          }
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
    const progMetric = h("div", { className: "metric" }, "0 / 20 轮");
    const progSub = h("div", { className: "sub" }, "分支: 就绪");

    const previewHeader = h("div", { className: "card-title" }, "上游最新回复摘要");
    const previewBox = h("div", { className: "preview-box" }, "等待模型输出...");
    const logList = h("div", { className: "log-list" });

    const body = h(
      "div",
      { className: "body" },
      detailBar,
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
          h("div", { className: "card-title" }, "上游流通道"),
          upstreamMetric,
          upstreamSub
        ),
        h(
          "div",
          { className: "card" },
          h("div", { className: "card-title" }, "上下文规模"),
          ctxMetric,
          ctxSub
        ),
        h(
          "div",
          { className: "card" },
          h("div", { className: "card-title" }, "推进 & 条件路由"),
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
      case "SILENCE_WAIT":
      case "SENDING":
      case "WAITING_UPSTREAM":
        return "#3b82f6";
      case "IDLE":
        return "#10b981";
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
    const color = phaseColor(runtime.phase);
    hudRefs.dot.style.background = color;
    hudRefs.dot.style.color = color;
    hudRefs.phaseBadge.textContent = runtime.phase;
    hudRefs.phaseBadge.style.background = color;
    hudRefs.detailText.textContent = runtime.phaseDetail;

    if (runtime.silenceDeadlineAt > Date.now()) {
      const total = Math.max(1500, Number(config.silenceMs) || 3500);
      const remain = Math.max(0, runtime.silenceDeadlineAt - Date.now());
      const pct = Math.min(100, Math.max(0, ((total - remain) / total) * 100));
      hudRefs.progressFill.style.width = `${pct.toFixed(0)}%`;
      hudRefs.progressFill.style.background = "#3b82f6";
    } else if (config.enabled) {
      const idleSec = (Date.now() - runtime.lastActivityAt) / 1000;
      const limit = Math.max(20, Number(config.stalledSec) || 75);
      const pct = Math.min(100, (idleSec / limit) * 100);
      hudRefs.progressFill.style.width = `${pct.toFixed(0)}%`;
      hudRefs.progressFill.style.background = pct > 75 ? "#ef4444" : "#10b981";
    } else {
      hudRefs.progressFill.style.width = "0%";
    }

    hudRefs.toggleBtn.textContent = config.enabled ? "暂停自动推进" : "启动自动推进";
    hudRefs.toggleBtn.className = config.enabled ? "btn warn" : "btn primary";

    const netOk = runtime.browserOnline && runtime.probeOnline;
    const rttStr = runtime.probeRttMs ? ` · ${runtime.probeRttMs}ms` : "";
    hudRefs.connMetric.textContent = netOk ? `在线${rttStr}` : "网络异常/离线";
    hudRefs.connMetric.style.color = netOk ? "#4ade80" : "#f87171";
    const locks = [
      runtime.swConnected ? "SW✓" : "SW×",
      runtime.webLockHeld ? "Lock✓" : "Lock×",
      runtime.audioLockRunning
        ? "Audio✓"
        : config.audioKeepAlive
        ? "Audio待点"
        : "Audio关"
    ].join(" ");
    hudRefs.connSub.textContent = locks;

    const upCode = runtime.upstreamHttpStatus ? ` (${runtime.upstreamHttpStatus})` : "";
    hudRefs.upstreamMetric.textContent = `${runtime.upstreamState}${upCode}`;
    hudRefs.upstreamMetric.style.color =
      runtime.upstreamState === "ERROR"
        ? "#f87171"
        : runtime.upstreamState === "STREAMING"
        ? "#fbbf24"
        : "#f1f5f9";
    const kb = (runtime.upstreamBytes / 1024).toFixed(1);
    const ttfb = runtime.upstreamTtfbMs ? `${runtime.upstreamTtfbMs}ms` : "--";
    hudRefs.upstreamSub.textContent = `${kb} KB · TTFB ${ttfb}`;

    hudRefs.ctxMetric.textContent = `U:${runtime.userTurns} / M:${runtime.modelTurns} 轮`;
    const kChars =
      runtime.totalChars >= 1000
        ? `${(runtime.totalChars / 1000).toFixed(1)}k`
        : String(runtime.totalChars);
    const kTok =
      runtime.estTokens >= 1000
        ? `${(runtime.estTokens / 1000).toFixed(1)}k`
        : String(runtime.estTokens);
    hudRefs.ctxSub.textContent = `${kChars} 字 ≈ ${kTok} Tok`;
    hudRefs.ctxSub.style.color = runtime.estTokens > 120000 ? "#fbbf24" : "#94a3b8";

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
    } else if (runtime.consecutiveBranchHits > 0) {
      const maxHold = Math.max(1, Number(config.maxConsecutiveBranchHits) || 3);
      hudRefs.progSub.textContent = `分支修正 ${runtime.consecutiveBranchHits}/${maxHold}: ${runtime.lastMatchedRuleName}`;
      hudRefs.progSub.style.color = "#38bdf8";
    } else {
      const branchText = config.branchingEnabled
        ? `路由:${activeRules}条(命中${runtime.branchHitCount})`
        : "路由:关";
      hudRefs.progSub.textContent = `${branchText} · 刷:${runtime.reloadCount}`;
      hudRefs.progSub.style.color = "#94a3b8";
    }

    const speedInfo =
      runtime.upstreamState === "STREAMING" && runtime.streamCharsPerSec > 0
        ? ` · ${runtime.streamCharsPerSec} 字/s`
        : "";
    hudRefs.previewHeader.textContent = `上游最新回复 (${runtime.latestModelChars} 字${speedInfo})`;
    hudRefs.previewBox.textContent =
      runtime.latestModelPreview || "暂无模型回复内容...";
  }

  // ==================== 8. DOM MutationObserver & 失活看门狗循环 ====================
  function startDomObserver() {
    const hostEl = document.getElementById("gemini-watcher-hud-host");
    const observer = new MutationObserver((mutations) => {
      if (hostEl && mutations.every((m) => hostEl.contains(m.target))) return;
      runtime.lastMutationAt = Date.now();

      const generating = isStopButtonVisible();
      if (generating) {
        runtime.lastActivityAt = Date.now();
        if (config.enabled && runtime.phase !== "STREAMING") {
          setPhase("STREAMING", "检测到模型正在流式渲染 DOM...");
        }
      }

      if (config.enabled && runtime.phase !== "RECOVERING") {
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

      if (tickCounter % 4 === 0) {
        sendHeartbeat();
      }
      if (tickCounter % 15 === 0) {
        await checkBackendConnectivity();
      }

      if (
        config.enabled &&
        runtime.phase !== "NET_JITTER" &&
        runtime.phase !== "RECOVERING" &&
        runtime.phase !== "COMPLETED"
      ) {
        const idleSec = (Date.now() - runtime.lastActivityAt) / 1000;
        const stallLimit = Math.max(20, Number(config.stalledSec) || 75);

        const bannerErr = detectPageErrorBanner();
        if (bannerErr && runtime.phase !== "SENDING") {
          await handleDetectedError(`检测到报错提示: ${bannerErr}`);
          return;
        }

        const isWaitingTurn =
          runtime.awaitingReplyForTurn ||
          runtime.phase === "WAITING_UPSTREAM" ||
          runtime.phase === "STREAMING" ||
          runtime.userTurns > runtime.modelTurns ||
          isStopButtonVisible();

        if (isWaitingTurn && idleSec >= stallLimit) {
          runtime.lastActivityAt = Date.now();
          await handleDetectedError(`上游响应停滞超过 ${Math.round(idleSec)}s`);
          return;
        }
      }

      renderHud();
    }, 1000);
  }

  // ==================== 9. 配置同步与外部命令监听 ====================
  function initConfigSync() {
    chrome.storage.local.get(DEFAULT_CONFIG, async (saved) => {
      config = {
        ...DEFAULT_CONFIG,
        ...saved,
        branchRules: Array.isArray(saved.branchRules)
          ? saved.branchRules
          : DEFAULT_BRANCH_RULES
      };
      if (config.enabled) {
        setPhase("IDLE", "监控已激活，正在评估会话状态...");
        ensureSilentAudioKeepAlive();
      } else {
        setPhase("PAUSED", "监控已暂停（遥测面板仍实时更新）");
      }
      scanConversationContext();
      renderHud();

      await attemptPostReloadRecovery();
      if (config.enabled && runtime.phase === "IDLE") {
        scheduleTurnEvaluation(2000);
      }
    });

    chrome.storage.onChanged.addListener((changes) => {
      for (const k of Object.keys(changes)) {
        if (k in DEFAULT_CONFIG) {
          config[k] = changes[k].newValue;
        }
      }

      if (changes.audioKeepAlive) {
        if (config.enabled && config.audioKeepAlive) ensureSilentAudioKeepAlive();
        else stopSilentAudioKeepAlive();
      }

      if (changes.enabled) {
        if (config.enabled) {
          runtime.lastActivityAt = Date.now();
          runtime.consecutiveBranchHits = 0;
          ensureSilentAudioKeepAlive();
          addLog("ok", "已启用自动监控与持续推进");
          setPhase("IDLE", "已启用，正在检查当前对话轮次...");
          scheduleTurnEvaluation(1500);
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
        (async () => {
          const latestText = scanConversationContext();
          const branchMatch = evaluateBranchRules(latestText);
          if (branchMatch && branchMatch.action !== "stop") {
            const ok = await injectAndSendPrompt(
              branchMatch.prompt,
              `手动分支:${branchMatch.ruleName}`
            );
            if (ok) {
              runtime.branchHitCount += 1;
              if (branchMatch.action === "inject_advance" && config.mode === "queue") {
                const steps = parseQueueSteps(config.queueText);
                await chrome.storage.local.set({
                  queueIndex: Math.min(steps.length, (Number(config.queueIndex) || 0) + 1)
                });
              } else if (branchMatch.action === "goto_step" && config.mode === "queue") {
                const steps = parseQueueSteps(config.queueText);
                const targetIdx = Math.max(
                  0,
                  Math.min(Math.max(0, steps.length - 1), branchMatch.targetStep - 1)
                );
                await chrome.storage.local.set({ queueIndex: targetIdx });
              }
            }
            sendResponse({ ok, branched: branchMatch.ruleName });
            return;
          }

          const plan = resolveNextPrompt();
          if (plan.done) {
            sendResponse({ ok: false, reason: plan.reason });
            return;
          }
          const ok = await injectAndSendPrompt(plan.prompt, plan.stepLabel);
          if (ok && plan.advanceQueueIndex !== null) {
            await chrome.storage.local.set({ queueIndex: plan.advanceQueueIndex });
          }
          sendResponse({ ok });
        })();
        return true;
      }
      if (msg.action === "RESET_COUNTERS") {
        runtime.replyCount = 0;
        runtime.reloadCount = 0;
        runtime.localRetryCount = 0;
        runtime.branchHitCount = 0;
        runtime.consecutiveBranchHits = 0;
        runtime.lastMatchedRuleName = "";
        runtime.awaitingReplyForTurn = false;
        runtime.lastModelSignature = "";
        addLog("info", "已重置轮次、分支命中与刷新计数器");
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
  addLog("info", "GeminiWatcher v1.1 引擎已挂载 (含条件分支路由)");
  initConfigSync();
  startDomObserver();
  startLifecycleTicker();
})();
