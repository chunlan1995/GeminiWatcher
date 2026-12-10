/**
 * GeminiWatcher v1.2.4 Background Service Worker
 * 职责：
 * 1. 防丢弃保护：锁定所有 gemini.google.com 标签页 autoDiscardable = false
 * 2. 单会话锁定路由：识别被绑定的主推进标签页 (boundTabId + boundConvId)，杜绝多开窗口串台误刷新
 * 3. 连通性探测：在执行自动刷新前先做真实网络探测，防止断网刷新坠入恐龙错误页
 * 4. 分级硬假死看门狗：保护人工核验检查点、上下文压缩与高危黑名单拦截挂起态，仅对真实假死会话做安全刷新
 */

importScripts("/src/presets.js");

const {
  DEFAULT_CONFIG,
  GENERAL_BRANCH_RULES,
  DEFAULT_APPROVAL_BLACKLIST_GENERAL,
  DEFAULT_APPROVAL_BLACKLIST_M0,
  DEFAULT_USER_VERIFICATION_KEYWORDS
} = globalThis.GW_SHARED;

const NOTIFICATION_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAPUlEQVR4nO3BMQEAAADCoPVPbQwfoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA+BsYAAAF7hZJ0AAAAAElFTkSuQmCC";

// tabId -> session telemetry
const tabSessions = new Map();
const pendingReloadWaiters = new Set();
const lastReloadAtByTab = new Map();

function isGeminiUrl(url) {
  return typeof url === "string" && url.startsWith("https://gemini.google.com/");
}

function extractConvIdFromUrl(url) {
  if (!url || typeof url !== "string") return "";
  const m = url.match(/\/app\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : "";
}

async function lockTabAntiDiscard(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && isGeminiUrl(tab.url) && tab.autoDiscardable !== false) {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
    }
  } catch (_) {}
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
    chrome.storage.local.get(DEFAULT_CONFIG, (cfg) =>
      resolve({ ...DEFAULT_CONFIG, ...cfg })
    );
  });
}

async function pushNotification(title, message, priority = 1, forceNotify = false) {
  const cfg = await getConfig();
  if (!forceNotify && !cfg.notifyOnEvents) return;
  try {
    chrome.notifications.create({
      type: "basic",
      iconUrl: NOTIFICATION_ICON,
      title: `GeminiWatcher · ${title}`,
      message: String(message || ""),
      priority: Math.min(2, Math.max(0, Number(priority) || 1))
    });
  } catch (_) {}
}

function isTabAuthorizedForWatchdog(tabId, session, cfg) {
  if (!cfg.enabled) return false;
  if (!cfg.lockToSession) return Boolean(session && session.monitoringActive);
  if (cfg.boundTabId && tabId !== cfg.boundTabId) return false;
  if (cfg.boundConvId && session.convId && session.convId !== cfg.boundConvId) {
    return false;
  }
  return Boolean(session && session.monitoringActive);
}

