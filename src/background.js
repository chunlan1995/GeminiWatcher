/**
 * GeminiWatcher v2.5.0 Background Service Worker
 * 职责：
 * 1. 单会话 ID 独立绑定会话列表与草稿清理 + 工具栏实时状态徽章
 * 2. 独立后台 Hydrogen 分析会话调度 (Separate-Session Option Analyzer)
 * 3. 防丢弃保护：锁定所有 gemini.google.com 标签页 autoDiscardable = false
 * 4. GitHub 直连自更新检测 & 云端规则/选择器热同步
 * 5. 网络探测安全刷新 + 刷新后恢复快照持久化 + 死锁一键开启新会话续接 (RESCUE_TO_NEW_SESSION)
 */

importScripts("/src/presets.js");

const {
  DEFAULT_CONFIG,
  GITHUB_DEFAULTS,
  makeSessionKey,
  pickSessionFields,
  deleteSessionConfig,
  migrateConfig,
  compareVersions,
  mergeRemoteRules
} = globalThis.GW_SHARED;

const NOTIFICATION_ICON = chrome.runtime.getURL("icons/icon128.png");

const tabSessions = new Map();
const pendingReloadWaiters = new Set();
const lastReloadAtByTab = new Map();

// 独立后台分析会话状态
let analyzerTabId = null;
let analyzerUsageCount = 0;
let analyzerLockPromise = Promise.resolve();

function isGeminiUrl(url) {
  return typeof url === "string" && url.startsWith("https://gemini.google.com/");
}

function extractConvIdFromUrl(url) {
  if (!url || typeof url !== "string") return "";
  const m = url.match(/\/app\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : "";
}

async function persistSessionCache() {
  if (!chrome.storage || !chrome.storage.session) return;
  try {
    const sessionsObj = {};
    for (const [k, v] of tabSessions.entries()) sessionsObj[String(k)] = v;
    const reloadObj = {};
    for (const [k, v] of lastReloadAtByTab.entries()) reloadObj[String(k)] = v;
    await chrome.storage.session.set({
      gw_sw_sessions: sessionsObj,
      gw_sw_reloads: reloadObj,
      gw_analyzer_tab_id: analyzerTabId,
      gw_analyzer_usage: analyzerUsageCount
    });
  } catch (_) {}
}

async function hydrateSessionCache() {
  if (!chrome.storage || !chrome.storage.session) return;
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
    if (data && typeof data.gw_analyzer_tab_id === "number" && !analyzerTabId) {
      analyzerTabId = data.gw_analyzer_tab_id;
    }
    if (data && typeof data.gw_analyzer_usage === "number" && !analyzerUsageCount) {
      analyzerUsageCount = data.gw_analyzer_usage;
    }
  } catch (_) {}
}

hydrateSessionCache();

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
      if (tab.id) await lockTabAntiDiscard(tab.id);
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
      { method: "HEAD", cache: "no-store", signal: controller.signal }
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

// ==================== 独立分析会话管理器 (Separate Gemini Analyzer Session) ====================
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
      if (existing && isGeminiUrl(existing.url)) {
        tab = existing;
      }
    } catch (_) {
      analyzerTabId = null;
    }
  }

  // 每使用 12 次或显式重置时，开启新对话保持分析上下文清爽快速
  if (tab && (forceReset || analyzerUsageCount >= 12)) {
    analyzerUsageCount = 0;
    await chrome.tabs.update(tab.id, { url: "https://gemini.google.com/app" });
    await persistSessionCache();
    await new Promise((r) => setTimeout(r, 1500));
  }

  if (!tab) {
    analyzerUsageCount = 0;
    const created = await chrome.tabs.create({
      url: "https://gemini.google.com/app",
      active: false
    });
    if (!created || !created.id) {
      throw new Error("无法创建后台分析 Gemini 标签页");
    }
    analyzerTabId = created.id;
    tab = created;
    await lockTabAntiDiscard(analyzerTabId);
    await persistSessionCache();
  }

  const ready = await waitForAnalyzerReady(tab.id, 25000);
  if (!ready) {
    throw new Error("独立分析会话页面未就绪（请确认已登录 gemini.google.com）");
  }
  return tab.id;
}

