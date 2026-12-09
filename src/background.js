/**
 * GeminiWatcher Background Service Worker
 * 职责：
 * 1. 防丢弃保护：锁定所有 gemini.google.com 标签页 autoDiscardable = false
 * 2. 双向心跳枢纽：维持与 Content Script 的长连接，记录每个标签页实时状态
 * 3. 连通性探测：在执行自动刷新前先做真实网络探测，防止断网刷新坠入恐龙错误页
 * 4. 硬件级假死看门狗：chrome.alarms + 内存巡检，当主线程卡死/心跳丢失时安全自愈刷新
 * 5. 系统通知与 SidePanel 调度
 */

const NOTIFICATION_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAPUlEQVR4nO3BMQEAAADCoPVPbQwfoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA+BsYAAAF7hZJ0AAAAAElFTkSuQmCC";

const DEFAULT_CONFIG = {
  enabled: false,
  mode: "loop", // "loop" | "queue"
  loopPrompt: "请继续推进下一步，保持上下文连贯，直接给出完整具体的实现。",
  queueText: "第一步：梳理整体架构与关键边界条件\n---\n第二步：实现核心模块完整代码并自检潜在缺陷\n---\n第三步：补充极端场景容错与验证用例",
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

// tabId -> session telemetry
const tabSessions = new Map();
const pendingReloadWaiters = new Set();

function isGeminiUrl(url) {
  return typeof url === "string" && url.startsWith("https://gemini.google.com/");
}

// 锁定标签页不被 Chrome 内存回收器丢弃 (Tab Discarding Protection)
async function lockTabAntiDiscard(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && isGeminiUrl(tab.url) && tab.autoDiscardable !== false) {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
    }
  } catch (_) {
    // Tab might be closed
  }
}

async function scanAndLockAllGeminiTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    for (const tab of tabs) {
      if (tab.id) {
        await lockTabAntiDiscard(tab.id);
      }
    }
  } catch (_) {}
}

// 真实上游连通性探测（避免断网时触发 reload 导致页面变成 chrome-error://）
async function probeGeminiConnectivity(timeoutMs = 5000) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(
      `https://gemini.google.com/favicon.ico?_gw=${Date.now()}`,
      {
        method: "HEAD",
        cache: "no-store",
        signal: controller.signal
      }
    );
    clearTimeout(timer);
    return {
      online: res.status > 0 && res.status < 500,
      status: res.status,
      rttMs: Date.now() - start
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      online: false,
      status: 0,
      rttMs: Date.now() - start,
      error: String(err && err.message ? err.message : err)
    };
  }
}

async function getConfig() {
  return new Promise((resolve) => {
    chrome.storage.local.get(DEFAULT_CONFIG, (cfg) => resolve({ ...DEFAULT_CONFIG, ...cfg }));
  });
}

async function pushNotification(title, message) {
  const cfg = await getConfig();
  if (!cfg.notifyOnEvents) return;
  try {
    chrome.notifications.create({
      type: "basic",
      iconUrl: NOTIFICATION_ICON,
      title: `GeminiWatcher · ${title}`,
      message: String(message || ""),
      priority: 1
    });
  } catch (_) {}
}