async function executeSafeReload(tabId, reason, snapshotPayload = {}) {
  if (pendingReloadWaiters.has(tabId)) return { queued: true };

  const cfg = await getConfig();
  if (!cfg.autoReloadOnStall && !(snapshotPayload && snapshotPayload.manualForce)) {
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

  if (cfg.lockToSession && cfg.boundTabId && tabId !== cfg.boundTabId && !(snapshotPayload && snapshotPayload.manualForce)) {
    return { ok: false, skipped: "not bound target tab" };
  }

  const session = tabSessions.get(tabId) || {};
  const manualForce = Boolean(snapshotPayload && snapshotPayload.manualForce);
  const compactionTimedOut = Boolean(
    snapshotPayload && snapshotPayload.compactionTimedOut
  );
  if (!manualForce) {
    if (
      session.phase === "WAIT_REVIEW" ||
      session.phase === "WAIT_APPROVAL" ||
      session.phase === "DEADLOCKED" ||
      session.execSubstate === "APPROVAL_BLOCKED"
    ) {
      return { ok: false, skipped: `protected phase ${session.phase}` };
    }
    if (
      !compactionTimedOut &&
      (session.phase === "COMPACTING" || session.execSubstate === "COMPACTING")
    ) {
      return { ok: false, skipped: "protected phase COMPACTING" };
    }
    const cooldownMs = Math.max(10, Number(cfg.reloadCooldownSec) || 25) * 1000;
    const lastReloadAt = lastReloadAtByTab.get(tabId) || 0;
    if (lastReloadAt && Date.now() - lastReloadAt < cooldownMs) {
      return {
        ok: false,
        skipped: `reload cooldown (${Math.ceil(
          (cooldownMs - (Date.now() - lastReloadAt)) / 1000
        )}s remaining)`
      };
    }
  }

  const nextReloadCount =
    (Number(snapshotPayload.reloadCount ?? session.reloadCount) || 0) + 1;

  if (!manualForce && nextReloadCount > Number(cfg.maxReloads || 5)) {
    await chrome.storage.local.set({ enabled: false });
    await pushNotification(
      "达到最大自愈刷新上限",
      `已连续刷新 ${nextReloadCount - 1} 次仍未恢复，已自动暂停推进以保护会话。`,
      2
    );
    return { ok: false, skipped: "maxReloads exceeded" };
  }

  const convId = extractConvIdFromUrl(tab.url);

  const recoveryRecord = {
    tabId,
    convId,
    url: tab.url,
    reason,
    timestamp: Date.now(),
    reloadCount: nextReloadCount,
    replyCount: snapshotPayload.replyCount ?? session.replyCount ?? 0,
    approvalCount: snapshotPayload.approvalCount ?? session.approvalCount ?? 0,
    blockedApprovalCount:
      snapshotPayload.blockedApprovalCount ?? session.blockedApprovalCount ?? 0,
    mainStepSentCount:
      snapshotPayload.mainStepSentCount ?? session.mainStepSentCount ?? 0,
    branchHitCount: snapshotPayload.branchHitCount ?? session.branchHitCount ?? 0,
    consecutiveBranchHits:
      snapshotPayload.consecutiveBranchHits ?? session.consecutiveBranchHits ?? 0,
    handoffSentWaitingFinal: Boolean(
      snapshotPayload.handoffSentWaitingFinal ?? session.handoffSentWaitingFinal
    ),
    lastSentPrompt: snapshotPayload.lastSentPrompt ?? session.lastSentPrompt ?? "",
    preReloadUserCount: snapshotPayload.userCount ?? session.userCount ?? 0,
    preReloadModelCount: snapshotPayload.modelCount ?? session.modelCount ?? 0,
    deadlockStrikes:
      snapshotPayload.deadlockStrikes ?? session.deadlockStrikes ?? 0,
    preReloadProgressFp:
      snapshotPayload.progressFp ?? session.progressFp ?? ""
  };

  const storagePatch = {
    [`gw_recovery_tab_${tabId}`]: recoveryRecord
  };
  if (convId) {
    storagePatch[`gw_recovery_conv_${convId}`] = recoveryRecord;
  }
  await chrome.storage.local.set(storagePatch);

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
          lastReloadAtByTab.set(tabId, Date.now());
          await chrome.tabs.reload(tabId, { bypassCache: false });
          await lockTabAntiDiscard(tabId);
          await pushNotification(
            "网络已恢复，已自动刷新会话",
            `第 ${nextReloadCount} 次自愈刷新`
          );
          return;
        }
      }
      pendingReloadWaiters.delete(tabId);
    };
    waitLoop();
    return { ok: true, deferredForNetwork: true };
  }

  lastReloadAtByTab.set(tabId, Date.now());
  await chrome.tabs.reload(tabId, { bypassCache: false });
  await lockTabAntiDiscard(tabId);
  await pushNotification(
    "触发失活自愈刷新",
    `${reason}（第 ${nextReloadCount}/${cfg.maxReloads} 次）`
  );
  return { ok: true, reloadCount: nextReloadCount };
}

