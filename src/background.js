/**
 * GeminiWatcher v3.0.0 Event-Driven Background Service Worker
 * - 移除 30s gw-watchdog 空转闹钟（改为 tabs.onUpdated + onInstalled/onStartup 单次锁定）
 * - 脏检查 persistSessionCache / updateActionBadge（无状态变化 = 0 存储写、0 tabs.query）
 * - 独立 Hydrogen 分析器按需启动 + 5 分钟闲置自动关闭释放渲染进程内存
 * - 完整清理已关闭标签页的草稿键 (d:<tabId>) 与孤儿恢复快照 (gw_recovery_tab_<tabId>)
 * - 惰性网络探测（仅安全刷新或用户手动触发时探测，不在每个页面加载时发 HEAD 请求）
 */

importScripts("/src/presets.js");

const {
  EXTENSION_VERSION,
  DEFAULT_CONFIG,
  GITHUB_DEFAULTS,
  parseGeminiRoute,
  sanitizeGitHubRepo,
  sanitizeGitHubBranch,
  makeSessionKey,
  sessionKeyToStorageKey,
  pickSessionFields,
  serializeSparseSession,
  migrateToV3Storage,
  compareVersions,
  mergeRemoteRules
} = globalThis.GW_SHARED;

const NOTIFICATION_ICON = chrome.runtime.getURL("icons/icon128.png");
const ANALYZER_IDLE_ALARM = "gw-analyzer-idle";
const ANALYZER_IDLE_MIN = 5;

const tabSessions = new Map();
const pendingReloadWaiters = new Set();
const lastReloadAtByTab = new Map();

let analyzerTabId = null;
let analyzerUsageCount = 0;
let analyzerLockPromise = Promise.resolve();
let lastBadgeSig = "";
let lastPersistedCacheSig = "";
let cachedHasUpdate = null;

function isGeminiUrl(url) {
  return typeof url === "string" && url.startsWith("https://gemini.google.com/");
}

function getRouteFromUrl(url) {
  try {
    return parseGeminiRoute(new URL(url).pathname);
  } catch (_) {
    return { kind: "other", convId: "", isChat: false };
  }
}

async function persistSessionCache(force = false) {
  if (!chrome.storage || !chrome.storage.session) return;
  const sessionsObj = {};
  for (const [k, v] of tabSessions.entries()) sessionsObj[String(k)] = v;
  const reloadObj = {};
  for (const [k, v] of lastReloadAtByTab.entries()) reloadObj[String(k)] = v;
  const payload = {
    gw_sw_sessions: sessionsObj,
    gw_sw_reloads: reloadObj,
    gw_analyzer_tab_id: analyzerTabId,
    gw_analyzer_usage: analyzerUsageCount
  };
  const sig = JSON.stringify(payload);
  if (!force && sig === lastPersistedCacheSig) return;
  lastPersistedCacheSig = sig;
  try {
    await chrome.storage.session.set(payload);
  } catch (_) {}
}

let hydratedOnce = false;
async function hydrateSessionCache() {
  if (hydratedOnce || !chrome.storage || !chrome.storage.session) return;
  hydratedOnce = true;
  try {
    const data = await chrome.storage.session.get([
      "gw_sw_sessions",
      "gw_sw_reloads",
      "gw_analyzer_tab_id",
      "gw_analyzer_usage"
    ]);
    if (data && data.gw_sw_sessions) {
      for (const [k, v] of Object.entries(data.gw_sw_sessions)) {
        const id = Number(k);
        if (id && !tabSessions.has(id)) tabSessions.set(id, v);
      }
    }
    if (data && data.gw_sw_reloads) {
      for (const [k, v] of Object.entries(data.gw_sw_reloads)) {
        const id = Number(k);
        if (id && !lastReloadAtByTab.has(id)) lastReloadAtByTab.set(id, v);
      }
    }
    if (data && typeof data.gw_analyzer_tab_id === "number") analyzerTabId = data.gw_analyzer_tab_id;
    if (data && typeof data.gw_analyzer_usage === "number") analyzerUsageCount = data.gw_analyzer_usage;
  } catch (_) {}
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
      if (tab.id && tab.autoDiscardable !== false) {
        await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
      }
    }
  } catch (_) {}
}