// 安全自愈刷新：先写恢复快照 + 探测网络，网络就绪后再刷新
async function executeSafeReload(tabId, reason, snapshotPayload = {}) {
  if (pendingReloadWaiters.has(tabId)) return { queued: true };

  const cfg = await getConfig();
  if (!cfg.autoReloadOnStall) {
    return { ok: false, skipped: "autoReloadOnStall disabled" };
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    tabSessions.delete(tabId);
    return { ok: false, skipped: "tab closed" };
  }

  if (!tab || !isGeminiUrl(tab.url)) {
    return { ok: false, skipped: "not gemini url" };
  }

  const session = tabSessions.get(tabId) || {};
  const nextReloadCount = (Number(snapshotPayload.reloadCount ?? session.reloadCount) || 0) + 1;

  if (nextReloadCount > Number(cfg.maxReloads || 5)) {
    await chrome.storage.local.set({ enabled: false });
    await pushNotification(
      "达到最大自愈刷新上限",
      `已连续刷新 ${nextReloadCount - 1} 次仍未恢复，已自动暂停推进以保护会话。`
    );
    return { ok: false, skipped: "maxReloads exceeded" };
  }

  const convMatch = tab.url.match(/\/app\/([a-zA-Z0-9_-]+)/);
  const convId = convMatch ? convMatch[1] : "";

  const recoveryRecord = {
    tabId,
    convId,
    url: tab.url,
    reason,
    timestamp: Date.now(),
    reloadCount: nextReloadCount,
    replyCount: snapshotPayload.replyCount ?? session.replyCount ?? 0,
    lastSentPrompt: snapshotPayload.lastSentPrompt ?? session.lastSentPrompt ?? "",
    preReloadUserCount: snapshotPayload.userCount ?? session.userCount ?? 0,
    preReloadModelCount: snapshotPayload.modelCount ?? session.modelCount ?? 0
  };

  const storagePatch = {
    [`gw_recovery_tab_${tabId}`]: recoveryRecord
  };
  if (convId) {
    storagePatch[`gw_recovery_conv_${convId}`] = recoveryRecord;
  }
  await chrome.storage.local.set(storagePatch);

  // 检查网络：若断网则后台轮询等待网络恢复后再 reload
  const probe = await probeGeminiConnectivity();
  if (!probe.online) {
    pendingReloadWaiters.add(tabId);
    await pushNotification("检测到网络中断，等待恢复后刷新", `原因：${reason}`);

    const waitLoop = async () => {
      for (let attempt = 1; attempt <= 60; attempt++) {
        await new Promise((r) => setTimeout(r, 5000));
        try {
          const checkTab = await chrome.tabs.get(tabId);
          if (!checkTab || !isGeminiUrl(checkTab.url)) break;
        } catch (_) {
          break;
        }
        const retryProbe = await probeGeminiConnectivity();
        if (retryProbe.online) {
          pendingReloadWaiters.delete(tabId);
          await chrome.tabs.reload(tabId, { bypassCache: false });
          await lockTabAntiDiscard(tabId);
          await pushNotification("网络已恢复，已自动刷新会话", `第 ${nextReloadCount} 次自愈刷新`);
          return;
        }
      }
      pendingReloadWaiters.delete(tabId);
    };
    waitLoop();
    return { ok: true, deferredForNetwork: true };
  }

  await chrome.tabs.reload(tabId, { bypassCache: false });
  await lockTabAntiDiscard(tabId);
  await pushNotification("触发失活自愈刷新", `${reason}（第 ${nextReloadCount}/${cfg.maxReloads} 次）`);
  return { ok: true, reloadCount: nextReloadCount };
}

// 巡检完全无心跳响应的假死标签页
async function inspectFrozenTabs() {
  const cfg = await getConfig();
  if (!cfg.enabled || !cfg.autoReloadOnStall) return;

  const freezeLimitMs = Math.max(25, Number(cfg.hardFreezeSec) || 45) * 1000;
  const now = Date.now();

  for (const [tabId, session] of tabSessions.entries()) {
    if (!session.monitoringActive) continue;
    const silenceAge = now - (session.lastPingAt || now);
    if (silenceAge > freezeLimitMs && !pendingReloadWaiters.has(tabId)) {
      session.lastPingAt = now; // 避免重复重入
      await executeSafeReload(
        tabId,
        `标签页主线程心跳丢失 (${Math.round(silenceAge / 1000)}s)`,
        session
      );
    }
  }
}

// 建立与 Content Script 的双向保活通道
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "gemini-watcher-keepalive") return;
  const tabId = port.sender && port.sender.tab ? port.sender.tab.id : null;
  if (!tabId) return;

  lockTabAntiDiscard(tabId);

  const existing = tabSessions.get(tabId) || {};
  tabSessions.set(tabId, {
    ...existing,
    tabId,
    portConnected: true,
    lastPingAt: Date.now(),
    url: (port.sender.tab && port.sender.tab.url) || existing.url || ""
  });

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "HEARTBEAT") {
      const prev = tabSessions.get(tabId) || {};
      tabSessions.set(tabId, {
        ...prev,
        ...msg.telemetry,
        tabId,
        portConnected: true,
        lastPingAt: Date.now()
      });

      try {
        port.postMessage({
          type: "HEARTBEAT_ACK",
          tabId,
          serverTs: Date.now()
        });
      } catch (_) {}
    }
  });

  port.onDisconnect.addListener(() => {
    const prev = tabSessions.get(tabId);
    if (prev) {
      prev.portConnected = false;
    }
  });
});

