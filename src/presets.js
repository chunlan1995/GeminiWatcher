/**
 * GeminiWatcher v2.5.0 Shared Core Logic
 * - 流状态驱动引擎 (evaluateStreamHealth): 真实监控会话本身的 Fetch/XHR 上游流，流活跃绝不误打断或重复发送
 * - 单会话 ID 独立绑定架构 (sessionConfigs[convId]): @挂载工具、自动继续、Hydrogen 分析、工具审批严格按会话隔离
 * - 防“点点点 (...)”卡死自愈 + 死锁一键新会话自动续接 + 超强健 JSON 扫描解析器
 */
(() => {
  const EXTENSION_VERSION = "2.5.0";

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
    updatedAt: "2026-12-14T03:00:00Z",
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
      modelSwitcherButton: [
        "bard-mode-switcher button",
        '[data-test-id="bard-mode-menu-button"]',
        'button[data-test-id*="mode-switcher" i]',
        'button[data-test-id*="model-picker" i]',
        'button[aria-label*="Switch model" i]',
        'button[aria-label*="Select model" i]',
        'button[aria-label*="选择模型"]',
        'button[aria-label*="切换模型"]'
      ],
      modelMenuOption: [
        '.cdk-overlay-pane [role="menuitemradio"]',
        '.cdk-overlay-pane [role="menuitem"]',
        '.cdk-overlay-pane [role="option"]',
        ".cdk-overlay-pane .mat-mdc-menu-item",
        ".cdk-overlay-pane button"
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
        ".response-container-loader",
        ".loading-dots",
        ".shimmer",
        "bard-avatar[animating]",
        "bard-avatar[is-animating]",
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

  /**
   * 严格按单个 Gemini 会话 ID (convId) 独立绑定的选项字段（绝不跨会话污染）
   */
  const SESSION_SCOPED_KEYS = [
    "autoMountToolsEnabled",
    "mountTools",
    "autoMountToolsList",
    "autoContinueEnabled",
    "continueText",
    "continueTriggerKeywords",
    "optionAnalyzerEnabled",
    "analyzerModelName",
    "optionAnalyzerAutoPopup",
    "autoApproveTools",
    "autoApprovePriority",
    "autoApproveBlacklistEnabled",
    "autoApproveBlacklist"
  ];

  /**
   * 未配置过的新会话默认干净配置：
   * - 悬浮条默认可见方便随手配置，但挂载工具列表为空、所有自动化开关默认关闭，彻底杜绝污染其他无关会话
   */
  const DEFAULT_SESSION_CONFIG = {
    autoMountToolsEnabled: true,
    mountTools: [],
    autoMountToolsList: "",
    autoContinueEnabled: false,
    continueText: "继续",
    continueTriggerKeywords: DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
    optionAnalyzerEnabled: false,
    analyzerModelName: "Hydrogen",
    optionAnalyzerAutoPopup: false,
    autoApproveTools: false,
    autoApprovePriority: "always_first",
    autoApproveBlacklistEnabled: true,
    autoApproveBlacklist: DEFAULT_APPROVAL_BLACKLIST_GENERAL
  };

  const DEFAULT_CONFIG = {
    // 会话级字段基线（运行时会由当前会话 ID 的 sessionConfigs[sessionKey] 覆盖）
    ...DEFAULT_SESSION_CONFIG,

    // 按会话 ID 存储的独立配置映射 { "conv:<id>": { ... }, "draft:<tabId>": { ... } }
    sessionConfigs: {},
    // 全局记忆的常用 @工具名称（仅作为「+ 添加@」快捷提示，不会自动启用或污染任何会话）
    knownMountToolNames: [],

    // 全局通用：稳定守护、卡死解卡、体验与防休眠
    silenceMs: 2800,
    lockToSession: false,
    boundTabId: null,
    boundConvId: "",
    userTypingGuardEnabled: true,
    audioKeepAlive: true,
    autoUnstickEnabled: true,
    autoReloadOnStall: true,
    dotsStalledSec: 75,
    stalledSec: 120,
    toolStalledSec: 360,
    compactingStalledSec: 240,
    maxDeadlockStrikes: 2,
    autoMigrateOnDeadlock: false,
    reloadCooldownSec: 30,
    hardFreezeSec: 60,
    maxReloads: 3,
    notifyOnEvents: true,
    soundAlertEnabled: true,

    // 全局通用：GitHub 直连自更新与云端规则热同步
    githubRepo: GITHUB_DEFAULTS.repo,
    githubBranch: GITHUB_DEFAULTS.branch,
    githubAutoCheckUpdate: true,
    githubAutoSyncRules: true,

    enabled: true,
    migratedV210Simple: true,
    migratedV220Hydrogen: true,
    migratedV230AntiStuck: true,
    migratedV240PerSession: true,
    migratedV250StreamEngine: true
  };

  function parseCommaTerms(raw) {
    if (!raw || !String(raw).trim()) return [];
    return String(raw)
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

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
        if (typeof item === "string") addItem(item, true);
        else if (item && typeof item === "object" && item.name) {
          addItem(item.name, item.enabled !== false);
        }
      }
    }

    if (!out.length && legacyListStr && String(legacyListStr).trim()) {
      for (const term of parseCommaTerms(legacyListStr)) addItem(term, true);
    }

    return out;
  }

  function makeSessionKey(convId, tabId = null) {
    const cleanConv = String(convId || "").trim();
    if (cleanConv) return `conv:${cleanConv}`;
    if (tabId !== null && tabId !== undefined && String(tabId).trim() !== "") {
      return `draft:${tabId}`;
    }
    return "draft:local";
  }

  function pickSessionFields(obj) {
    const src = obj && typeof obj === "object" ? obj : {};
    const out = {};
    for (const k of SESSION_SCOPED_KEYS) {
      if (k in src && src[k] !== undefined) out[k] = src[k];
    }
    if ("mountTools" in out || "autoMountToolsList" in out) {
      out.mountTools = normalizeMountTools(out.mountTools, out.autoMountToolsList);
      out.autoMountToolsList = out.mountTools.map((t) => t.name).join(", ");
    }
    return out;
  }

  function extractSessionConfig(allSessionConfigs, sessionKey) {
    const map =
      allSessionConfigs && typeof allSessionConfigs === "object"
        ? allSessionConfigs
        : {};
    const raw = sessionKey && map[sessionKey] && typeof map[sessionKey] === "object"
      ? map[sessionKey]
      : null;
    const merged = {
      ...DEFAULT_SESSION_CONFIG,
      ...(raw ? pickSessionFields(raw) : {})
    };
    merged.mountTools = normalizeMountTools(
      merged.mountTools,
      raw ? raw.autoMountToolsList : ""
    );
    merged.autoMountToolsList = merged.mountTools.map((t) => t.name).join(", ");
    return merged;
  }

  function mergeKnownToolNames(existingNames, toolsOrNames) {
    const out = [];
    const seen = new Set();
    const pushName = (raw) => {
      const clean = String(raw || "")
        .replace(/^[@＠]+/, "")
        .trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(clean);
    };
    if (Array.isArray(existingNames)) {
      for (const n of existingNames) pushName(n);
    }
    if (Array.isArray(toolsOrNames)) {
      for (const item of toolsOrNames) {
        if (typeof item === "string") pushName(item);
        else if (item && typeof item === "object" && item.name) pushName(item.name);
      }
    } else if (typeof toolsOrNames === "string") {
      for (const term of parseCommaTerms(toolsOrNames)) pushName(term);
    }
    return out.slice(0, 30);
  }

  function upsertSessionConfig(allSessionConfigs, sessionKey, patch, meta = {}) {
    const next = {
      ...(allSessionConfigs && typeof allSessionConfigs === "object"
        ? allSessionConfigs
        : {})
    };
    if (!sessionKey) return next;
    const prev = next[sessionKey] && typeof next[sessionKey] === "object"
      ? next[sessionKey]
      : {};
    const base = extractSessionConfig(next, sessionKey);
    const cleanPatch = pickSessionFields(patch);
    const updated = {
      ...base,
      ...cleanPatch,
      convId:
        meta.convId !== undefined
          ? String(meta.convId || "")
          : prev.convId || (sessionKey.startsWith("conv:") ? sessionKey.slice(5) : ""),
      title:
        meta.title !== undefined && String(meta.title).trim()
          ? String(meta.title).trim().slice(0, 80)
          : prev.title || "",
      updatedAt: Date.now()
    };
    updated.mountTools = normalizeMountTools(updated.mountTools, "");
    updated.autoMountToolsList = updated.mountTools.map((t) => t.name).join(", ");
    next[sessionKey] = updated;

    // LRU 限制：最多保留 150 个已保存会话配置，避免长期使用导致存储膨胀
    const convKeys = Object.keys(next).filter((k) => k.startsWith("conv:"));
    if (convKeys.length > 150) {
      convKeys.sort(
        (a, b) => Number((next[a] && next[a].updatedAt) || 0) - Number((next[b] && next[b].updatedAt) || 0)
      );
      for (const oldKey of convKeys.slice(0, convKeys.length - 150)) {
        delete next[oldKey];
      }
    }
    return next;
  }

  function promoteDraftSessionConfig(allSessionConfigs, tabId, newConvId, title = "") {
    const map =
      allSessionConfigs && typeof allSessionConfigs === "object"
        ? { ...allSessionConfigs }
        : {};
    const cleanConv = String(newConvId || "").trim();
    if (!cleanConv) return { sessionConfigs: map, promoted: false };
    const draftKey = makeSessionKey("", tabId);
    const convKey = makeSessionKey(cleanConv, tabId);
    const draftEntry = map[draftKey];
    if (!draftEntry || typeof draftEntry !== "object") {
      return { sessionConfigs: map, promoted: false };
    }
    delete map[draftKey];
    // 仅在目标 convId 尚未配置时将草稿提升为该会话绑定配置，避免覆盖已有会话
    if (!map[convKey]) {
      const promoted = upsertSessionConfig(map, convKey, draftEntry, {
        convId: cleanConv,
        title: title || draftEntry.title || ""
      });
      return { sessionConfigs: promoted, promoted: true };
    }
    return { sessionConfigs: map, promoted: false };
  }

  function deleteSessionConfig(allSessionConfigs, sessionKey) {
    const next = {
      ...(allSessionConfigs && typeof allSessionConfigs === "object"
        ? allSessionConfigs
        : {})
    };
    if (sessionKey && sessionKey in next) {
      delete next[sessionKey];
    }
    return next;
  }

  function resolveEffectiveConfig(globalConfig, sessionConfig) {
    const g = { ...DEFAULT_CONFIG, ...(globalConfig && typeof globalConfig === "object" ? globalConfig : {}) };
    const s = { ...DEFAULT_SESSION_CONFIG, ...(sessionConfig && typeof sessionConfig === "object" ? pickSessionFields(sessionConfig) : {}) };
    s.mountTools = normalizeMountTools(s.mountTools, "");
    s.autoMountToolsList = s.mountTools.map((t) => t.name).join(", ");
    return { ...g, ...s };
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
      if (!existing.continueText || !String(existing.continueText).trim()) {
        merged.continueText = "继续";
      }
      if (
        !existing.continueTriggerKeywords ||
        !String(existing.continueTriggerKeywords).trim()
      ) {
        merged.continueTriggerKeywords = DEFAULT_CONTINUE_TRIGGER_KEYWORDS;
      }
      if (!existing.githubRepo) merged.githubRepo = GITHUB_DEFAULTS.repo;
      if (!existing.githubBranch) merged.githubBranch = GITHUB_DEFAULTS.branch;
      merged.migratedV210Simple = true;
      Object.assign(patch, {
        continueText: merged.continueText,
        continueTriggerKeywords: merged.continueTriggerKeywords,
        githubRepo: merged.githubRepo,
        githubBranch: merged.githubBranch,
        migratedV210Simple: true
      });
    }

    if (!existing.migratedV220Hydrogen) {
      merged.analyzerModelName =
        (existing.analyzerModelName && String(existing.analyzerModelName).trim()) ||
        "Hydrogen";
      merged.migratedV220Hydrogen = true;
      Object.assign(patch, {
        analyzerModelName: merged.analyzerModelName,
        migratedV220Hydrogen: true
      });
    }

    if (!existing.migratedV230AntiStuck) {
      merged.dotsStalledSec =
        Number(existing.dotsStalledSec) >= 15
          ? Number(existing.dotsStalledSec)
          : DEFAULT_CONFIG.dotsStalledSec;
      merged.maxDeadlockStrikes =
        Number(existing.maxDeadlockStrikes) >= 1
          ? Number(existing.maxDeadlockStrikes)
          : DEFAULT_CONFIG.maxDeadlockStrikes;
      merged.autoMigrateOnDeadlock =
        typeof existing.autoMigrateOnDeadlock === "boolean"
          ? existing.autoMigrateOnDeadlock
          : false;
      merged.migratedV230AntiStuck = true;
      Object.assign(patch, {
        dotsStalledSec: merged.dotsStalledSec,
        maxDeadlockStrikes: merged.maxDeadlockStrikes,
        autoMigrateOnDeadlock: merged.autoMigrateOnDeadlock,
        migratedV230AntiStuck: true
      });
    }

    if (!existing.migratedV240PerSession) {
      const known = mergeKnownToolNames(
        existing.knownMountToolNames,
        normalizedTools
      );
      const sessionConfigs =
        existing.sessionConfigs && typeof existing.sessionConfigs === "object"
          ? { ...existing.sessionConfigs }
          : {};
      merged.knownMountToolNames = known;
      merged.sessionConfigs = sessionConfigs;
      merged.migratedV240PerSession = true;
      Object.assign(patch, {
        knownMountToolNames: known,
        sessionConfigs,
        migratedV240PerSession: true
      });
    }

    if (!existing.migratedV250StreamEngine) {
      merged.autoUnstickEnabled =
        typeof existing.autoUnstickEnabled === "boolean"
          ? existing.autoUnstickEnabled
          : true;
      const oldDots = Number(existing.dotsStalledSec) || 0;
      merged.dotsStalledSec = oldDots >= 60 ? oldDots : DEFAULT_CONFIG.dotsStalledSec;
      const oldStall = Number(existing.stalledSec) || 0;
      merged.stalledSec = oldStall >= 100 ? oldStall : DEFAULT_CONFIG.stalledSec;
      merged.migratedV250StreamEngine = true;
      Object.assign(patch, {
        autoUnstickEnabled: merged.autoUnstickEnabled,
        dotsStalledSec: merged.dotsStalledSec,
        stalledSec: merged.stalledSec,
        migratedV250StreamEngine: true
      });
    }

    if (!merged.sessionConfigs || typeof merged.sessionConfigs !== "object") {
      merged.sessionConfigs = {};
    }
    if (!Array.isArray(merged.knownMountToolNames)) {
      merged.knownMountToolNames = [];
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

  // ==================== 2. 独立 Hydrogen 会话分析提示词 & 超强健 JSON 解析器 ====================
  function buildOptionAnalysisPrompt(replyText) {
    const clipped = String(replyText || "").trim().slice(-2800);
    return [
      "你是对话选项分析助手。请分析下方 AI 回复，提炼用户下一步可以选择的回答选项。",
      "请严格只输出一个 JSON 对象（不要输出任何多余解释），格式如下：",
      '{"needsContinueOnly":false,"summary":"一句话概括当前需要决定或反馈什么","options":[{"label":"简短按钮标题(<=16字)","reply":"选中后填入聊天框的完整回复","recommended":true}]}',
      "规则：",
      "1. 如果回复只是让用户输入“继续”往下走，设 needsContinueOnly 为 true，options 为 []。",
      "2. 如果回复给出多个方案/方向、提问、待确认项或下一步建议，提炼 2~5 个最实用清晰的可选回答放入 options。",
      "3. 即使回复是阶段性总结，只要通常有自然的下一步追问（如确认通过、要求补充测试、优化细节），也可以提供 2~3 个实用回复选项。",
      "",
      "待分析的 AI 回复：",
      "<<<",
      clipped,
      ">>>"
    ].join("\n");
  }

  /**
   * 扫描文本中所有括号平衡的 JSON 对象 / 数组片段（正确处理字符串内部的引号与转义字符）
   */
  function extractBalancedJsonCandidates(rawText) {
    const text = String(rawText || "");
    const candidates = [];

    // 1. 优先提取 ```json ... ``` 或 ``` ... ``` 代码块
    const fenceRx = /```(?:json)?\s*([\s\S]*?)```/gi;
    let fm;
    while ((fm = fenceRx.exec(text)) !== null) {
      if (fm[1] && fm[1].trim()) candidates.push(fm[1].trim());
    }

    // 2. 扫描所有顶层括号平衡的 {...} 与 [...] 块
    for (let i = 0; i < text.length; i++) {
      const openCh = text[i];
      if (openCh !== "{" && openCh !== "[") continue;
      const closeCh = openCh === "{" ? "}" : "]";

      let depth = 0;
      let inStr = false;
      let escaped = false;
      for (let j = i; j < text.length; j++) {
        const ch = text[j];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
          continue;
        }
        if (ch === openCh) depth += 1;
        else if (ch === closeCh) {
          depth -= 1;
          if (depth === 0) {
            const slice = text.slice(i, j + 1).trim();
            if (slice.length >= 2) candidates.push(slice);
            i = j;
            break;
          }
        }
      }
    }

    return candidates;
  }

  function tryRepairAndParseJson(candidate) {
    const clean = String(candidate || "")
      .replace(/^\uFEFF/, "")
      .replace(/[\u200B-\u200D]/g, "")
      .trim();
    if (!clean) return null;

    // 1. 直接解析
    try {
      return JSON.parse(clean);
    } catch (_) {}

    // 2. 修复尾随逗号 (e.g. , } 或 , ])
    const noTrailingComma = clean.replace(/,\s*([}\]])/g, "$1");
    try {
      return JSON.parse(noTrailingComma);
    } catch (_) {}

    // 3. 修复中文弯引号被误用作 JSON 键/值边界的情况
    const normalizedQuotes = noTrailingComma
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'");
    try {
      return JSON.parse(normalizedQuotes);
    } catch (_) {}

    return null;
  }

  function normalizeParsedAnalysisObject(parsed) {
    if (!parsed || typeof parsed !== "object") return null;

    // 兼容直接返回顶层数组 [{ label, reply }, ...] 或 ["回复1", "回复2"]
    let obj = parsed;
    if (Array.isArray(parsed)) {
      obj = { needsContinueOnly: false, summary: "", options: parsed };
    }

    const rawOptions =
      (Array.isArray(obj.options) && obj.options) ||
      (Array.isArray(obj.choices) && obj.choices) ||
      (Array.isArray(obj.answers) && obj.answers) ||
      (Array.isArray(obj.suggestions) && obj.suggestions) ||
      (Array.isArray(obj.replies) && obj.replies) ||
      (Array.isArray(obj.items) && obj.items) ||
      (Array.isArray(obj.candidates) && obj.candidates) ||
      null;

    const hasContinueFlag =
      "needsContinueOnly" in obj ||
      "needs_continue_only" in obj ||
      "continueOnly" in obj;
    const hasSummary = typeof obj.summary === "string";

    // 必须具备目标结构特征，避免把正文里偶然出现的无关 JSON（如 {"a":1}）误当选项
    if (!rawOptions && !hasContinueFlag && !hasSummary) {
      return null;
    }

    const needsContinueOnly = Boolean(
      obj.needsContinueOnly ?? obj.needs_continue_only ?? obj.continueOnly
    );
    const summary =
      typeof obj.summary === "string" ? obj.summary.trim().slice(0, 140) : "";

    const options = [];
    for (const item of rawOptions || []) {
      if (typeof item === "string") {
        const s = item.trim();
        if (!s) continue;
        options.push({
          label: s.slice(0, 22),
          reply: s,
          recommended: options.length === 0
        });
      } else if (item && typeof item === "object") {
        const label = String(
          item.label ??
            item.title ??
            item.name ??
            item.option ??
            item.short ??
            item.key ??
            ""
        )
          .trim()
          .slice(0, 48);
        const reply = String(
          item.reply ??
            item.text ??
            item.content ??
            item.prompt ??
            item.answer ??
            item.message ??
            item.value ??
            item.response ??
            label
        ).trim();
        if (!label && !reply) continue;
        options.push({
          label: label || reply.slice(0, 22),
          reply: reply || label,
          recommended: Boolean(item.recommended ?? item.isRecommended ?? item.default)
        });
      }
      if (options.length >= 6) break;
    }

    return { needsContinueOnly, summary, options };
  }

  function parseOptionAnalysisResponse(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return null;

    // 1. 先尝试整段直接解析
    const direct = normalizeParsedAnalysisObject(tryRepairAndParseJson(text));
    if (direct) return direct;

    // 2. 扫描所有候选块，优先挑选包含最多 options 的合法结构
    const candidates = extractBalancedJsonCandidates(text);
    let best = null;
    for (const cand of candidates) {
      const parsed = tryRepairAndParseJson(cand);
      const norm = normalizeParsedAnalysisObject(parsed);
      if (!norm) continue;
      if (
        !best ||
        norm.options.length > best.options.length ||
        (norm.options.length === best.options.length && norm.needsContinueOnly)
      ) {
        best = norm;
      }
    }
    return best;
  }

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

  /**
   * 判定模型回复节点是否仅有空白、占位标签或“点点点”加载动画，没有真正正文产出
   */
  function isEmptyOrDotsOnlyText(rawText) {
    const cleaned = String(rawText || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(
        /\b(?:gemini\s+said|show\s+thinking|hide\s+thinking|thinking|loading)\b/gi,
        ""
      )
      .replace(/(?:gemini\s*说|显示思路|隐藏思路|正在思考|思考中|加载中)/gi, "")
      .replace(/[\s.。…·•●○\-_~|]+/g, "")
      .trim();
    return cleaned.length < 3;
  }

  /**
   * 当旧会话因后端死锁（持续“...”且刷新无效）无法继续时，构造供新干净会话直接承接的续接提示词
   */
  function buildDeadlockRescuePrompt({
    convUrl = "",
    recentTurns = [],
    stuckUserPrompt = "",
    reason = "原会话卡在加载点点点且刷新无效"
  } = {}) {
    const lines = [
      `【会话卡死自动续接 · ${reason}】`,
      convUrl ? `原卡死会话参考链接：${convUrl}` : "",
      "请直接承接以下最近上下文继续处理我的最后一条请求（不要重复已经完成的部分）："
    ];

    if (Array.isArray(recentTurns) && recentTurns.length > 0) {
      const historyParts = [];
      for (const turn of recentTurns.slice(-4)) {
        if (!turn || !turn.text) continue;
        const role = turn.role === "user" ? "用户" : "助手";
        historyParts.push(
          `[${role}] ${String(turn.text).replace(/\s+/g, " ").trim().slice(0, 700)}`
        );
      }
      if (historyParts.length) {
        lines.push("最近有效对话摘要：\n" + historyParts.join("\n"));
      }
    }

    if (stuckUserPrompt && String(stuckUserPrompt).trim()) {
      lines.push(
        `需要你立即接着回答的最后一条请求：\n${String(stuckUserPrompt).trim().slice(0, 1400)}`
      );
    }

    return lines.filter(Boolean).join("\n\n");
  }

  /**
   * 确定性流健康状态机 (Stream-Driven Health & Turn Gate)：
   * 统一裁决当前会话处于「流活跃 / 等待 / 异常 / 卡死 / 已完结可推进」，
   * 保证：只要当前会话的 Fetch/XHR 上游流仍在收包、或思考/工具 RPC 仍活跃，绝对禁止触发自动推进或自动重发！
   */
  function evaluateStreamHealth(snap = {}) {
    const activeStreams = Math.max(0, Number(snap.activeStreams) || 0);
    const upstreamState = String(snap.upstreamState || "IDLE");
    const streamBytes = Math.max(0, Number(snap.streamBytes) || 0);
    const msSinceStreamStart = Number.isFinite(snap.msSinceStreamStart)
      ? Math.max(0, snap.msSinceStreamStart)
      : Number.MAX_SAFE_INTEGER;
    const msSinceLastStreamByte = Number.isFinite(snap.msSinceLastStreamByte)
      ? Math.max(0, snap.msSinceLastStreamByte)
      : Number.MAX_SAFE_INTEGER;
    const msSinceLastStreamEnd = Number.isFinite(snap.msSinceLastStreamEnd)
      ? Math.max(0, snap.msSinceLastStreamEnd)
      : Number.MAX_SAFE_INTEGER;
    const msSinceLastDomProgress = Number.isFinite(snap.msSinceLastDomProgress)
      ? Math.max(0, snap.msSinceLastDomProgress)
      : Number.MAX_SAFE_INTEGER;
    const msSinceLastThought = Number.isFinite(snap.msSinceLastThought)
      ? Math.max(0, snap.msSinceLastThought)
      : Number.MAX_SAFE_INTEGER;
    const msSinceLastRpcActivity = Number.isFinite(snap.msSinceLastRpcActivity)
      ? Math.max(0, snap.msSinceLastRpcActivity)
      : Number.MAX_SAFE_INTEGER;

    const stopButtonVisible = Boolean(snap.stopButtonVisible);
    const spinnerVisible = Boolean(snap.spinnerVisible);
    const hasRealModelText = Boolean(snap.hasRealModelText);
    const hasPendingUserTurn = Boolean(snap.hasPendingUserTurn);
    const hasPageError = Boolean(snap.hasPageError);
    const isCompacting = Boolean(snap.isCompacting);
    const awaitingReplyForTurn = Boolean(snap.awaitingReplyForTurn);
    const userTurns = Math.max(0, Number(snap.userTurns) || 0);
    const modelTurns = Math.max(0, Number(snap.modelTurns) || 0);

    const dotsStalledSec = Math.max(20, Number(snap.dotsStalledSec) || 75);
    const streamFrozenSec = Math.max(45, Number(snap.streamFrozenSec) || 120);
    const toolStalledSec = Math.max(120, Number(snap.toolStalledSec) || 360);

    if (isCompacting) {
      return {
        status: "COMPACTING",
        allowAutoContinue: false,
        allowOptionAnalyze: false,
        shouldRecover: false,
        silentSec: 0,
        limitSec: 0,
        recoveryReason: ""
      };
    }

    const thinkingOrToolActive =
      msSinceLastThought < 45000 ||
      msSinceLastRpcActivity < 45000 ||
      (spinnerVisible && hasRealModelText);

    // 1. 当前会话的上游 Fetch / XHR 流正在打开：以真实流收包为第一事实依据！
    if (activeStreams > 0) {
      const limitSec = thinkingOrToolActive
        ? toolStalledSec
        : hasRealModelText
        ? streamFrozenSec
        : dotsStalledSec;

      const silentMs = Math.min(
        msSinceStreamStart,
        msSinceLastStreamByte,
        msSinceLastDomProgress,
        msSinceLastThought
      );
      const silentSec = Math.floor(silentMs / 1000);

      if (silentMs < limitSec * 1000) {
        const bytesFlowing = streamBytes > 0 && msSinceLastStreamByte < 15000;
        return {
          status: bytesFlowing ? "STREAM_ALIVE" : "STREAM_WAITING",
          allowAutoContinue: false,
          allowOptionAnalyze: false,
          shouldRecover: false,
          silentSec,
          limitSec,
          recoveryReason: ""
        };
      }

      return {
        status: "STREAM_ZOMBIE",
        allowAutoContinue: false,
        allowOptionAnalyze: false,
        shouldRecover: true,
        silentSec,
        limitSec,
        recoveryReason: `上游流已打开但连续 ${silentSec}s 零字节且无正文进展`
      };
    }

    // 2. 流 hook 未捕获但页面仍显示「停止」按钮（如刷新中途恢复）
    if (stopButtonVisible) {
      const limitSec = thinkingOrToolActive
        ? toolStalledSec
        : hasRealModelText
        ? streamFrozenSec
        : dotsStalledSec;

      const silentMs = Math.min(
        msSinceLastDomProgress,
        msSinceLastThought,
        msSinceLastRpcActivity
      );
      const silentSec = Math.floor(silentMs / 1000);

      if (silentMs < limitSec * 1000) {
        return {
          status: "GENERATING",
          allowAutoContinue: false,
          allowOptionAnalyze: false,
          shouldRecover: false,
          silentSec,
          limitSec,
          recoveryReason: ""
        };
      }

      return {
        status: "UI_STALLED",
        allowAutoContinue: false,
        allowOptionAnalyze: false,
        shouldRecover: true,
        silentSec,
        limitSec,
        recoveryReason: `生成按钮持续显示但已连续 ${silentSec}s 无任何进展`
      };
    }

    // 3. 上游流已彻底结束（activeStreams === 0 && !stopButtonVisible）
    if (hasPageError || (upstreamState === "ERROR" && !hasRealModelText)) {
      return {
        status: "STREAM_ERROR",
        allowAutoContinue: false,
        allowOptionAnalyze: false,
        shouldRecover: true,
        silentSec: Math.floor(msSinceLastDomProgress / 1000),
        limitSec: 0,
        recoveryReason:
          upstreamState === "ERROR"
            ? "上游生成流返回异常且未产出正文"
            : "页面出现系统错误提示且未产出正文"
      };
    }

    // 4. 流已关闭且处于无正文 / 点点点挂起状态（给足稳定窗口，避免工具调用间隙误判）
    const isEmptyOrPending =
      hasPendingUserTurn ||
      (modelTurns > 0 &&
        !hasRealModelText &&
        (spinnerVisible ||
          upstreamState === "COMPLETED" ||
          awaitingReplyForTurn ||
          userTurns >= modelTurns));

    if (isEmptyOrPending) {
      const deadEmptySec = Math.min(
        Math.max(25, Math.floor(dotsStalledSec / 2)),
        45
      );
      const silentMs = Math.min(
        msSinceLastDomProgress,
        msSinceLastThought,
        msSinceLastRpcActivity
      );
      const silentSec = Math.floor(silentMs / 1000);
      const streamSettled = msSinceLastStreamEnd >= 5000;

      if (silentSec >= deadEmptySec && streamSettled) {
        return {
          status: "DEAD_EMPTY",
          allowAutoContinue: false,
          allowOptionAnalyze: false,
          shouldRecover: true,
          silentSec,
          limitSec: deadEmptySec,
          recoveryReason: `上游流已关闭且连续 ${silentSec}s 停留在点点点/无正文`
        };
      }

      return {
        status: "WAITING_SETTLE",
        allowAutoContinue: false,
        allowOptionAnalyze: false,
        shouldRecover: false,
        silentSec,
        limitSec: deadEmptySec,
        recoveryReason: ""
      };
    }

    // 5. 完全安静且存在真实有效正文 -> 允许自动继续判断与 Hydrogen 选项分析
    if (hasRealModelText && !hasPendingUserTurn && !spinnerVisible && !hasPageError) {
      return {
        status: "IDLE_READY",
        allowAutoContinue: true,
        allowOptionAnalyze: true,
        shouldRecover: false,
        silentSec: 0,
        limitSec: 0,
        recoveryReason: ""
      };
    }

    return {
      status: "IDLE_EMPTY",
      allowAutoContinue: false,
      allowOptionAnalyze: false,
      shouldRecover: false,
      silentSec: 0,
      limitSec: 0,
      recoveryReason: ""
    };
  }

  globalThis.GW_SHARED = {
    EXTENSION_VERSION,
    GITHUB_DEFAULTS,
    DEFAULT_REMOTE_RULES,
    DEFAULT_APPROVAL_BLACKLIST_GENERAL,
    DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
    DEFAULT_CONTINUE_EXCLUDE_KEYWORDS,
    SESSION_SCOPED_KEYS,
    DEFAULT_SESSION_CONFIG,
    DEFAULT_CONFIG,
    parseCommaTerms,
    normalizeMountTools,
    makeSessionKey,
    pickSessionFields,
    extractSessionConfig,
    mergeKnownToolNames,
    upsertSessionConfig,
    promoteDraftSessionConfig,
    deleteSessionConfig,
    resolveEffectiveConfig,
    migrateConfig,
    compareVersions,
    mergeRemoteRules,
    compileSafeRegex,
    extractContextSnippet,
    buildScopedTextsFromRawMarkdown,
    detectContinuePrompt,
    buildOptionAnalysisPrompt,
    extractBalancedJsonCandidates,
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
  };
})();
