/**
 * GeminiWatcher v2.0.0 Background Service Worker
 * 职责：
 * 1. 防丢弃保护：锁定所有 gemini.google.com 标签页 autoDiscardable = false
 * 2. 单会话锁定与多标签遥测中心：支持列出/切换/接管所有打开的 Gemini 会话，并实时同步扩展图标徽章 (Badge)
 * 3. 无缝新开续接调度 (OPEN_NEW_SESSION_AND_HANDOFF)：长对话一键迁移至干净新会话并自动装载续接单
 * 4. GitHub 直连自更新检测 & 规则/选择器云端热同步 (raw.githubusercontent.com + Releases API)
 * 5. Service Worker 休眠韧性 (chrome.storage.session 快照镜像) + 分级硬假死看门狗与网络探测安全刷新
 */

importScripts("/src/presets.js");

const {
  DEFAULT_CONFIG,
  GITHUB_DEFAULTS,
  migrateConfig,
  compareVersions,
  mergeRemoteRules
} = globalThis.GW_SHARED;

const NOTIFICATION_ICON = chrome.runtime.getURL("icons/icon128.png");

// 内存态缓存（并镜像到 chrome.storage.session 抵抗 MV3 Service Worker 休眠回收）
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

async function persistSessionCache() {
  if (!chrome.storage || !chrome.storage.session) return;
  try {
    const sessionsObj = {};
    for (const [k, v] of tabSessions.entries()) {
      sessionsObj[String(k)] = v;
    }
    const reloadObj = {};
    for (const [k, v] of lastReloadAtByTab.entries()) {
      reloadObj[String(k)] = v;
    }
    await chrome.storage.session.set({
      gw_sw_sessions: sessionsObj,
      gw_sw_reloads: reloadObj
    });
  } catch (_) {}
}

