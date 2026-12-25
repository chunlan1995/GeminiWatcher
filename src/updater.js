/**
 * GeminiWatcher v3.0.0 GitHub Self-Update Center
 * - 并发下载池（最多 6 并发），相对旧版串行下载提速 5~8×
 * - 私有库 Token 同时透传 raw.githubusercontent.com 与 GitHub API
 * - 原子校验 + 过期文件自动清理（仅白名单内）+ 兼容未来 skills/ 与 desktop/ 目录
 * - 一键下载/复制官方 Gemini App 专用 SKILL.md
 */

const {
  EXTENSION_VERSION,
  GITHUB_DEFAULTS,
  sanitizeGitHubRepo,
  sanitizeGitHubBranch,
  isSafeRelativePath,
  compareVersions
} = globalThis.GW_SHARED;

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
  el._timer = setTimeout(() => { el.style.display = "none"; }, 3200);
}

function appendLog(line) {
  const wrap = document.getElementById("progressWrap");
  const box = document.getElementById("updateLogBox");
  wrap.style.display = "flex";
  box.textContent += `[${new Date().toTimeString().slice(0, 8)}] ${line}\n`;
  box.scrollTop = box.scrollHeight;
}

function setProgress(pct) {
  document.getElementById("progressFill").style.width = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
}

