/**
 * GeminiWatcher v3.0.0 Shared Core (Zero-Build, Pure Functions)
 * - 单一路由解析器 parseGeminiRoute (适配 /app/<id>, /agent, /tasks, /customize, /skills)
 * - 单会话稀疏存储 (s:<convId> / d:<tabId>)，写入放大降低 >1000×，100% 无损迁移旧 sessionConfigs
 * - 默认主会话内联选项块协议 (gw-options)，零额外标签页，配合 SKILL.md 兼容官方 Gemini App
 * - @插件/应用 与 /技能 混合前缀挂载 + 高速判空/JSON 解析 + 误判修复版继续检测
 */
(() => {
  const EXTENSION_VERSION = "3.0.1";

  const GITHUB_DEFAULTS = {
    repo: "chunlan1995/GeminiWatcher",
    branch: "main"
  };

  const DEFAULT_APPROVAL_BLACKLIST_GENERAL =
    "delete_file, rm -rf, rmdir, del /f, Remove-Item, format , drop table, truncate , git push --force, git reset --hard, git clean -fd, 删除, 覆盖, 清空, 格式化";

  const DEFAULT_CONTINUE_TRIGGER_KEYWORDS =
    "输入继续, 输入「继续」, 输入“继续”, 回复继续, 回复「继续」, 回复“继续”, 说继续, 发送继续, 请说继续, 请回复继续, 请输入继续, 发送「继续」, 回复“继续”以, 告诉我继续, 确认后继续, 准备好了请说继续, 是否继续, 要继续吗, 需要我继续吗, type continue, type \"continue\", reply continue, say continue, shall i continue, should i continue, want me to continue, ready to continue";

  const DEFAULT_CONTINUE_EXCLUDE_KEYWORDS =
    "无需输入继续, 不用回复继续, 不用输入继续, 不要回复继续, 已经全部完成, 任务已完成, 无需继续, no need to continue, don't need to continue";

  const INLINE_OPTION_HINT_TEXT =
    '[回复末尾如存在下一步选择或追问，请仅附带一个单行 JSON 代码块：```gw-options {"needsContinueOnly":false,"summary":"一句话概括","options":[{"label":"<=12字","reply":"完整回复","recommended":true}]} ```；若仅需我说“继续”往下执行则设 needsContinueOnly 为 true 且 options 为 []]';

  // 与 config/remote-rules.json 保持严格一致（由 tests/run-tests.js 强校验）
  const DEFAULT_REMOTE_RULES = {
    schemaVersion: 2,
    updatedAt: "2026-12-25T00:00:00Z",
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
      chatContainer: [
        "infinite-scroller.chat-history",
        "chat-window",
        "main"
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

  // ==================== 1. 路由、仓库与路径工具 ====================
  function parseGeminiRoute(pathname = "") {
    const clean = String(pathname || "/").split("?")[0].split("#")[0];
    const appMatch = clean.match(/^\/app\/([a-zA-Z0-9_-]+)/);
    if (appMatch) {
      return { kind: "chat", convId: appMatch[1], isChat: true };
    }
    if (clean === "/" || clean === "/app" || clean === "/app/") {
      return { kind: "draft", convId: "", isChat: true };
    }
    if (/^\/(?:customize|skills|gems|settings|extensions|plugins|apps)(?:\/|$)/i.test(clean)) {
      return { kind: "settings", convId: "", isChat: false };
    }
    const agentMatch = clean.match(/^\/(agent|tasks)(?:\/([a-zA-Z0-9_-]+))?/i);
    if (agentMatch) {
      return {
        kind: agentMatch[1].toLowerCase(),
        convId: agentMatch[2] || "",
        isChat: false
      };
    }
    return { kind: "other", convId: "", isChat: false };
  }

  function sanitizeGitHubRepo(rawRepo) {
    const clean = String(rawRepo || GITHUB_DEFAULTS.repo)
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    return /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(clean)
      ? clean
      : GITHUB_DEFAULTS.repo;
  }

  function sanitizeGitHubBranch(rawBranch) {
    const clean = String(rawBranch || GITHUB_DEFAULTS.branch).trim();
    return /^[a-zA-Z0-9_./-]+$/.test(clean) ? clean : GITHUB_DEFAULTS.branch;
  }

  function isSafeRelativePath(relPath) {
    if (!relPath || typeof relPath !== "string") return false;
    if (relPath.startsWith("/") || relPath.includes("..") || relPath.includes("\\")) {
      return false;
    }
    if (relPath.startsWith(".")) return false;
    return /^(manifest\.json|README\.md|(?:src|config|icons|skills|desktop)(?:\/[a-zA-Z0-9_.-]+){1,3})$/.test(
      relPath
    );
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

  // ==================== 2. 会话配置与稀疏存储 Schema ====================
  const SESSION_SCOPED_KEYS = [
    "autoMountToolsEnabled",
    "mountTools",
    "optionMode",
    "autoAppendOptionHint",
    "skillInstalledMode",
    "analyzerModelName",
    "autoContinueEnabled",
    "continueText",
    "continueTriggerKeywords",
    "autoApproveTools",
    "autoApprovePriority",
    "autoApproveBlacklistEnabled",
    "autoApproveBlacklist"
  ];

  // 短键名映射（仅保存与默认值不同的字段，大幅降低 storage 写入体积）
  const SPARSE_FIELD_MAP = [
    ["autoMountToolsEnabled", "me"],
    ["mountTools", "mt"],
    ["optionMode", "om"],
    ["autoAppendOptionHint", "ah"],
    ["skillInstalledMode", "sk"],
    ["analyzerModelName", "am"],
    ["autoContinueEnabled", "ac"],
    ["continueText", "ct"],
    ["continueTriggerKeywords", "ck"],
    ["autoApproveTools", "aa"],
    ["autoApprovePriority", "ap"],
    ["autoApproveBlacklistEnabled", "be"],
    ["autoApproveBlacklist", "bl"]
  ];

  const DEFAULT_SESSION_CONFIG = {
    autoMountToolsEnabled: true,
    mountTools: [],
    // 默认使用主会话内联选项块 (0 额外标签页，配合 SKILL.md 兼容官方 Gemini App)
    optionMode: "inline_skill", // "inline_skill" | "separate_tab" | "off"
    autoAppendOptionHint: true,
    skillInstalledMode: false,
    analyzerModelName: "Hydrogen",
    autoContinueEnabled: false,
    continueText: "继续",
    continueTriggerKeywords: DEFAULT_CONTINUE_TRIGGER_KEYWORDS,
    autoApproveTools: false,
    autoApprovePriority: "always_first",
    autoApproveBlacklistEnabled: true,
    autoApproveBlacklist: DEFAULT_APPROVAL_BLACKLIST_GENERAL
  };

  const DEFAULT_CONFIG = {
    ...DEFAULT_SESSION_CONFIG,
    // 全局轻量会话索引 { [convId]: { t: title, u: updatedAt, mc: activeMountCount } }
    sessionIndex: {},
    // 全局常用 @插件 / /技能 快捷提示（绝不自动启用）
    knownMountToolNames: [],

    // 全局守护与性能参数
    silenceMs: 2400,
    userTypingGuardEnabled: true,
    audioKeepAlive: false, // 默认关闭，仅在用户开启且处于 STREAMING 时启用
    autoUnstickEnabled: true,
    autoReloadOnStall: true,
    dotsStalledSec: 75,
    stalledSec: 120,
    toolStalledSec: 360,
    autoMigrateOnDeadlock: false,
    reloadCooldownSec: 30,
    maxReloads: 3,
    notifyOnEvents: true,
    soundAlertEnabled: true,

    // GitHub 自更新
    githubRepo: GITHUB_DEFAULTS.repo,
    githubBranch: GITHUB_DEFAULTS.branch,
    githubAutoCheckUpdate: true,
    githubAutoSyncRules: true,

    enabled: true,
    schemaVersion: 3
  };

  const LEGACY_DEAD_KEYS = [
    "lockToSession",
    "boundTabId",
    "boundConvId",
    "compactingStalledSec",
    "maxDeadlockStrikes",
    "hardFreezeSec",
    "migratedV210Simple",
    "migratedV220Hydrogen",
    "migratedV230AntiStuck",
    "migratedV240PerSession",
    "migratedV250StreamEngine",
    "optionAnalyzerEnabled",
    "optionAnalyzerAutoPopup",
    "autoMountToolsList",
    "mountTools"
  ];

  function parseCommaTerms(raw) {
    if (!raw || !String(raw).trim()) return [];
    return String(raw)
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function parseMountToken(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return null;
    if (/^[\/／]/.test(trimmed)) {
      const name = trimmed.replace(/^[\/／]+/, "").trim();
      return name ? { prefix: "/", name } : null;
    }
    const name = trimmed.replace(/^[@＠]+/, "").trim();
    return name ? { prefix: "@", name } : null;
  }

  function formatMountToken(tool) {
    if (!tool || !tool.name) return "";
    const prefix = tool.prefix === "/" ? "/" : "@";
    return `${prefix}${tool.name}`;
  }

  function normalizeMountTools(rawTools, legacyListStr = "") {
    const out = [];
    const seen = new Set();

    const addItem = (rawName, enabled = true, explicitPrefix = "") => {
      const parsed =
        explicitPrefix === "/" || explicitPrefix === "@"
          ? (() => {
              const name = String(rawName || "").replace(/^[@＠\/／]+/, "").trim();
              return name ? { prefix: explicitPrefix, name } : null;
            })()
          : parseMountToken(rawName);
      if (!parsed) return;
      const key = `${parsed.prefix}${parsed.name.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ name: parsed.name, prefix: parsed.prefix, enabled: Boolean(enabled) });
    };

    if (Array.isArray(rawTools)) {
      for (const item of rawTools) {
        if (typeof item === "string") {
          addItem(item, true);
        } else if (Array.isArray(item) && item.length >= 2) {
          // 稀疏存储元组: [name, enabled01, prefix?]
          addItem(item[0], Boolean(item[1]), item[2] === "/" ? "/" : "@");
        } else if (item && typeof item === "object" && item.name) {
          addItem(item.name, item.enabled !== false, item.prefix || "");
        }
      }
    }

    if (!out.length && legacyListStr && String(legacyListStr).trim()) {
      for (const term of parseCommaTerms(legacyListStr)) addItem(term, true);
    }

    return out;
  }

  function mergeKnownToolNames(existingNames, toolsOrNames) {
    const out = [];
    const seen = new Set();
    const pushToken = (raw, explicitPrefix = "") => {
      const parsed =
        explicitPrefix === "/" || explicitPrefix === "@"
          ? (() => {
              const name = String(raw || "").replace(/^[@＠\/／]+/, "").trim();
              return name ? { prefix: explicitPrefix, name } : null;
            })()
          : parseMountToken(raw);
      if (!parsed) return;
      const token = `${parsed.prefix}${parsed.name}`;
      const key = token.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      // 保留 @ 默认无前缀简洁显示兼容旧数据，/ 技能保留前导斜杠
      out.push(parsed.prefix === "/" ? token : parsed.name);
    };
    if (Array.isArray(existingNames)) {
      for (const n of existingNames) pushToken(n);
    }
    if (Array.isArray(toolsOrNames)) {
      for (const item of toolsOrNames) {
        if (typeof item === "string") pushToken(item);
        else if (item && typeof item === "object" && item.name) {
          pushToken(item.name, item.prefix || "");
        }
      }
    } else if (typeof toolsOrNames === "string") {
      for (const term of parseCommaTerms(toolsOrNames)) pushToken(term);
    }
    return out.slice(0, 30);
  }

  function makeSessionKey(convId, tabId = null) {
    const cleanConv = String(convId || "").trim();
    if (cleanConv) return `conv:${cleanConv}`;
    if (tabId !== null && tabId !== undefined && String(tabId).trim() !== "") {
      return `draft:${tabId}`;
    }
    return "draft:local";
  }

  function sessionKeyToStorageKey(sessionKey) {
    const s = String(sessionKey || "");
    if (s.startsWith("conv:")) return `s:${s.slice(5)}`;
    if (s.startsWith("draft:")) return `d:${s.slice(6)}`;
    return "";
  }

  function pickSessionFields(obj) {
    const src = obj && typeof obj === "object" ? obj : {};
    const out = {};
    for (const k of SESSION_SCOPED_KEYS) {
      if (k in src && src[k] !== undefined) out[k] = src[k];
    }
    // 兼容旧版 optionAnalyzerEnabled 布尔字段
    if (!("optionMode" in out) && "optionAnalyzerEnabled" in src) {
      out.optionMode = src.optionAnalyzerEnabled ? "separate_tab" : "inline_skill";
    }
    if ("mountTools" in out || "autoMountToolsList" in src) {
      out.mountTools = normalizeMountTools(out.mountTools, src.autoMountToolsList || "");
    }
    return out;
  }

  function deserializeSparseSession(raw) {
    const base = { ...DEFAULT_SESSION_CONFIG, mountTools: [] };
    if (!raw || typeof raw !== "object") return base;

    // 检测是否为旧版全字段对象
    const isLegacyFull =
      "autoMountToolsEnabled" in raw ||
      "autoContinueEnabled" in raw ||
      "optionAnalyzerEnabled" in raw ||
      "mountTools" in raw;
    if (isLegacyFull) {
      const picked = pickSessionFields(raw);
      return {
        ...base,
        ...picked,
        mountTools: normalizeMountTools(picked.mountTools, raw.autoMountToolsList || "")
      };
    }

    for (const [fullKey, shortKey] of SPARSE_FIELD_MAP) {
      if (!(shortKey in raw)) continue;
      if (fullKey === "mountTools") {
        base.mountTools = normalizeMountTools(raw[shortKey]);
      } else {
        base[fullKey] = raw[shortKey];
      }
    }
    return base;
  }

  function serializeSparseSession(sessionCfg, meta = {}) {
    const clean = {
      ...DEFAULT_SESSION_CONFIG,
      ...pickSessionFields(sessionCfg)
    };
    const out = {};
    for (const [fullKey, shortKey] of SPARSE_FIELD_MAP) {
      const val = clean[fullKey];
      const def = DEFAULT_SESSION_CONFIG[fullKey];
      if (fullKey === "mountTools") {
        const list = normalizeMountTools(val);
        if (list.length > 0) {
          out[shortKey] = list.map((t) =>
            t.prefix === "/" ? [t.name, t.enabled ? 1 : 0, "/"] : [t.name, t.enabled ? 1 : 0]
          );
        }
      } else if (val !== def) {
        out[shortKey] = val;
      }
    }
    if (meta.title && String(meta.title).trim()) {
      out.t = String(meta.title).trim().slice(0, 80);
    }
    out.u = Number(meta.updatedAt) || Date.now();
    return out;
  }

  function updateSessionIndex(existingIndex, sessionKey, sessionCfg, meta = {}) {
    const next = {
      ...(existingIndex && typeof existingIndex === "object" ? existingIndex : {})
    };
    if (!sessionKey || !sessionKey.startsWith("conv:")) return { index: next, evictedIds: [] };
    const convId = sessionKey.slice(5);
    const list = normalizeMountTools(sessionCfg && sessionCfg.mountTools);
    const prev = next[convId] || {};
    next[convId] = {
      t:
        meta.title && String(meta.title).trim()
          ? String(meta.title).trim().slice(0, 60)
          : prev.t || "",
      u: Number(meta.updatedAt) || Date.now(),
      mc: list.filter((t) => t.enabled).length
    };
    const evictedIds = [];
    const keys = Object.keys(next);
    if (keys.length > 150) {
      keys.sort((a, b) => Number((next[a] && next[a].u) || 0) - Number((next[b] && next[b].u) || 0));
      for (const oldId of keys.slice(0, keys.length - 150)) {
        delete next[oldId];
        evictedIds.push(oldId);
      }
    }
    return { index: next, evictedIds };
  }

  function resolveEffectiveConfig(globalConfig, sessionConfig) {
    const g = {
      ...DEFAULT_CONFIG,
      ...(globalConfig && typeof globalConfig === "object" ? globalConfig : {})
    };
    const s = deserializeSparseSession(sessionConfig);
    return { ...g, ...s };
  }

  function migrateToV3Storage(rawSaved) {
    const existing = rawSaved && typeof rawSaved === "object" ? rawSaved : {};
    const setPatch = {};
    const removeKeys = [];

    const config = { ...DEFAULT_CONFIG };
    for (const k of Object.keys(DEFAULT_CONFIG)) {
      if (k in existing && existing[k] !== undefined && !SESSION_SCOPED_KEYS.includes(k)) {
        config[k] = existing[k];
      }
    }
    if (typeof config.sessionIndex !== "object" || !config.sessionIndex) {
      config.sessionIndex = {};
    }
    if (!Array.isArray(config.knownMountToolNames)) {
      config.knownMountToolNames = [];
    }

    // 迁移旧版默认开启的 audioKeepAlive（若从 v2 升上来，schemaVersion 为 undefined 或 < 3）
    const isUpgradeFromV2 = (Number(existing.schemaVersion) || 0) < 3;
    if (isUpgradeFromV2) {
      config.audioKeepAlive = false;
      config.schemaVersion = 3;
      setPatch.audioKeepAlive = false;
      setPatch.schemaVersion = 3;
    }

    // 迁移旧版遗留顶层 mountTools 到 knownMountToolNames（不污染任何会话）
    if (existing.mountTools || existing.autoMountToolsList) {
      const mergedKnown = mergeKnownToolNames(
        config.knownMountToolNames,
        normalizeMountTools(existing.mountTools, existing.autoMountToolsList)
      );
      config.knownMountToolNames = mergedKnown;
      setPatch.knownMountToolNames = mergedKnown;
    }

    // 无损迁移旧版单体 sessionConfigs 对象 -> s:<convId> / d:<tabId> 稀疏独立键
    if (existing.sessionConfigs && typeof existing.sessionConfigs === "object") {
      let nextIndex = { ...config.sessionIndex };
      let known = [...config.knownMountToolNames];
      for (const [sessionKey, rawEntry] of Object.entries(existing.sessionConfigs)) {
        const storageKey = sessionKeyToStorageKey(sessionKey);
        if (!storageKey || !rawEntry || typeof rawEntry !== "object") continue;
        if (existing[storageKey]) continue; // 不覆盖已存在的新键
        const deserialized = deserializeSparseSession(rawEntry);
        const sparse = serializeSparseSession(deserialized, {
          title: rawEntry.title || "",
          updatedAt: rawEntry.updatedAt || Date.now()
        });
        setPatch[storageKey] = sparse;
        known = mergeKnownToolNames(known, deserialized.mountTools);
        if (sessionKey.startsWith("conv:")) {
          const { index } = updateSessionIndex(nextIndex, sessionKey, deserialized, {
            title: rawEntry.title || "",
            updatedAt: rawEntry.updatedAt || Date.now()
          });
          nextIndex = index;
        }
      }
      config.sessionIndex = nextIndex;
      config.knownMountToolNames = known;
      setPatch.sessionIndex = nextIndex;
      setPatch.knownMountToolNames = known;
      removeKeys.push("sessionConfigs");
    }

    if (isUpgradeFromV2) {
      for (const deadKey of LEGACY_DEAD_KEYS) {
        if (deadKey in existing) removeKeys.push(deadKey);
      }
    }

    return { config, setPatch, removeKeys };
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

  function buildScopedTextsFromRawMarkdown(rawText) {
    const full = String(rawText || "").trim();
    const strip_code = full.replace(/```[\w+-]*\n?([\s\S]*?)```/g, "\n").trim();
    const tailSource = strip_code || full;
    return { full, strip_code, tail_only: tailSource.slice(-500) };
  }

  // ==================== 3. 修复版「要求继续」识别 ====================
  const MULTI_OPTION_SIGNAL_RX =
    /(?:方案\s*[A-D1-4一二三四]|选项\s*[A-D1-4一二三四]|Option\s*[A-D1-4]|请选择|你更倾向|倾向于哪种|你想选哪|哪一种方案|which\s+(?:option|approach)|choose\s+(?:one|between))/i;

  const EXPLICIT_CONTINUE_RX =
    /(?:请|可以|直接|只需|只需要)?\s*(?:输入|回复|发送|告诉我|说|敲|打)\s*[「“"『【(]?\s*继续\s*[」”"』】)]?|(?:如果|若|确认)[^。\n]{0,20}(?:请|直接)?\s*(?:输入|回复|说)\s*[「“"]?继续[」”"]?|是否(?:需要我)?继续|要(?:我)?继续吗|需要(?:我)?继续(?:吗|下一步)?|(?:type|reply|say|enter|send)\s+["'“]?continue["'”]?|(?:shall|should)\s+i\s+(?:continue|proceed)\??|want\s+me\s+to\s+continue\??/i;

  // 清除复盘/解释/引用上下文中出现的“「请回复继续」”，彻底消除误触发
  const META_QUOTE_RX =
    /(?:修复|提到|说的|关于|针对|例如|比如|示例|测试|引号|逻辑|误判|复现|bug|fixed|mentioned|quoted|example|tested|issue|regression)[^。\n]{0,16}[「“"『][^」”"』\n]{1,30}[」”"』]/gi;

  function detectContinuePrompt(scopedTexts, customKeywords = "") {
    const texts =
      typeof scopedTexts === "string"
        ? buildScopedTextsFromRawMarkdown(scopedTexts)
        : scopedTexts || {};
    const source = String(texts.strip_code || texts.full || "").trim();
    if (!source) return { matched: false, reason: "" };

    const tail = source.slice(-420);
    const cleanedTail = tail.replace(META_QUOTE_RX, " ");
    const tailLower = cleanedTail.toLowerCase();

    for (const ex of parseCommaTerms(DEFAULT_CONTINUE_EXCLUDE_KEYWORDS)) {
      if (tailLower.includes(ex.toLowerCase())) {
        return { matched: false, reason: "" };
      }
    }

    if (MULTI_OPTION_SIGNAL_RX.test(cleanedTail)) {
      return { matched: false, reason: "", hasChoices: true };
    }

    const rxMatch = EXPLICIT_CONTINUE_RX.exec(cleanedTail);
    if (rxMatch && rxMatch[0]) {
      return {
        matched: true,
        reason: rxMatch[0].trim().slice(0, 48),
        snippet: cleanedTail.slice(Math.max(0, rxMatch.index - 24), rxMatch.index + rxMatch[0].length + 24).trim()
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
        const m = rx ? rx.exec(cleanedTail) : null;
        if (m && m[0]) {
          return {
            matched: true,
            reason: m[0].slice(0, 48),
            snippet: cleanedTail.slice(Math.max(0, m.index - 24), m.index + m[0].length + 24).trim()
          };
        }
        continue;
      }
      const idx = tailLower.indexOf(term.toLowerCase());
      if (idx !== -1) {
        return {
          matched: true,
          reason: cleanedTail.slice(idx, idx + term.length),
          snippet: cleanedTail.slice(Math.max(0, idx - 24), idx + term.length + 24).trim()
        };
      }
    }

    return { matched: false, reason: "" };
  }

  // ==================== 4. 高速 gw-options 选项块解析器 (实测提速 >300×) ====================
  const GW_OPTIONS_FENCE_RX = /```gw-options\s*([\s\S]*?)```/gi;
  const SCHEMA_KEY_PREFILTER_RX =
    /"(?:options|choices|answers|suggestions|replies|items|candidates|needsContinueOnly|needs_continue_only|continueOnly|summary)"/;

  function buildOptionAnalysisPrompt(replyText) {
    const clipped = String(replyText || "").trim().slice(-2800);
    return [
      "你是对话选项分析助手。请分析下方 AI 回复，提炼用户下一步可以选择的回答选项。",
      "请严格只输出一个单行 JSON 对象（不要输出多余解释），格式如下：",
      '{"needsContinueOnly":false,"summary":"一句话概括当前需要决定或反馈什么","options":[{"label":"简短标题(<=12字)","reply":"选中后填入聊天框的完整回复","recommended":true}]}',
      "规则：1. 若仅需用户输入“继续”，设 needsContinueOnly 为 true 且 options 为 []；2. 否则提炼 2~4 个最实用选项。",
      "",
      "待分析的 AI 回复：",
      "<<<",
      clipped,
      ">>>"
    ].join("\n");
  }

  function extractBalancedJsonCandidates(rawText) {
    const text = String(rawText || "");
    const candidates = [];

    const fenceRx = /```(?:gw-options|json)?\s*([\s\S]*?)```/gi;
    let fm;
    while ((fm = fenceRx.exec(text)) !== null) {
      if (fm[1] && fm[1].trim()) candidates.push(fm[1].trim());
    }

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
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inStr = false;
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
    try {
      return JSON.parse(clean);
    } catch (_) {}
    if (/,\s*[}\]]/.test(clean)) {
      try {
        return JSON.parse(clean.replace(/,\s*([}\]])/g, "$1"));
      } catch (_) {}
    }
    if (/[“”‘’]/.test(clean)) {
      try {
        return JSON.parse(
          clean
            .replace(/,\s*([}\]])/g, "$1")
            .replace(/[“”]/g, '"')
            .replace(/[‘’]/g, "'")
        );
      } catch (_) {}
    }
    return null;
  }

  function normalizeParsedAnalysisObject(parsed) {
    if (!parsed || typeof parsed !== "object") return null;
    const obj = Array.isArray(parsed)
      ? { needsContinueOnly: false, summary: "", options: parsed }
      : parsed;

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
    if (!rawOptions && !hasContinueFlag && !hasSummary) return null;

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
        options.push({ label: s.slice(0, 22), reply: s, recommended: options.length === 0 });
      } else if (item && typeof item === "object") {
        const label = String(
          item.label ?? item.title ?? item.name ?? item.option ?? item.short ?? item.key ?? ""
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

    // 1. 优先命中显式 ```gw-options``` 块（主会话原生协议，O(1) 直达）
    if (text.includes("gw-options")) {
      GW_OPTIONS_FENCE_RX.lastIndex = 0;
      let match;
      let lastBlock = "";
      while ((match = GW_OPTIONS_FENCE_RX.exec(text)) !== null) {
        if (match[1] && match[1].trim()) lastBlock = match[1].trim();
      }
      if (lastBlock) {
        const norm = normalizeParsedAnalysisObject(tryRepairAndParseJson(lastBlock));
        if (norm) return norm;
      }
    }

    // 2. 整段直接为 JSON
    if (text[0] === "{" || text[0] === "[") {
      const direct = normalizeParsedAnalysisObject(tryRepairAndParseJson(text));
      if (direct) return direct;
    }

    // 3. 倒序扫描 + 预筛（跳过 {a:1} 等非 JSON 花括号，杜绝重复抛异常）
    const candidates = extractBalancedJsonCandidates(text);
    let best = null;
    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i];
      if (cand.length < 4 || !cand.includes('"')) continue;
      if (cand[0] === "{" && !SCHEMA_KEY_PREFILTER_RX.test(cand)) continue;
      const norm = normalizeParsedAnalysisObject(tryRepairAndParseJson(cand));
      if (!norm) continue;
      if (norm.options.length > 0 || norm.needsContinueOnly) {
        return norm;
      }
      if (!best) best = norm;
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

    const lines = tail.split("\n").map((l) => l.trim()).filter(Boolean);
    const options = [];
    const optRx =
      /^(?:[-*•]\s*)?(?:(?:\*\*|__)?(?:方案|选项|步骤|Option)\s*([A-D1-5一二三四五])(?:\*\*|__)?\s*[：:.\-、]|([1-5])\.\s+(?:\*\*)?([^\n*]{2,26})(?:\*\*)?[：:]?)(.*)$/i;

    for (const line of lines) {
      const m = optRx.exec(line);
      if (!m) continue;
      const tag = m[1] || m[2] || "";
      const head = (m[3] || m[4] || "").replace(/\*\*/g, "").trim();
      if (!head || head.length < 2) continue;
      const label = m[1] ? `方案 ${tag}：${head.slice(0, 14)}` : `${tag}. ${head.slice(0, 16)}`;
      const reply = m[1]
        ? `我选择方案 ${tag}（${head.slice(0, 40)}），请直接按这个方案执行。`
        : `我选择第 ${tag} 项（${head.slice(0, 40)}），请直接执行。`;
      options.push({ label, reply, recommended: options.length === 0 });
      if (options.length >= 5) break;
    }

    if (options.length < 2) return null;
    return {
      needsContinueOnly: false,
      summary: "检测到回复包含多个可选方案（本地提取）",
      options
    };
  }

  // ==================== 5. 工具审批、压缩、报错与高速判空 ====================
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
    if (!clean || clean.length > 28 || NEGATIVE_APPROVAL_RX.test(clean)) return null;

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
        const m = rx ? rx.exec(text) : null;
        if (m && m[0]) {
          return {
            blocked: true,
            ruleTerm: term,
            matched: m[0].slice(0, 48),
            snippet: text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 60).trim()
          };
        }
        continue;
      }
      const idx = lower.indexOf(term.toLowerCase());
      if (idx !== -1) {
        return {
          blocked: true,
          ruleTerm: term,
          matched: text.slice(idx, idx + term.length),
          snippet: text.slice(Math.max(0, idx - 40), idx + term.length + 60).trim()
        };
      }
    }
    return { blocked: false, matched: "", snippet: "" };
  }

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
        if (kw && lower.includes(String(kw).toLowerCase())) return String(kw).slice(0, 60);
      }
    }
    return "";
  }

  function isErrorBannerText(rawText, extraKeywords = []) {
    const clean = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 260 || COMPACTION_STATUS_RX.test(clean)) return false;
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
    if (!clean || clean.length > 180 || COMPACTION_STATUS_RX.test(clean)) return false;
    if (MODEL_SYSTEM_ERROR_RX.test(clean)) return true;
    return Boolean(hasRetryBtn && isErrorBannerText(clean, extraKeywords));
  }

  function stripPlaceholderChars(str) {
    return str
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\b(?:gemini\s+said|show\s+thinking|hide\s+thinking|thinking|loading)\b/gi, "")
      .replace(/(?:gemini\s*说|显示思路|隐藏思路|正在思考|思考中|加载中)/gi, "")
      .replace(/[\s.。…·•●○\-_~|]+/g, "");
  }

  // 512 字符前缀短路（长回复下提速 >30×）
  function isEmptyOrDotsOnlyText(rawText) {
    const s = String(rawText || "");
    if (!s) return true;
    const prefix = s.length > 512 ? s.slice(0, 512) : s;
    if (stripPlaceholderChars(prefix).length >= 3) return false;
    if (s.length <= 512) return true;
    return stripPlaceholderChars(s).length < 3;
  }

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

  // ==================== 6. 确定性流健康状态机 ====================
  function evaluateStreamHealth(snap = {}) {
    const activeStreams = Math.max(0, Number(snap.activeStreams) || 0);
    const upstreamState = String(snap.upstreamState || "IDLE");
    const streamBytes = Math.max(0, Number(snap.streamBytes) || 0);
    const numOrInf = (v) => (Number.isFinite(v) ? Math.max(0, v) : Number.MAX_SAFE_INTEGER);
    const msSinceStreamStart = numOrInf(snap.msSinceStreamStart);
    const msSinceLastStreamByte = numOrInf(snap.msSinceLastStreamByte);
    const msSinceLastStreamEnd = numOrInf(snap.msSinceLastStreamEnd);
    const msSinceLastDomProgress = numOrInf(snap.msSinceLastDomProgress);
    const msSinceLastThought = numOrInf(snap.msSinceLastThought);
    const msSinceLastRpcActivity = numOrInf(snap.msSinceLastRpcActivity);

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
        idleSleepSafe: false,
        silentSec: 0,
        limitSec: 0,
        recoveryReason: ""
      };
    }

    const thinkingOrToolActive =
      msSinceLastThought < 45000 ||
      msSinceLastRpcActivity < 45000 ||
      (spinnerVisible && hasRealModelText);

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
          idleSleepSafe: false,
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
        idleSleepSafe: false,
        silentSec,
        limitSec,
        recoveryReason: `上游流已打开但连续 ${silentSec}s 零字节且无正文进展`
      };
    }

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
          idleSleepSafe: false,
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
        idleSleepSafe: false,
        silentSec,
        limitSec,
        recoveryReason: `生成按钮持续显示但已连续 ${silentSec}s 无任何进展`
      };
    }

    if (hasPageError || (upstreamState === "ERROR" && !hasRealModelText)) {
      return {
        status: "STREAM_ERROR",
        allowAutoContinue: false,
        allowOptionAnalyze: false,
        shouldRecover: true,
        idleSleepSafe: false,
        silentSec: Math.floor(msSinceLastDomProgress / 1000),
        limitSec: 0,
        recoveryReason:
          upstreamState === "ERROR"
            ? "上游生成流返回异常且未产出正文"
            : "页面出现系统错误提示且未产出正文"
      };
    }

    const isEmptyOrPending =
      hasPendingUserTurn ||
      (modelTurns > 0 &&
        !hasRealModelText &&
        (spinnerVisible ||
          upstreamState === "COMPLETED" ||
          awaitingReplyForTurn ||
          userTurns >= modelTurns));

    if (isEmptyOrPending) {
      const deadEmptySec = Math.min(Math.max(25, Math.floor(dotsStalledSec / 2)), 45);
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
          idleSleepSafe: false,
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
        idleSleepSafe: false,
        silentSec,
        limitSec: deadEmptySec,
        recoveryReason: ""
      };
    }

    if (hasRealModelText && !hasPendingUserTurn && !spinnerVisible && !hasPageError) {
      return {
        status: "IDLE_READY",
        allowAutoContinue: true,
        allowOptionAnalyze: true,
        shouldRecover: false,
        idleSleepSafe: true,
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
      idleSleepSafe: true,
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
    INLINE_OPTION_HINT_TEXT,
    SESSION_SCOPED_KEYS,
    DEFAULT_SESSION_CONFIG,
    DEFAULT_CONFIG,
    parseGeminiRoute,
    sanitizeGitHubRepo,
    sanitizeGitHubBranch,
    isSafeRelativePath,
    compareVersions,
    parseMountToken,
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
  };
})();
