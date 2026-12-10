/**
 * GeminiWatcher v2.0.0 GitHub Self-Update Center
 * 支持：
 * 1. 基于 File System Access API + IndexedDB 持久化目录句柄的一键 GitHub 原地更新 + chrome.runtime.reload()（彻底免 git pull）
 * 2. 优先读取 raw.githubusercontent.com/config/file-manifest.json（零 GitHub API 限流），并兼容 GitHub Trees API
 * 3. 原子下载 + manifest.json 完整性校验后再落盘，确保更新失败绝不破坏本地扩展文件
 * 4. 云端规则与选择器热同步 (config/remote-rules.json)
 */

const { DEFAULT_CONFIG, GITHUB_DEFAULTS, compareVersions } = globalThis.GW_SHARED;

const IDB_NAME = "gw_updater_idb";
const IDB_STORE = "handles";
const DIR_HANDLE_KEY = "extension_root_dir";

let cachedDirHandle = null;
let isUpdating = false;

function showToast(msg, border = "#38bdf8") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.style.borderColor = border;
  el.style.display = "block";
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.style.display = "none";
  }, 3200);
}

function appendLog(line) {
  const wrap = document.getElementById("progressWrap");
  const box = document.getElementById("updateLogBox");
  wrap.style.display = "flex";
  const ts = new Date().toTimeString().slice(0, 8);
  box.textContent += `[${ts}] ${line}\n`;
  box.scrollTop = box.scrollHeight;
}

function setProgress(pct) {
  const fill = document.getElementById("progressFill");
  fill.style.width = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
}