async function inspectFrozenTabs() {
  const cfg = await getConfig();
  if (!cfg.enabled || !cfg.autoReloadOnStall) return;

  const baseFreezeMs = Math.max(25, Number(cfg.hardFreezeSec) || 45) * 1000;
  const now = Date.now();

  for (const [tabId, session] of tabSessions.entries()) {
    if (!isTabAuthorizedForWatchdog(tabId, session, cfg)) continue;
    if (
      session.phase === "WAIT_REVIEW" ||
      session.phase === "WAIT_APPROVAL" ||
      session.phase === "DEADLOCKED" ||
      session.execSubstate === "APPROVAL_BLOCKED"
    ) {
      continue;
    }

    const compactingLimitMs =
      Math.max(90, Number(cfg.compactingStalledSec) || 240) * 1000;
    const effectiveLimitMs =
      session.phase === "COMPACTING" || session.execSubstate === "COMPACTING"
        ? Math.max(baseFreezeMs, compactingLimitMs)
        : session.execSubstate === "TOOL_OR_THINKING"
        ? Math.max(baseFreezeMs, 120 * 1000)
        : baseFreezeMs;

    const silenceAge = now - (session.lastPingAt || now);
    if (silenceAge > effectiveLimitMs && !pendingReloadWaiters.has(tabId)) {
      session.lastPingAt = now;
      await executeSafeReload(
        tabId,
        `主推进标签页心跳丢失 (${Math.round(silenceAge / 1000)}s)`,
        session
      );
    }
  }
}