async function probeGeminiConnectivity(timeoutMs = 5000) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://gemini.google.com/favicon.ico?_gw=${Date.now()}`, {
      method: "HEAD",
      cache: "no-store",
      signal: controller.signal
    });
    clearTimeout(timer);
    return { online: res.status > 0 && res.status < 500, status: res.status, rttMs: Date.now() - start };
  } catch (err) {
    clearTimeout(timer);
    return { online: false, status: 0, rttMs: Date.now() - start, error: String(err.message || err) };
  }
}

async function getConfig() {
  return new Promise((resolve) => {
    chrome.storage.local.get(Object.keys(DEFAULT_CONFIG), (cfg) =>
      resolve({ ...DEFAULT_CONFIG, ...(cfg || {}) })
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

// ==================== 按需独立分析标签页（5 分钟闲置自动关闭） ====================
function scheduleAnalyzerIdleClose() {
  chrome.alarms.create(ANALYZER_IDLE_ALARM, { delayInMinutes: ANALYZER_IDLE_MIN });
}

async function closeAnalyzerTabIfIdle() {
  await hydrateSessionCache();
  if (!analyzerTabId) return;
  const id = analyzerTabId;
  analyzerTabId = null;
  analyzerUsageCount = 0;
  tabSessions.delete(id);
  await persistSessionCache();
  try {
    await chrome.tabs.remove(id);
  } catch (_) {}
}

async function waitForAnalyzerReady(tabId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, {
        action: "PING_ANALYZER",
        isAnalyzerTab: true
      });
      if (resp && resp.ok && resp.ready) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 600));
  }
  return false;
}

async function ensureAnalyzerTab(excludeTabId = null, forceReset = false) {
  await hydrateSessionCache();
  let tab = null;
  if (analyzerTabId && analyzerTabId !== excludeTabId) {
    try {
      const existing = await chrome.tabs.get(analyzerTabId);
      if (existing && isGeminiUrl(existing.url)) tab = existing;
    } catch (_) {
      analyzerTabId = null;
    }
  }

  if (tab && (forceReset || analyzerUsageCount >= 12)) {
    analyzerUsageCount = 0;
    await chrome.tabs.update(tab.id, { url: "https://gemini.google.com/app" });
    await persistSessionCache();
    await new Promise((r) => setTimeout(r, 1200));
  }

  if (!tab) {
    analyzerUsageCount = 0;
    const created = await chrome.tabs.create({ url: "https://gemini.google.com/app", active: false });
    if (!created || !created.id) throw new Error("无法创建按需分析标签页");
    analyzerTabId = created.id;
    tab = created;
    await lockTabAntiDiscard(analyzerTabId);
    await persistSessionCache();
  }

  scheduleAnalyzerIdleClose();
  const ready = await waitForAnalyzerReady(tab.id, 25000);
  if (!ready) throw new Error("独立分析会话未就绪（请确认已登录 gemini.google.com）");
  return tab.id;
}

function runSeparateSessionAnalysis(replyText, callerTabId, preferredModel = "") {
  const job = analyzerLockPromise.then(async () => {
    try {
      const modelName = String(preferredModel || "Hydrogen").trim() || "Hydrogen";
      const targetId = await ensureAnalyzerTab(callerTabId, false);
      const resp = await chrome.tabs.sendMessage(targetId, {
        action: "RUN_OPTION_ANALYSIS",
        replyText,
        modelName
      });
      scheduleAnalyzerIdleClose();
      if (resp && resp.ok && resp.result) {
        analyzerUsageCount += 1;
        await persistSessionCache();
        return { ok: true, result: resp.result, modelUsed: resp.modelUsed || modelName, analyzerTabId: targetId };
      }
      return {
        ok: false,
        error: (resp && resp.error) || "独立分析会话未返回有效 JSON",
        raw: (resp && resp.raw) || "",
        analyzerTabId: targetId
      };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });
  analyzerLockPromise = job.catch(() => {});
  return job;
}

// ==================== 脏检查徽章更新 ====================
async function updateActionBadge(hintSession = null) {
  try {
    let session = hintSession;
    if (!session) {
      const { tab } = await resolveTargetGeminiTab();
      session = tab ? tabSessions.get(tab.id) : null;
    }

    let text = "";
    let color = "#334155";
    if (session && (session.blockedApprovalKeyword || session.execSubstate === "APPROVAL_BLOCKED")) {
      text = "BLK"; color = "#dc2626";
    } else if (session && session.phase === "DEADLOCKED") {
      text = "ERR"; color = "#dc2626";
    } else if (session && (session.phase === "STUCK_DOTS" || session.phase === "RECOVERING")) {
      text = "STK"; color = "#ea580c";
    } else if (session && session.phase === "OPT_PICK") {
      text = "OPT"; color = "#2563eb";
    } else if (session && session.phase === "ANALYZING") {
      text = "..."; color = "#0ea5e9";
    } else if (session && session.phase === "COMPACTING") {
      text = "CMP"; color = "#7c3aed";
    } else if (session && session.phase === "STREAMING") {
      text = "GEN"; color = "#d97706";
    } else if (
      session &&
      (session.autoContinueEnabled ||
        session.optionMode !== "off" ||
        session.autoApproveTools ||
        (session.activeMountToolsCount || 0) > 0)
    ) {
      text = "ON"; color = "#16a34a";
    } else {
      if (cachedHasUpdate === null) {
        const upd = await chrome.storage.local.get("githubUpdateState");
        cachedHasUpdate = Boolean(upd && upd.githubUpdateState && upd.githubUpdateState.hasUpdate);
      }
      if (cachedHasUpdate) { text = "NEW"; color = "#2563eb"; }
    }

    const sig = `${text}|${color}`;
    if (sig === lastBadgeSig) return;
    lastBadgeSig = sig;
    await chrome.action.setBadgeText({ text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ color });
      if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: "#ffffff" });
    }
  } catch (_) {}
}