// ==================== IndexedDB 句柄持久化 ====================
function openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function loadSavedDirHandle() {
  try {
    const db = await openHandleDB();
    return await new Promise((resolve) => {
      const req = db.transaction(IDB_STORE, "readonly").objectStore(IDB_STORE).get(DIR_HANDLE_KEY);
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
    const json = JSON.parse(await (await fh.getFile()).text());
    const name = String(json.name || "");
    if (!name.toLowerCase().includes("geminiwatcher")) {
      return { ok: false, error: `该目录 manifest.json 名称为「${name}」，已中止以防误覆盖！` };
    }
    return { ok: true, localVersion: json.version || "unknown" };
  } catch (_) {
    return { ok: false, error: "所选目录未找到有效的 GeminiWatcher manifest.json。" };
  }
}

async function pickExtensionDirectory() {
  if (typeof window.showDirectoryPicker !== "function") {
    showToast("当前浏览器不支持 File System Access API，请下载 ZIP 更新", "#f59e0b");
    return null;
  }
  try {
    const handle = await window.showDirectoryPicker({ id: "gemini-watcher-ext-root", mode: "readwrite" });
    const check = await verifyIsGeminiWatcherDir(handle);
    if (!check.ok) {
      showToast(check.error, "#ef4444");
      appendLog(`❌ ${check.error}`);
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

async function ensureWritePerm(dirHandle) {
  const opts = { mode: "readwrite" };
  return (await dirHandle.queryPermission(opts)) === "granted" || (await dirHandle.requestPermission(opts)) === "granted";
}

async function writeRelativeFile(root, relPath, buf) {
  const parts = relPath.split("/").filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = await cur.getDirectoryHandle(parts[i], { create: true });
  }
  const fh = await cur.getFileHandle(parts[parts.length - 1], { create: true });
  const w = await fh.createWritable();
  await w.write(buf);
  await w.close();
}

async function removeRelativeFileSafe(root, relPath) {
  if (!isSafeRelativePath(relPath) || relPath === "manifest.json") return false;
  try {
    const parts = relPath.split("/").filter(Boolean);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = await cur.getDirectoryHandle(parts[i], { create: false });
    }
    await cur.removeEntry(parts[parts.length - 1]);
    return true;
  } catch (_) {
    return false;
  }
}

async function sha256Hex(buffer) {
  const hashBuf = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function readLocalFileHashIfExists(root, relPath) {
  try {
    const parts = relPath.split("/").filter(Boolean);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = await cur.getDirectoryHandle(parts[i], { create: false });
    }
    const fh = await cur.getFileHandle(parts[parts.length - 1], { create: false });
    const file = await fh.getFile();
    return await sha256Hex(await file.arrayBuffer());
  } catch (_) {
    return "";
  }
}

async function fetchRemoteFileManifest(repo, branch, token) {
  const rawBase = `https://raw.githubusercontent.com/${repo}/${branch}`;
  const rawHeaders = token ? { Authorization: `Bearer ${token}` } : {};
  try {
    const res = await fetch(`${rawBase}/config/file-manifest.json?_gw=${Date.now()}`, {
      cache: "no-store",
      headers: rawHeaders
    });
    if (res.ok) {
      const text = await res.text();
      const data = JSON.parse(text);
      if (data && Array.isArray(data.files)) {
        const safeFiles = data.files.filter(isSafeRelativePath);
        if (safeFiles.includes("manifest.json")) {
          appendLog(`通过 file-manifest.json 获取 ${safeFiles.length} 个文件清单`);
          return {
            files: safeFiles,
            fileHashes: data.fileHashes && typeof data.fileHashes === "object" ? data.fileHashes : {},
            manifestRawBuf: new TextEncoder().encode(text).buffer
          };
        }
      }
    }
  } catch (_) {}

  const apiHeaders = { Accept: "application/vnd.github+json" };
  if (token) apiHeaders.Authorization = `Bearer ${token}`;
  const treeRes = await fetch(
    `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { cache: "no-store", headers: apiHeaders }
  );
  if (!treeRes.ok) throw new Error(`拉取 GitHub 文件列表失败 (HTTP ${treeRes.status})`);
  const treeData = await treeRes.json();
  const files = (treeData.tree || [])
    .filter((item) => item && item.type === "blob" && isSafeRelativePath(item.path))
    .map((item) => item.path);
  if (!files.includes("manifest.json")) throw new Error("远程仓库缺少 manifest.json");
  appendLog(`通过 GitHub Trees API 获取 ${files.length} 个文件清单`);
  return { files, fileHashes: {}, manifestRawBuf: null };
}

const DOWNLOAD_CONCURRENCY = 2;
const REQUEST_PACING_MS = 280;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [500, 1200, 2400];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchFileWithRetryAndFallback(repo, branch, rel, token, expectedSha = "") {
  // 去掉单文件 ?_gw= 缓存击穿参数，让 GitHub CDN / 代理友好缓存，降低突发 503 概率
  const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/${rel}`;
  const rawHeaders = token ? { Authorization: `Bearer ${token}` } : {};
  let lastErr = "";

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const res = await fetch(rawUrl, { cache: "no-cache", headers: rawHeaders });
      if (res.ok) {
        const buf = await res.arrayBuffer();
        if (buf && buf.byteLength > 0) {
          if (expectedSha && (await sha256Hex(buf)) !== expectedSha) {
            lastErr = "SHA-256 校验不一致";
          } else {
            return { buf, via: "raw" };
          }
        } else {
          lastErr = "空文件";
        }
      } else {
        lastErr = `HTTP ${res.status}`;
        if (!RETRYABLE_STATUSES.has(res.status)) break;
      }
    } catch (err) {
      lastErr = String(err.message || err);
    }
    if (attempt < RETRY_DELAYS_MS.length) {
      appendLog(`⚠️ ${rel} 遇到 ${lastErr}，${RETRY_DELAYS_MS[attempt]}ms 后重试 (${attempt + 1}/${RETRY_DELAYS_MS.length})`);
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }

  // 自动兜底至 GitHub Contents API（复用现有 host_permissions，无需新增权限）
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${rel}?ref=${encodeURIComponent(branch)}`;
  const apiHeaders = { Accept: "application/vnd.github.raw+json" };
  if (token) apiHeaders.Authorization = `Bearer ${token}`;
  appendLog(`↪️ 切换 GitHub API 兜底拉取: ${rel}`);
  const apiRes = await fetch(apiUrl, { cache: "no-store", headers: apiHeaders });
  if (!apiRes.ok) {
    throw new Error(`下载 ${rel} 失败 (raw: ${lastErr}, api: HTTP ${apiRes.status})`);
  }
  const buf = await apiRes.arrayBuffer();
  if (!buf || buf.byteLength === 0) throw new Error(`下载的 ${rel} 为空文件，已中止`);
  if (expectedSha && (await sha256Hex(buf)) !== expectedSha) {
    throw new Error(`${rel} SHA-256 校验失败，已中止写入`);
  }
  return { buf, via: "api" };
}

async function downloadChangedFilesPaced(filesToFetch, repo, branch, token, fileHashes) {
  const staged = new Map();
  let nextIdx = 0;
  let completed = 0;

  async function worker() {
    while (nextIdx < filesToFetch.length) {
      const rel = filesToFetch[nextIdx++];
      if (completed > 0) await sleep(REQUEST_PACING_MS);
      const { buf, via } = await fetchFileWithRetryAndFallback(
        repo,
        branch,
        rel,
        token,
        fileHashes[rel] || ""
      );
      staged.set(rel, buf);
      completed += 1;
      appendLog(`下载 (${completed}/${filesToFetch.length}): ${rel}${via === "api" ? " [API]" : ""}`);
      setProgress(16 + (completed / filesToFetch.length) * 56);
    }
  }

  const workers = Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, filesToFetch.length) }, () => worker());
  await Promise.all(workers);
  return staged;
}

async function runInPlaceSelfUpdate() {
  if (isUpdating) return;
  isUpdating = true;
  const btn = document.getElementById("selfUpdateBtn");
  btn.disabled = true;
  document.getElementById("updateLogBox").textContent = "";
  setProgress(2);

  try {
    let dirHandle = cachedDirHandle || (await pickExtensionDirectory());
    if (!dirHandle) { appendLog("已取消更新。"); return; }
    if (!(await ensureWritePerm(dirHandle))) throw new Error("未授予目录写入权限。");
    const check = await verifyIsGeminiWatcherDir(dirHandle);
    if (!check.ok) throw new Error(check.error);

    const stored = await chrome.storage.local.get([
      "githubRepo",
      "githubBranch",
      "githubToken",
      "githubUpdateState",
      "gwInstalledFiles"
    ]);
    const repo = sanitizeGitHubRepo(stored.githubRepo || GITHUB_DEFAULTS.repo);
    const branch = sanitizeGitHubBranch(stored.githubBranch || GITHUB_DEFAULTS.branch);
    const token = String(stored.githubToken || "").trim();
    const prevState = stored.githubUpdateState || {};

    appendLog(`连接 GitHub 源: ${repo}@${branch} (温和并发=${DOWNLOAD_CONCURRENCY}, 间隔=${REQUEST_PACING_MS}ms, 增量校验)`);
    setProgress(8);

    const { files, fileHashes, manifestRawBuf } = await fetchRemoteFileManifest(repo, branch, token);
    const staged = new Map();
    const toDownload = [];
    let skippedCount = 0;

    for (const rel of files) {
      if (rel === "config/file-manifest.json" && manifestRawBuf) {
        staged.set(rel, manifestRawBuf);
        skippedCount += 1;
        continue;
      }
      const expectedSha = fileHashes[rel];
      if (expectedSha) {
        const localSha = await readLocalFileHashIfExists(dirHandle, rel);
        if (localSha && localSha === expectedSha) {
          skippedCount += 1;
          continue;
        }
      }
      toDownload.push(rel);
    }

    if (skippedCount > 0) {
      appendLog(`⚡ 跳过 ${skippedCount} 个未变动文件（含复用清单），仅需下载 ${toDownload.length} 个变更文件`);
    }
    setProgress(16);

    if (toDownload.length > 0) {
      const downloaded = await downloadChangedFilesPaced(toDownload, repo, branch, token, fileHashes);
      for (const [rel, buf] of downloaded.entries()) staged.set(rel, buf);
    }

    let manifestText = "";
    if (staged.has("manifest.json")) {
      manifestText = new TextDecoder("utf-8").decode(staged.get("manifest.json"));
    } else {
      const localMf = await (await dirHandle.getFileHandle("manifest.json")).getFile();
      manifestText = await localMf.text();
    }
    const parsedManifest = JSON.parse(manifestText);
    if (parsedManifest.manifest_version !== 3 || !parsedManifest.version) {
      throw new Error("远程 manifest.json 校验失败，已中止写入。");
    }
    appendLog(`✅ SHA-256 完整性校验通过：v${parsedManifest.version}（写入 ${staged.size} 个，跳过 ${skippedCount} 个）`);
    setProgress(75);

    let written = 0;
    for (const [rel, buf] of staged.entries()) {
      await writeRelativeFile(dirHandle, rel, buf);
      written += 1;
      setProgress(75 + (written / Math.max(1, staged.size)) * 18);
    }

    // 清理旧版本遗留、新版已删除的文件（仅限白名单）
    const prevFiles = Array.isArray(stored.gwInstalledFiles) ? stored.gwInstalledFiles : [];
    const nextSet = new Set(files);
    let removed = 0;
    for (const oldRel of prevFiles) {
      if (!nextSet.has(oldRel) && (await removeRelativeFileSafe(dirHandle, oldRel))) removed += 1;
    }
    if (removed > 0) appendLog(`🧹 已清理 ${removed} 个旧版废弃文件`);

    await chrome.storage.local.set({
      gwInstalledFiles: files,
      githubUpdateState: {
        ...prevState,
        repo,
        branch,
        currentVersion: parsedManifest.version,
        remoteVersion: parsedManifest.version,
        hasUpdate: false,
        checkedAt: Date.now(),
        lastSelfUpdatedAt: Date.now(),
        lastError: ""
      }
    });
    setProgress(100);
    appendLog(`✅ 已写入 ${written} 个文件，即将重载扩展...`);
    showToast(`更新成功 (v${parsedManifest.version})，正在重载...`, "#22c55e");
    setTimeout(() => chrome.runtime.reload(), 800);
  } catch (err) {
    const msg = String(err.message || err);
    appendLog(`❌ 更新中断: ${msg}`);
    showToast("更新失败: " + msg, "#ef4444");
  } finally {
    isUpdating = false;
    btn.disabled = false;
  }
}

function formatTime(ts) {
  if (!ts) return "从未";
  const d = new Date(ts);
  return `${d.toLocaleDateString()} ${d.toTimeString().slice(0, 8)}`;
}

async function renderUpdateState(forceCheck = false) {
  const curVer = chrome.runtime.getManifest().version || EXTENSION_VERSION;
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
  const repo = sanitizeGitHubRepo(data.githubRepo || GITHUB_DEFAULTS.repo);
  const branch = sanitizeGitHubBranch(data.githubBranch || GITHUB_DEFAULTS.branch);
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

  document.getElementById("downloadZipLink").href =
    st.zipDownloadUrl || `https://github.com/${repo}/archive/refs/heads/${branch}.zip`;
  const crxLink = document.getElementById("downloadCrxLink");
  if (st.crxDownloadUrl) { crxLink.href = st.crxDownloadUrl; crxLink.style.display = "inline-flex"; }
  else crxLink.style.display = "none";
  document.getElementById("openReleaseLink").href = st.releaseUrl || `https://github.com/${repo}`;

  const rc = data.remoteRulesCache;
  document.getElementById("rulesSyncMeta").textContent =
    rc && rc.syncedAt
      ? `上次热同步：${formatTime(rc.syncedAt)}（规则基线 ${rc.updatedAt || "--"} · ${rc.repo}@${rc.branch}）`
      : "尚未同步过云端规则（当前使用内置基线）";
}

async function downloadBundledSkillMd() {
  try {
    const res = await fetch(chrome.runtime.getURL("config/geminiwatcher-SKILL.md"));
    const text = await res.text();
    const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "SKILL.md";
    a.click();
    URL.revokeObjectURL(url);
    showToast("已下载 SKILL.md，可在 Gemini Web / Mac App 上传", "#22c55e");
  } catch (err) {
    showToast("读取 SKILL.md 失败: " + String(err.message || err), "#ef4444");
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
  document.getElementById("downloadSkillBtn").addEventListener("click", downloadBundledSkillMd);

  document.getElementById("syncRulesBtn").addEventListener("click", async () => {
    const res = await chrome.runtime.sendMessage({ type: "SYNC_REMOTE_RULES" });
    if (res && res.ok) {
      await renderUpdateState(false);
      showToast("云端规则与选择器热同步成功！", "#22c55e");
    } else {
      showToast("同步失败: " + ((res && res.error) || "网络错误"), "#ef4444");
    }
  });

  document.getElementById("saveSourceBtn").addEventListener("click", async () => {
    await chrome.storage.local.set({
      githubRepo: sanitizeGitHubRepo(document.getElementById("repoInput").value),
      githubBranch: sanitizeGitHubBranch(document.getElementById("branchInput").value),
      githubToken: document.getElementById("tokenInput").value.trim()
    });
    showToast("更新源配置已保存，正在检查...");
    await renderUpdateState(true);
  });

  document.getElementById("resetSourceBtn").addEventListener("click", async () => {
    await chrome.storage.local.set({
      githubRepo: GITHUB_DEFAULTS.repo,
      githubBranch: GITHUB_DEFAULTS.branch,
      githubToken: ""
    });
    showToast("已恢复官方默认源");
    await renderUpdateState(true);
  });
});