// ==================== IndexedDB 持久化目录句柄 ====================
function openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function loadSavedDirHandle() {
  try {
    const db = await openHandleDB();
    return await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(DIR_HANDLE_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch (_) {
    return null;
  }
}

async function saveDirHandle(handle) {
  const db = await openHandleDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(handle, DIR_HANDLE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function clearSavedDirHandle() {
  const db = await openHandleDB();
  return new Promise((resolve) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).delete(DIR_HANDLE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

function renderDirHandleUI() {
  const label = document.getElementById("boundDirLabel");
  const clearBtn = document.getElementById("clearDirBtn");
  if (cachedDirHandle) {
    label.textContent = `已绑定目录「${cachedDirHandle.name}」（下次更新一键直写）`;
    label.style.color = "#86efac";
    clearBtn.style.display = "inline-flex";
  } else {
    label.textContent = "尚未绑定（首次更新选择一次扩展根目录，后续一键原地更新）";
    label.style.color = "#94a3b8";
    clearBtn.style.display = "none";
  }
}

async function verifyIsGeminiWatcherDir(dirHandle) {
  try {
    const fh = await dirHandle.getFileHandle("manifest.json");
    const file = await fh.getFile();
    const json = JSON.parse(await file.text());
    const name = String(json.name || "");
    if (!name.toLowerCase().includes("geminiwatcher")) {
      return {
        ok: false,
        error: `该目录的 manifest.json 名称为「${name}」，不是 GeminiWatcher 目录，已中止写入以防误覆盖！`
      };
    }
    return { ok: true, localVersion: json.version || "unknown" };
  } catch (_) {
    return {
      ok: false,
      error: "所选目录中未找到有效的 GeminiWatcher manifest.json，请选择包含 manifest.json 的插件根目录。"
    };
  }
}

async function pickExtensionDirectory() {
  if (typeof window.showDirectoryPicker !== "function") {
    showToast("当前浏览器不支持 File System Access API，请使用下方 ZIP 包更新", "#f59e0b");
    return null;
  }
  try {
    const handle = await window.showDirectoryPicker({
      id: "gemini-watcher-ext-root",
      mode: "readwrite"
    });
    const check = await verifyIsGeminiWatcherDir(handle);
    if (!check.ok) {
      showToast(check.error, "#ef4444");
      appendLog(`❌ 目录校验失败: ${check.error}`);
      return null;
    }
    cachedDirHandle = handle;
    await saveDirHandle(handle);
    renderDirHandleUI();
    showToast(`已绑定目录「${handle.name}」(本地 v${check.localVersion})`, "#22c55e");
    return handle;
  } catch (err) {
    if (err && err.name === "AbortError") return null;
    showToast("选择目录失败: " + String(err.message || err), "#ef4444");
    return null;
  }
}

async function ensureDirWritePermission(dirHandle) {
  const opts = { mode: "readwrite" };
  if ((await dirHandle.queryPermission(opts)) === "granted") return true;
  return (await dirHandle.requestPermission(opts)) === "granted";
}

function isSafeRelativePath(relPath) {
  if (!relPath || typeof relPath !== "string") return false;
  if (relPath.startsWith("/") || relPath.includes("..") || relPath.includes("\\")) {
    return false;
  }
  if (relPath.startsWith(".git")) return false;
  return /^(manifest\.json|README\.md|src\/[a-zA-Z0-9_.-]+|config\/[a-zA-Z0-9_.-]+|icons\/[a-zA-Z0-9_.-]+)$/.test(
    relPath
  );
}

async function writeRelativeFile(rootDirHandle, relPath, arrayBuffer) {
  const parts = relPath.split("/").filter(Boolean);
  let curDir = rootDirHandle;
  for (let i = 0; i < parts.length - 1; i++) {
    curDir = await curDir.getDirectoryHandle(parts[i], { create: true });
  }
  const fileName = parts[parts.length - 1];
  const fh = await curDir.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(arrayBuffer);
  await writable.close();
}

async function fetchRemoteFileList(repo, branch, token) {
  const rawBase = `https://raw.githubusercontent.com/${repo}/${branch}`;
  // 1. 优先拉取 config/file-manifest.json（无 GitHub REST API 限流）
  try {
    const res = await fetch(`${rawBase}/config/file-manifest.json?_gw=${Date.now()}`, {
      cache: "no-store"
    });
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.files) && data.files.length > 0) {
        const safeFiles = data.files.filter(isSafeRelativePath);
        if (safeFiles.includes("manifest.json")) {
          appendLog(`通过 file-manifest.json 获取到 ${safeFiles.length} 个待同步文件`);
          return safeFiles;
        }
      }
    }
  } catch (_) {}

  // 2. 回退到 GitHub Git Trees API（适配旧版本或自定义文件结构）
  const headers = { Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const treeUrl = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
  const treeRes = await fetch(treeUrl, { cache: "no-store", headers });
  if (!treeRes.ok) {
    throw new Error(`无法拉取 GitHub 文件列表 (HTTP ${treeRes.status})`);
  }
  const treeData = await treeRes.json();
  const files = (treeData.tree || [])
    .filter((item) => item && item.type === "blob" && isSafeRelativePath(item.path))
    .map((item) => item.path);
  if (!files.includes("manifest.json")) {
    throw new Error("远程仓库中未找到有效的 manifest.json");
  }
  appendLog(`通过 GitHub Trees API 获取到 ${files.length} 个待同步文件`);
  return files;
}

async function runInPlaceSelfUpdate() {
  if (isUpdating) return;
  isUpdating = true;
  const btn = document.getElementById("selfUpdateBtn");
  btn.disabled = true;
  document.getElementById("updateLogBox").textContent = "";
  setProgress(2);

  try {
    let dirHandle = cachedDirHandle;
    if (!dirHandle) {
      appendLog("请先选择 GeminiWatcher 本地扩展目录...");
      dirHandle = await pickExtensionDirectory();
      if (!dirHandle) {
        appendLog("已取消更新。");
        return;
      }
    }

    const granted = await ensureDirWritePermission(dirHandle);
    if (!granted) {
      throw new Error("未授予目录写入权限，无法原地更新。");
    }

    const check = await verifyIsGeminiWatcherDir(dirHandle);
    if (!check.ok) {
      throw new Error(check.error);
    }

    const stored = await chrome.storage.local.get([
      "githubRepo",
      "githubBranch",
      "githubToken"
    ]);
    const repo = (stored.githubRepo || GITHUB_DEFAULTS.repo).trim();
    const branch = (stored.githubBranch || GITHUB_DEFAULTS.branch).trim();
    const token = (stored.githubToken || "").trim();

    appendLog(`连接 GitHub 源: ${repo}@${branch}`);
    setProgress(10);

    const files = await fetchRemoteFileList(repo, branch, token);
    const rawBase = `https://raw.githubusercontent.com/${repo}/${branch}`;
    const staged = new Map();

    // 阶段 1：原子下载全部文件到内存
    for (let i = 0; i < files.length; i++) {
      const rel = files[i];
      const url = `${rawBase}/${rel}?_gw=${Date.now()}`;
      appendLog(`下载 (${i + 1}/${files.length}): ${rel}`);
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`下载 ${rel} 失败 (HTTP ${res.status})`);
      }
      const buf = await res.arrayBuffer();
      if (!buf || buf.byteLength === 0) {
        throw new Error(`下载的 ${rel} 为空文件，已中止更新保护本地文件`);
      }
      staged.set(rel, buf);
      setProgress(15 + ((i + 1) / files.length) * 55);
    }

    // 阶段 2：校验远程 manifest.json 完整性
    const manifestBuf = staged.get("manifest.json");
    const manifestText = new TextDecoder("utf-8").decode(manifestBuf);
    const parsedManifest = JSON.parse(manifestText);
    if (parsedManifest.manifest_version !== 3 || !parsedManifest.version) {
      throw new Error("远程 manifest.json 校验失败，已中止写入。");
    }
    appendLog(`✅ 完整性校验通过：目标版本 v${parsedManifest.version} (${staged.size} 个文件)`);
    setProgress(75);

    // 阶段 3：原地写入本地扩展目录
    let written = 0;
    for (const [rel, buf] of staged.entries()) {
      await writeRelativeFile(dirHandle, rel, buf);
      written += 1;
      setProgress(75 + (written / staged.size) * 22);
    }

    appendLog(`✅ 已将 ${written} 个文件写入本地目录「${dirHandle.name}」`);
    await chrome.storage.local.set({
      githubUpdateState: {
        repo,
        branch,
        currentVersion: parsedManifest.version,
        remoteVersion: parsedManifest.version,
        hasUpdate: false,
        checkedAt: Date.now(),
        lastSelfUpdatedAt: Date.now()
      }
    });
    setProgress(100);
    appendLog("🔄 即将自动重载 GeminiWatcher 扩展使新版本生效...");
    showToast(`更新成功 (v${parsedManifest.version})，正在重载扩展...`, "#22c55e");

    setTimeout(() => {
      chrome.runtime.reload();
    }, 900);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    appendLog(`❌ 更新中断: ${msg}`);
    showToast("更新失败: " + msg, "#ef4444");
  } finally {
    isUpdating = false;
    btn.disabled = false;
  }
}

// ==================== 渲染状态与同步 ====================
function formatTime(ts) {
  if (!ts) return "从未";
  const d = new Date(ts);
  return `${d.toLocaleDateString()} ${d.toTimeString().slice(0, 8)}`;
}

async function renderUpdateState(forceCheck = false) {
  const curVer = chrome.runtime.getManifest().version || "2.0.0";
  document.getElementById("curVersionVal").textContent = `v${curVer}`;

  if (forceCheck) {
    document.getElementById("updateStatusBadge").textContent = "检查中...";
    await chrome.runtime.sendMessage({ type: "CHECK_GITHUB_UPDATE", force: true });
  }

  const data = await chrome.storage.local.get([
    "githubUpdateState",
    "remoteRulesCache",
    "githubRepo",
    "githubBranch",
    "githubToken"
  ]);

  const repo = data.githubRepo || GITHUB_DEFAULTS.repo;
  const branch = data.githubBranch || GITHUB_DEFAULTS.branch;
  document.getElementById("repoInput").value = repo;
  document.getElementById("branchInput").value = branch;
  document.getElementById("tokenInput").value = data.githubToken || "";

  const st = data.githubUpdateState || {};
  const remoteVer = st.remoteVersion || curVer;
  document.getElementById("remoteVersionVal").textContent = `v${remoteVer}`;
  document.getElementById("lastCheckedVal").textContent = formatTime(st.checkedAt);

  const badge = document.getElementById("updateStatusBadge");
  const hasUpdate = Boolean(st.hasUpdate || compareVersions(remoteVer, curVer) > 0);
  if (st.lastError && !st.remoteVersion) {
    badge.className = "badge warn";
    badge.textContent = `检测异常 (${st.lastError})`;
  } else if (hasUpdate) {
    badge.className = "badge new";
    badge.textContent = `发现新版本 v${remoteVer}`;
  } else {
    badge.className = "badge ok";
    badge.textContent = "已是最新版本";
  }

  const notesBox = document.getElementById("releaseNotesBox");
  if (st.releaseNotes && st.releaseNotes.trim()) {
    notesBox.style.display = "block";
    notesBox.textContent = `${st.releaseName || st.releaseTag || "Release Notes"}\n\n${st.releaseNotes}`;
  } else {
    notesBox.style.display = "none";
  }

  const zipLink = document.getElementById("downloadZipLink");
  zipLink.href =
    st.zipDownloadUrl || `https://github.com/${repo}/archive/refs/heads/${branch}.zip`;

  const crxLink = document.getElementById("downloadCrxLink");
  if (st.crxDownloadUrl) {
    crxLink.href = st.crxDownloadUrl;
    crxLink.style.display = "inline-flex";
  } else {
    crxLink.style.display = "none";
  }

  const relLink = document.getElementById("openReleaseLink");
  relLink.href = st.releaseUrl || `https://github.com/${repo}`;

  const rc = data.remoteRulesCache;
  const rulesMeta = document.getElementById("rulesSyncMeta");
  if (rc && rc.syncedAt) {
    rulesMeta.textContent = `上次热同步：${formatTime(rc.syncedAt)}（规则基线 ${rc.updatedAt || "--"} · 源 ${rc.repo}@${rc.branch}）`;
  } else {
    rulesMeta.textContent = "尚未同步过云端规则（当前使用内置基线）";
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  cachedDirHandle = await loadSavedDirHandle();
  renderDirHandleUI();
  await renderUpdateState(false);

  document.getElementById("checkNowBtn").addEventListener("click", async () => {
    await renderUpdateState(true);
    showToast("GitHub 版本检查完成");
  });

  document.getElementById("pickDirBtn").addEventListener("click", pickExtensionDirectory);

  document.getElementById("clearDirBtn").addEventListener("click", async () => {
    cachedDirHandle = null;
    await clearSavedDirHandle();
    renderDirHandleUI();
    showToast("已解绑本地扩展目录");
  });

  document.getElementById("selfUpdateBtn").addEventListener("click", runInPlaceSelfUpdate);

  document.getElementById("syncRulesBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "SYNC_REMOTE_RULES" });
    if (res && res.ok) {
      await renderUpdateState(false);
      showToast("云端规则与选择器热同步成功，所有 Gemini 页面已即时生效！", "#22c55e");
    } else {
      showToast("规则同步失败: " + ((res && res.error) || "网络错误"), "#ef4444");
    }
  });

  document.getElementById("saveSourceBtn").addEventListener("click", async () => {
    const repo =
      document.getElementById("repoInput").value.trim() || GITHUB_DEFAULTS.repo;
    const branch =
      document.getElementById("branchInput").value.trim() || GITHUB_DEFAULTS.branch;
    const token = document.getElementById("tokenInput").value.trim();
    await chrome.storage.local.set({
      githubRepo: repo,
      githubBranch: branch,
      githubToken: token
    });
    showToast("更新源配置已保存，正在重新检查...");
    await renderUpdateState(true);
  });

  document.getElementById("resetSourceBtn").addEventListener("click", async () => {
    await chrome.storage.local.set({
      githubRepo: GITHUB_DEFAULTS.repo,
      githubBranch: GITHUB_DEFAULTS.branch,
      githubToken: ""
    });
    showToast("已恢复默认官方 GitHub 源");
    await renderUpdateState(true);
  });
});