function runSeparateSessionAnalysis(replyText, callerTabId, preferredModel = "") {
  const job = analyzerLockPromise.then(async () => {
    try {
      const cfg = await getConfig();
      const modelName =
        String(preferredModel || cfg.analyzerModelName || "Hydrogen").trim() ||
        "Hydrogen";
      const targetId = await ensureAnalyzerTab(callerTabId, false);
      const resp = await chrome.tabs.sendMessage(targetId, {
        action: "RUN_OPTION_ANALYSIS",
        replyText,
        modelName
      });
      if (resp && resp.ok && resp.result) {
        analyzerUsageCount += 1;
        await persistSessionCache();
        return {
          ok: true,
          result: resp.result,
          modelUsed: resp.modelUsed || modelName,
          analyzerTabId: targetId
        };
      }
      return {
        ok: false,
        error: (resp && resp.error) || "独立分析会话未返回有效 JSON",
        raw: (resp && resp.raw) || "",
        analyzerTabId: targetId
      };
    } catch (err) {
      return {
        ok: false,
        error: String(err && err.message ? err.message : err)
      };
    }
  });
  analyzerLockPromise = job.catch(() => {});
  return job;
}

// ==================== 工具栏图标实时状态徽章 ====================
async function updateActionBadge() {
  try {
    const cfg = await getConfig();
    const { tab: target } = await resolveTargetGeminiTab();
    const session = target ? tabSessions.get(target.id) : null;

    let text = "";
    let color = "#334155";

    if (
      session &&
      (session.blockedApprovalKeyword ||
        session.execSubstate === "APPROVAL_BLOCKED")
    ) {
      text = "BLK";
      color = "#dc2626";
    } else if (session && session.phase === "DEADLOCKED") {
      text = "ERR";
      color = "#dc2626";
    } else if (
      session &&
      (session.phase === "STUCK_DOTS" || session.phase === "RECOVERING")
    ) {
      text = "STK";
      color = "#ea580c";
    } else if (session && session.phase === "OPT_PICK") {
      text = "OPT";
      color = "#2563eb";
    } else if (session && session.phase === "ANALYZING") {
      text = "...";
      color = "#0ea5e9";
    } else if (session && session.phase === "COMPACTING") {
      text = "CMP";
      color = "#7c3aed";
    } else if (session && session.phase === "STREAMING") {
      text = "GEN";
      color = "#d97706";
    } else if (
      session &&
      (session.autoContinueEnabled ||
        session.optionAnalyzerEnabled ||
        session.autoApproveTools ||
        (session.activeMountToolsCount || 0) > 0)
    ) {
      text = "ON";
      color = "#16a34a";
    } else {
      const upd = await chrome.storage.local.get("githubUpdateState");
      if (upd && upd.githubUpdateState && upd.githubUpdateState.hasUpdate) {
        text = "NEW";
        color = "#2563eb";
      }
    }

    await chrome.action.setBadgeText({ text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ color });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ color: "#ffffff" });
      }
    }
  } catch (_) {}
}

// ==================== GitHub 直连自更新检测 & 规则热同步 ====================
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