// ==================== GitHub 自更新检测 & 云端规则同步 ====================
async function fetchJsonWithTimeout(url, timeoutMs = 8000, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: "no-store", headers, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function checkGitHubUpdate(force = false) {
  const cfg = await getConfig();
  const repo = sanitizeGitHubRepo(cfg.githubRepo);
  const branch = sanitizeGitHubBranch(cfg.githubBranch);
  const currentVersion = chrome.runtime.getManifest().version || EXTENSION_VERSION;

  const stored = await chrome.storage.local.get(["githubUpdateState", "githubToken"]);
  const prevState = (stored && stored.githubUpdateState) || {};
  const token = String((stored && stored.githubToken) || "").trim();

  if (
    !force &&
    prevState.checkedAt &&
    Date.now() - prevState.checkedAt < 30 * 60 * 1000 &&
    prevState.repo === repo &&
    prevState.branch === branch
  ) {
    return { ok: true, cached: true, state: prevState };
  }

  let remoteVersion = "";
  let releaseTag = "";
  let releaseName = "";
  let releaseNotes = "";
  let releaseUrl = `https://github.com/${repo}`;
  let zipDownloadUrl = `https://github.com/${repo}/archive/refs/heads/${branch}.zip`;
  let crxDownloadUrl = "";
  let publishedAt = "";
  let source = "raw_manifest";

  try {
    const rawHeaders = token ? { Authorization: `Bearer ${token}` } : {};
    const manifestJson = await fetchJsonWithTimeout(
      `https://raw.githubusercontent.com/${repo}/${branch}/manifest.json?_gw=${Date.now()}`,
      8000,
      rawHeaders
    );
    if (manifestJson && manifestJson.version) remoteVersion = String(manifestJson.version).trim();

    try {
      const apiHeaders = { Accept: "application/vnd.github+json" };
      if (token) apiHeaders.Authorization = `Bearer ${token}`;
      const rel = await fetchJsonWithTimeout(
        `https://api.github.com/repos/${repo}/releases/latest`,
        6000,
        apiHeaders
      );
      if (rel && rel.tag_name) {
        const tagVer = String(rel.tag_name).replace(/^v/i, "").trim();
        releaseTag = rel.tag_name;
        releaseName = rel.name || rel.tag_name;
        releaseNotes = String(rel.body || "").slice(0, 1800);
        releaseUrl = rel.html_url || releaseUrl;
        publishedAt = rel.published_at || "";
        if (!remoteVersion || compareVersions(tagVer, remoteVersion) >= 0) {
          remoteVersion = tagVer;
          source = "github_release";
        }
        if (Array.isArray(rel.assets)) {
          const zipAsset = rel.assets.find((a) => a && /\.zip$/i.test(a.name || "") && a.browser_download_url);
          const crxAsset = rel.assets.find((a) => a && /\.crx$/i.test(a.name || "") && a.browser_download_url);
          if (zipAsset) zipDownloadUrl = zipAsset.browser_download_url;
          if (crxAsset) crxDownloadUrl = crxAsset.browser_download_url;
        }
      }
    } catch (_) {}

    const hasUpdate = Boolean(remoteVersion && compareVersions(remoteVersion, currentVersion) > 0);
    cachedHasUpdate = hasUpdate;

    const nextState = {
      repo,
      branch,
      currentVersion,
      remoteVersion: remoteVersion || currentVersion,
      hasUpdate,
      source,
      releaseTag,
      releaseName,
      releaseNotes,
      releaseUrl,
      zipDownloadUrl,
      crxDownloadUrl,
      publishedAt,
      checkedAt: Date.now(),
      lastError: "",
      notifiedVersion: prevState.notifiedVersion || ""
    };

    if (hasUpdate && nextState.notifiedVersion !== nextState.remoteVersion) {
      nextState.notifiedVersion = nextState.remoteVersion;
      await pushNotification(
        `发现 GitHub 新版本 v${nextState.remoteVersion}`,
        "打开「GitHub 自更新中心」即可一键并发原地更新（免 git pull）。",
        1
      );
    }

    await chrome.storage.local.set({ githubUpdateState: nextState });
    await updateActionBadge();
    return { ok: true, state: nextState };
  } catch (err) {
    const errMsg = String(err.message || err);
    const failedState = { ...prevState, repo, branch, currentVersion, checkedAt: Date.now(), lastError: errMsg };
    await chrome.storage.local.set({ githubUpdateState: failedState });
    return { ok: false, error: errMsg, state: failedState };
  }
}

async function syncRemoteRulesFromGitHub() {
  const cfg = await getConfig();
  const repo = sanitizeGitHubRepo(cfg.githubRepo);
  const branch = sanitizeGitHubBranch(cfg.githubBranch);
  const stored = await chrome.storage.local.get("githubToken");
  const token = String((stored && stored.githubToken) || "").trim();
  try {
    const raw = await fetchJsonWithTimeout(
      `https://raw.githubusercontent.com/${repo}/${branch}/config/remote-rules.json?_gw=${Date.now()}`,
      8000,
      token ? { Authorization: `Bearer ${token}` } : {}
    );
    const merged = mergeRemoteRules(raw);
    const cache = {
      repo,
      branch,
      syncedAt: Date.now(),
      updatedAt: merged.updatedAt,
      notes: typeof raw.notes === "string" ? raw.notes : "",
      rules: merged,
      lastError: ""
    };
    await chrome.storage.local.set({ remoteRulesCache: cache });
    return { ok: true, cache };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

async function openUpdaterPage() {
  const updaterUrl = chrome.runtime.getURL("src/updater.html");
  const tabs = await chrome.tabs.query({ url: updaterUrl });
  if (tabs && tabs.length && tabs[0].id) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    if (tabs[0].windowId) await chrome.windows.update(tabs[0].windowId, { focused: true });
    return { ok: true, tabId: tabs[0].id };
  }
  const created = await chrome.tabs.create({ url: updaterUrl, active: true });
  return { ok: true, tabId: created && created.id };
}

// ==================== 安全刷新与目标标签页解析 ====================
async function executeSafeReload(tabId, reason, snapshotPayload = {}) {
  if (pendingReloadWaiters.has(tabId) || tabId === analyzerTabId) {
    return { skipped: "busy or analyzer tab" };
  }

  const cfg = await getConfig();
  const manualForce = Boolean(snapshotPayload && snapshotPayload.manualForce);
  if (!cfg.autoReloadOnStall && !manualForce) return { ok: false, skipped: "disabled" };

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    tabSessions.delete(tabId);
    persistSessionCache();
    return { ok: false, skipped: "tab closed" };
  }
  if (!tab || !isGeminiUrl(tab.url)) return { ok: false, skipped: "not gemini url" };

  const session = tabSessions.get(tabId) || {};
  if (!manualForce) {
    if (["DEADLOCKED", "OPT_PICK", "WAIT_APPROVAL", "USER_TYPING", "COMPACTING"].includes(session.phase)) {
      return { ok: false, skipped: `protected phase ${session.phase}` };
    }
    const cooldownMs = Math.max(10, Number(cfg.reloadCooldownSec) || 30) * 1000;
    const lastReloadAt = lastReloadAtByTab.get(tabId) || 0;
    if (lastReloadAt && Date.now() - lastReloadAt < cooldownMs) return { ok: false, skipped: "cooldown" };
  }

  const nextReloadCount = (Number(snapshotPayload.reloadCount ?? session.reloadCount) || 0) + 1;
  if (!manualForce && nextReloadCount > Number(cfg.maxReloads || 3)) {
    return { ok: false, skipped: "maxReloads exceeded" };
  }

  const convId = String(snapshotPayload.convId || getRouteFromUrl(tab.url).convId || "").trim();
  const persistRecovery = async () => {
    const record = {
      tabId,
      convId,
      url: tab.url || "",
      reason: String(reason || "检测到会话卡顿"),
      timestamp: Date.now(),
      reloadCount: nextReloadCount,
      preReloadProgressFp: String(snapshotPayload.preReloadProgressFp || ""),
      lastUserPrompt: String(snapshotPayload.lastUserPrompt || "").slice(0, 2000),
      preReloadUserCount: Number(snapshotPayload.preReloadUserCount) || 0
    };
    const payload = { [`gw_recovery_tab_${tabId}`]: record };
    if (convId) payload[`gw_recovery_conv_${convId}`] = record;
    try { await chrome.storage.local.set(payload); } catch (_) {}
  };

  const probe = await probeGeminiConnectivity();
  if (!probe.online) {
    pendingReloadWaiters.add(tabId);
    (async () => {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        if ((await probeGeminiConnectivity()).online) {
          pendingReloadWaiters.delete(tabId);
          lastReloadAtByTab.set(tabId, Date.now());
          await persistSessionCache();
          await persistRecovery();
          await chrome.tabs.reload(tabId, { bypassCache: false });
          return;
        }
      }
      pendingReloadWaiters.delete(tabId);
    })();
    return { ok: true, deferredForNetwork: true };
  }

  lastReloadAtByTab.set(tabId, Date.now());
  await persistSessionCache();
  await persistRecovery();
  await chrome.tabs.reload(tabId, { bypassCache: false });
  await pushNotification("已执行防卡死安全刷新", `${reason}（第 ${nextReloadCount} 次）`);
  return { ok: true, reloadCount: nextReloadCount };
}

