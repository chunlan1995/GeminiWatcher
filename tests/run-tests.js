#!/usr/bin/env node
/**
 * GeminiWatcher v2.1.0 Automated Verification & Unit Test Suite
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

console.log("\n=== 1. Manifest, File Manifest & Syntax Integrity ===");

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const fileManifest = JSON.parse(
  fs.readFileSync(path.join(ROOT, "config/file-manifest.json"), "utf8")
);
const remoteRules = JSON.parse(
  fs.readFileSync(path.join(ROOT, "config/remote-rules.json"), "utf8")
);

test("manifest.json & config/file-manifest.json versions match", () => {
  assert.strictEqual(manifest.manifest_version, 3);
  assert.strictEqual(manifest.version, fileManifest.version);
});

test("every file in config/file-manifest.json exists on disk and passes updater allowlist", () => {
  assert.ok(Array.isArray(fileManifest.files) && fileManifest.files.length >= 10);
  const safePathRx =
    /^(manifest\.json|README\.md|src\/[a-zA-Z0-9_.-]+|config\/[a-zA-Z0-9_.-]+|icons\/[a-zA-Z0-9_.-]+)$/;
  for (const rel of fileManifest.files) {
    assert.ok(safePathRx.test(rel), `Rejected by updater allowlist: ${rel}`);
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing file: ${rel}`);
  }
});

test("all JavaScript source files have valid syntax", () => {
  const jsFiles = [
    "src/presets.js",
    "src/injected.js",
    "src/background.js",
    "src/content.js",
    "src/popup.js",
    "src/updater.js"
  ];
  for (const rel of jsFiles) {
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    new vm.Script(code, { filename: rel });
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
    assert.ok(
      html.includes(`id="${id}"`) || html.includes(`id='${id}'`),
      `popup.js references #${id} missing from popup.html`
    );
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
    assert.ok(
      html.includes(`id="${id}"`) || html.includes(`id='${id}'`),
      `updater.js references #${id} missing from updater.html`
    );
  }
});

console.log("\n=== 2. Core Logic Unit Tests (src/presets.js) ===");

const sandbox = { globalThis: {} };
sandbox.globalThis = sandbox;
vm.runInNewContext(
  fs.readFileSync(path.join(ROOT, "src/presets.js"), "utf8"),
  sandbox,
  { filename: "src/presets.js" }
);
const GW = sandbox.GW_SHARED;

test("EXTENSION_VERSION matches manifest.json", () => {
  assert.strictEqual(GW.EXTENSION_VERSION, manifest.version);
});

test("normalizeMountTools migrates legacy string list and deduplicates", () => {
  const list = JSON.parse(
    JSON.stringify(
      GW.normalizeMountTools([], "@GitHub MCP Server, Google Drive, github mcp server")
    )
  );
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list[0], { name: "GitHub MCP Server", enabled: true });
  assert.deepStrictEqual(list[1], { name: "Google Drive", enabled: true });

  const toggled = GW.normalizeMountTools([
    { name: "@GitHub", enabled: false },
    { name: "Drive", enabled: true }
  ]);
  assert.strictEqual(toggled[0].name, "GitHub");
  assert.strictEqual(toggled[0].enabled, false);
});

test("detectContinuePrompt triggers on explicit continue requests only", () => {
  const hit1 = GW.detectContinuePrompt("第一部分已完成，如果没问题请回复「继续」以继续生成。");
  assert.strictEqual(hit1.matched, true);

  const hit2 = GW.detectContinuePrompt("Part 1 done. Please type \"continue\" to proceed.");
  assert.strictEqual(hit2.matched, true);

  const multiChoice = GW.detectContinuePrompt(
    "目前有两种方案：方案A 使用 Redis，方案B 使用 SQLite，请选择一种后回复继续。"
  );
  assert.strictEqual(multiChoice.matched, false);

  const normalDone = GW.detectContinuePrompt("代码已全部修复并通过所有单元测试。");
  assert.strictEqual(normalDone.matched, false);
});

test("parseOptionAnalysisResponse parses fenced, noisy, trailing-comma, multi-block, and alternate-key JSON cleanly", () => {
  const fenced = '```json\n{"needsContinueOnly":false,"summary":"请选择架构方案","options":[{"label":"采用方案 A","reply":"请按方案 A 落地实现","recommended":true},{"label":"先写测试","reply":"先补充单元测试"}]}\n```';
  const parsed = GW.parseOptionAnalysisResponse(fenced);
  assert.ok(parsed);
  assert.strictEqual(parsed.needsContinueOnly, false);
  assert.strictEqual(parsed.summary, "请选择架构方案");
  assert.strictEqual(parsed.options.length, 2);
  assert.strictEqual(parsed.options[0].recommended, true);

  // 模拟 Gemini DOM 中 code-block 拼接 "JSONCopy code" + 尾随逗号
  const noisyCodeBlock =
    'JSONCopy code\n{"needsContinueOnly": false, "summary": "确认下一步", "options": [{"label": "继续实现", "reply": "请继续完成剩余模块", "recommended": true,}, {"label": "先看差异", "reply": "先展示改动 diff",}],}';
  const parsedNoisy = GW.parseOptionAnalysisResponse(noisyCodeBlock);
  assert.ok(parsedNoisy && parsedNoisy.options.length === 2);
  assert.strictEqual(parsedNoisy.options[0].reply, "请继续完成剩余模块");

  // 模拟正文含无关 {foo} 括号 + 真实 JSON 块 + 备选字段名 choices/title/content
  const multiBrace =
    '前文提到变量 {foo} 后输出分析：\n{"summary": "选择部署方式", "choices": [{"title": "Docker 部署", "content": "使用 Docker Compose 一键启动"}, {"title": "本地运行", "content": "直接本机 Node 启动"}]}';
  const parsedMulti = GW.parseOptionAnalysisResponse(multiBrace);
  assert.ok(parsedMulti && parsedMulti.options.length === 2);
  assert.strictEqual(parsedMulti.options[0].label, "Docker 部署");
  assert.strictEqual(parsedMulti.options[1].reply, "直接本机 Node 启动");

  // 模拟直接返回顶层数组
  const arrOnly = '[{"label":"确认通过","reply":"没问题，按这个方案推进"},{"label":"补充测试","reply":"请先补单测"}]';
  const parsedArr = GW.parseOptionAnalysisResponse(arrOnly);
  assert.ok(parsedArr && parsedArr.options.length === 2);

  // 模拟字符串数组
  const strArr = '{"options": ["按方案一继续", "先优化性能"]}';
  const parsedStrArr = GW.parseOptionAnalysisResponse(strArr);
  assert.ok(parsedStrArr && parsedStrArr.options.length === 2);
  assert.strictEqual(parsedStrArr.options[0].reply, "按方案一继续");

  const contOnly = GW.parseOptionAnalysisResponse('{"needsContinueOnly": true, "summary": "等待继续", "options": []}');
  assert.strictEqual(contOnly.needsContinueOnly, true);
  assert.strictEqual(contOnly.options.length, 0);
});

test("extractLocalFallbackOptions extracts numbered or plan options cleanly", () => {
  const sample = "我们可以考虑以下实现：\n方案A：轻量内存缓存实现\n方案B：持久化 SQLite 存储\n请告诉我你的偏好。";
  const res = GW.extractLocalFallbackOptions(sample);
  assert.ok(res && res.options.length === 2);
  assert.ok(res.options[0].label.includes("方案 A"));
});

test("compareVersions handles semver properly", () => {
  assert.strictEqual(GW.compareVersions("2.1.0", "2.0.0"), 1);
  assert.strictEqual(GW.compareVersions("2.1.0", "2.1.0"), 0);
  assert.strictEqual(GW.compareVersions("1.9.9", "2.1.0"), -1);
});

test("mergeRemoteRules preserves fallbacks and validates remote JSON", () => {
  const merged = GW.mergeRemoteRules(remoteRules);
  assert.ok(merged.selectors.composerAnchor.length >= 3);
  assert.ok(merged.selectors.editor.length >= 3);
});

test("isModelReplySystemError avoids false positives on normal model prose", () => {
  assert.strictEqual(
    GW.isModelReplySystemError("I fixed the network error in the handler.", false),
    false
  );
  assert.strictEqual(
    GW.isModelReplySystemError("Something went wrong. Please try again.", false),
    true
  );
});

test("classifyApprovalLabel and checkApprovalBlacklist work reliably", () => {
  const always = GW.classifyApprovalLabel("始终允许", "always_first");
  const once = GW.classifyApprovalLabel("允许一次", "always_first");
  assert.ok(always.score > once.score);
  assert.strictEqual(GW.classifyApprovalLabel("拒绝", "always_first"), null);

  const blk = GW.checkApprovalBlacklist(
    "Call tool delete_file on main.cpp",
    GW.DEFAULT_APPROVAL_BLACKLIST_GENERAL
  );
  assert.strictEqual(blk.blocked, true);
});

test("isEmptyOrDotsOnlyText distinguishes loading dots/placeholders from real output", () => {
  assert.strictEqual(GW.isEmptyOrDotsOnlyText(""), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("..."), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("…"), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("Gemini said\n..."), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("Show thinking ···"), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("正在思考..."), true);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("好的，我来帮你修复这个问题。"), false);
  assert.strictEqual(GW.isEmptyOrDotsOnlyText("Here is the fix."), false);
});

test("buildDeadlockRescuePrompt constructs clean continuation prompt with context", () => {
  const prompt = GW.buildDeadlockRescuePrompt({
    convUrl: "https://gemini.google.com/app/abc123",
    recentTurns: [
      { role: "user", text: "帮我重构登录模块" },
      { role: "model", text: "已完成鉴权中间件，接下来需要更新路由。" }
    ],
    stuckUserPrompt: "继续更新路由并补单测",
    reason: "刷新后仍卡在点点点"
  });
  assert.ok(prompt.includes("会话卡死自动续接"));
  assert.ok(prompt.includes("https://gemini.google.com/app/abc123"));
  assert.ok(prompt.includes("已完成鉴权中间件"));
  assert.ok(prompt.includes("继续更新路由并补单测"));
});

test("migrateConfig populates v2.3.0-v2.5.0 anti-stuck & stream defaults for upgrading users", () => {
  const { config, patch } = GW.migrateConfig({
    migratedV210Simple: true,
    migratedV220Hydrogen: true
  });
  assert.strictEqual(config.dotsStalledSec, 75);
  assert.strictEqual(config.stalledSec, 120);
  assert.strictEqual(config.autoUnstickEnabled, true);
  assert.strictEqual(config.maxDeadlockStrikes, 2);
  assert.strictEqual(config.autoMigrateOnDeadlock, false);
  assert.strictEqual(config.migratedV230AntiStuck, true);
  assert.strictEqual(config.migratedV250StreamEngine, true);
  assert.strictEqual(patch.dotsStalledSec, 75);
  assert.strictEqual(patch.migratedV250StreamEngine, true);
});

test("injected.js tracks fetch streams via getReader() without response.clone() backpressure", () => {
  const injectedCode = fs
    .readFileSync(path.join(ROOT, "src/injected.js"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.strictEqual(
    injectedCode.includes(".clone("),
    false,
    "injected.js must not call response.clone() on fetch streams"
  );
  assert.strictEqual(
    injectedCode.includes("getReader"),
    true,
    "injected.js must wrap response.body.getReader() to monitor live fetch stream chunks & end"
  );
  assert.strictEqual(
    injectedCode.includes("UPSTREAM_CHUNK"),
    true,
    "injected.js must emit UPSTREAM_CHUNK events"
  );
  assert.strictEqual(
    injectedCode.includes("UPSTREAM_END"),
    true,
    "injected.js must emit UPSTREAM_END events"
  );
});

test("evaluateStreamHealth NEVER interrupts or auto-continues while fetch/XHR stream is actively receiving bytes", () => {
  const alive = GW.evaluateStreamHealth({
    activeStreams: 1,
    upstreamState: "STREAMING",
    streamBytes: 18400,
    msSinceStreamStart: 120000,
    msSinceLastStreamByte: 3000,
    msSinceLastDomProgress: 95000, // 隐藏思考中，DOM 正文 95 秒未增长但流仍在收包！
    msSinceLastThought: 95000,
    msSinceLastRpcActivity: 95000,
    stopButtonVisible: true,
    spinnerVisible: true,
    hasRealModelText: false,
    hasPendingUserTurn: true,
    dotsStalledSec: 75
  });
  assert.strictEqual(alive.status, "STREAM_ALIVE");
  assert.strictEqual(alive.shouldRecover, false);
  assert.strictEqual(alive.allowAutoContinue, false);
  assert.strictEqual(alive.allowOptionAnalyze, false);
});

test("evaluateStreamHealth waits patiently when RPC or thoughts are active during tool calls", () => {
  const toolWait = GW.evaluateStreamHealth({
    activeStreams: 1,
    upstreamState: "STREAMING",
    streamBytes: 0,
    msSinceStreamStart: 100000,
    msSinceLastStreamByte: 100000,
    msSinceLastDomProgress: 100000,
    msSinceLastThought: 100000,
    msSinceLastRpcActivity: 12000, // MCP/工具 RPC 12秒前活跃 -> 超时放宽至 toolStalledSec (360s)
    stopButtonVisible: true,
    spinnerVisible: true,
    hasRealModelText: false,
    dotsStalledSec: 75,
    toolStalledSec: 360
  });
  assert.strictEqual(toolWait.status, "STREAM_WAITING");
  assert.strictEqual(toolWait.shouldRecover, false);
  assert.strictEqual(toolWait.limitSec, 360);
});

test("evaluateStreamHealth flags zombie open stream only after sustained zero bytes & zero DOM progress", () => {
  const zombie = GW.evaluateStreamHealth({
    activeStreams: 1,
    upstreamState: "STREAMING",
    streamBytes: 0,
    msSinceStreamStart: 85000,
    msSinceLastStreamByte: 85000,
    msSinceLastDomProgress: 85000,
    msSinceLastThought: 85000,
    msSinceLastRpcActivity: 85000,
    stopButtonVisible: true,
    hasRealModelText: false,
    dotsStalledSec: 75
  });
  assert.strictEqual(zombie.status, "STREAM_ZOMBIE");
  assert.strictEqual(zombie.shouldRecover, true);
  assert.strictEqual(zombie.allowAutoContinue, false);
});

test("evaluateStreamHealth allows auto-continue ONLY when stream is closed, stop hidden, no spinner, and real reply exists", () => {
  const ready = GW.evaluateStreamHealth({
    activeStreams: 0,
    upstreamState: "COMPLETED",
    msSinceLastStreamEnd: 6000,
    stopButtonVisible: false,
    spinnerVisible: false,
    hasRealModelText: true,
    hasPendingUserTurn: false,
    hasPageError: false,
    isCompacting: false,
    userTurns: 3,
    modelTurns: 3
  });
  assert.strictEqual(ready.status, "IDLE_READY");
  assert.strictEqual(ready.allowAutoContinue, true);
  assert.strictEqual(ready.allowOptionAnalyze, true);
  assert.strictEqual(ready.shouldRecover, false);

  // 流已彻底关闭且停留在空/点点点超过稳定阈值 -> DEAD_EMPTY
  const deadEmpty = GW.evaluateStreamHealth({
    activeStreams: 0,
    upstreamState: "COMPLETED",
    msSinceLastStreamEnd: 10000,
    msSinceLastDomProgress: 42000,
    msSinceLastThought: 42000,
    msSinceLastRpcActivity: 42000,
    stopButtonVisible: false,
    spinnerVisible: true,
    hasRealModelText: false,
    hasPendingUserTurn: true,
    userTurns: 4,
    modelTurns: 3,
    dotsStalledSec: 75
  });
  assert.strictEqual(deadEmpty.status, "DEAD_EMPTY");
  assert.strictEqual(deadEmpty.shouldRecover, true);
  assert.strictEqual(deadEmpty.allowAutoContinue, false);
});

test("per-session config binding isolates mountTools & switches strictly by conversation ID", () => {
  const keyA = GW.makeSessionKey("convA123", 10);
  const keyB = GW.makeSessionKey("convB456", 11);
  assert.strictEqual(keyA, "conv:convA123");
  assert.strictEqual(keyB, "conv:convB456");

  let map = {};
  map = GW.upsertSessionConfig(
    map,
    keyA,
    {
      mountTools: [{ name: "GitHub MCP Server", enabled: true }],
      autoContinueEnabled: true,
      optionAnalyzerEnabled: true,
      autoApproveTools: true
    },
    { convId: "convA123", title: "Coding Chat" }
  );

  const cfgA = JSON.parse(JSON.stringify(GW.extractSessionConfig(map, keyA)));
  const cfgB = JSON.parse(JSON.stringify(GW.extractSessionConfig(map, keyB)));

  assert.strictEqual(cfgA.mountTools.length, 1);
  assert.strictEqual(cfgA.mountTools[0].name, "GitHub MCP Server");
  assert.strictEqual(cfgA.autoContinueEnabled, true);
  assert.strictEqual(cfgA.optionAnalyzerEnabled, true);
  assert.strictEqual(cfgA.autoApproveTools, true);

  // 会话 B 必须完全隔离，零污染
  assert.strictEqual(cfgB.mountTools.length, 0);
  assert.strictEqual(cfgB.autoContinueEnabled, false);
  assert.strictEqual(cfgB.optionAnalyzerEnabled, false);
  assert.strictEqual(cfgB.autoApproveTools, false);

  // resolveEffectiveConfig 仅应用目标会话字段 + 保留全局设置
  const effB = GW.resolveEffectiveConfig({ dotsStalledSec: 60, autoContinueEnabled: true }, cfgB);
  assert.strictEqual(effB.dotsStalledSec, 60);
  assert.strictEqual(effB.autoContinueEnabled, false);
  assert.strictEqual(effB.mountTools.length, 0);
});

test("promoteDraftSessionConfig promotes draft tab config to new convId without overwriting existing conv", () => {
  const draftKey = GW.makeSessionKey("", 42);
  let map = GW.upsertSessionConfig({}, draftKey, {
    mountTools: [{ name: "Google Drive", enabled: true }],
    autoContinueEnabled: true
  });

  const { sessionConfigs: afterNew, promoted } = GW.promoteDraftSessionConfig(
    map,
    42,
    "newConv789",
    "New Chat"
  );
  assert.strictEqual(promoted, true);
  assert.strictEqual(draftKey in afterNew, false);
  const newCfg = GW.extractSessionConfig(afterNew, "conv:newConv789");
  assert.strictEqual(newCfg.mountTools.length, 1);
  assert.strictEqual(newCfg.mountTools[0].name, "Google Drive");
  assert.strictEqual(newCfg.autoContinueEnabled, true);

  // 若目标会话已存在，草稿提升绝不覆盖目标会话配置
  let map2 = GW.upsertSessionConfig(afterNew, draftKey, {
    mountTools: [{ name: "OtherTool", enabled: true }]
  });
  const { sessionConfigs: afterExisting, promoted: promoted2 } =
    GW.promoteDraftSessionConfig(map2, 42, "newConv789", "Existing");
  assert.strictEqual(promoted2, false);
  assert.strictEqual(
    GW.extractSessionConfig(afterExisting, "conv:newConv789").mountTools[0].name,
    "Google Drive"
  );
});

test("migrateConfig v2.4.0 moves legacy mountTools into knownMountToolNames without polluting sessions", () => {
  const { config, patch } = GW.migrateConfig({
    migratedV210Simple: true,
    migratedV220Hydrogen: true,
    migratedV230AntiStuck: true,
    mountTools: [{ name: "GitHub MCP Server", enabled: true }]
  });
  const known = JSON.parse(JSON.stringify(config.knownMountToolNames));
  assert.deepStrictEqual(known, ["GitHub MCP Server"]);
  assert.strictEqual(config.migratedV240PerSession, true);
  assert.strictEqual(patch.migratedV240PerSession, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(config.sessionConfigs)), {});
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