async function hydrateSessionCache() {
  if (!chrome.storage || !chrome.storage.session) return;
  try {
    const data = await chrome.storage.session.get([
      "gw_sw_sessions",
      "gw_sw_reloads"
    ]);
    if (data && data.gw_sw_sessions) {
      for (const [k, v] of Object.entries(data.gw_sw_sessions)) {
        const id = Number(k);
        if (id && !tabSessions.has(id)) {
          tabSessions.set(id, v);
        }
      }
    }
    if (data && data.gw_sw_reloads) {
      for (const [k, v] of Object.entries(data.gw_sw_reloads)) {
        const id = Number(k);
        if (id && !lastReloadAtByTab.has(id)) {
          lastReloadAtByTab.set(id, v);
        }
      }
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

// ==================== 扩展图标实时状态徽章 (Toolbar Badge) ====================
async function updateActionBadge() {
  try {
    const cfg = await getConfig();
    const { tab: target } = await resolveTargetGeminiTab();
    const session = target ? tabSessions.get(target.id) : null;

    let text = "";
    let color = "#334155";

    if (session && (session.blockedApprovalKeyword || session.execSubstate === "APPROVAL_BLOCKED")) {
      text = "BLK";
      color = "#dc2626";
    } else if (session && session.phase === "DEADLOCKED") {
      text = "ERR";
      color = "#e11d48";
    } else if (session && session.phase === "WAIT_REVIEW") {
      text = "REV";
      color = "#d97706";
    } else if (session && session.phase === "COMPACTING") {
      text = "CMP";
      color = "#7c3aed";
    } else if (session && session.phase === "USER_TYPING") {
      text = "TYP";
      color = "#0284c7";
    } else if (cfg.enabled && session && session.monitoringActive) {
      if (session.phase === "THINKING") {
        text = "THK";
        color = "#0891b2";
      } else if (session.phase === "STREAMING") {
        text = "GEN";
        color = "#d97706";
      } else {
        text = "RUN";
        color = "#16a34a";
      }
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

// ==================== GitHub 直连更新检测与远程规则热同步 ====================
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
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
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
  const currentVersion = chrome.runtime.getManifest().version || "2.0.0";

  const stored = await chrome.storage.local.get("githubUpdateState");
  const prevState = (stored && stored.githubUpdateState) || {};

  // 非手动强制检查时，30 分钟内避免重复拉取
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
    // 1. 优先读 raw.githubusercontent.com/manifest.json（无 GitHub API 60次/小时 限流）
    const rawManifestUrl = `https://raw.githubusercontent.com/${repo}/${branch}/manifest.json?_gw=${Date.now()}`;
    const manifestJson = await fetchJsonWithTimeout(rawManifestUrl, 8000);
    if (manifestJson && manifestJson.version) {
      remoteVersion = String(manifestJson.version).trim();
    }

    // 2. 补充尝试拉取 GitHub Releases latest（获取更新日志与打包好的 zip/crx）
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
    } catch (_) {
      // 仓库尚未发布 Release 或 API 限流时静默回退 raw manifest，不影响检测
    }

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
        `当前版本 v${currentVersion} -> 最新 v${nextState.remoteVersion}，打开「GitHub 自更新中心」可一键原地更新（免 git pull）。`,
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
    const errMsg = String(err && err.message ? err.message : err);
    return { ok: false, error: errMsg };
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

// ==================== 会话锁与安全刷新看门狗 ====================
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
    persistSessionCache();
    return { ok: false, skipped: "tab closed" };
  }

  if (!tab || !isGeminiUrl(tab.url)) {
    return { ok: false, skipped: "not gemini url" };
  }

  if (
    cfg.lockToSession &&
    cfg.boundTabId &&
    tabId !== cfg.boundTabId &&
    !(snapshotPayload && snapshotPayload.manualForce)
  ) {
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
      session.phase === "USER_TYPING" ||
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
          persistSessionCache();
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
  persistSessionCache();
  await chrome.tabs.reload(tabId, { bypassCache: false });
  await lockTabAntiDiscard(tabId);
  await pushNotification(
    "触发失活自愈刷新",
    `${reason}（第 ${nextReloadCount}/${cfg.maxReloads} 次）`
  );
  return { ok: true, reloadCount: nextReloadCount };
}

async function inspectFrozenTabs() {
  await hydrateSessionCache();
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
      session.phase === "USER_TYPING" ||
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
  if (!tabs.length) return { tab: null, cfg, allTabsCount: 0, tabs: [] };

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
  return { tab: target, cfg, allTabsCount: tabs.length, tabs };
}

async function fetchTabTelemetryFresh(tabId) {
  const cached = tabSessions.get(tabId);
  if (cached && Date.now() - (cached.lastPingAt || 0) < 12000) {
    return cached;
  }
  try {
    const resp = await chrome.tabs.sendMessage(tabId, {
      action: "GET_TELEMETRY"
    });
    if (resp && resp.ok && resp.telemetry) {
      const merged = {
        ...cached,
        ...resp.telemetry,
        tabId,
        lastPingAt: Date.now()
      };
      tabSessions.set(tabId, merged);
      persistSessionCache();
      return merged;
    }
  } catch (_) {}
  return cached || null;
}

// ==================== 长连接心跳 & 消息路由 ====================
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
  persistSessionCache();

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
      persistSessionCache();
      updateActionBadge();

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
        await updateActionBadge();
        sendResponse({
          ok: true,
          boundTabId: target.id,
          boundConvId: convId
        });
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
        const cfg = await getConfig();
        const tabs = await chrome.tabs.query({
          url: "https://gemini.google.com/*"
        });
        const sessions = [];
        for (const tab of tabs) {
          if (!tab.id) continue;
          const telemetry = await fetchTabTelemetryFresh(tab.id);
          const convId = extractConvIdFromUrl(tab.url);
          const isBound = Boolean(
            cfg.lockToSession &&
              ((cfg.boundTabId && cfg.boundTabId === tab.id) ||
                (!cfg.boundTabId && cfg.boundConvId && cfg.boundConvId === convId))
          );
          sessions.push({
            tabId: tab.id,
            windowId: tab.windowId,
            active: Boolean(tab.active),
            title: (tab.title || "Gemini").replace(/\s*[-–—|]\s*Google Gemini.*$/i, "").trim() || "Gemini 会话",
            url: tab.url || "",
            convId,
            isBound,
            telemetry
          });
        }
        sendResponse({
          ok: true,
          boundTabId: cfg.boundTabId,
          boundConvId: cfg.boundConvId,
          lockToSession: cfg.lockToSession,
          enabled: cfg.enabled,
          sessions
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

      case "OPEN_NEW_SESSION_AND_HANDOFF": {
        try {
          const cfg = await getConfig();
          const created = await chrome.tabs.create({
            url: "https://gemini.google.com/app",
            active: true
          });
          const newTabId = created && created.id;
          if (newTabId) {
            await lockTabAntiDiscard(newTabId);
            const handoffText = String(msg.handoffText || "").trim();
            if (handoffText) {
              await chrome.storage.local.set({
                gw_pending_handoff: {
                  targetTabId: newTabId,
                  text: handoffText,
                  autoSend: Boolean(msg.autoSend ?? cfg.handoffAutoSend),
                  enableAfterHandoff: Boolean(msg.enableAfterHandoff),
                  createdAt: Date.now()
                }
              });
            }
            if (msg.bindNewTab !== false) {
              await chrome.storage.local.set({
                boundTabId: newTabId,
                boundConvId: ""
              });
            }
            await updateActionBadge();
          }
          sendResponse({ ok: true, tabId: newTabId });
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

      case "OPEN_UPDATER_PAGE": {
        const res = await openUpdaterPage();
        sendResponse(res);
        break;
      }

      case "CHECK_GITHUB_UPDATE": {
        const res = await checkGitHubUpdate(Boolean(msg.force));
        sendResponse(res);
        break;
      }

      case "SYNC_REMOTE_RULES": {
        const res = await syncRemoteRulesFromGitHub();
        sendResponse(res);
        break;
      }

      case "GET_ACTIVE_TELEMETRY": {
        const tabs = await chrome.tabs.query({
          url: "https://gemini.google.com/*"
        });
        const activeTab = tabs.find((t) => t.active) || null;
        const { tab: boundOrActive, cfg } = await resolveTargetGeminiTab(
          msg.tabId || null
        );
        const displayTab =
          (msg.tabId && tabs.find((t) => t.id === msg.tabId)) ||
          activeTab ||
          boundOrActive;
        const telemetry =
          displayTab && displayTab.id
            ? await fetchTabTelemetryFresh(displayTab.id)
            : null;
        sendResponse({
          ok: true,
          tabId: displayTab ? displayTab.id : null,
          windowId: displayTab ? displayTab.windowId : null,
          url: displayTab ? displayTab.url : "",
          title: displayTab ? displayTab.title || "" : "",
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

// ==================== 全局快捷键 ====================
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    const { tab } = await resolveTargetGeminiTab();
    if (!tab || !tab.id) return;
    if (command === "toggle-watcher") {
      try {
        await chrome.tabs.sendMessage(tab.id, { action: "TOGGLE_WATCHER" });
      } catch (_) {}
    } else if (command === "toggle-hud") {
      try {
        await chrome.tabs.sendMessage(tab.id, { action: "TOGGLE_HUD" });
      } catch (_) {}
    }
  });
}

// ==================== 标签页与生命周期事件 ====================
chrome.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
  if (tab && isGeminiUrl(tab.url)) {
    lockTabAntiDiscard(tabId);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabSessions.delete(tabId);
  pendingReloadWaiters.delete(tabId);
  lastReloadAtByTab.delete(tabId);
  persistSessionCache();
  chrome.storage.local.remove(`gw_recovery_tab_${tabId}`);

  const cfg = await getConfig();
  if (cfg.boundTabId === tabId) {
    if (cfg.boundConvId) {
      await chrome.storage.local.set({ boundTabId: null });
    } else {
      await chrome.storage.local.set({ boundTabId: null, enabled: false });
    }
  }
  await updateActionBadge();
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.enabled || changes.boundTabId || changes.boundConvId || changes.githubUpdateState) {
    updateActionBadge();
  }
});

async function runScheduledGitHubSync() {
  const cfg = await getConfig();
  if (cfg.githubAutoCheckUpdate !== false) {
    await checkGitHubUpdate(false);
  }
  if (cfg.githubAutoSyncRules !== false) {
    await syncRemoteRulesFromGitHub();
  }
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
    inspectFrozenTabs();
    updateActionBadge();
  } else if (alarm.name === "gw-github-sync") {
    runScheduledGitHubSync();
  }
});

setInterval(inspectFrozenTabs, 8000);