async function resolveTargetGeminiTab(preferredTabId = null) {
  await hydrateSessionCache();
  const allTabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  const chatTabs = allTabs.filter((t) => t.id !== analyzerTabId && getRouteFromUrl(t.url).isChat);
  if (!chatTabs.length) return { tab: null, allTabsCount: allTabs.length, tabs: allTabs };
  let target = preferredTabId ? chatTabs.find((t) => t.id === preferredTabId) : null;
  if (!target) target = chatTabs.find((t) => t.active) || chatTabs[0];
  return { tab: target, allTabsCount: allTabs.length, tabs: allTabs };
}

// ==================== 长连接 & 消息路由 ====================
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "gemini-watcher-keepalive") return;
  const tabId = port.sender && port.sender.tab ? port.sender.tab.id : null;
  if (!tabId) return;

  lockTabAntiDiscard(tabId);
  port.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "HEARTBEAT") return;
    const prev = tabSessions.get(tabId) || {};
    const next = { ...prev, ...msg.telemetry, tabId, portConnected: true, lastPingAt: Date.now() };
    tabSessions.set(tabId, next);
    persistSessionCache();
    updateActionBadge(next.active ? next : null);
  });

  port.onDisconnect.addListener(() => {
    const prev = tabSessions.get(tabId);
    if (prev) {
      prev.portConnected = false;
      persistSessionCache();
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (!msg || !msg.type) {
      sendResponse({ ok: false });
      return;
    }
    await hydrateSessionCache();
    const senderTabId = sender && sender.tab ? sender.tab.id : msg.tabId;

    switch (msg.type) {
      case "GET_TAB_IDENTITY": {
        if (senderTabId) await lockTabAntiDiscard(senderTabId);
        sendResponse({
          ok: true,
          tabId: senderTabId || null,
          isAnalyzerTab: Boolean(senderTabId && senderTabId === analyzerTabId)
        });
        break;
      }

      case "CHECK_CONNECTIVITY": {
        sendResponse({ ok: true, probe: await probeGeminiConnectivity(4000) });
        break;
      }

      case "ANALYZE_REPLY_OPTIONS": {
        const replyText = String(msg.replyText || "").trim();
        if (!replyText) {
          sendResponse({ ok: false, error: "empty replyText" });
          return;
        }
        sendResponse(await runSeparateSessionAnalysis(replyText, senderTabId || null, msg.modelName));
        break;
      }

      case "GET_ANALYZER_STATUS": {
        let alive = false;
        if (analyzerTabId) {
          try {
            const t = await chrome.tabs.get(analyzerTabId);
            alive = Boolean(t && isGeminiUrl(t.url));
          } catch (_) {
            analyzerTabId = null;
          }
        }
        sendResponse({ ok: true, analyzerTabId: alive ? analyzerTabId : null, alive, usageCount: analyzerUsageCount });
        break;
      }

      case "RESET_ANALYZER_TAB": {
        try {
          sendResponse({ ok: true, analyzerTabId: await ensureAnalyzerTab(null, true) });
        } catch (err) {
          sendResponse({ ok: false, error: String(err.message || err) });
        }
        break;
      }

      case "CLOSE_ANALYZER_TAB": {
        await closeAnalyzerTabIfIdle();
        sendResponse({ ok: true });
        break;
      }

      case "FOCUS_GEMINI_TAB": {
        if (!msg.tabId) {
          sendResponse({ ok: false, error: "missing tabId" });
          return;
        }
        try {
          const tab = await chrome.tabs.update(msg.tabId, { active: true });
          if (tab && tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
        break;
      }

      case "GET_ALL_GEMINI_SESSIONS": {
        const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
        const sessions = [];
        for (const tab of tabs) {
          if (!tab.id) continue;
          const route = getRouteFromUrl(tab.url);
          if (!route.isChat && tab.id !== analyzerTabId) continue;
          const telemetry = tabSessions.get(tab.id) || null;
          const convId = route.convId || (telemetry && telemetry.convId) || "";
          sessions.push({
            tabId: tab.id,
            windowId: tab.windowId,
            active: Boolean(tab.active),
            isAnalyzer: tab.id === analyzerTabId,
            routeKind: route.kind,
            title: (tab.title || "Gemini").replace(/\s*[-–—|]\s*Google Gemini.*$/i, "").trim() || "Gemini 会话",
            url: tab.url || "",
            convId,
            sessionKey: makeSessionKey(convId, tab.id),
            telemetry
          });
        }
        sendResponse({ ok: true, analyzerTabId, sessions });
        break;
      }

      case "GET_ACTIVE_TELEMETRY": {
        const { tab, allTabsCount } = await resolveTargetGeminiTab(msg.tabId || null);
        const telemetry = tab && tab.id ? tabSessions.get(tab.id) || null : null;
        const route = tab ? getRouteFromUrl(tab.url) : { convId: "" };
        const convId = route.convId || (telemetry && telemetry.convId) || "";
        sendResponse({
          ok: true,
          tabId: tab ? tab.id : null,
          windowId: tab ? tab.windowId : null,
          url: tab ? tab.url : "",
          title: tab ? (tab.title || "Gemini").replace(/\s*[-–—|]\s*Google Gemini.*$/i, "").trim() || "Gemini 会话" : "",
          convId,
          sessionKey: tab ? makeSessionKey(convId, tab.id) : "",
          totalGeminiTabs: allTabsCount,
          analyzerTabId,
          telemetry
        });
        break;
      }

      case "DISPATCH_TO_GEMINI_TAB": {
        const { tab } = await resolveTargetGeminiTab(msg.tabId || null);
        if (!tab || !tab.id) {
          sendResponse({ ok: false, error: "未找到打开的 Gemini 对话标签页" });
          return;
        }
        try {
          const resp = await chrome.tabs.sendMessage(tab.id, msg.payload);
          sendResponse({ ok: true, tabId: tab.id, resp });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
        break;
      }

      case "REQUEST_SAFE_RELOAD": {
        if (!senderTabId) {
          sendResponse({ ok: false, error: "missing tabId" });
          return;
        }
        sendResponse(await executeSafeReload(senderTabId, msg.reason || "检测到会话失活", msg.snapshot || {}));
        break;
      }

      case "RESCUE_TO_NEW_SESSION": {
        try {
          const rescuePrompt = String(msg.rescuePrompt || "").trim();
          const autoSend = msg.autoSend !== false;
          const sourceSessionConfig = msg.sourceSessionConfig ? pickSessionFields(msg.sourceSessionConfig) : null;
          const created = await chrome.tabs.create({ url: "https://gemini.google.com/app", active: true });
          if (!created || !created.id) {
            sendResponse({ ok: false, error: "无法创建新 Gemini 会话标签页" });
            return;
          }
          await lockTabAntiDiscard(created.id);
          const toStore = {
            gw_pending_rescue: {
              targetTabId: created.id,
              rescuePrompt,
              autoSend,
              sourceUrl: String(msg.sourceUrl || ""),
              sourceSessionConfig: sourceSessionConfig ? serializeSparseSession(sourceSessionConfig) : null,
              createdAt: Date.now()
            }
          };
          await chrome.storage.local.set(toStore);
          await pushNotification(
            "已开启干净新会话续接",
            autoSend ? "原会话上下文与配置已带入新会话并发送。" : "原会话上下文已填入新会话输入框。"
          );
          sendResponse({ ok: true, tabId: created.id });
        } catch (err) {
          sendResponse({ ok: false, error: String(err.message || err) });
        }
        break;
      }

      case "NOTIFY_EVENT": {
        await pushNotification(msg.title || "状态提醒", msg.message || "", msg.priority ?? 1, Boolean(msg.forceNotify));
        sendResponse({ ok: true });
        break;
      }

      case "OPEN_SIDEPANEL": {
        try {
          const winId = (sender && sender.tab && sender.tab.windowId) || msg.windowId;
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

      case "OPEN_UPDATER_PAGE":
        sendResponse(await openUpdaterPage());
        break;

      case "CHECK_GITHUB_UPDATE":
        sendResponse(await checkGitHubUpdate(Boolean(msg.force)));
        break;

      case "SYNC_REMOTE_RULES":
        sendResponse(await syncRemoteRulesFromGitHub());
        break;

      default:
        sendResponse({ ok: false, error: "unknown message type" });
    }
  })();
  return true;
});

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    const { tab } = await resolveTargetGeminiTab();
    if (!tab || !tab.id) return;
    const action = command === "toggle-watcher" ? "TOGGLE_AUTO_CONTINUE" : command === "toggle-hud" ? "TOGGLE_HUD" : "";
    if (action) chrome.tabs.sendMessage(tab.id, { action }).catch(() => {});
  });
}

chrome.tabs.onActivated.addListener(() => {
  updateActionBadge();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url && tab && isGeminiUrl(tab.url)) lockTabAntiDiscard(tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabSessions.delete(tabId);
  pendingReloadWaiters.delete(tabId);
  lastReloadAtByTab.delete(tabId);
  if (tabId === analyzerTabId) {
    analyzerTabId = null;
    analyzerUsageCount = 0;
  }
  // 同时清理临时草稿配置 d:<tabId> 与孤儿恢复快照 gw_recovery_tab_<tabId>
  const draftStorageKey = sessionKeyToStorageKey(makeSessionKey("", tabId));
  const removeKeys = [`gw_recovery_tab_${tabId}`];
  if (draftStorageKey) removeKeys.push(draftStorageKey);
  try { await chrome.storage.local.remove(removeKeys); } catch (_) {}
  await persistSessionCache();
  await updateActionBadge();
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.githubUpdateState) {
    const st = changes.githubUpdateState.newValue;
    cachedHasUpdate = Boolean(st && st.hasUpdate);
    updateActionBadge();
  }
});