async function fetchJsonWithTimeout(url, timeoutMs = 8000, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      cache: "no-store",
      headers,
      signal: controller.signal
    });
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
  const currentVersion = chrome.runtime.getManifest().version || "2.1.0";

  const stored = await chrome.storage.local.get("githubUpdateState");
  const prevState = (stored && stored.githubUpdateState) || {};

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
    const rawManifestUrl = `https://raw.githubusercontent.com/${repo}/${branch}/manifest.json?_gw=${Date.now()}`;
    const manifestJson = await fetchJsonWithTimeout(rawManifestUrl, 8000);
    if (manifestJson && manifestJson.version) {
      remoteVersion = String(manifestJson.version).trim();
    }

    try {
      const relUrl = `https://api.github.com/repos/${repo}/releases/latest`;
      const rel = await fetchJsonWithTimeout(relUrl, 6000, {
        Accept: "application/vnd.github+json"
      });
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
          const zipAsset = rel.assets.find(
            (a) => a && /\.zip$/i.test(a.name || "") && a.browser_download_url
          );
          const crxAsset = rel.assets.find(
            (a) => a && /\.crx$/i.test(a.name || "") && a.browser_download_url
          );
          if (zipAsset) zipDownloadUrl = zipAsset.browser_download_url;
          if (crxAsset) crxDownloadUrl = crxAsset.browser_download_url;
        }
      }
    } catch (_) {}

    const hasUpdate = Boolean(
      remoteVersion && compareVersions(remoteVersion, currentVersion) > 0
    );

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
        `打开「GitHub 自更新中心」即可一键原地更新（免 git pull）。`,
        1
      );
    }

    await chrome.storage.local.set({ githubUpdateState: nextState });
    await updateActionBadge();
    return { ok: true, state: nextState };
  } catch (err) {
    const errMsg = String(err && err.message ? err.message : err);
    const failedState = {
      ...prevState,
      repo,
      branch,
      currentVersion,
      checkedAt: Date.now(),
      lastError: errMsg
    };
    await chrome.storage.local.set({ githubUpdateState: failedState });
    return { ok: false, error: errMsg, state: failedState };
  }
}

async function syncRemoteRulesFromGitHub() {
  const cfg = await getConfig();
  const repo = sanitizeGitHubRepo(cfg.githubRepo);
  const branch = sanitizeGitHubBranch(cfg.githubBranch);

  try {
    const url = `https://raw.githubusercontent.com/${repo}/${branch}/config/remote-rules.json?_gw=${Date.now()}`;
    const raw = await fetchJsonWithTimeout(url, 8000);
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
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

async function openUpdaterPage() {
  const updaterUrl = chrome.runtime.getURL("src/updater.html");
  const tabs = await chrome.tabs.query({ url: updaterUrl });
  if (tabs && tabs.length && tabs[0].id) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    if (tabs[0].windowId) {
      await chrome.windows.update(tabs[0].windowId, { focused: true });
    }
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
  if (!cfg.autoReloadOnStall && !manualForce) {
    return { ok: false, skipped: "autoReloadOnStall disabled" };
  }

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
    if (
      session.phase === "DEADLOCKED" ||
      session.phase === "OPT_PICK" ||
      session.phase === "WAIT_APPROVAL" ||
      session.phase === "USER_TYPING" ||
      session.phase === "COMPACTING" ||
      session.execSubstate === "APPROVAL_BLOCKED" ||
      session.execSubstate === "COMPACTING"
    ) {
      return { ok: false, skipped: `protected phase ${session.phase}` };
    }
    const cooldownMs = Math.max(10, Number(cfg.reloadCooldownSec) || 25) * 1000;
    const lastReloadAt = lastReloadAtByTab.get(tabId) || 0;
    if (lastReloadAt && Date.now() - lastReloadAt < cooldownMs) {
      return { ok: false, skipped: "reload cooldown" };
    }
  }

  const nextReloadCount =
    (Number(snapshotPayload.reloadCount ?? session.reloadCount) || 0) + 1;
  if (!manualForce && nextReloadCount > Number(cfg.maxReloads || 4)) {
    return { ok: false, skipped: "maxReloads exceeded" };
  }

  const convId =
    String(snapshotPayload.convId || extractConvIdFromUrl(tab.url) || "").trim();
  const persistRecoverySnapshot = async () => {
    const recoveryRecord = {
      tabId,
      convId,
      url: tab.url || "",
      reason: String(reason || "检测到会话卡顿"),
      timestamp: Date.now(),
      reloadCount: nextReloadCount,
      deadlockStrikes: Number(snapshotPayload.deadlockStrikes) || 0,
      preReloadProgressFp: String(snapshotPayload.preReloadProgressFp || ""),
      lastUserPrompt: String(snapshotPayload.lastUserPrompt || "").slice(0, 2000),
      preReloadUserCount: Number(snapshotPayload.preReloadUserCount) || 0,
      preReloadModelCount: Number(snapshotPayload.preReloadModelCount) || 0
    };
    const payload = { [`gw_recovery_tab_${tabId}`]: recoveryRecord };
    if (convId) payload[`gw_recovery_conv_${convId}`] = recoveryRecord;
    try {
      await chrome.storage.local.set(payload);
    } catch (_) {}
  };

  const probe = await probeGeminiConnectivity();
  if (!probe.online) {
    pendingReloadWaiters.add(tabId);
    const waitLoop = async () => {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        const retryProbe = await probeGeminiConnectivity();
        if (retryProbe.online) {
          pendingReloadWaiters.delete(tabId);
          lastReloadAtByTab.set(tabId, Date.now());
          persistSessionCache();
          await persistRecoverySnapshot();
          await chrome.tabs.reload(tabId, { bypassCache: false });
          await lockTabAntiDiscard(tabId);
          return;
        }
      }
      pendingReloadWaiters.delete(tabId);
    };
    waitLoop();
    return { ok: true, deferredForNetwork: true };
  }

  lastReloadAtByTab.set(tabId, Date.now());
  persistSessionCache();
  await persistRecoverySnapshot();
  await chrome.tabs.reload(tabId, { bypassCache: false });
  await lockTabAntiDiscard(tabId);
  await pushNotification("已执行防卡死安全刷新", `${reason}（第 ${nextReloadCount} 次）`);
  return { ok: true, reloadCount: nextReloadCount };
}

