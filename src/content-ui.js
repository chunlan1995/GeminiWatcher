/**
 * GeminiWatcher v3.0.0 Pure UI Module (Shadow DOM, Zero Timers/Observers/Storage)
 * - 统一单一悬浮容器：死锁救援横幅 + 可展开/收起的选项托盘（移除重复 fullscreen optionModal）+ 本会话 @插件 / /技能 开关条
 * - 脏检查渲染 (renderHud)：状态未变零 DOM 写入
 * - rAF 节流定位 (schedulePosition)
 */
(() => {
  const { normalizeMountTools, formatMountToken, parseMountToken } = globalThis.GW_SHARED;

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
      node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  let mountBarRefs = null;
  let hudRefs = null;
  let mountBarAdding = false;
  let trayExpanded = false;
  let lastHudSig = "";
  let lastBarPosSig = "";
  let lastRenderedChipsSig = "";
  let lastRenderedOptionsSig = "";
  let posRafId = 0;

  const MOUNT_BAR_CSS = `
    :host { all: initial; font-family: system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif; }
    .stack { display: flex; flex-direction: column; gap: 6px; width: 100%; }
    .rescue-banner { display:none; flex-direction:column; gap:6px; padding:8px 10px; background:rgba(69,10,10,.95); backdrop-filter:blur(12px); border:1px solid rgba(248,113,113,.7); border-radius:12px; color:#fee2e2; box-shadow:0 10px 26px rgba(0,0,0,.45); }
    .rescue-top { display:flex; align-items:center; justify-content:space-between; gap:8px; }
    .rescue-title { font-size:12px; font-weight:800; color:#fecaca; }
    .rescue-detail { font-size:11px; color:#fca5a5; line-height:1.4; }
    .rescue-actions { display:flex; flex-wrap:wrap; gap:6px; }
    .rescue-btn { padding:4px 9px; border-radius:7px; border:1px solid rgba(252,165,165,.45); background:rgba(127,29,29,.75); color:#fee2e2; font-size:11px; font-weight:700; cursor:pointer; }
    .rescue-btn.primary { background:#dc2626; border-color:#f87171; color:#fff; }
    .options-tray { display:none; flex-direction:column; gap:6px; padding:8px 10px; background:rgba(15,23,42,.95); backdrop-filter:blur(14px); border:1px solid rgba(96,165,250,.48); border-radius:12px; color:#e2e8f0; box-shadow:0 10px 28px rgba(0,0,0,.42); }
    .tray-hdr { display:flex; align-items:center; justify-content:space-between; gap:8px; }
    .tray-summary { font-size:11.5px; font-weight:700; color:#bae6fd; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:1; }
    .tray-actions { display:flex; gap:4px; flex:0 0 auto; align-items:center; }
    .tray-src { font-size:10px; padding:1px 6px; border-radius:999px; background:rgba(14,165,233,.18); border:1px solid rgba(56,189,248,.4); color:#7dd3fc; font-weight:700; }
    .tray-btn { padding:2px 7px; border-radius:6px; border:1px solid rgba(148,163,184,.25); background:rgba(30,41,59,.85); color:#cbd5e1; font-size:10.5px; font-weight:600; cursor:pointer; }
    .tray-btn:hover { background:#334155; color:#fff; }
    .opt-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:6px; max-height:150px; overflow-y:auto; }
    .options-tray.expanded .opt-grid { grid-template-columns:1fr; max-height:52vh; }
    .opt-pill { display:flex; align-items:flex-start; gap:7px; padding:6px 8px; border-radius:9px; border:1px solid rgba(148,163,184,.24); background:rgba(30,41,59,.74); cursor:pointer; min-width:0; }
    .opt-pill:hover { border-color:#60a5fa; background:rgba(37,99,235,.24); }
    .opt-pill.rec { border-color:rgba(34,197,94,.52); background:rgba(20,83,45,.24); }
    .opt-idx { width:18px; height:18px; border-radius:5px; background:rgba(15,23,42,.92); color:#93c5fd; font-size:10.5px; font-weight:800; display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto; margin-top:1px; }
    .opt-texts { flex:1; min-width:0; }
    .opt-lbl { font-size:12px; font-weight:700; color:#f8fafc; display:flex; align-items:center; gap:5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .opt-rec { font-size:9.5px; padding:0 5px; border-radius:999px; background:rgba(21,128,61,.45); border:1px solid #22c55e; color:#86efac; flex:0 0 auto; }
    .opt-sub { font-size:10.5px; color:#94a3b8; margin-top:2px; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; line-height:1.35; }
    .options-tray.expanded .opt-sub { -webkit-line-clamp:unset; display:block; white-space:pre-wrap; word-break:break-word; }
    .opt-send-btn { flex:0 0 auto; width:22px; height:22px; border-radius:6px; border:1px solid rgba(148,163,184,.26); background:rgba(15,23,42,.8); color:#93c5fd; font-size:11px; font-weight:700; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; }
    .opt-send-btn:hover { background:#2563eb; border-color:#3b82f6; color:#fff; }
    .bar { display:flex; align-items:center; flex-wrap:wrap; gap:6px; padding:6px 10px; background:rgba(9,15,29,.94); backdrop-filter:blur(14px); border:1px solid rgba(148,163,184,.28); border-radius:12px; box-shadow:0 8px 24px rgba(0,0,0,.42); color:#e2e8f0; font-size:11.5px; }
    .bar-label { font-size:11px; font-weight:800; color:#bae6fd; background:rgba(14,165,233,.16); border:1px solid rgba(56,189,248,.38); border-radius:999px; padding:2px 7px; white-space:nowrap; cursor:help; }
    .chips { display:flex; align-items:center; flex-wrap:wrap; gap:5px; }
    .empty-tip { font-size:10.5px; color:#64748b; }
    .chip { display:inline-flex; align-items:center; gap:4px; padding:3px 9px; border-radius:999px; border:1px solid rgba(148,163,184,.32); background:rgba(30,41,59,.78); color:#94a3b8; font-size:11px; font-weight:700; cursor:pointer; transition:all .14s ease; }
    .chip:hover { border-color:rgba(203,213,225,.6); color:#f1f5f9; }
    .chip.on { background:rgba(21,128,61,.45); border-color:#4ade80; color:#f0fdf4; box-shadow:0 0 0 1px rgba(74,222,128,.22), 0 0 8px rgba(34,197,94,.22); }
    .chip.skill.on { background:rgba(109,40,217,.45); border-color:#a78bfa; color:#f5f3ff; box-shadow:0 0 0 1px rgba(167,139,250,.22), 0 0 8px rgba(139,92,246,.22); }
    .chip-del { margin-left:2px; opacity:.55; font-size:12px; line-height:1; padding:0 2px; border-radius:50%; }
    .chip-del:hover { opacity:1; color:#fca5a5; background:rgba(239,68,68,.24); }
    .add-btn { padding:3px 8px; border-radius:999px; border:1px dashed rgba(96,165,250,.65); background:rgba(37,99,235,.08); color:#93c5fd; font-size:10.5px; font-weight:700; cursor:pointer; }
    .add-btn:hover { background:rgba(37,99,235,.22); color:#fff; }
    .add-wrap { display:none; align-items:center; gap:4px; }
    .add-input { width:148px; padding:3px 8px; border-radius:6px; border:1px solid #38bdf8; background:#020617; color:#f8fafc; font-size:11px; outline:none; }
    .suggest-wrap { display:none; align-items:center; flex-wrap:wrap; gap:3px; }
    .suggest-chip { padding:2.5px 7px; border-radius:999px; border:1px dashed rgba(56,189,248,.52); background:rgba(14,165,233,.14); color:#7dd3fc; font-size:10.5px; font-weight:700; cursor:pointer; }
    .sep { width:1px; height:15px; background:rgba(148,163,184,.26); margin:0 2px; }
    .ctrl-pill { display:inline-flex; align-items:center; gap:4px; padding:3px 9px; border-radius:999px; border:1px solid rgba(148,163,184,.28); background:rgba(30,41,59,.72); color:#94a3b8; font-size:10.5px; font-weight:700; cursor:pointer; white-space:nowrap; transition:all .14s ease; }
    .ctrl-pill:hover { color:#f8fafc; border-color:rgba(148,163,184,.55); }
    .ctrl-pill.on { background:rgba(15,118,110,.48); border-color:#2dd4bf; color:#f0fdfa; box-shadow:0 0 8px rgba(20,184,166,.22); }
    .ctrl-pill.on-blue { background:rgba(37,99,235,.44); border-color:#60a5fa; color:#eff6ff; box-shadow:0 0 8px rgba(59,130,246,.22); }
    .ctrl-pill.warn { background:rgba(234,88,12,.42); border-color:#fb923c; color:#ffedd5; display:none; align-items:center; }
    .ctrl-pill:disabled { opacity:.55; cursor:wait; }
    .status-txt { font-size:10.5px; color:#93c5fd; margin-left:auto; white-space:nowrap; font-weight:600; }
  `;

  const HUD_CSS = `
    :host { all: initial; }
    .pill-box { display:flex; align-items:center; gap:5px; padding:4px 9px; border-radius:999px; background:rgba(15,23,42,.92); backdrop-filter:blur(10px); border:1px solid rgba(148,163,184,.24); box-shadow:0 8px 22px rgba(0,0,0,.38); color:#e2e8f0; font-family:system-ui,-apple-system,'Segoe UI','PingFang SC',sans-serif; font-size:10.5px; user-select:none; }
    .dot { width:6.5px; height:6.5px; border-radius:50%; background:#16a34a; }
    .badge { padding:1px 6px; border-radius:999px; font-size:9.5px; font-weight:700; background:#334155; color:#fff; }
    .stat { color:#94a3b8; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:10px; }
    .btn { background:transparent; border:1px solid rgba(148,163,184,.24); color:#cbd5e1; border-radius:5px; padding:1.5px 5px; font-size:10px; font-weight:600; cursor:pointer; }
    .btn.ok { border-color:rgba(34,197,94,.55); color:#86efac; background:rgba(21,128,61,.25); }
    .btn.danger { border-color:rgba(239,68,68,.75); color:#fecaca; background:rgba(153,27,27,.45); }
    .btn.upd { border-color:#60a5fa; color:#bae6fd; background:rgba(37,99,235,.35); display:none; }
    .btn.reload { border-color:#38bdf8; color:#fff; background:#2563eb; display:none; }
  `;

  function mountBar(callbacks) {
    if (mountBarRefs) return mountBarRefs;

    const host = document.createElement("div");
    host.id = "gw-mount-bar-host";
    host.style.cssText = "position:fixed;z-index:2147483644;display:none;pointer-events:auto;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.appendChild(h("style", {}, MOUNT_BAR_CSS));

    const rescueDetail = h("div", { className: "rescue-detail" }, "");
    const rescueBanner = h(
      "div",
      { className: "rescue-banner" },
      h(
        "div",
        { className: "rescue-top" },
        h("div", { className: "rescue-title" }, "🚑 会话后端疑似卡死（刷新仍停在点点点）"),
        h("button", { type: "button", className: "tray-btn", onClick: callbacks.onDismissRescue }, "× 解除")
      ),
      rescueDetail,
      h(
        "div",
        { className: "rescue-actions" },
        h("button", { type: "button", className: "rescue-btn primary", onClick: () => callbacks.onRescueNewSession(true) }, "🚑 一键新会话续接"),
        h("button", { type: "button", className: "rescue-btn", onClick: callbacks.onManualUnstick }, "🛑 停止并重试"),
        h("button", { type: "button", className: "rescue-btn", onClick: callbacks.onCopyRescuePrompt }, "📋 复制续接内容")
      )
    );

    const optionsSummary = h("div", { className: "tray-summary" }, "");
    const optionsSourceTag = h("span", { className: "tray-src" }, "主会话");
    const expandBtn = h(
      "button",
      {
        type: "button",
        className: "tray-btn",
        title: "展开/收起完整选项文本",
        onClick: () => {
          trayExpanded = !trayExpanded;
          optionsTray.classList.toggle("expanded", trayExpanded);
          expandBtn.textContent = trayExpanded ? "收起" : "展开";
        }
      },
      "展开"
    );
    const optionsList = h("div", { className: "opt-grid" });
    const optionsTray = h(
      "div",
      { className: "options-tray" },
      h(
        "div",
        { className: "tray-hdr" },
        optionsSummary,
        optionsSourceTag,
        h(
          "div",
          { className: "tray-actions" },
          expandBtn,
          h("button", { type: "button", className: "tray-btn", title: "重新分析当前回复", onClick: callbacks.onAnalyzeNow }, "🔄"),
          h("button", { type: "button", className: "tray-btn", title: "收起选项栏", onClick: callbacks.onDismissOptions }, "×")
        )
      ),
      optionsList
    );

    const barLabel = h("span", { className: "bar-label" }, "🔒本会话");
    const chipsWrap = h("div", { className: "chips" });
    const quickSuggestWrap = h("span", { className: "suggest-wrap" });
    const addInput = h("input", {
      type: "text",
      className: "add-input",
      placeholder: "@插件 或 /技能 回车"
    });

    const commitNewTool = async () => {
      const parsed = parseMountToken(addInput.value);
      addInput.value = "";
      mountBarAdding = false;
      if (parsed) await callbacks.onAddMountTool(parsed);
      callbacks.onRequestRender();
    };

    ["keydown", "keyup", "keypress"].forEach((evt) => {
      addInput.addEventListener(evt, (e) => {
        if (evt === "keydown" && e.key === "Enter") {
          e.preventDefault();
          commitNewTool();
        } else if (evt === "keydown" && e.key === "Escape") {
          mountBarAdding = false;
          addInput.value = "";
          callbacks.onRequestRender();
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
            callbacks.onRequestRender();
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
        title: "仅向当前会话新增 @插件/应用 或 /技能",
        onClick: () => {
          mountBarAdding = true;
          callbacks.onRequestRender();
          setTimeout(() => addInput.focus(), 16);
        }
      },
      "+ @ /"
    );

    const autoContBtn = h("button", { type: "button", className: "ctrl-pill", onClick: callbacks.onToggleAutoContinue }, "⏩继续:关");
    const optModeBtn = h("button", { type: "button", className: "ctrl-pill", onClick: callbacks.onCycleOptionMode }, "💡选项:主会话");
    const analyzeNowBtn = h("button", { type: "button", className: "ctrl-pill", onClick: callbacks.onAnalyzeOrExpand }, "🔍 分析");
    const quickUnstickBtn = h("button", { type: "button", className: "ctrl-pill warn", onClick: callbacks.onManualUnstick }, "🛠️ 解卡");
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

    shadow.appendChild(h("div", { className: "stack" }, rescueBanner, optionsTray, barRow));
    document.documentElement.appendChild(host);

    mountBarRefs = {
      host,
      rescueBanner,
      rescueDetail,
      optionsTray,
      optionsSummary,
      optionsSourceTag,
      optionsList,
      expandBtn,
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
    return mountBarRefs;
  }

  function schedulePosition(findAnchorFn, shouldShow) {
    if (!mountBarRefs) return;
    if (!shouldShow) {
      if (lastBarPosSig !== "hidden") {
        mountBarRefs.host.style.display = "none";
        lastBarPosSig = "hidden";
      }
      return;
    }
    if (posRafId) return;
    posRafId = requestAnimationFrame(() => {
      posRafId = 0;
      if (!mountBarRefs) return;
      const anchor = findAnchorFn();
      if (!anchor) {
        if (lastBarPosSig !== "hidden") {
          mountBarRefs.host.style.display = "none";
          lastBarPosSig = "hidden";
        }
        return;
      }
      const rect = anchor.getBoundingClientRect();
      if (!rect || rect.width < 120 || rect.top < 40 || rect.top > window.innerHeight + 20) {
        if (lastBarPosSig !== "hidden") {
          mountBarRefs.host.style.display = "none";
          lastBarPosSig = "hidden";
        }
        return;
      }
      const left = Math.max(12, Math.round(rect.left));
      const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 8));
      const width = Math.min(window.innerWidth - 24, Math.round(rect.width));
      const sig = `${left}|${bottom}|${width}`;
      if (sig === lastBarPosSig) return;
      lastBarPosSig = sig;
      mountBarRefs.host.style.display = "block";
      mountBarRefs.host.style.left = `${left}px`;
      mountBarRefs.host.style.bottom = `${bottom}px`;
      mountBarRefs.host.style.width = `${width}px`;
    });
  }

  function setStatus(msg, color = "#93c5fd") {
    if (!mountBarRefs) return;
    if (mountBarRefs.statusText.textContent !== (msg || "")) {
      mountBarRefs.statusText.textContent = msg || "";
    }
    if (mountBarRefs.statusText.style.color !== color) {
      mountBarRefs.statusText.style.color = color;
    }
  }

  function renderBar(state, callbacks) {
    if (!mountBarRefs) return;
    const {
      config,
      runtime,
      knownMountToolNames,
      optionsTrayDismissed,
      shouldShow,
      findAnchorFn
    } = state;

    schedulePosition(findAnchorFn, shouldShow);

    // Rescue Banner
    const showRescue = runtime.phase === "DEADLOCKED" && !runtime.rescueBannerDismissed;
    mountBarRefs.rescueBanner.style.display = showRescue ? "flex" : "none";
    if (showRescue) {
      mountBarRefs.rescueDetail.textContent =
        runtime.deadlockReason || "检测到会话持续停留在点点点且刷新无效，建议一键换新会话续接。";
    }

    // Unified Options Tray
    const res = runtime.lastAnalyzedResult;
    const hasOpts = Boolean(!optionsTrayDismissed && res && Array.isArray(res.options) && res.options.length > 0);
    mountBarRefs.optionsTray.style.display = hasOpts ? "flex" : "none";
    if (hasOpts) {
      const optSig = `${res.source || "inline"}|${res.summary || ""}|${res.options.map((o) => `${o.label}:${o.reply}:${o.recommended ? 1 : 0}`).join("||")}`;
      if (optSig !== lastRenderedOptionsSig) {
        lastRenderedOptionsSig = optSig;
        mountBarRefs.optionsSummary.textContent = res.summary
          ? `💡 ${res.summary}`
          : `💡 ${res.options.length} 个可选回复（点击填入聊天框）`;
        mountBarRefs.optionsSourceTag.textContent =
          res.source === "hydrogen" ? "Hydrogen" : res.source === "local" ? "本地" : "主会话";
        const wrap = mountBarRefs.optionsList;
        while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
        res.options.forEach((opt, idx) => {
          wrap.appendChild(
            h(
              "div",
              {
                className: opt.recommended ? "opt-pill rec" : "opt-pill",
                title: `点击填入下方聊天框（快捷键 ${idx + 1}）：\n${opt.reply}`,
                onClick: () => callbacks.onFillOption(opt.reply, opt.label)
              },
              h("span", { className: "opt-idx" }, String(idx + 1)),
              h(
                "div",
                { className: "opt-texts" },
                h("div", { className: "opt-lbl" }, opt.label, opt.recommended ? h("span", { className: "opt-rec" }, "推荐") : null),
                h("div", { className: "opt-sub" }, opt.reply)
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "opt-send-btn",
                  title: "直接发送（含本会话开启的 @ / 挂载）",
                  onClick: (e) => {
                    e.stopPropagation();
                    callbacks.onSendOption(opt.reply, opt.label);
                  }
                },
                "↗"
              )
            )
          );
        });
      }
    }

    // Bar Row
    const showBarRow =
      config.autoMountToolsEnabled ||
      runtime.dotsWaitingSec >= 12 ||
      runtime.phase === "STUCK_DOTS" ||
      runtime.phase === "RECOVERING";
    mountBarRefs.barRow.style.display = showBarRow ? "flex" : "none";

    mountBarRefs.barLabel.title = runtime.convId
      ? `仅绑定会话 ID (${runtime.convId})，绝不污染其他会话`
      : "仅绑定本标签页草稿，发送首条消息后自动绑定会话 ID";

    // Chips (dirty-checked!)
    const tools = normalizeMountTools(config.mountTools);
    const chipsSig = `${mountBarAdding ? 1 : 0}|${tools.map((t) => `${formatMountToken(t)}:${t.enabled ? 1 : 0}`).join(",")}|${(knownMountToolNames || []).join(",")}`;
    if (chipsSig !== lastRenderedChipsSig) {
      lastRenderedChipsSig = chipsSig;
      const cw = mountBarRefs.chipsWrap;
      while (cw.firstChild) cw.removeChild(cw.firstChild);
      if (!tools.length) {
        cw.appendChild(h("span", { className: "empty-tip" }, "未挂载 @ /"));
      } else {
        tools.forEach((tool, idx) => {
          const token = formatMountToken(tool);
          const cls = `chip${tool.prefix === "/" ? " skill" : ""}${tool.enabled ? " on" : ""}`;
          cw.appendChild(
            h(
              "button",
              {
                type: "button",
                className: cls,
                title: tool.enabled
                  ? `已开启：发送时自动前置 ${token}（点击关闭）`
                  : `已关闭：发送时不挂载 ${token}（点击开启）`,
                onClick: (e) => {
                  e.stopPropagation();
                  callbacks.onToggleMountTool(idx);
                }
              },
              h("span", {}, tool.enabled ? "●" : "○"),
              h("span", {}, token),
              h(
                "span",
                {
                  className: "chip-del",
                  onClick: (e) => {
                    e.stopPropagation();
                    callbacks.onDeleteMountTool(idx);
                  }
                },
                "×"
              )
            )
          );
        });
      }

      const sw = mountBarRefs.quickSuggestWrap;
      while (sw.firstChild) sw.removeChild(sw.firstChild);
      const existing = new Set(tools.map((t) => formatMountToken(t).toLowerCase()));
      const suggestions = (knownMountToolNames || []).filter((raw) => {
        const p = parseMountToken(raw);
        if (!p) return false;
        return !existing.has(`${p.prefix}${p.name}`.toLowerCase());
      });
      if (mountBarAdding && suggestions.length) {
        sw.style.display = "inline-flex";
        suggestions.slice(0, 5).forEach((raw) => {
          const p = parseMountToken(raw);
          if (!p) return;
          const label = `${p.prefix}${p.name}`;
          sw.appendChild(
            h(
              "button",
              {
                type: "button",
                className: "suggest-chip",
                onClick: (e) => {
                  e.stopPropagation();
                  mountBarAdding = false;
                  callbacks.onAddMountTool(p);
                }
              },
              `+${label}`
            )
          );
        });
      } else {
        sw.style.display = "none";
      }
    }

    mountBarRefs.addInputWrap.style.display = mountBarAdding ? "inline-flex" : "none";
    mountBarRefs.addTriggerBtn.style.display = mountBarAdding ? "none" : "inline-flex";

    const activeMountCnt = tools.filter((t) => t.enabled).length;
    const om = config.optionMode || "inline_skill";
    const totalOn =
      (config.autoMountToolsEnabled && activeMountCnt > 0 ? 1 : 0) +
      (om !== "off" ? 1 : 0) +
      (config.autoContinueEnabled ? 1 : 0);
    mountBarRefs.barLabel.textContent = totalOn ? `🔒本会话 · ${totalOn}开` : "🔒本会话";

    mountBarRefs.autoContBtn.className = config.autoContinueEnabled ? "ctrl-pill on" : "ctrl-pill";
    mountBarRefs.autoContBtn.textContent = config.autoContinueEnabled ? "● 继续·开" : "○ 继续·关";

    const modeLabels = {
      inline_skill: "● 选项·主会话",
      separate_tab: "● 选项·Hydrogen",
      off: "○ 选项·关"
    };
    mountBarRefs.optModeBtn.className = om !== "off" ? "ctrl-pill on-blue" : "ctrl-pill";
    mountBarRefs.optModeBtn.textContent = modeLabels[om] || "● 选项·主会话";

    if (runtime.isAnalyzingOptions) {
      mountBarRefs.analyzeNowBtn.textContent = "分析中...";
      mountBarRefs.analyzeNowBtn.disabled = true;
    } else if (optionsTrayDismissed && res && res.options && res.options.length > 0) {
      mountBarRefs.analyzeNowBtn.textContent = `💡选项(${res.options.length})`;
      mountBarRefs.analyzeNowBtn.disabled = false;
    } else {
      mountBarRefs.analyzeNowBtn.textContent = "🔍 分析";
      mountBarRefs.analyzeNowBtn.disabled = false;
    }

    const showUnstick =
      runtime.dotsWaitingSec >= 12 ||
      runtime.phase === "STUCK_DOTS" ||
      runtime.phase === "RECOVERING";
    mountBarRefs.quickUnstickBtn.style.display = showUnstick ? "inline-flex" : "none";
    mountBarRefs.quickUnstickBtn.disabled = runtime.isHandlingStallLock;
  }

  function hideAll() {
    if (mountBarRefs) {
      mountBarRefs.host.style.display = "none";
      lastBarPosSig = "hidden";
    }
    if (hudRefs) hudRefs.host.style.display = "none";
  }

  function mountHud(hidden, callbacks) {
    if (hudRefs) return hudRefs;
    const host = document.createElement("div");
    host.id = "gemini-watcher-hud-host";
    host.style.cssText = "position:fixed;right:16px;bottom:14px;z-index:2147483645;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.appendChild(h("style", {}, HUD_CSS));

    const dot = h("span", { className: "dot" });
    const phaseBadge = h("span", { className: "badge" }, "IDLE");
    const statEl = h("span", { className: "stat" }, "0T");
    const approveBtn = h("button", { className: "btn", onClick: callbacks.onToggleApprove }, "审批×");
    const updBtn = h("button", { className: "btn upd", onClick: callbacks.onOpenUpdater }, "更新");
    const reloadBtn = h("button", { className: "btn reload", onClick: () => location.reload() }, "刷新");
    const panelBtn = h("button", { className: "btn", onClick: callbacks.onOpenPanel }, "设置");

    shadow.appendChild(h("div", { className: "pill-box" }, dot, phaseBadge, statEl, approveBtn, updBtn, reloadBtn, panelBtn));
    document.documentElement.appendChild(host);
    host.style.display = hidden ? "none" : "block";

    hudRefs = { host, dot, phaseBadge, statEl, approveBtn, updBtn, reloadBtn };
    return hudRefs;
  }

  function renderHud(state) {
    if (!hudRefs) return;
    const { runtime, config, githubHasUpdate, githubRemoteVersion, extensionInvalidated } = state;
    const isBlocked = Boolean(runtime.blockedApprovalKeyword);
    const phase = extensionInvalidated ? "已更新" : isBlocked ? "BLOCKED" : runtime.phase;
    const kTok =
      runtime.estTokens >= 1000
        ? `${(runtime.estTokens / 1000).toFixed(1)}kT`
        : `${runtime.estTokens}T`;
    const sig = `${phase}|${kTok}|${isBlocked ? runtime.blockedApprovalKeyword : ""}|${config.autoApproveTools ? 1 : 0}|${runtime.approvalCount}|${githubHasUpdate ? githubRemoteVersion : ""}|${extensionInvalidated ? 1 : 0}`;
    if (sig === lastHudSig) return;
    lastHudSig = sig;

    const colorMap = {
      BLOCKED: "#dc2626",
      DEADLOCKED: "#dc2626",
      STUCK_DOTS: "#ea580c",
      RECOVERING: "#f97316",
      STREAMING: "#d97706",
      COMPACTING: "#7c3aed",
      ANALYZING: "#2563eb",
      OPT_PICK: "#2563eb",
      USER_TYPING: "#0284c7",
      已更新: "#2563eb",
      IDLE: "#16a34a"
    };
    const c = colorMap[phase] || "#475569";
    hudRefs.dot.style.background = c;
    hudRefs.phaseBadge.textContent = phase;
    hudRefs.phaseBadge.style.background = c;
    hudRefs.statEl.textContent = kTok;

    if (isBlocked) {
      hudRefs.approveBtn.className = "btn danger";
      hudRefs.approveBtn.textContent = `拦:${runtime.blockedApprovalKeyword.slice(0, 6)}`;
    } else if (config.autoApproveTools) {
      hudRefs.approveBtn.className = "btn ok";
      hudRefs.approveBtn.textContent = `审批(${runtime.approvalCount})`;
    } else {
      hudRefs.approveBtn.className = "btn";
      hudRefs.approveBtn.textContent = "审批×";
    }

    hudRefs.updBtn.style.display = githubHasUpdate ? "inline-block" : "none";
    if (githubHasUpdate) hudRefs.updBtn.textContent = `新v${githubRemoteVersion}`;
    hudRefs.reloadBtn.style.display = extensionInvalidated ? "inline-block" : "none";
  }

  function setHudVisible(visible) {
    if (hudRefs) hudRefs.host.style.display = visible ? "block" : "none";
  }

  globalThis.GW_UI = {
    mountBar,
    renderBar,
    schedulePosition,
    setStatus,
    mountHud,
    renderHud,
    setHudVisible,
    hideAll
  };
})();