// 消息总线（支持 Content Script 与 Popup/SidePanel 查询和操作）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (!msg || !msg.type) {
      sendResponse({ ok: false });
      return;
    }

    const senderTabId = sender && sender.tab ? sender.tab.id : msg.tabId;

    switch (msg.type) {
      case "GET_TAB_IDENTITY": {
        if (senderTabId) await lockTabAntiDiscard(senderTabId);
        const probe = await probeGeminiConnectivity(3500);
        sendResponse({
          ok: true,
          tabId: senderTabId || null,
          probe
        });
        break;
      }

      case "CHECK_CONNECTIVITY": {
        const probe = await probeGeminiConnectivity(4000);
        sendResponse({ ok: true, probe });
        break;
      }

      case "REQUEST_SAFE_RELOAD": {
        if (!senderTabId) {
          sendResponse({ ok: false, error: "missing tabId" });
          return;
        }
        const res = await executeSafeReload(
          senderTabId,
          msg.reason || "检测到会话失活",
          msg.snapshot || {}
        );
        sendResponse(res);
        break;
      }

      case "NOTIFY_EVENT": {
        await pushNotification(msg.title || "状态提醒", msg.message || "");
        sendResponse({ ok: true });
        break;
      }

      case "OPEN_SIDEPANEL": {
        try {
          const winId =
            (sender && sender.tab && sender.tab.windowId) || msg.windowId;
          if (chrome.sidePanel && chrome.sidePanel.open && winId) {
            await chrome.sidePanel.open({ windowId: winId });
            sendResponse({ ok: true });
          } else {
            sendResponse({ ok: false, error: "sidePanel API unavailable" });
          }
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
        break;
      }

      case "GET_ACTIVE_TELEMETRY": {
        // 供 Popup / SidePanel 获取当前或最近活跃的 Gemini 标签页遥测快照
        const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
        const activeTab = tabs.find((t) => t.active) || tabs[0] || null;
        const telemetry = activeTab && tabSessions.get(activeTab.id)
          ? tabSessions.get(activeTab.id)
          : null;
        sendResponse({
          ok: true,
          tabId: activeTab ? activeTab.id : null,
          windowId: activeTab ? activeTab.windowId : null,
          url: activeTab ? activeTab.url : "",
          telemetry
        });
        break;
      }

      case "DISPATCH_TO_GEMINI_TAB": {
        const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
        const target =
          (msg.tabId && tabs.find((t) => t.id === msg.tabId)) ||
          tabs.find((t) => t.active) ||
          tabs[0];
        if (!target || !target.id) {
          sendResponse({ ok: false, error: "未找到打开的 Gemini 标签页" });
          return;
        }
        try {
          const resp = await chrome.tabs.sendMessage(target.id, msg.payload);
          sendResponse({ ok: true, resp });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
        break;
      }

      default:
        sendResponse({ ok: false, error: "unknown message type" });
    }
  })();
  return true;
});

// 标签页生命周期监听
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab && isGeminiUrl(tab.url)) {
    lockTabAntiDiscard(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabSessions.delete(tabId);
  pendingReloadWaiters.delete(tabId);
  chrome.storage.local.remove(`gw_recovery_tab_${tabId}`);
});

// 定时看门狗唤醒
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(DEFAULT_CONFIG, (existing) => {
    chrome.storage.local.set({ ...DEFAULT_CONFIG, ...existing });
  });
  chrome.alarms.create("gw-watchdog", { periodInMinutes: 0.5 });
  scanAndLockAllGeminiTabs();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("gw-watchdog", { periodInMinutes: 0.5 });
  scanAndLockAllGeminiTabs();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "gw-watchdog") {
    scanAndLockAllGeminiTabs();
    inspectFrozenTabs();
  }
});

setInterval(inspectFrozenTabs, 8000);
