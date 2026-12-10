/**
 * GeminiWatcher v2.1.0 Shared Core Logic
 * 职责：
 * 1. 极简清晰的配置结构与迁移器（@挂载开关列表、识别「继续」自动推进、独立会话选项分析、工具自动审批）
 * 2. 「要求用户输入继续」意图识别器 (detectContinuePrompt)
 * 3. 独立分析会话提示词构造 & 选项 JSON 解析器 (buildOptionAnalysisPrompt / parseOptionAnalysisResponse) + 本地兜底选项解析
 * 4. 工具授权按钮打分与黑名单安全拦截、上下文压缩保护、云端选择器热同步与 SemVer 比较
 */
(() => {
  const EXTENSION_VERSION = "2.1.0";

  const GITHUB_DEFAULTS = {
    repo: "chunlan1995/GeminiWatcher",
    branch: "main"
  };

  const DEFAULT_APPROVAL_BLACKLIST_GENERAL =
    "delete_file, rm -rf, rmdir, del /f, Remove-Item, format , drop table, truncate , git push --force, git reset --hard, git clean -fd, 删除, 覆盖, 清空, 格式化";

  const DEFAULT_CONTINUE_TRIGGER_KEYWORDS =
    "输入继续, 输入「继续」, 输入“继续”, 回复继续, 回复「继续」, 回复“继续”, 说继续, 发送继续, 请说继续, 请回复继续, 请输入继续, 发送「继续」, 回复“继续”以, 告诉我继续, 确认后继续, 准备好了请说继续, 是否继续, 要继续吗, 需要我继续吗, type continue, type \"continue\", reply continue, say continue, shall i continue, should i continue, want me to continue, ready to continue";

  const DEFAULT_CONTINUE_EXCLUDE_KEYWORDS =
    "无需输入继续, 不用回复继续, 已经全部完成, 任务已完成, 无需继续";

  const DEFAULT_REMOTE_RULES = {
    schemaVersion: 1,
    updatedAt: "2026-12-10T00:00:00Z",
    selectors: {
      editor: [
        'rich-textarea div.ql-editor[contenteditable="true"]',
        'rich-textarea div[contenteditable="true"]',
        'div[role="textbox"][contenteditable="true"]',
        'div.ql-editor[contenteditable="true"]'
      ],
      composerAnchor: [
        ".input-area-container",
        "input-container",
        ".input-area",
        ".text-input-field",
        "rich-textarea"
      ],
      sendButton: [
        "button.send-button",
        'button[aria-label*="Send" i]:not([aria-label*="Stop" i])',
        'button[aria-label*="Submit" i]:not([aria-label*="Stop" i])',
        'button[aria-label*="发送"]:not([aria-label*="停止"])',
        'button[aria-label*="傳送"]:not([aria-label*="停止"])',
        'button[data-test-id="send-button"]'
      ],
      stopButton: [
        'button[aria-label*="Stop" i]',
        'button[aria-label*="停止"]',
        "button.stop",
        'button[data-test-id="stop-button"]'
      ],
      userQuery: [
        "user-query",
        ".user-query-container",
        '[data-test-id="user-query"]'
      ],
      modelResponse: [
        "model-response",
        ".response-container",
        "message-content"
      ],
      thoughts: [
        "model-thoughts",
        "thought-view",
        "thinking-process",
        '[data-test-id*="thought" i]',
        ".thought-container",
        ".thoughts-container"
      ],
      spinners: [
        "mat-spinner",
        "mat-progress-spinner",
        "mat-progress-bar",
        '[role="progressbar"]',
        ".tool-call-in-progress"
      ],
      retryButton: [
        'button[aria-label*="Retry" i]',
        'button[aria-label*="Try again" i]',
        'button[aria-label*="Regenerate" i]',
        'button[aria-label*="重试"]',
        'button[aria-label*="重試"]',
        'button[aria-label*="重新生成"]'
      ],
      compaction: [
        "mat-snack-bar-container",
        "simple-snack-bar",
        '[role="status"]',
        '[aria-live="polite"]',
        '[aria-live="assertive"]',
        '[data-test-id*="compact" i]',
        '[class*="compact" i]',
        '[class*="summariz" i]',
        "model-thoughts",
        "thought-view",
        ".thought-container"
      ],
      errorBanner: [
        "mat-snack-bar-container",
        "simple-snack-bar",
        ".error-banner",
        '[role="alert"]'
      ]
    },
    extraCompactionKeywords: [],
    extraErrorBannerKeywords: [],
    extraContinueKeywords: []
  };

  const DEFAULT_CONFIG = {
    // 1. 输入框上方悬浮 @挂载开关条（点击按钮为开关，发送时自动前置挂载）
    autoMountToolsEnabled: true,
    mountTools: [], // Array<{ name: string, enabled: boolean }>
    autoMountToolsList: "", // 兼容旧字段

    // 2. 极简自动推进：仅在回复要求用户输入「继续」时自动发送「继续」
    autoContinueEnabled: true,
    continueText: "继续",
    continueTriggerKeywords: DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
    silenceMs: 2800,

    // 3. 独立会话选项分析 & 弹窗选择
    optionAnalyzerEnabled: true,
    optionAnalyzerAutoPopup: true,

    // 4. 工具弹窗自动审批 + 高危黑名单
    autoApproveTools: true,
    autoApprovePriority: "always_first", // "always_first" | "once_first"
    autoApproveWhenPaused: true,
    autoApproveBlacklistEnabled: true,
    autoApproveBlacklist: DEFAULT_APPROVAL_BLACKLIST_GENERAL,

    // 5. 稳定守护与防休眠
    lockToSession: false,
    boundTabId: null,
    boundConvId: "",
    userTypingGuardEnabled: true,
    audioKeepAlive: true,
    autoReloadOnStall: true,
    stalledSec: 90,
    toolStalledSec: 360,
    compactingStalledSec: 240,
    reloadCooldownSec: 25,
    hardFreezeSec: 60,
    maxReloads: 4,
    notifyOnEvents: true,
    soundAlertEnabled: true,

    // 6. GitHub 直连自更新与云端规则热同步
    githubRepo: GITHUB_DEFAULTS.repo,
    githubBranch: GITHUB_DEFAULTS.branch,
    githubAutoCheckUpdate: true,
    githubAutoSyncRules: true,

    // 兼容标记
    enabled: true,
    migratedV210Simple: true
  };

  function parseCommaTerms(raw) {
    if (!raw || !String(raw).trim()) return [];
    return String(raw)
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /**
   * 规范化 @挂载工具开关列表：每项为 { name: string, enabled: boolean }
   */
  function normalizeMountTools(rawTools, legacyListStr = "") {
    const out = [];
    const seen = new Set();

    const addItem = (name, enabled = true) => {
      const clean = String(name || "")
        .replace(/^[@＠]+/, "")
        .trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ name: clean, enabled: Boolean(enabled) });
    };

    if (Array.isArray(rawTools)) {
      for (const item of rawTools) {
        if (typeof item === "string") {
          addItem(item, true);
        } else if (item && typeof item === "object" && item.name) {
          addItem(item.name, item.enabled !== false);
        }
      }
    }

    if (!out.length && legacyListStr && String(legacyListStr).trim()) {
      for (const term of parseCommaTerms(legacyListStr)) {
        addItem(term, true);
      }
    }

    return out;
  }

  function migrateConfig(rawSaved) {
    const existing = rawSaved && typeof rawSaved === "object" ? rawSaved : {};
    const merged = { ...DEFAULT_CONFIG, ...existing };
    const patch = {};

    const normalizedTools = normalizeMountTools(
      existing.mountTools,
      existing.autoMountToolsList
    );
    if (!Array.isArray(existing.mountTools) && normalizedTools.length) {
      merged.mountTools = normalizedTools;
      patch.mountTools = normalizedTools;
    } else if (!Array.isArray(merged.mountTools)) {
      merged.mountTools = [];
      patch.mountTools = [];
    }

    if (!existing.migratedV210Simple) {
      if (typeof existing.autoContinueEnabled !== "boolean") {
        merged.autoContinueEnabled = true;
      }
      if (!existing.continueText || !String(existing.continueText).trim()) {
        merged.continueText = "继续";
      }
      if (
        !existing.continueTriggerKeywords ||
        !String(existing.continueTriggerKeywords).trim()
      ) {
        merged.continueTriggerKeywords = DEFAULT_CONTINUE_TRIGGER_KEYWORDS;
      }
      if (typeof existing.optionAnalyzerEnabled !== "boolean") {
        merged.optionAnalyzerEnabled = true;
      }
      if (typeof existing.optionAnalyzerAutoPopup !== "boolean") {
        merged.optionAnalyzerAutoPopup = true;
      }
      if (typeof existing.autoMountToolsEnabled !== "boolean") {
        merged.autoMountToolsEnabled = true;
      }
      if (!existing.githubRepo) merged.githubRepo = GITHUB_DEFAULTS.repo;
      if (!existing.githubBranch) merged.githubBranch = GITHUB_DEFAULTS.branch;
      merged.migratedV210Simple = true;

      Object.assign(patch, {
        autoContinueEnabled: merged.autoContinueEnabled,
        continueText: merged.continueText,
        continueTriggerKeywords: merged.continueTriggerKeywords,
        optionAnalyzerEnabled: merged.optionAnalyzerEnabled,
        optionAnalyzerAutoPopup: merged.optionAnalyzerAutoPopup,
        autoMountToolsEnabled: merged.autoMountToolsEnabled,
        mountTools: merged.mountTools,
        githubRepo: merged.githubRepo,
        githubBranch: merged.githubBranch,
        migratedV210Simple: true
      });
    }

    return { config: merged, patch };
  }

  function compareVersions(a, b) {
    const parse = (v) =>
      String(v || "0.0.0")
        .replace(/^v/i, "")
        .split("-")[0]
        .split(".")
        .map((n) => parseInt(n, 10) || 0);
    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
      const na = pa[i] || 0;
      const nb = pb[i] || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  }

  function mergeRemoteRules(remote) {
    const baseSelectors = {};
    for (const [key, list] of Object.entries(DEFAULT_REMOTE_RULES.selectors)) {
      baseSelectors[key] = [...list];
    }
    const merged = {
      schemaVersion: DEFAULT_REMOTE_RULES.schemaVersion,
      updatedAt: DEFAULT_REMOTE_RULES.updatedAt,
      selectors: baseSelectors,
      extraCompactionKeywords: [],
      extraErrorBannerKeywords: [],
      extraContinueKeywords: []
    };

    if (!remote || typeof remote !== "object") return merged;
    if (typeof remote.updatedAt === "string") merged.updatedAt = remote.updatedAt;

    if (remote.selectors && typeof remote.selectors === "object") {
      for (const key of Object.keys(baseSelectors)) {
        const remoteList = remote.selectors[key];
        if (Array.isArray(remoteList)) {
          const valid = remoteList
            .filter((s) => typeof s === "string" && s.trim().length > 0 && s.length <= 240)
            .map((s) => s.trim());
          if (valid.length) {
            const seen = new Set(valid);
            for (const fb of baseSelectors[key]) {
              if (!seen.has(fb)) valid.push(fb);
            }
            merged.selectors[key] = valid;
          }
        }
      }
    }

    for (const k of [
      "extraCompactionKeywords",
      "extraErrorBannerKeywords",
      "extraContinueKeywords"
    ]) {
      if (Array.isArray(remote[k])) {
        merged[k] = remote[k]
          .filter((s) => typeof s === "string" && s.trim().length > 0 && s.length <= 120)
          .map((s) => s.trim());
      }
    }

    return merged;
  }

  function compileSafeRegex(patternStr, defaultFlags = "i") {
    const raw = (patternStr || "").trim();
    if (!raw) return { rx: null, error: null };
    try {
      const slashMatch = raw.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
      if (slashMatch) {
        const cleanFlags = slashMatch[2].replace(/g/g, "");
        return {
          rx: new RegExp(slashMatch[1], cleanFlags || defaultFlags || "i"),
          error: null
        };
      }
      const cleanDefault = String(defaultFlags || "i").replace(/g/g, "");
      return { rx: new RegExp(raw, cleanDefault || "i"), error: null };
    } catch (err) {
      return { rx: null, error: err.message };
    }
  }

  function extractContextSnippet(fullText, index, matchLen) {
    const start = Math.max(0, index - 50);
    const end = Math.min(fullText.length, index + matchLen + 70);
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

  function buildScopedTextsFromRawMarkdown(rawText) {
    const full = (rawText || "").trim();
    const fenceRegex = /```[\w+-]*\n?([\s\S]*?)```/g;
    const strip_code = full.replace(fenceRegex, "\n").trim();
    const tailSource = strip_code || full;
    const tail_only = tailSource.slice(-500);
    return { full, strip_code, tail_only };
  }

  // ==================== 1. 识别「要求用户输入继续」 ====================
  const MULTI_OPTION_SIGNAL_RX =
    /(?:方案\s*[A-D1-4一二三四]|选项\s*[A-D1-4一二三四]|Option\s*[A-D1-4]|请选择|你更倾向|倾向于哪种|你想选哪|哪一种方案|which\s+(?:option|approach)|choose\s+(?:one|between))/i;

  const EXPLICIT_CONTINUE_RX =
    /(?:请|可以|直接|只需|只需要)?\s*(?:输入|回复|发送|告诉我|说|敲|打)\s*[「“"『【(]?\s*继续\s*[」”"』】)]?|(?:如果|若|确认)[^。\n]{0,20}(?:请|直接)?\s*(?:输入|回复|说)\s*[「“"]?继续[」”"]?|是否(?:需要我)?继续|要(?:我)?继续吗|需要(?:我)?继续(?:吗|下一步)?|(?:type|reply|say|enter|send)\s+["'“]?continue["'”]?|(?:shall|should)\s+i\s+(?:continue|proceed)\??|want\s+me\s+to\s+continue\??/i;

  /**
   * 检测最新回复末尾是否明确要求用户输入「继续」。
   * 若末尾同时出现明显的“多方案选择”提问（如方案A/方案B、请选择），返回 shouldContinue: false，
   * 交由独立分析会话弹出选项框让用户选择，避免草率发「继续」。
   */
  function detectContinuePrompt(scopedTexts, customKeywords = "") {
    const texts =
      typeof scopedTexts === "string"
        ? buildScopedTextsFromRawMarkdown(scopedTexts)
        : scopedTexts || {};
    const source = String(texts.strip_code || texts.full || "").trim();
    if (!source) return { matched: false, reason: "" };

    const tail = source.slice(-420);
    const tailLower = tail.toLowerCase();

    for (const ex of parseCommaTerms(DEFAULT_CONTINUE_EXCLUDE_KEYWORDS)) {
      if (tailLower.includes(ex.toLowerCase())) {
        return { matched: false, reason: "" };
      }
    }

    // 若明显是在让用户从多个方案里做选择，则不要自动发「继续」，交给选项弹窗！
    if (MULTI_OPTION_SIGNAL_RX.test(tail)) {
      return { matched: false, reason: "", hasChoices: true };
    }

    const rxMatch = EXPLICIT_CONTINUE_RX.exec(tail);
    if (rxMatch && rxMatch[0]) {
      return {
        matched: true,
        reason: rxMatch[0].trim().slice(0, 48),
        snippet: extractContextSnippet(tail, rxMatch.index, rxMatch[0].length)
      };
    }

    const terms = parseCommaTerms(
      customKeywords && String(customKeywords).trim()
        ? customKeywords
        : DEFAULT_CONTINUE_TRIGGER_KEYWORDS
    );
    for (const term of terms) {
      if (!term) continue;
      if (term.startsWith("/") && term.lastIndexOf("/") > 1) {
        const { rx } = compileSafeRegex(term);
        const m = rx ? rx.exec(tail) : null;
        if (m && m[0]) {
          return {
            matched: true,
            reason: m[0].slice(0, 48),
            snippet: extractContextSnippet(tail, m.index, m[0].length)
          };
        }
        continue;
      }
      const idx = tailLower.indexOf(term.toLowerCase());
      if (idx !== -1) {
        return {
          matched: true,
          reason: tail.slice(idx, idx + term.length),
          snippet: extractContextSnippet(tail, idx, term.length)
        };
      }
    }

    return { matched: false, reason: "" };
  }

  // ==================== 2. 独立会话选项分析提示词 & JSON 解析 ====================
  function buildOptionAnalysisPrompt(replyText) {
    const clipped = String(replyText || "").trim().slice(-2800);
    return [
      "你是对话选项分析助手。请分析下方 AI 回复，提炼用户下一步可以选择的回答选项。",
      "请严格只输出一段纯 JSON（不要输出任何解释或额外文字），格式如下：",
      '{',
      '  "needsContinueOnly": false,',
      '  "summary": "用15~35字概括当前 AI 正在等用户决定或反馈什么",',
      '  "options": [',
      '    { "label": "简短按钮名(<=18字)", "reply": "用户选中后直接发送给 AI 的完整自然回复", "recommended": true }',
      '  ]',
      '}',
      "判断规则：",
      "1. 如果 AI 回复仅仅是在等用户输入“继续”往下推进，没有让用户选方案，请设 needsContinueOnly 为 true，options 设为空数组 []。",
      "2. 如果 AI 回复给出了多个方案/方向、提出了问题、需要用户确认细节或给出反馈，请提炼 2~5 个最实用清晰的可选回答放入 options（可以标记最稳妥的 1 项 recommended: true）。",
      "3. 如果 AI 已经完全答完且不需要用户再回答什么，设 needsContinueOnly 为 false，options 设为 []。",
      "",
      "待分析的 AI 回复：",
      "<<<",
      clipped,
      ">>>"
    ].join("\n");
  }

  function parseOptionAnalysisResponse(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return null;

    const tryParse = (candidate) => {
      try {
        return JSON.parse(candidate);
      } catch (_) {
        return null;
      }
    };

    let obj = null;
    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch && fenceMatch[1]) {
      obj = tryParse(fenceMatch[1].trim());
    }
    if (!obj) {
      const firstBrace = text.indexOf("{");
      const lastBrace = text.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        obj = tryParse(text.slice(firstBrace, lastBrace + 1));
      }
    }
    if (!obj || typeof obj !== "object") return null;

    const needsContinueOnly = Boolean(obj.needsContinueOnly);
    const summary =
      typeof obj.summary === "string" ? obj.summary.trim().slice(0, 140) : "";

    const rawOptions = Array.isArray(obj.options) ? obj.options : [];
    const options = [];
    for (const item of rawOptions) {
      if (!item || typeof item !== "object") continue;
      const label = String(item.label || item.title || "").trim().slice(0, 48);
      const reply = String(item.reply || item.prompt || item.text || label).trim();
      if (!label && !reply) continue;
      options.push({
        label: label || reply.slice(0, 24),
        reply: reply || label,
        recommended: Boolean(item.recommended)
      });
      if (options.length >= 6) break;
    }

    return { needsContinueOnly, summary, options };
  }

  /**
   * 本地轻量兜底选项提取（仅当独立分析会话超时/不可用时启用）
   */
  function extractLocalFallbackOptions(scopedTexts) {
    const texts =
      typeof scopedTexts === "string"
        ? buildScopedTextsFromRawMarkdown(scopedTexts)
        : scopedTexts || {};
    const tail = String(texts.strip_code || texts.full || "").slice(-1200);
    if (!tail) return null;

    const lines = tail
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    const options = [];
    const optRx =
      /^(?:[-*•]\s*)?(?:(?:\*\*|__)?(?:方案|选项|步骤|Option)\s*([A-D1-5一二三四五])(?:\*\*|__)?\s*[：:.\-、]|([1-5])\.\s+(?:\*\*)?([^\n*]{2,26})(?:\*\*)?[：:]?)(.*)$/i;

    for (const line of lines) {
      const m = optRx.exec(line);
      if (!m) continue;
      const tag = m[1] || m[2] || "";
      const head = (m[3] || m[4] || "").replace(/\*\*/g, "").trim();
      if (!head || head.length < 2) continue;
      const label = m[1]
        ? `方案 ${tag}：${head.slice(0, 16)}`
        : `${tag}. ${head.slice(0, 18)}`;
      const reply = m[1]
        ? `我选择方案 ${tag}（${head.slice(0, 40)}），请直接按这个方案执行。`
        : `我选择第 ${tag} 项（${head.slice(0, 40)}），请直接执行。`;
      options.push({ label, reply, recommended: options.length === 0 });
      if (options.length >= 5) break;
    }

    if (options.length < 2) return null;
    return {
      needsContinueOnly: false,
      summary: "检测到回复包含多个可选方案（本地快速提取）",
      options
    };
  }

  // ==================== 3. 工具审批分类与黑名单 ====================
  const NEGATIVE_APPROVAL_RX =
    /(不|拒|取消|禁|关闭|移除|删除|撤销|don't|dont|deny|reject|cancel|decline|never|revoke|remove|block|disable)/i;

  const TIER_ALWAYS_RX =
    /^(始终允许|始終允許|总是允许|總是允許|一直允许|一律允许|始终批准|总是批准|always\s+allow|allow\s+always|always\s+approve)(?:此工具|此操作|该工具|运行|执行|\s+this(?:\s+tool|\s+action)?)?$/i;

  const TIER_ALLOW_RX =
    /^(允许|允許|允许运行|允許執行|允许执行|允许此操作|允许此工具|允许并继续|确认允许|批准|allow|approve|allow\s+tool|allow\s+action|allow\s+execution|run\s+tool)$/i;

  const TIER_ONCE_RX =
    /^(允许一次|允許一次|仅允许一次|僅允許一次|仅本次允许|僅本次允許|本次允许|allow\s+once|allow\s+this\s+time|approve\s+once|allow\s+one\s+time)$/i;

  function classifyApprovalLabel(rawLabel, priorityMode = "always_first") {
    const clean = String(rawLabel || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();

    if (!clean || clean.length > 28) return null;
    if (NEGATIVE_APPROVAL_RX.test(clean)) return null;

    let tier = "";
    if (TIER_ALWAYS_RX.test(clean)) tier = "always";
    else if (TIER_ALLOW_RX.test(clean)) tier = "allow";
    else if (TIER_ONCE_RX.test(clean)) tier = "once";
    else return null;

    const score =
      priorityMode === "once_first"
        ? tier === "once"
          ? 300
          : tier === "allow"
          ? 200
          : 100
        : tier === "always"
        ? 300
        : tier === "allow"
        ? 200
        : 100;

    return { tier, score, label: clean };
  }

  function checkApprovalBlacklist(cardContextText, blacklistRaw) {
    const text = String(cardContextText || "").trim();
    if (!text) return { blocked: false, matched: "", snippet: "" };
    const terms = parseCommaTerms(blacklistRaw);
    if (!terms.length) return { blocked: false, matched: "", snippet: "" };

    const lower = text.toLowerCase();
    for (const term of terms) {
      if (!term) continue;
      if (term.startsWith("/") && term.lastIndexOf("/") > 1) {
        const { rx } = compileSafeRegex(term);
        if (rx) {
          const m = rx.exec(text);
          if (m && m[0]) {
            return {
              blocked: true,
              ruleTerm: term,
              matched: m[0].slice(0, 48),
              snippet: extractContextSnippet(text, m.index, m[0].length)
            };
          }
        }
        continue;
      }
      const idx = lower.indexOf(term.toLowerCase());
      if (idx !== -1) {
        return {
          blocked: true,
          ruleTerm: term,
          matched: text.slice(idx, idx + term.length),
          snippet: extractContextSnippet(text, idx, term.length)
        };
      }
    }
    return { blocked: false, matched: "", snippet: "" };
  }

  // ==================== 4. 上下文压缩 & 系统报错识别 ====================
  const COMPACTION_STATUS_RX =
    /(?:compacting|summarizing|condensing|optimizing)\s+(?:the\s+)?(?:conversation|context|chat|history|memory|session)|compacting\.{2,}|resuming\s+from\s+(?:a\s+)?compaction|(?:正在|开始)?\s*(?:压缩|精简|整理|汇总|摘要|优化)\s*(?:对话|会话|聊天|上下文|历史)|上下文\s*(?:压缩|精简|整理)\s*中|壓縮上下文|正在壓縮|精簡上下文|整理上下文/i;

  const ERROR_BANNER_RX =
    /something went wrong|an error occurred|network error|request failed|failed to generate|rate limit|quota exceeded|出了点问题|發生錯誤|请求失败|无法生成回复|网络异常|網路異常|连接中断|連線中斷/i;

  const MODEL_SYSTEM_ERROR_RX =
    /^(?:something went wrong|an error occurred|failed to generate|there was an error|sorry,\s*something went wrong|出了点问题|發生錯誤|无法生成回复|请求失败|网络异常|连接中断)/i;

  function detectCompactionText(rawText, extraKeywords = []) {
    const clean = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 600) return "";
    const m = COMPACTION_STATUS_RX.exec(clean);
    if (m) return m[0].slice(0, 60);
    if (Array.isArray(extraKeywords) && extraKeywords.length) {
      const lower = clean.toLowerCase();
      for (const kw of extraKeywords) {
        if (kw && lower.includes(String(kw).toLowerCase())) {
          return String(kw).slice(0, 60);
        }
      }
    }
    return "";
  }

  function isErrorBannerText(rawText, extraKeywords = []) {
    const clean = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 260) return false;
    if (COMPACTION_STATUS_RX.test(clean)) return false;
    if (ERROR_BANNER_RX.test(clean)) return true;
    if (Array.isArray(extraKeywords) && extraKeywords.length) {
      const lower = clean.toLowerCase();
      for (const kw of extraKeywords) {
        if (kw && lower.includes(String(kw).toLowerCase())) return true;
      }
    }
    return false;
  }

  function isModelReplySystemError(rawText, hasRetryBtn = false, extraKeywords = []) {
    const clean = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 180) return false;
    if (COMPACTION_STATUS_RX.test(clean)) return false;
    if (MODEL_SYSTEM_ERROR_RX.test(clean)) return true;
    if (hasRetryBtn && isErrorBannerText(clean, extraKeywords)) return true;
    return false;
  }

  globalThis.GW_SHARED = {
    EXTENSION_VERSION,
    GITHUB_DEFAULTS,
    DEFAULT_REMOTE_RULES,
    DEFAULT_APPROVAL_BLACKLIST_GENERAL,
    DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
    DEFAULT_CONTINUE_EXCLUDE_KEYWORDS,
    DEFAULT_CONFIG,
    parseCommaTerms,
    normalizeMountTools,
    migrateConfig,
    compareVersions,
    mergeRemoteRules,
    compileSafeRegex,
    extractContextSnippet,
    buildScopedTextsFromRawMarkdown,
    detectContinuePrompt,
    buildOptionAnalysisPrompt,
    parseOptionAnalysisResponse,
    extractLocalFallbackOptions,
    classifyApprovalLabel,
    checkApprovalBlacklist,
    detectCompactionText,
    isErrorBannerText,
    isModelReplySystemError
  };
})();