async function resolveTargetGeminiTab(preferredTabId = null) {
  await hydrateSessionCache();
  const cfg = await getConfig();
  const allTabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  const chatTabs = allTabs.filter((t) => t.id !== analyzerTabId);
  if (!chatTabs.length) {
    return { tab: null, cfg, allTabsCount: allTabs.length, tabs: allTabs };
  }

  let target = null;
  if (preferredTabId) {
    target = chatTabs.find((t) => t.id === preferredTabId) || null;
  }
  if (!target) {
    target = chatTabs.find((t) => t.active) || chatTabs[0];
  }
  return { tab: target, cfg, allTabsCount: allTabs.length, tabs: allTabs };
}

async function fetchTabTelemetryFresh(tabId) {
  const cached = tabSessions.get(tabId);
  if (cached && Date.now() - (cached.lastPingAt || 0) < 10000) return cached;
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { action: "GET_TELEMETRY" });
    if (resp && resp.ok && resp.telemetry) {
      const merged = { ...cached, ...resp.telemetry, tabId, lastPingAt: Date.now() };
      tabSessions.set(tabId, merged);
      persistSessionCache();
      return merged;
    }
  } catch (_) {}
  return cached || null;
}

// ==================== 长连接 & 消息路由 ====================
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
    lastPingAt: Date.now()
  });
  persistSessionCache();

  port.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "HEARTBEAT") return;
    const prev = tabSessions.get(tabId) || {};
    tabSessions.set(tabId, {
      ...prev,
      ...msg.telemetry,
      tabId,
      portConnected: true,
      lastPingAt: Date.now()
    });
    persistSessionCache();
    updateActionBadge();
    try {
      port.postMessage({
        type: "HEARTBEAT_ACK",
        tabId,
        isAnalyzerTab: tabId === analyzerTabId,
        serverTs: Date.now()
      });
    } catch (_) {}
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
        const probe = await probeGeminiConnectivity(3500);
        sendResponse({
          ok: true,
          tabId: senderTabId || null,
          isAnalyzerTab: Boolean(senderTabId && senderTabId === analyzerTabId),
          probe
        });
        break;
      }

      case "CHECK_CONNECTIVITY": {
        const probe = await probeGeminiConnectivity(4000);
        sendResponse({ ok: true, probe });
        break;
      }

      case "ANALYZE_REPLY_OPTIONS": {
        const replyText = String(msg.replyText || "").trim();
        if (!replyText) {
          sendResponse({ ok: false, error: "empty replyText" });
          return;
        }
        const res = await runSeparateSessionAnalysis(replyText, senderTabId || null);
        sendResponse(res);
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
        sendResponse({
          ok: true,
          analyzerTabId: alive ? analyzerTabId : null,
          alive,
          usageCount: analyzerUsageCount
        });
        break;
      }

      case "RESET_ANALYZER_TAB": {
        try {
          const id = await ensureAnalyzerTab(null, true);
          sendResponse({ ok: true, analyzerTabId: id });
        } catch (err) {
          sendResponse({ ok: false, error: String(err.message || err) });
        }
        break;
      }

      case "FOCUS_GEMINI_TAB": {
        if (!msg.tabId) {
          sendResponse({ ok: false, error: "missing tabId" });
          return;
        }
        try {
          const tab = await chrome.tabs.update(msg.tabId, { active: true });
          if (tab && tab.windowId) {
            await chrome.windows.update(tab.windowId, { focused: true });
          }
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
          const telemetry = await fetchTabTelemetryFresh(tab.id);
          const convId =
            extractConvIdFromUrl(tab.url) || (telemetry && telemetry.convId) || "";
          const sessionKey = makeSessionKey(convId, tab.id);
          sessions.push({
            tabId: tab.id,
            windowId: tab.windowId,
            active: Boolean(tab.active),
            isAnalyzer: tab.id === analyzerTabId,
            title:
              (tab.title || "Gemini")
                .replace(/\s*[-–—|]\s*Google Gemini.*$/i, "")
                .trim() || "Gemini 会话",
            url: tab.url || "",
            convId,
            sessionKey,
            telemetry
          });
        }
        sendResponse({ ok: true, analyzerTabId, sessions });
        break;
      }

      case "GET_ACTIVE_TELEMETRY": {
        const { tab: displayTab, allTabsCount } = await resolveTargetGeminiTab(
          msg.tabId || null
        );
        const telemetry =
          displayTab && displayTab.id
            ? await fetchTabTelemetryFresh(displayTab.id)
            : null;
        const convId = displayTab
          ? extractConvIdFromUrl(displayTab.url) || (telemetry && telemetry.convId) || ""
          : "";
        const sessionKey = displayTab ? makeSessionKey(convId, displayTab.id) : "";
        sendResponse({
          ok: true,
          tabId: displayTab ? displayTab.id : null,
          windowId: displayTab ? displayTab.windowId : null,
          url: displayTab ? displayTab.url : "",
          title: displayTab
            ? (displayTab.title || "Gemini")
                .replace(/\s*[-–—|]\s*Google Gemini.*$/i, "")
                .trim() || "Gemini 会话"
            : "",
          convId,
          sessionKey,
          totalGeminiTabs: allTabsCount,
          analyzerTabId,
          telemetry
        });
        break;
      }

      case "DISPATCH_TO_GEMINI_TAB": {
        const { tab: target } = await resolveTargetGeminiTab(msg.tabId || null);
        if (!target || !target.id) {
          sendResponse({ ok: false, error: "未找到打开的 Gemini 对话标签页" });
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

      case "RESCUE_TO_NEW_SESSION": {
        try {
          const rescuePrompt = String(msg.rescuePrompt || "").trim();
          const autoSend = msg.autoSend !== false;
          const sourceSessionConfig = msg.sourceSessionConfig
            ? pickSessionFields(msg.sourceSessionConfig)
            : null;
          const created = await chrome.tabs.create({
            url: "https://gemini.google.com/app",
            active: true
          });
          if (!created || !created.id) {
            sendResponse({ ok: false, error: "无法创建新 Gemini 会话标签页" });
            return;
          }
          await lockTabAntiDiscard(created.id);
          await chrome.storage.local.set({
            gw_pending_rescue: {
              targetTabId: created.id,
              rescuePrompt,
              autoSend,
              sourceUrl: String(msg.sourceUrl || ""),
              sourceSessionConfig,
              createdAt: Date.now()
            }
          });
          await pushNotification(
            "已开启干净新会话续接",
            autoSend
              ? "原卡死会话的最近上下文与本会话绑定配置已自动带入新会话并发送。"
              : "原卡死会话的最近上下文已填入新会话输入框。"
          );
          sendResponse({ ok: true, tabId: created.id });
        } catch (err) {
          sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
        }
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

      case "OPEN_UPDATER_PAGE": {
        sendResponse(await openUpdaterPage());
        break;
      }

      case "CHECK_GITHUB_UPDATE": {
        sendResponse(await checkGitHubUpdate(Boolean(msg.force)));
        break;
      }

      case "SYNC_REMOTE_RULES": {
        sendResponse(await syncRemoteRulesFromGitHub());
        break;
      }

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
    if (command === "toggle-watcher") {
      try {
        await chrome.tabs.sendMessage(tab.id, { action: "TOGGLE_AUTO_CONTINUE" });
      } catch (_) {}
    } else if (command === "toggle-hud") {
      try {
        await chrome.tabs.sendMessage(tab.id, { action: "TOGGLE_HUD" });
      } catch (_) {}
    }
  });
}

