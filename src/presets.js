/**
 * GeminiWatcher v1.2.4 Shared Presets, Priority Auto-Approval Classifier, Blacklist Guard, User Verification Guard & Scoped Branching Engine
 * 同时供 Service Worker (background.js)、Content Script (content.js) 与控制台 (popup.js) 复用。
 */
(() => {
  const DEFAULT_APPROVAL_BLACKLIST_GENERAL =
    "delete_file, rm -rf, rmdir, del /f, Remove-Item, format , drop table, truncate , git push --force, git reset --hard, git clean -fd, 删除, 覆盖, 清空, 格式化";

  const DEFAULT_APPROVAL_BLACKLIST_M0 =
    "delete_file, rm -rf, rmdir, del /f, Remove-Item, overwrite, git push --force, git reset --hard, git clean -fd, D:\\BlueMS, wz95, 删除, 覆盖, 清空";

  const DEFAULT_USER_VERIFICATION_KEYWORDS =
    "请核验, 请你核验, 请您核验, 请肉眼核验, 请人工核验, 需要你核验, 需要您核验, 待你核验, 待您核验, 请确认, 请你确认, 请您确认, 需要你确认, 需要您确认, 待你确认, 待您确认, 请核对, 请检查并确认, 请先验证, 请手动验证, 请手动处理, 请你处理, 请您处理, 确认后告诉我, 确认后继续, 核验后继续, 等待你的确认, 等待您的确认, 等待用户确认, 等你确认, [WAIT_REVIEW], please verify, please confirm, please review, needs your verification, need your confirmation, awaiting your confirmation, awaiting your review, waiting for your confirmation, confirm to proceed, verify before continuing";

  const DEFAULT_USER_VERIFICATION_EXCLUDE =
    "无需人工确认, 无需你确认, 无需您确认, 无需用户确认, 无需二次确认, 无需等待确认, 已自动核验通过, no confirmation needed, without waiting for confirmation";

  const GENERAL_BRANCH_RULES = [
    {
      id: "rule_error_fix",
      name: "报错/异常原地修复",
      enabled: true,
      matchType: "keywords",
      matchScope: "strip_code",
      pattern:
        "Traceback (most recent call last), SyntaxError:, TypeError:, ReferenceError:, CompilerError, Build failed, 编译失败, 运行报错, fatal error:",
      excludePattern: "Build succeeded, 0 Error(s), 编译通过, 构建成功, 已修复",
      action: "inject_hold",
      targetStep: 1,
      template:
        "检测到上一轮回复正文中报告存在报错或异常（命中 `{{matched}}`）：\n> {{snippet}}\n\n请直接定位根因并输出修复后的完整代码与验证步骤，解决前暂不进入下一阶段。"
    },
    {
      id: "rule_anti_lazy",
      name: "反偷懒省略追责补全",
      enabled: true,
      matchType: "regex",
      matchScope: "code_only",
      pattern:
        "(\\/\\/\\s*\\.\\.\\.\\s*(其余|剩余|省略|略)|#\\s*\\.\\.\\.\\s*(其余|剩余|省略|略)|\\/\\*\\s*\\.\\.\\.\\s*\\*\\/|其余代码保持不变|此处省略具体实现|TODO:\\s*implement)",
      excludePattern: "",
      action: "inject_hold",
      targetStep: 1,
      template:
        "检测到上一轮代码块包含省略占位符（`{{matched}}`）。请不要省略任何逻辑，直接补全完整、可直接编译运行的实现代码。"
    },
    {
      id: "rule_auto_decide",
      name: "遇到询问方案自动拍板",
      enabled: false,
      matchType: "keywords",
      matchScope: "tail_only",
      pattern:
        "请告诉我你的选择, 你更倾向于哪种方案, 请确认是否继续, 需要我先实现哪一个",
      excludePattern: "",
      action: "inject_hold",
      targetStep: 1,
      template:
        "请直接采用工程架构最稳健、完整度最高的最优方案立刻执行，无需等待人工二次确认。"
    }
  ];

  const GMS_V95_M0_BRANCH_RULES = [
    {
      id: "m0_readonly_guard",
      name: "铁律6: 只读资产目录红线熔断",
      enabled: true,
      matchType: "regex",
      matchScope: "full",
      pattern:
        "(D:\\\\+BlueMS|wz95)[^\\n]{0,50}(写入|已修改|覆盖|删除|write_file|overwrite|rm\\s+-rf|del\\s+\\/f)",
      excludePattern: "严禁修改, 禁止修改, 只读资产, 只读基准, 未修改任何",
      action: "stop",
      targetStep: 1,
      template: ""
    },
    {
      id: "m0_no_loopback",
      name: "铁律1: 反 Loopback/Mock 假服拦截",
      enabled: true,
      matchType: "keywords",
      matchScope: "code_only",
      pattern:
        "LoopbackServer, MockServer, FakeServer, FakePacket, DummyServer, mock_kinoko, LocalMock",
      excludePattern: "",
      action: "inject_hold",
      targetStep: 1,
      template:
        "【触发 M0 工程铁律 #1 拦截：严禁自导自演 Loopback 假服】\n检测到代码中引入了模拟服务端/假包结构（`{{matched}}`）：\n> {{snippet}}\n\n请立即移除所有自导自演的 Loopback / Mock 假服代码，必须直连本地真实 Kinoko 服务端完成 TCP 握手与封包联机实证。"
    },
    {
      id: "m0_no_silent_swallow",
      name: "铁律2: 反静默空吞未实现封包",
      enabled: true,
      matchType: "regex",
      matchScope: "code_only",
      pattern: "default\\s*:\\s*(?:\\/\\/[^\\n]*\\n\\s*)?(?:break|return)\\s*;",
      excludePattern: "Unhandled, LOG_WARN, LOG_ERROR, PrintUnhandled, HexDump",
      action: "inject_hold",
      targetStep: 1,
      template:
        "【触发 M0 工程铁律 #2 拦截：严禁静默空吞未实现封包】\n检测到代码块存在 `default: break/return;` 空吞分支（`{{matched}}`）：\n> {{snippet}}\n\n请修正封包分发器：所有未实现的 Opcode 必须显式打印告警（包含 Opcode 十六进制值、封包长度与载荷摘要）或显式上报异常，绝不允许静默忽略。"
    },
    {
      id: "m0_anti_lazy_code",
      name: "反偷懒省略代码补全",
      enabled: true,
      matchType: "regex",
      matchScope: "code_only",
      pattern:
        "(\\/\\/\\s*\\.\\.\\.\\s*(其余|剩余|省略|略)|\\/\\*\\s*\\.\\.\\.\\s*\\*\\/|其余代码保持不变|此处省略具体实现|TODO:\\s*implement)",
      excludePattern: "",
      action: "inject_hold",
      targetStep: 1,
      template:
        "检测到代码块内含省略占位符（`{{matched}}`）。请严格基于原版反编译生命周期输出完整可编译的 C++ 实现，禁止用占位注释替代实际逻辑。"
    },
    {
      id: "m0_build_error_fix",
      name: "x64 编译/链接报错原地修复",
      enabled: true,
      matchType: "keywords",
      matchScope: "strip_code",
      pattern:
        "error C, error LNK, fatal error:, CMake Error, Build FAILED, 编译失败, 链接失败, Access violation, 崩溃退出",
      excludePattern:
        "Build succeeded, 0 Error(s), 编译通过, 构建成功, 链接通过, 已全部修复",
      action: "inject_hold",
      targetStep: 1,
      template:
        "检测到正文中当前构建或运行仍存在故障（命中 `{{matched}}`）：\n> {{snippet}}\n\n请直接定位根因修复并通过纯净 Windows x64 构建验证，排除故障前暂不推进下一阶段。"
    },
    {
      id: "m0_visual_checkpoint",
      name: "铁律4: 截图/握手里程碑人工核验点",
      enabled: true,
      matchType: "keywords",
      matchScope: "tail_only",
      pattern:
        "请肉眼核验, 截图已生成, 渲染截图, 首次握手成功, Kinoko 握手通过, [WAIT_REVIEW]",
      excludePattern: "",
      action: "pause_checkpoint",
      targetStep: 1,
      template: ""
    }
  ];

  const BUILTIN_PRESETS = {
    default_general: {
      id: "default_general",
      name: "通用长程编码推进 (General)",
      mode: "loop",
      loopPrompt: "请继续推进下一步，保持上下文连贯，直接给出完整具体的实现。",
      queueText:
        "第一步：梳理整体架构与关键边界条件\n---\n第二步：实现核心模块完整代码并自检潜在缺陷\n---\n第三步：补充极端场景容错与验证用例",
      branchingEnabled: true,
      maxConsecutiveBranchHits: 3,
      branchRules: GENERAL_BRANCH_RULES,
      pauseOnImageArtifact: false,
      pauseOnUserVerification: true,
      reviewModalPopupEnabled: true,
      userVerificationKeywords: DEFAULT_USER_VERIFICATION_KEYWORDS,
      autoMountToolsEnabled: false,
      autoMountToolsList: "",
      autoMountToolsScope: "every_turn",
      autoMountPrefillManual: true,
      periodicAnchorEnabled: false,
      periodicAnchorInterval: 4,
      periodicAnchorText:
        "[约束提醒：请保持输出完整代码实现，不写冗余说明文档，不留省略号占位符]",
      tokenHandoffEnabled: false,
      tokenHandoffLimit: 120000,
      tokenHandoffPrompt:
        "当前会话上下文已接近长程阈值（约 {{tokens}} Tokens）。请暂停新功能展开，立即汇总已完成模块、当前构建状态、未决问题与下一步精确入口（当前队列第 {{step}} 步），生成一份可直接复制到新窗口冷启动的交接摘要。",
      stopKeywords: "[TASK_DONE], [全部完成]",
      stalledSec: 75,
      toolStalledSec: 300,
      autoApproveTools: true,
      autoApprovePriority: "always_first",
      autoApproveWhenPaused: true,
      autoApproveBlacklistEnabled: true,
      autoApproveBlacklist: DEFAULT_APPROVAL_BLACKLIST_GENERAL
    },
    gms_v95_m0: {
      id: "gms_v95_m0",
      name: "GMS v95.1 原版复刻 · M0 阶段专案",
      mode: "queue",
      loopPrompt:
        "请严格遵循 GMS v95.1 六条工程铁律继续推进当前 M0 节点，直接落地代码并给出实证构建/联机结果，不写冗余文档。",
      queueText:
        "M0-Step 1：对齐并更新 AGENTS.md 工程基线，明确写入六条铁律（直连 Kinoko 真服禁 Loopback、禁静默空吞未实现封包、SDL2 GPU 硬件合成渲染路线、UI/渲染须截图肉眼核验、禁写冗余文档、D:\\BlueMS 与 wz95 只读资产红线），盘点待清理的非原版定制模块清单。\n---\nM0-Step 2：执行全盘代码瘦身与减法清理，彻底移除旧版《布鲁岛》等非 GMS v95.1 原版定制扩展、冗余脚手架与假数据兜底分支，保持模块边界纯净。\n---\nM0-Step 3：验证纯净 Windows x64 编译与链接闭环，确保无定制残留依赖、0 Error 通过构建，并核验只读挂载读取本地 wz95 资源基准正常。\n---\nM0-Step 4：建立 SDL2 跨平台硬件合成渲染底座与窗口生命周期，输出首帧实际运行 PNG 截图供肉眼核验（严禁仅跑黑盒单测跳过视觉核验），完成后附带 [WAIT_REVIEW]。\n---\nM0-Step 5：对接本地真实 Kinoko 服务端完成首次 TCP 连接与 v95.1 握手封包收发实证，确保封包分发器对所有未实现 Opcode 均显式打印结构化告警而绝不静默空吞，同步最新状态至 AGENTS.md 并输出 [WAIT_REVIEW]。",
      branchingEnabled: true,
      maxConsecutiveBranchHits: 3,
      branchRules: GMS_V95_M0_BRANCH_RULES,
      pauseOnImageArtifact: true,
      pauseOnUserVerification: true,
      reviewModalPopupEnabled: true,
      userVerificationKeywords: DEFAULT_USER_VERIFICATION_KEYWORDS,
      autoMountToolsEnabled: false,
      autoMountToolsList: "",
      autoMountToolsScope: "every_turn",
      autoMountPrefillManual: true,
      periodicAnchorEnabled: true,
      periodicAnchorInterval: 3,
      periodicAnchorText:
        "[M0 工程铁律锚点：1.直连Kinoko真服禁Loopback假服 2.禁静默空吞未实现Opcode 3.SDL2硬件渲染与UI变更须输出PNG供肉眼核验 4.停止编写冗余文档 5.严禁修改D:\\BlueMS只读资产 6.关键里程碑同步AGENTS.md]",
      tokenHandoffEnabled: true,
      tokenHandoffLimit: 110000,
      tokenHandoffPrompt:
        "【上下文高水位自动归档交接（当前约 {{tokens}} Tokens，处于队列第 {{step}} 步）】\n请立即暂停开启新改动，执行阶段归档：\n1. 将当前 M0 已清理的代码模块、Windows x64 构建状态、SDL2 渲染基线与 Kinoko 真服握手进展精确同步写入 `AGENTS.md`；\n2. 在回复中输出一份精简的新会话冷启动交接单（含已完成项、当前未决阻塞点、下一窗口首条执行指令），以便新开纯净窗口无缝续接。",
      stopKeywords: "[M0_DONE], [TASK_DONE], [全部完成]",
      stalledSec: 75,
      toolStalledSec: 420,
      autoApproveTools: true,
      autoApprovePriority: "always_first",
      autoApproveWhenPaused: true,
      autoApproveBlacklistEnabled: true,
      autoApproveBlacklist: DEFAULT_APPROVAL_BLACKLIST_M0
    }
  };

  const DEFAULT_CONFIG = {
    enabled: false,
    lockToSession: true,
    boundTabId: null,
    boundConvId: "",
    activePresetId: "default_general",
    customPresets: [],
    mode: BUILTIN_PRESETS.default_general.mode,
    loopPrompt: BUILTIN_PRESETS.default_general.loopPrompt,
    queueText: BUILTIN_PRESETS.default_general.queueText,
    queueIndex: 0,
    branchingEnabled: true,
    maxConsecutiveBranchHits: 3,
    branchRules: GENERAL_BRANCH_RULES,
    pauseOnImageArtifact: false,
    pauseOnUserVerification: true,
    reviewModalPopupEnabled: true,
    userVerificationKeywords: DEFAULT_USER_VERIFICATION_KEYWORDS,
    autoMountToolsEnabled: false,
    autoMountToolsList: "",
    autoMountToolsScope: "every_turn", // "every_turn" | "first_turn_only"
    autoMountPrefillManual: true,
    periodicAnchorEnabled: false,
    periodicAnchorInterval: 3,
    periodicAnchorText: BUILTIN_PRESETS.gms_v95_m0.periodicAnchorText,
    tokenHandoffEnabled: false,
    tokenHandoffLimit: 110000,
    tokenHandoffPrompt: BUILTIN_PRESETS.gms_v95_m0.tokenHandoffPrompt,
    stopKeywords: "[TASK_DONE], [全部完成]",
    silenceMs: 3500,
    maxReplies: 25,
    stalledSec: 75,
    toolStalledSec: 360,
    compactingStalledSec: 240,
    maxDeadlockStrikes: 2,
    reloadCooldownSec: 25,
    autoApproveTools: true,
    autoApprovePriority: "always_first", // "always_first" | "once_first"
    autoApproveWhenPaused: true,
    autoApproveBlacklistEnabled: true,
    autoApproveBlacklist: DEFAULT_APPROVAL_BLACKLIST_GENERAL,
    migratedV121AutoApprove: true,
    migratedV122Blacklist: true,
    migratedV123DeadlockCompaction: true,
    migratedV124UserReviewModal: true,
    hardFreezeSec: 45,
    retryBeforeReload: 1,
    maxReloads: 5,
    audioKeepAlive: true,
    autoReloadOnStall: true,
    notifyOnEvents: true
  };

  /**
   * 工具授权弹窗按钮文本分类与优先级打分器
   * - always_first (默认): 始终允许 (300) > 允许 (200) > 允许一次 (100)
   * - once_first:          允许一次 (300) > 允许 (200) > 始终允许 (100)
   */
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
    if (TIER_ALWAYS_RX.test(clean)) {
      tier = "always";
    } else if (TIER_ALLOW_RX.test(clean)) {
      tier = "allow";
    } else if (TIER_ONCE_RX.test(clean)) {
      tier = "once";
    } else {
      return null;
    }

    let score = 0;
    if (priorityMode === "once_first") {
      score = tier === "once" ? 300 : tier === "allow" ? 200 : 100;
    } else {
      score = tier === "always" ? 300 : tier === "allow" ? 200 : 100;
    }

    return {
      tier,
      score,
      label: clean
    };
  }

  function parseCommaTerms(raw) {
    if (!raw || !String(raw).trim()) return [];
    return String(raw)
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function compileSafeRegex(patternStr) {
    const raw = (patternStr || "").trim();
    if (!raw) return { rx: null, error: null };
    try {
      const slashMatch = raw.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
      if (slashMatch) {
        const cleanFlags = slashMatch[2].replace(/g/g, "");
        return { rx: new RegExp(slashMatch[1], cleanFlags || "i"), error: null };
      }
      return { rx: new RegExp(raw, "i"), error: null };
    } catch (err) {
      return { rx: null, error: err.message };
    }
  }

  function extractContextSnippet(fullText, index, matchLen) {
    const start = Math.max(0, index - 55);
    const end = Math.min(fullText.length, index + matchLen + 75);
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

  /**
   * 检测工具授权弹窗卡片描述中是否包含高危黑名单关键词或正则（如 delete_file、删除、覆盖、rm -rf、只读资产路径等）
   * 支持普通子串匹配（大小写不敏感）以及 /regex/i 正则条目。
   */
  function checkApprovalBlacklist(cardContextText, blacklistRaw) {
    const text = String(cardContextText || "").trim();
    if (!text) return { blocked: false, matched: "", snippet: "" };

    const terms = parseCommaTerms(blacklistRaw);
    if (!terms.length) return { blocked: false, matched: "", snippet: "" };

    const lower = text.toLowerCase();

    for (const term of terms) {
      if (!term) continue;

      // 支持 /pattern/flags 格式的高级正则黑名单项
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
        const actual = text.slice(idx, idx + term.length);
        return {
          blocked: true,
          ruleTerm: term,
          matched: actual,
          snippet: extractContextSnippet(text, idx, term.length)
        };
      }
    }

    return { blocked: false, matched: "", snippet: "" };
  }

  function renderTemplateVars(templateStr, vars, fallbackPrompt = "") {
    const raw = (templateStr || "").trim();
    if (!raw) return fallbackPrompt;
    return raw.replace(
      /\{\{\s*(matched|snippet|step|turn|rule|tokens)\s*\}\}/g,
      (_full, key) => {
        const val = vars[key];
        return val !== undefined && val !== null ? String(val) : "";
      }
    );
  }

  function evaluateScopedBranchRules(scopedTexts, rules, stepNum = 1, turnNum = 1) {
    const exempted = [];
    const regexErrors = [];
    if (!Array.isArray(rules) || !rules.length) {
      return { match: null, exempted, regexErrors };
    }

    const fullText = scopedTexts.full || "";
    const fullLower = fullText.toLowerCase();

    for (const rule of rules) {
      if (!rule || !rule.enabled || !rule.pattern || !String(rule.pattern).trim()) {
        continue;
      }

      const ruleName = (rule.name || "未命名规则").trim();
      const scopeKey = rule.matchScope || "full";
      const targetText =
        scopeKey in scopedTexts ? scopedTexts[scopeKey] || "" : fullText;

      if (!targetText) continue;

      if (rule.excludePattern && String(rule.excludePattern).trim()) {
        const exRaw = String(rule.excludePattern).trim();
        let exemptedBy = "";
        if (exRaw.startsWith("/") && exRaw.lastIndexOf("/") > 0) {
          const { rx } = compileSafeRegex(exRaw);
          const em = rx ? rx.exec(fullText) : null;
          if (em && em[0]) exemptedBy = em[0];
        } else {
          const exTerms = parseCommaTerms(exRaw);
          for (const ex of exTerms) {
            if (fullLower.includes(ex.toLowerCase())) {
              exemptedBy = ex;
              break;
            }
          }
        }
        if (exemptedBy) {
          exempted.push({ ruleName, exemptedBy });
          continue;
        }
      }

      const matchType = rule.matchType || "keywords";
      const targetLower = targetText.toLowerCase();
      let hit = null;

      if (matchType === "keywords") {
        const terms = parseCommaTerms(rule.pattern);
        for (const term of terms) {
          const idx = targetLower.indexOf(term.toLowerCase());
          if (idx !== -1) {
            const actual = targetText.slice(idx, idx + term.length);
            hit = {
              matched: actual,
              snippet: extractContextSnippet(targetText, idx, term.length)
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
            const idx = targetLower.indexOf(term.toLowerCase());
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
              snippet: extractContextSnippet(targetText, firstIdx, firstLen)
            };
          }
        }
      } else if (matchType === "regex") {
        const { rx, error } = compileSafeRegex(rule.pattern);
        if (error) {
          regexErrors.push({ ruleName, error });
          continue;
        }
        if (rx) {
          const m = rx.exec(targetText);
          if (m && m[0]) {
            hit = {
              matched: m[0].slice(0, 80),
              snippet: extractContextSnippet(targetText, m.index, m[0].length)
            };
          }
        }
      }

      if (hit) {
        const action = rule.action || "inject_hold";
        const prompt = renderTemplateVars(
          rule.template,
          {
            matched: hit.matched,
            snippet: hit.snippet,
            step: stepNum,
            turn: turnNum,
            rule: ruleName
          },
          DEFAULT_CONFIG.loopPrompt
        );
        return {
          match: {
            rule,
            ruleName,
            matchScope: scopeKey,
            action,
            targetStep: Math.max(1, Number(rule.targetStep) || 1),
            matched: hit.matched,
            snippet: hit.snippet,
            prompt
          },
          exempted,
          regexErrors
        };
      }
    }

    return { match: null, exempted, regexErrors };
  }

  function buildScopedTextsFromRawMarkdown(rawText) {
    const full = (rawText || "").trim();
    const codeBlocks = [];
    const fenceRegex = /```[\w+-]*\n?([\s\S]*?)```/g;
    let m;
    while ((m = fenceRegex.exec(full)) !== null) {
      if (m[1] && m[1].trim()) codeBlocks.push(m[1].trim());
    }
    const strip_code = full.replace(fenceRegex, "\n[代码块已剥离]\n").trim();
    const code_only = codeBlocks.join("\n\n");
    const tailSource = strip_code || full;
    const tail_only = tailSource.slice(-450);
    return { full, strip_code, code_only, tail_only };
  }

  const COMPACTION_STATUS_RX =
    /(?:compacting|summarizing|condensing|optimizing)\s+(?:the\s+)?(?:conversation|context|chat|history|memory|session)|compacting\.{2,}|resuming\s+from\s+(?:a\s+)?compaction|(?:正在|开始)?\s*(?:压缩|精简|整理|汇总|摘要|优化)\s*(?:对话|会话|聊天|上下文|历史)|上下文\s*(?:压缩|精简|整理)\s*中|壓縮上下文|正在壓縮|精簡上下文|整理上下文/i;

  const ERROR_BANNER_RX =
    /something went wrong|an error occurred|network error|request failed|failed to generate|rate limit|quota exceeded|出了点问题|發生錯誤|请求失败|无法生成回复|网络异常|網路異常|连接中断|連線中斷/i;

  function detectCompactionText(rawText) {
    const clean = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 600) return "";
    const m = COMPACTION_STATUS_RX.exec(clean);
    return m ? m[0].slice(0, 60) : "";
  }

  function isErrorBannerText(rawText) {
    const clean = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 260) return false;
    if (COMPACTION_STATUS_RX.test(clean)) return false;
    return ERROR_BANNER_RX.test(clean);
  }

  /**
   * 检测最新一轮模型回复正文（剥离代码块后的末尾结论区 + 全文显式 [WAIT_REVIEW] 标记）
   * 是否存在提示用户人工核验、确认或手动处理的语句。
   */
  function detectUserVerificationPrompt(
    scopedTexts,
    customPattern,
    customExcludePattern
  ) {
    const texts =
      typeof scopedTexts === "string"
        ? buildScopedTextsFromRawMarkdown(scopedTexts)
        : scopedTexts || {};
    const stripSource = String(texts.strip_code || texts.full || "").trim();
    if (!stripSource) return null;

    // 1. 显式 [WAIT_REVIEW] 标记在正文任意位置均生效
    const explicitIdx = stripSource.indexOf("[WAIT_REVIEW]");
    if (explicitIdx !== -1) {
      const start = Math.max(0, explicitIdx - 220);
      const end = Math.min(stripSource.length, explicitIdx + 160);
      return {
        matched: "[WAIT_REVIEW]",
        snippet: extractContextSnippet(stripSource, explicitIdx, 13),
        excerpt: stripSource.slice(start, end).trim()
      };
    }

    // 2. 扫描正文末尾 900 字（避免正文前段复盘或代码块注释造成误判）
    const tail = stripSource.slice(-900);
    const tailLower = tail.toLowerCase();

    const excludeRaw =
      typeof customExcludePattern === "string" && customExcludePattern.trim()
        ? customExcludePattern
        : DEFAULT_USER_VERIFICATION_EXCLUDE;
    const excludeTerms = parseCommaTerms(excludeRaw);
    for (const ex of excludeTerms) {
      if (ex && tailLower.includes(ex.toLowerCase())) {
        return { matched: "", snippet: "", excerpt: "", exemptedBy: ex };
      }
    }

    const patternRaw =
      typeof customPattern === "string" && customPattern.trim()
        ? customPattern
        : DEFAULT_USER_VERIFICATION_KEYWORDS;
    const terms = parseCommaTerms(patternRaw);

    for (const term of terms) {
      if (!term) continue;
      if (term.startsWith("/") && term.lastIndexOf("/") > 0) {
        const lastSlash = term.lastIndexOf("/");
        const body = term.slice(1, lastSlash);
        const flags = term.slice(lastSlash + 1) || "i";
        const { rx } = compileSafeRegex(body, flags);
        if (rx) {
          const m = rx.exec(tail);
          if (m && m[0]) {
            const start = Math.max(0, m.index - 180);
            const end = Math.min(tail.length, m.index + m[0].length + 220);
            return {
              matched: m[0].slice(0, 60),
              snippet: extractContextSnippet(tail, m.index, m[0].length),
              excerpt: tail.slice(start, end).trim()
            };
          }
        }
        continue;
      }

      const idx = tailLower.indexOf(term.toLowerCase());
      if (idx !== -1) {
        const actual = tail.slice(idx, idx + term.length);
        const start = Math.max(0, idx - 180);
        const end = Math.min(tail.length, idx + term.length + 220);
        return {
          matched: actual,
          snippet: extractContextSnippet(tail, idx, term.length),
          excerpt: tail.slice(start, end).trim()
        };
      }
    }

    return null;
  }

  /**
   * 解析用户配置的自动挂载 @工具列表（支持逗号/中文逗号/换行分隔，自动去除前导 @ 并去重）
   */
  function parseAutoMountTools(raw) {
    const terms = parseCommaTerms(raw);
    const out = [];
    const seen = new Set();
    for (const t of terms) {
      const clean = String(t || "")
        .replace(/^[@＠]+/, "")
        .trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
    return out;
  }

  globalThis.GW_SHARED = {
    DEFAULT_APPROVAL_BLACKLIST_GENERAL,
    DEFAULT_APPROVAL_BLACKLIST_M0,
    DEFAULT_USER_VERIFICATION_KEYWORDS,
    DEFAULT_USER_VERIFICATION_EXCLUDE,
    GENERAL_BRANCH_RULES,
    GMS_V95_M0_BRANCH_RULES,
    BUILTIN_PRESETS,
    DEFAULT_CONFIG,
    classifyApprovalLabel,
    checkApprovalBlacklist,
    parseCommaTerms,
    compileSafeRegex,
    renderTemplateVars,
    evaluateScopedBranchRules,
    buildScopedTextsFromRawMarkdown,
    detectCompactionText,
    isErrorBannerText,
    detectUserVerificationPrompt,
    parseAutoMountTools
  };
})();