async function resolveTargetGeminiTab(preferredTabId = null) {
  const cfg = await getConfig();
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  if (!tabs.length) return { tab: null, cfg, allTabsCount: 0 };

  let target = null;
  if (preferredTabId) {
    target = tabs.find((t) => t.id === preferredTabId) || null;
  }
  if (!target && cfg.lockToSession && cfg.boundTabId) {
    target = tabs.find((t) => t.id === cfg.boundTabId) || null;
  }
  if (!target && cfg.lockToSession && cfg.boundConvId) {
    target =
      tabs.find((t) => extractConvIdFromUrl(t.url) === cfg.boundConvId) || null;
  }
  if (!target) {
    target = tabs.find((t) => t.active) || tabs[0];
  }
  return { tab: target, cfg, allTabsCount: tabs.length };
}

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

      case "BIND_SESSION_TO_ACTIVE_TAB": {
        const tabs = await chrome.tabs.query({
          url: "https://gemini.google.com/*"
        });
        const target =
          (msg.tabId && tabs.find((t) => t.id === msg.tabId)) ||
          tabs.find((t) => t.active) ||
          tabs[0];
        if (!target || !target.id) {
          sendResponse({ ok: false, error: "未找到打开的 Gemini 标签页" });
          return;
        }
        const convId = extractConvIdFromUrl(target.url);
        const patch = {
          boundTabId: target.id,
          boundConvId: convId
        };
        if (typeof msg.enable === "boolean") {
          patch.enabled = msg.enable;
        }
        await chrome.storage.local.set(patch);
        sendResponse({
          ok: true,
          boundTabId: target.id,
          boundConvId: convId
        });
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
        await pushNotification(
          msg.title || "状态提醒",
          msg.message || "",
          msg.priority ?? 1,
          Boolean(msg.forceNotify)
        );
        sendResponse({ ok: true });
        break;
      }

      case "OPEN_NEW_GEMINI_SESSION": {
        try {
          const created = await chrome.tabs.create({
            url: "https://gemini.google.com/app",
            active: true
          });
          sendResponse({ ok: true, tabId: created && created.id });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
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
        const tabs = await chrome.tabs.query({
          url: "https://gemini.google.com/*"
        });
        const activeTab = tabs.find((t) => t.active) || null;
        const { tab: boundOrActive, cfg } = await resolveTargetGeminiTab();
        const displayTab = activeTab || boundOrActive;
        const telemetry =
          displayTab && tabSessions.get(displayTab.id)
            ? tabSessions.get(displayTab.id)
            : null;
        sendResponse({
          ok: true,
          tabId: displayTab ? displayTab.id : null,
          windowId: displayTab ? displayTab.windowId : null,
          url: displayTab ? displayTab.url : "",
          convId: displayTab ? extractConvIdFromUrl(displayTab.url) : "",
          boundTabId: cfg.boundTabId,
          boundConvId: cfg.boundConvId,
          lockToSession: cfg.lockToSession,
          totalGeminiTabs: tabs.length,
          telemetry
        });
        break;
      }

      case "DISPATCH_TO_GEMINI_TAB": {
        const { tab: target } = await resolveTargetGeminiTab(msg.tabId || null);
        if (!target || !target.id) {
          sendResponse({ ok: false, error: "未找到目标 Gemini 标签页" });
          return;
        }
        try {
          const resp = await chrome.tabs.sendMessage(target.id, msg.payload);
          sendResponse({ ok: true, tabId: target.id, resp });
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

chrome.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
  if (tab && isGeminiUrl(tab.url)) {
    lockTabAntiDiscard(tabId);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabSessions.delete(tabId);
  pendingReloadWaiters.delete(tabId);
  lastReloadAtByTab.delete(tabId);
  chrome.storage.local.remove(`gw_recovery_tab_${tabId}`);

  const cfg = await getConfig();
  if (cfg.boundTabId === tabId) {
    if (cfg.boundConvId) {
      await chrome.storage.local.set({ boundTabId: null });
    } else {
      await chrome.storage.local.set({ boundTabId: null, enabled: false });
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(null, (existing) => {
    const merged = { ...DEFAULT_CONFIG, ...existing };
    if (!Array.isArray(merged.branchRules)) {
      merged.branchRules = GENERAL_BRANCH_RULES;
    }
    if (!existing || !existing.migratedV121AutoApprove) {
      merged.autoApproveTools = true;
      merged.autoApprovePriority = "always_first";
      merged.autoApproveWhenPaused = true;
      merged.migratedV121AutoApprove = true;
    }
    if (!existing || !existing.migratedV122Blacklist) {
      merged.autoApproveBlacklistEnabled = true;
      if (!merged.autoApproveBlacklist || !String(merged.autoApproveBlacklist).trim()) {
        merged.autoApproveBlacklist =
          merged.activePresetId === "gms_v95_m0"
            ? DEFAULT_APPROVAL_BLACKLIST_M0
            : DEFAULT_APPROVAL_BLACKLIST_GENERAL;
      }
      merged.migratedV122Blacklist = true;
    }
    if (!existing || !existing.migratedV123DeadlockCompaction) {
      if (!merged.compactingStalledSec) merged.compactingStalledSec = 240;
      if (!merged.maxDeadlockStrikes) merged.maxDeadlockStrikes = 2;
      if (!merged.reloadCooldownSec) merged.reloadCooldownSec = 25;
      merged.migratedV123DeadlockCompaction = true;
    }
    if (!existing || !existing.migratedV124UserReviewModal) {
      if (typeof merged.pauseOnUserVerification !== "boolean") {
        merged.pauseOnUserVerification = true;
      }
      if (typeof merged.reviewModalPopupEnabled !== "boolean") {
        merged.reviewModalPopupEnabled = true;
      }
      if (
        !merged.userVerificationKeywords ||
        !String(merged.userVerificationKeywords).trim()
      ) {
        merged.userVerificationKeywords = DEFAULT_USER_VERIFICATION_KEYWORDS;
      }
      if (typeof merged.autoMountToolsEnabled !== "boolean") {
        merged.autoMountToolsEnabled = false;
      }
      if (typeof merged.autoMountToolsList !== "string") {
        merged.autoMountToolsList = "";
      }
      if (!merged.autoMountToolsScope) {
        merged.autoMountToolsScope = "every_turn";
      }
      if (typeof merged.autoMountPrefillManual !== "boolean") {
        merged.autoMountPrefillManual = true;
      }
      merged.migratedV124UserReviewModal = true;
    }
    chrome.storage.local.set(merged);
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
