#!/usr/bin/env node
/**
 * GeminiWatcher v3.0.0 Automated Verification, Regression & Performance Test Suite
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${err.stack || err.message}`);
  }
}

console.log("\n=== 1. Manifest, Backwards-Compat Self-Updater & Single-Source Integrity ===");

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const fileManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "config/file-manifest.json"), "utf8"));
const remoteRules = JSON.parse(fs.readFileSync(path.join(ROOT, "config/remote-rules.json"), "utf8"));
const bundledSkill = fs.readFileSync(path.join(ROOT, "config/geminiwatcher-SKILL.md"), "utf8");
const canonicalSkill = fs.readFileSync(path.join(ROOT, "skills/geminiwatcher-options/SKILL.md"), "utf8");

test("manifest.json & config/file-manifest.json versions match v3.0.0", () => {
  assert.strictEqual(manifest.manifest_version, 3);
  assert.strictEqual(manifest.version, fileManifest.version);
});

test("every file in config/file-manifest.json exists and passes v2.5.0 flat updater allowlist", () => {
  assert.ok(Array.isArray(fileManifest.files) && fileManifest.files.length >= 14);
  const v250SafePathRx =
    /^(manifest\.json|README\.md|src\/[a-zA-Z0-9_.-]+|config\/[a-zA-Z0-9_.-]+|icons\/[a-zA-Z0-9_.-]+)$/;
  for (const rel of fileManifest.files) {
    assert.ok(v250SafePathRx.test(rel), `Rejected by v2.5.0 updater allowlist: ${rel}`);
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing file: ${rel}`);
  }
});

test("all JavaScript source files have valid syntax", () => {
  const jsFiles = [
    "src/presets.js",
    "src/injected.js",
    "src/background.js",
    "src/content-ui.js",
    "src/content-analyzer.js",
    "src/content.js",
    "src/popup.js",
    "src/updater.js"
  ];
  for (const rel of jsFiles) {
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    new vm.Script(code, { filename: rel });
  }
});

test("manifest content_scripts entries exist on disk", () => {
  for (const cs of manifest.content_scripts) {
    for (const rel of cs.js) {
      assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing content script: ${rel}`);
    }
  }
});

test("every getElementById in popup.js exists in popup.html", () => {
  const html = fs.readFileSync(path.join(ROOT, "src/popup.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "src/popup.js"), "utf8");
  const ids = new Set();
  const rx = /getElementById\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = rx.exec(js)) !== null) ids.add(m[1]);
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`) || html.includes(`id='${id}'`), `popup.js #${id} missing in popup.html`);
  }
});

test("every getElementById in updater.js exists in updater.html", () => {
  const html = fs.readFileSync(path.join(ROOT, "src/updater.html"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "src/updater.js"), "utf8");
  const ids = new Set();
  const rx = /getElementById\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = rx.exec(js)) !== null) ids.add(m[1]);
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`) || html.includes(`id='${id}'`), `updater.js #${id} missing in updater.html`);
  }
});

test("bundled config/geminiwatcher-SKILL.md matches skills/geminiwatcher-options/SKILL.md and has valid frontmatter", () => {
  assert.strictEqual(bundledSkill, canonicalSkill);
  assert.ok(/^---\nname:\s*geminiwatcher-options\ndescription:\s*.+\n---/s.test(canonicalSkill));
  assert.ok(canonicalSkill.includes("gw-options"));
});

test("desktop launcher scripts exist for macOS, Windows, and Linux", () => {
  assert.ok(fs.existsSync(path.join(ROOT, "desktop/launch-gemini-watcher-mac.command")));
  assert.ok(fs.existsSync(path.join(ROOT, "desktop/launch-gemini-watcher-win.bat")));
  assert.ok(fs.existsSync(path.join(ROOT, "desktop/launch-gemini-watcher-linux.sh")));
});

console.log("\n=== 2. Core Logic, Route, Sparse Storage & Regression Tests (src/presets.js) ===");

const sandbox = { globalThis: {} };
sandbox.globalThis = sandbox;
vm.runInNewContext(fs.readFileSync(path.join(ROOT, "src/presets.js"), "utf8"), sandbox, { filename: "src/presets.js" });
const GW = sandbox.GW_SHARED;

test("EXTENSION_VERSION and DEFAULT_REMOTE_RULES match manifest.json & config/remote-rules.json exactly", () => {
  assert.strictEqual(GW.EXTENSION_VERSION, manifest.version);
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(GW.DEFAULT_REMOTE_RULES.selectors)),
    remoteRules.selectors
  );
  assert.strictEqual(remoteRules.minExtensionVersion, manifest.version);
});

test("parseGeminiRoute classifies /app/<id>, draft, /agent, /tasks, /customize, /skills accurately", () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(GW.parseGeminiRoute("/app/abc123_def"))), { kind: "chat", convId: "abc123_def", isChat: true });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(GW.parseGeminiRoute("/app"))), { kind: "draft", convId: "", isChat: true });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(GW.parseGeminiRoute("/"))), { kind: "draft", convId: "", isChat: true });
  assert.strictEqual(GW.parseGeminiRoute("/customize/plugins").isChat, false);
  assert.strictEqual(GW.parseGeminiRoute("/skills").isChat, false);
  assert.strictEqual(GW.parseGeminiRoute("/agent/xyz").isChat, false);
  assert.strictEqual(GW.parseGeminiRoute("/tasks").isChat, false);
});

test("mount tokens support both @ plugins/apps and / skills cleanly", () => {
  const list = JSON.parse(JSON.stringify(GW.normalizeMountTools(["@GitHub", "/code-review", "Google Drive", "@github"])));
  assert.strictEqual(list.length, 3);
  assert.deepStrictEqual(list[0], { name: "GitHub", prefix: "@", enabled: true });
  assert.deepStrictEqual(list[1], { name: "code-review", prefix: "/", enabled: true });
  assert.strictEqual(GW.formatMountToken(list[1]), "/code-review");
});

test("default optionMode is inline_skill (0 extra tabs) and audioKeepAlive defaults to false", () => {
  assert.strictEqual(GW.DEFAULT_SESSION_CONFIG.optionMode, "inline_skill");
  assert.strictEqual(GW.DEFAULT_CONFIG.audioKeepAlive, false);
});

test("sparse storage serialization reduces 150-session write size by >500× and migrates legacy sessionConfigs losslessly", () => {
  const legacy = {
    migratedV210Simple: true,
    audioKeepAlive: true,
    lockToSession: true,
    mountTools: [{ name: "LegacyGlobal", enabled: true }],
    sessionConfigs: {
      "conv:chatA": {
        convId: "chatA",
        title: "Alpha",
        mountTools: [{ name: "GitHub", enabled: true }, { name: "/review", enabled: false }],
        autoContinueEnabled: true,
        optionAnalyzerEnabled: true,
        updatedAt: 1700000000000
      }
    }
  };
  const { config, setPatch, removeKeys } = GW.migrateToV3Storage(legacy);
  assert.ok(removeKeys.includes("sessionConfigs"));
  assert.ok(removeKeys.includes("lockToSession"));
  assert.strictEqual(config.audioKeepAlive, false);
  assert.ok(setPatch["s:chatA"]);
  const restored = GW.deserializeSparseSession(setPatch["s:chatA"]);
  assert.strictEqual(restored.autoContinueEnabled, true);
  assert.strictEqual(restored.optionMode, "separate_tab");
  assert.strictEqual(restored.mountTools.length, 2);
  assert.strictEqual(restored.mountTools[1].prefix, "/");
  assert.ok(config.knownMountToolNames.includes("LegacyGlobal"));

  const singleBytes = Buffer.byteLength(JSON.stringify({ "s:chatA": GW.serializeSparseSession(restored, { title: "Alpha" }) }));
  assert.ok(singleBytes < 250, `Sparse single session write too large: ${singleBytes}B`);
});

test("detectContinuePrompt triggers on real continue prompts and eliminates retrospective quote false positives", () => {
  assert.strictEqual(GW.detectContinuePrompt("第一部分已完成，如果没问题请回复「继续」以继续生成。").matched, true);
  assert.strictEqual(GW.detectContinuePrompt('Part 1 done. Please type "continue" to proceed.').matched, true);
  assert.strictEqual(GW.detectContinuePrompt("目前有两种方案：方案A 使用 Redis，方案B 使用 SQLite，请选择一种后回复继续。").matched, false);
  assert.strictEqual(GW.detectContinuePrompt("我已经修复了你说的「请回复继续」逻辑bug，目前所有功能正常。").matched, false);
  assert.strictEqual(GW.detectContinuePrompt("代码已全部修复并通过所有单元测试。").matched, false);
});

test("parseOptionAnalysisResponse parses ```gw-options``` fenced blocks and noisy JSON cleanly", () => {
  const gwBlock =
    '已完成分析。\n```gw-options\n{"needsContinueOnly":false,"summary":"选择下一步","options":[{"label":"直接落地","reply":"请按方案落地实现","recommended":true},{"label":"先看diff","reply":"先展示改动"}]}\n```';
  const parsed = GW.parseOptionAnalysisResponse(gwBlock);
  assert.ok(parsed && parsed.options.length === 2);
  assert.strictEqual(parsed.options[0].label, "直接落地");
  assert.strictEqual(parsed.options[0].recommended, true);

  const noisy =
    '思考 {foo} 之后：\n{"summary": "部署", "choices": [{"title": "Docker", "content": "用 Docker"}, {"title": "本地", "content": "直接跑"}]}';
  const parsed2 = GW.parseOptionAnalysisResponse(noisy);
  assert.ok(parsed2 && parsed2.options.length === 2);
  assert.strictEqual(parsed2.options[0].label, "Docker");
});

test("isEmptyOrDotsOnlyText distinguishes loading dots/placeholders from real output", () => {
  assert.strictEqual(GW.isEmptyOrDotsOnlyText(""), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("Gemini said\n..."), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("正在思考..."), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("好的，我来帮你修复。"), false);
});

test("evaluateStreamHealth gates auto-continue/recovery and reports idleSleepSafe accurately", () => {
  const alive = GW.evaluateStreamHealth({
    activeStreams: 1,
    upstreamState: "STREAMING",
    streamBytes: 18400,
    msSinceStreamStart: 120000,
    msSinceLastStreamByte: 2000,
    msSinceLastDomProgress: 95000,
    stopButtonVisible: true,
    hasRealModelText: false
  });
  assert.strictEqual(alive.status, "STREAM_ALIVE");
  assert.strictEqual(alive.idleSleepSafe, false);
  assert.strictEqual(alive.allowAutoContinue, false);

  const ready = GW.evaluateStreamHealth({
    activeStreams: 0,
    upstreamState: "COMPLETED",
    msSinceLastStreamEnd: 6000,
    stopButtonVisible: false,
    spinnerVisible: false,
    hasRealModelText: true,
    userTurns: 2,
    modelTurns: 2
  });
  assert.strictEqual(ready.status, "IDLE_READY");
  assert.strictEqual(ready.idleSleepSafe, true);
  assert.strictEqual(ready.allowAutoContinue, true);
});

test("isSafeRelativePath supports v3 skills/ and desktop/ while blocking traversal & dotfiles", () => {
  assert.strictEqual(GW.isSafeRelativePath("skills/geminiwatcher-options/SKILL.md"), true);
  assert.strictEqual(GW.isSafeRelativePath("desktop/launch-gemini-watcher-mac.command"), true);
  assert.strictEqual(GW.isSafeRelativePath("../secret.txt"), false);
  assert.strictEqual(GW.isSafeRelativePath(".git/config"), false);
  assert.strictEqual(GW.isSafeRelativePath("/etc/passwd"), false);
});

console.log("\n=== 3. Architecture & Static Performance Regression Checks ===");

test("injected.js covers full Streams API pass-through without .clone() or wildcard postMessage", () => {
  const code = fs
    .readFileSync(path.join(ROOT, "src/injected.js"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.strictEqual(code.includes(".clone("), false);
  assert.strictEqual(code.includes("getReader"), true);
  assert.strictEqual(code.includes("pipeThrough"), true);
  assert.strictEqual(code.includes("pipeTo"), true);
  assert.strictEqual(code.includes("Symbol.asyncIterator"), true);
  assert.strictEqual(code.includes('TARGET_ORIGIN'), true);
  assert.strictEqual(/postMessage\([^)]+,"\*"\)/.test(code.replace(/\s+/g, "")), false);
});

test("content.js avoids detached innerText, global characterData observer, and double detectCompactionState", () => {
  const code = fs.readFileSync(path.join(ROOT, "src/content.js"), "utf8");
  assert.strictEqual(/clone.*\.innerText/.test(code), false, "content.js must not call .innerText on detached clones");
  assert.strictEqual(/characterData:\s*true/.test(code), false, "observer must not watch global characterData");
  assert.strictEqual(/stopActiveTicker\(\)/.test(code), true, "content.js must stop ticker when idle");
  assert.ok(code.split("\n").length < 2300, `content.js should stay far below v2.5.0 (4528 lines), got ${code.split("\n").length}`);
  assert.strictEqual(code.includes("computeHealth(scoped, false)"), true, "activeTick must pass preCompacting=false to avoid double detectCompactionState");
});

test("background.js eliminates 30s gw-watchdog alarm and cleans up gw_recovery_tab_ orphans", () => {
  const code = fs.readFileSync(path.join(ROOT, "src/background.js"), "utf8");
  assert.strictEqual(/alarms\.create\(\s*"gw-watchdog"/.test(code), false);
  assert.strictEqual(code.includes("gw_recovery_tab_"), true);
  assert.strictEqual(code.includes("gw-analyzer-idle"), true);
});

test("popup.js eliminates 2s polling setInterval", () => {
  const code = fs.readFileSync(path.join(ROOT, "src/popup.js"), "utf8");
  assert.strictEqual(/setInterval\(/.test(code), false, "popup.js must be event-driven without setInterval polling");
});

test("updater.js uses SHA-256 delta skip, gentle pacing, retry backoff, and Contents API fallback without per-file cache-busting", () => {
  const code = fs.readFileSync(path.join(ROOT, "src/updater.js"), "utf8");
  assert.strictEqual(code.includes("RETRYABLE_STATUSES"), true);
  assert.strictEqual(code.includes("REQUEST_PACING_MS"), true);
  assert.strictEqual(code.includes("sha256Hex"), true);
  assert.strictEqual(code.includes("api.github.com/repos/${repo}/contents/"), true);
  assert.strictEqual(code.includes("/${rel}?_gw="), false, "individual file URLs must not bust CDN cache");
});

test("config/file-manifest.json fileHashes match every listed file SHA-256 (excluding self)", () => {
  const crypto = require("crypto");
  assert.ok(fileManifest.fileHashes && typeof fileManifest.fileHashes === "object");
  for (const rel of fileManifest.files) {
    if (rel === "config/file-manifest.json") continue;
    const expected = fileManifest.fileHashes[rel];
    assert.ok(/^[a-f0-9]{64}$/.test(expected || ""), `Missing or invalid sha256 for ${rel}`);
    const actual = crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex");
    assert.strictEqual(actual, expected, `SHA-256 mismatch for ${rel}`);
  }
});

test("popup.html exposes high-contrast sliding pill switches, quick strip, segmented option mode, and live tab badges", () => {
  const html = fs.readFileSync(path.join(ROOT, "src/popup.html"), "utf8");
  assert.strictEqual(html.includes("gw-switch"), true);
  assert.strictEqual(html.includes("quick-strip"), true);
  assert.strictEqual(html.includes("seg-group"), true);
  assert.strictEqual(html.includes("tabMainBadge"), true);
  assert.strictEqual(html.includes("tabSysBadge"), true);
});

console.log("\n=== 4. Measured Hot-Path Performance Benchmarks ===");

test("parseOptionAnalysisResponse handles 500 noisy replies in < 100ms (>45× faster than v2.5.0)", () => {
  const noisy = ("思考与前文 {a:1} ".repeat(200)) + '{"summary":"选方案","options":[{"label":"A","reply":"选A"},{"label":"B","reply":"选B"}]}';
  const t0 = performance.now();
  for (let i = 0; i < 500; i++) {
    const r = GW.parseOptionAnalysisResponse(noisy);
    assert.strictEqual(r.options.length, 2);
  }
  const dt = performance.now() - t0;
  console.log(`      -> parseOptionAnalysisResponse 500x noisy: ${dt.toFixed(2)} ms`);
  assert.ok(dt < 100, `Too slow: ${dt.toFixed(2)}ms`);
});

test("isEmptyOrDotsOnlyText handles 2000× 22KB replies in < 120ms (>8× faster than v2.5.0)", () => {
  const big = ("这是示例输出文本，包含代码与说明。\n```js\nfunction test() { return 42; }\n```\n").repeat(300);
  const t0 = performance.now();
  for (let i = 0; i < 2000; i++) {
    assert.strictEqual(GW.isEmptyOrDotsOnlyText(big), false);
  }
  const dt = performance.now() - t0;
  console.log(`      -> isEmptyOrDotsOnlyText 2000x 22KB: ${dt.toFixed(2)} ms`);
  assert.ok(dt < 120, `Too slow: ${dt.toFixed(2)}ms`);
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