async function runScheduledGitHubSync() {
  const cfg = await getConfig();
  if (cfg.githubAutoCheckUpdate !== false) await checkGitHubUpdate(false);
  if (cfg.githubAutoSyncRules !== false) await syncRemoteRulesFromGitHub();
}

function setupAlarms() {
  // 彻底移除 30s gw-watchdog 空转闹钟！仅保留 6h GitHub 同步
  chrome.alarms.clear("gw-watchdog").catch(() => {});
  chrome.alarms.create("gw-github-sync", { delayInMinutes: 1, periodInMinutes: 360 });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(null, async (existing) => {
    const { setPatch, removeKeys } = migrateToV3Storage(existing || {});
    if (Object.keys(setPatch).length) await chrome.storage.local.set(setPatch);
    if (removeKeys.length) await chrome.storage.local.remove(removeKeys);
  });
  setupAlarms();
  scanAndLockAllGeminiTabs();
  updateActionBadge();
});

chrome.runtime.onStartup.addListener(() => {
  setupAlarms();
  scanAndLockAllGeminiTabs();
  updateActionBadge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "gw-github-sync") {
    runScheduledGitHubSync();
  } else if (alarm.name === ANALYZER_IDLE_ALARM) {
    closeAnalyzerTabIfIdle();
  }
});
