const DEFAULT_CONFIG = {
  enabled: false,
  mode: "loop",
  loopPrompt: "请继续推进下一步，保持上下文连贯，直接给出完整具体的实现。",
  queueText:
    "第一步：梳理整体架构与关键边界条件\n---\n第二步：实现核心模块完整代码并自检潜在缺陷\n---\n第三步：补充极端场景容错与验证用例",
  queueIndex: 0,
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

let activeWindowId = null;

function showToast(msg, color = "#4ade80") {
  const el = document.getElementById("toast");
  el.style.color = color;
  el.textContent = msg;
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = "";
  }, 2200);
}

function syncModeVisibility() {
  const mode = document.getElementById("mode").value;
  document.getElementById("loopField").style.display = mode === "loop" ? "block" : "none";
  document.getElementById("queueField").style.display = mode === "queue" ? "block" : "none";
}

function loadForm() {
  chrome.storage.local.get(DEFAULT_CONFIG, (cfg) => {
    document.getElementById("enabled").checked = Boolean(cfg.enabled);
    document.getElementById("mode").value = cfg.mode || "loop";
    document.getElementById("loopPrompt").value = cfg.loopPrompt || "";
    document.getElementById("queueText").value = cfg.queueText || "";
    document.getElementById("queueIdxLabel").textContent = String(cfg.queueIndex || 0);
    document.getElementById("stopKeywords").value = cfg.stopKeywords || "";
    document.getElementById("silenceMs").value = cfg.silenceMs || 3500;
    document.getElementById("maxReplies").value = cfg.maxReplies || 20;
    document.getElementById("stalledSec").value = cfg.stalledSec || 75;
    document.getElementById("maxReloads").value = cfg.maxReloads || 5;
    document.getElementById("audioKeepAlive").checked = cfg.audioKeepAlive !== false;
    document.getElementById("autoReloadOnStall").checked = cfg.autoReloadOnStall !== false;
    document.getElementById("notifyOnEvents").checked = cfg.notifyOnEvents !== false;
    syncModeVisibility();
  });
}

function saveForm() {
  const patch = {
    enabled: document.getElementById("enabled").checked,
    mode: document.getElementById("mode").value,
    loopPrompt: document.getElementById("loopPrompt").value.trim() || DEFAULT_CONFIG.loopPrompt,
    queueText: document.getElementById("queueText").value,
    stopKeywords: document.getElementById("stopKeywords").value.trim(),
    silenceMs: Math.max(1500, Number(document.getElementById("silenceMs").value) || 3500),
    maxReplies: Math.max(1, Number(document.getElementById("maxReplies").value) || 20),
    stalledSec: Math.max(20, Number(document.getElementById("stalledSec").value) || 75),
    maxReloads: Math.max(1, Number(document.getElementById("maxReloads").value) || 5),
    audioKeepAlive: document.getElementById("audioKeepAlive").checked,
    autoReloadOnStall: document.getElementById("autoReloadOnStall").checked,
    notifyOnEvents: document.getElementById("notifyOnEvents").checked
  };

  chrome.storage.local.set(patch, () => {
    showToast("配置已保存并实时同步到 Gemini 页面");
  });
}

async function pollTelemetry() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_TELEMETRY" });
    if (!res || !res.ok || !res.telemetry) return;
    activeWindowId = res.windowId;
    const t = res.telemetry;

    document.getElementById("livePhase").textContent = t.phase || "IDLE";
    document.getElementById("liveDetail").textContent = t.phaseDetail || "";
    document.getElementById("liveConv").textContent = t.convId
      ? t.convId.slice(0, 10)
      : "未落盘新会话";
    document.getElementById("liveNet").textContent =
      t.browserOnline && t.probeOnline
        ? `在线 (${t.probeRttMs || 0}ms)`
        : "离线/抖动";
    const kTok =
      t.estTokens >= 1000 ? `${(t.estTokens / 1000).toFixed(1)}k` : String(t.estTokens || 0);
    document.getElementById("liveCtx").textContent = `U:${t.userCount || 0}/M:${t.modelCount || 0} (~${kTok}T)`;
    document.getElementById("liveUp").textContent = `${t.upstreamState || "IDLE"} (${((t.upstreamBytes || 0) / 1024).toFixed(1)}KB)`;
    document.getElementById("liveProg").textContent =
      t.mode === "queue"
        ? `队列 ${t.queueIndex || 0}/${t.queueTotal || 0}`
        : `${t.replyCount || 0}/${t.maxReplies || 20} 轮`;
    document.getElementById("liveReload").textContent = `${t.reloadCount || 0} 次`;
    document.getElementById("livePreview").textContent =
      t.latestModelPreview || "暂无模型回复摘要...";
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", () => {
  loadForm();
  pollTelemetry();
  setInterval(pollTelemetry, 1500);

  document.getElementById("mode").addEventListener("change", syncModeVisibility);
  document.getElementById("enabled").addEventListener("change", saveForm);
  document.getElementById("saveBtn").addEventListener("click", saveForm);

  document.getElementById("resetQueueIdx").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.storage.local.set({ queueIndex: 0 }, () => {
      document.getElementById("queueIdxLabel").textContent = "0";
      showToast("队列游标已重置为第 1 步");
    });
  });

  document.getElementById("stepNowBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "STEP_NOW" }
    });
    if (res && res.ok) {
      showToast("已触发单步推进");
    } else {
      showToast((res && res.error) || "未找到活跃的 Gemini 页面", "#f87171");
    }
  });

  document.getElementById("openSidePanelBtn").addEventListener("click", async () => {
    await chrome.runtime.sendMessage({
      type: "OPEN_SIDEPANEL",
      windowId: activeWindowId
    });
  });

  document.getElementById("exportBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({
      type: "DISPATCH_TO_GEMINI_TAB",
      payload: { action: "EXPORT_LOGS" }
    });
    if (!res || !res.ok || !res.resp) {
      showToast("导出失败：未连接到 Gemini 标签页", "#f87171");
      return;
    }
    const blob = new Blob([JSON.stringify(res.resp, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gemini-watcher-log-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("日志已导出下载");
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.queueIndex) {
      document.getElementById("queueIdxLabel").textContent = String(
        changes.queueIndex.newValue || 0
      );
    }
    if (changes.enabled) {
      document.getElementById("enabled").checked = Boolean(changes.enabled.newValue);
    }
  });
});