chrome.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
  if (tab && isGeminiUrl(tab.url)) lockTabAntiDiscard(tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabSessions.delete(tabId);
  pendingReloadWaiters.delete(tabId);
  lastReloadAtByTab.delete(tabId);
  if (tabId === analyzerTabId) {
    analyzerTabId = null;
    analyzerUsageCount = 0;
  }
  // 清理已关闭标签页的临时草稿配置，保留所有已绑定会话 ID (conv:*) 的持久配置
  try {
    const stored = await chrome.storage.local.get("sessionConfigs");
    const draftKey = makeSessionKey("", tabId);
    if (stored && stored.sessionConfigs && draftKey in stored.sessionConfigs) {
      const cleaned = deleteSessionConfig(stored.sessionConfigs, draftKey);
      await chrome.storage.local.set({ sessionConfigs: cleaned });
    }
  } catch (_) {}
  await persistSessionCache();
  await updateActionBadge();
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.sessionConfigs || changes.githubUpdateState) {
    updateActionBadge();
  }
});

async function runScheduledGitHubSync() {
  const cfg = await getConfig();
  if (cfg.githubAutoCheckUpdate !== false) await checkGitHubUpdate(false);
  if (cfg.githubAutoSyncRules !== false) await syncRemoteRulesFromGitHub();
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(null, (existing) => {
    const { config: merged } = migrateConfig(existing);
    chrome.storage.local.set(merged);
  });
  chrome.alarms.create("gw-watchdog", { periodInMinutes: 0.5 });
  chrome.alarms.create("gw-github-sync", {
    delayInMinutes: 0.25,
    periodInMinutes: 360
  });
  scanAndLockAllGeminiTabs();
  updateActionBadge();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("gw-watchdog", { periodInMinutes: 0.5 });
  chrome.alarms.create("gw-github-sync", {
    delayInMinutes: 0.25,
    periodInMinutes: 360
  });
  scanAndLockAllGeminiTabs();
  updateActionBadge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "gw-watchdog") {
    scanAndLockAllGeminiTabs();
    updateActionBadge();
  } else if (alarm.name === "gw-github-sync") {
    runScheduledGitHubSync();
  }
});
