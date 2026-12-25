/**
 * GeminiWatcher v3.0.0 On-Demand Separate-Session Analyzer Module
 * - 默认不启用（v3 默认使用主会话原生 gw-options 选项块，0 额外标签页）
 * - 仅当用户显式切换为「独立 Hydrogen 标签页」模式时按需激活
 * - 事件驱动等待（由 content.js 转发 UPSTREAM_END 唤醒），替代 450ms 盲轮询
 */
(() => {
  const { buildOptionAnalysisPrompt, parseOptionAnalysisResponse } = globalThis.GW_SHARED;

  let streamDoneWaiters = [];

  function notifyStreamSettled() {
    const list = streamDoneWaiters;
    streamDoneWaiters = [];
    for (const fn of list) {
      try {
        fn();
      } catch (_) {}
    }
  }

  function waitNextStreamEventOrTimeout(timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      streamDoneWaiters.push(finish);
    });
  }

  function mountBanner() {
    if (document.getElementById("gw-analyzer-banner")) return;
    const banner = document.createElement("div");
    banner.id = "gw-analyzer-banner";
    banner.style.cssText =
      "position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(15,23,42,.92);color:#93c5fd;border:1px solid rgba(56,189,248,.55);border-radius:999px;padding:5px 14px;font-size:12px;font-weight:700;font-family:system-ui,sans-serif;pointer-events:none;";
    banner.textContent = "🧠 GeminiWatcher 按需分析会话（闲置 5 分钟自动关闭释放内存）";
    document.documentElement.appendChild(banner);
  }

  function setBannerText(txt) {
    const el = document.getElementById("gw-analyzer-banner");
    if (el) el.textContent = txt;
  }

  function extractJsonFromModelElement(modelEl, thoughtSelectors = []) {
    if (!modelEl) return { parsed: null, rawText: "" };
    const clone = modelEl.cloneNode(true);
    if (thoughtSelectors.length) {
      try {
        clone.querySelectorAll(thoughtSelectors.join(", ")).forEach((n) => n.remove());
      } catch (_) {}
    }
    const codeNodes = clone.querySelectorAll("pre code, pre, code");
    for (let i = codeNodes.length - 1; i >= 0; i--) {
      const codeTxt = (codeNodes[i].textContent || "").trim();
      if (codeTxt.length < 10) continue;
      const parsed = parseOptionAnalysisResponse(codeTxt);
      if (parsed) return { parsed, rawText: codeTxt };
    }
    const cleanText = (clone.textContent || "").trim();
    return { parsed: parseOptionAnalysisResponse(cleanText), rawText: cleanText };
  }

  async function selectModelIfNeeded(targetModel, helpers) {
    const wanted = String(targetModel || "Hydrogen").trim();
    if (!wanted) return { ok: false, modelUsed: "" };
    const wantedLower = wanted.toLowerCase();

    const trigger = helpers.findModelSwitcherButton();
    if (!trigger) return { ok: false, modelUsed: "" };

    const curLabel = (trigger.textContent || "").replace(/\s+/g, " ").trim();
    if (curLabel.toLowerCase().includes(wantedLower)) {
      return { ok: true, modelUsed: curLabel };
    }

    setBannerText(`🧠 正在切换分析模型至 ${wanted}...`);
    helpers.click(trigger);

    const deadline = Date.now() + 2000;
    let chosen = null;
    while (Date.now() < deadline && !chosen) {
      await new Promise((r) => setTimeout(r, 150));
      chosen = helpers.findModelMenuOption(wantedLower);
    }

    if (chosen) {
      helpers.click(chosen);
      await new Promise((r) => setTimeout(r, 400));
      return {
        ok: true,
        modelUsed: (trigger.textContent || "").replace(/\s+/g, " ").trim() || wanted
      };
    }

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return { ok: false, modelUsed: curLabel };
  }

  async function runAnalysis(replyText, modelName, helpers) {
    const wantedModel = String(modelName || "Hydrogen").trim() || "Hydrogen";
    const editor = helpers.findEditor();
    if (!editor) return { ok: false, error: "分析会话输入框未就绪" };

    const modelRes = await selectModelIfNeeded(wantedModel, helpers);
    const activeModelTag = modelRes.modelUsed || wantedModel;
    setBannerText(`🧠 ${activeModelTag} 正在按需提炼可选回答...`);

    const beforeModels = helpers.queryModelElements().length;
    await helpers.writeEditorBackgroundSafe(editor, buildOptionAnalysisPrompt(replyText));
    const sent = await helpers.dispatchSend(editor);
    if (!sent) {
      setBannerText(`🧠 ${activeModelTag} 发送失败`);
      return { ok: false, error: "分析会话未能触发发送" };
    }

    const startAt = Date.now();
    const deadline = startAt + 60000;
    let lastRaw = "";
    let lastBestParsed = null;
    let stableSince = 0;

    while (Date.now() < deadline) {
      // 优先等待 UPSTREAM_END 事件即时唤醒；1.5s 仅作兜底
      await waitNextStreamEventOrTimeout(1500);
      const models = helpers.queryModelElements();
      if (models.length <= beforeModels) continue;

      const { parsed, rawText } = extractJsonFromModelElement(
        models[models.length - 1],
        helpers.thoughtSelectors
      );
      const generating = helpers.isGenerating();
      const now = Date.now();

      if (rawText !== lastRaw) {
        lastRaw = rawText;
        stableSince = 0;
      } else if (!stableSince) {
        stableSince = now;
      }

      if (parsed) {
        lastBestParsed = parsed;
        if (!generating || (parsed.options.length > 0 && stableSince && now - stableSince >= 1800)) {
          setBannerText(`🧠 ${activeModelTag} 完成（提炼 ${parsed.options.length} 个选项）`);
          return { ok: true, result: parsed, modelUsed: activeModelTag };
        }
      } else if (!generating && rawText.length > 20 && stableSince && now - stableSince >= 4500) {
        setBannerText(`🧠 ${activeModelTag} 未解析出有效 JSON`);
        return { ok: false, error: "未能从分析回复解析出 JSON", raw: rawText.slice(0, 260) };
      }
    }

    if (lastBestParsed) return { ok: true, result: lastBestParsed, modelUsed: activeModelTag };
    return { ok: false, error: "独立分析会话超时 (60s)", raw: lastRaw.slice(0, 260) };
  }

  globalThis.GW_ANALYZER = {
    mountBanner,
    notifyStreamSettled,
    runAnalysis
  };
})();
