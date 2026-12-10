#!/usr/bin/env node
/**
 * GeminiWatcher v2.0.0 Automated Verification & Unit Test Suite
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
    assert.ok(safePathRx.test(rel), `File path rejected by updater allowlist: ${rel}`);
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `Missing file listed in file-manifest.json: ${rel}`);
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
      `popup.js references #${id} which is missing from popup.html`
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
      `updater.js references #${id} which is missing from updater.html`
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

test("compareVersions handles semver properly", () => {
  assert.strictEqual(GW.compareVersions("2.0.0", "1.2.4"), 1);
  assert.strictEqual(GW.compareVersions("v2.0.1", "2.0.0"), 1);
  assert.strictEqual(GW.compareVersions("2.0.0", "2.0.0"), 0);
  assert.strictEqual(GW.compareVersions("1.9.9", "2.0.0"), -1);
  assert.strictEqual(GW.compareVersions("2.10.0", "2.2.0"), 1);
});

test("migrateConfig smoothly upgrades legacy v1.2.4 config to v2.0.0", () => {
  const legacy = {
    enabled: true,
    activePresetId: "gms_v95_m0",
    migratedV121AutoApprove: true,
    migratedV122Blacklist: true,
    migratedV123DeadlockCompaction: true,
    migratedV124UserReviewModal: true,
    stalledSec: 90
  };
  const { config, patch } = GW.migrateConfig(legacy);
  assert.strictEqual(config.stalledSec, 90);
  assert.strictEqual(config.userTypingGuardEnabled, true);
  assert.strictEqual(config.githubRepo, "chunlan1995/GeminiWatcher");
  assert.strictEqual(config.migratedV200Core, true);
  assert.strictEqual(patch.migratedV200Core, true);
});

test("mergeRemoteRules preserves fallbacks and validates remote JSON", () => {
  const merged = GW.mergeRemoteRules(remoteRules);
  assert.ok(merged.selectors.editor.length >= 3);
  const custom = GW.mergeRemoteRules({
    selectors: {
      sendButton: ["button.new-gemini-send", 12345, ""],
      unknownKey: ["foo"]
    },
    extraCompactionKeywords: ["正在压缩上下文测试"]
  });
  assert.strictEqual(custom.selectors.sendButton[0], "button.new-gemini-send");
  assert.ok(custom.selectors.sendButton.includes("button.send-button"));
  assert.strictEqual(custom.selectors.unknownKey, undefined);
  assert.deepStrictEqual(custom.extraCompactionKeywords, ["正在压缩上下文测试"]);
});

test("detectUserVerificationPrompt supports custom /regex/flags (fixed v1.2.4 bug)", () => {
  const hit = GW.detectUserVerificationPrompt(
    "已完成构建，请确认截图是否符合要求。",
    "/请确认截图/i"
  );
  assert.ok(hit && hit.matched === "请确认截图");

  const exempted = GW.detectUserVerificationPrompt(
    "构建成功，无需人工确认，继续执行。",
    "请确认"
  );
  assert.ok(exempted && exempted.exemptedBy);
});

test("isModelReplySystemError avoids false positives on normal model prose", () => {
  assert.strictEqual(
    GW.isModelReplySystemError("I fixed the network error in the socket handler.", false),
    false
  );
  assert.strictEqual(
    GW.isModelReplySystemError("Something went wrong. Please try again.", false),
    true
  );
  assert.strictEqual(
    GW.isModelReplySystemError("出了点问题，请稍后重试。", false),
    true
  );
  assert.strictEqual(
    GW.isModelReplySystemError("Network error while generating response", true),
    true
  );
});

test("classifyApprovalLabel respects priority modes and rejects negative labels", () => {
  const always = GW.classifyApprovalLabel("始终允许", "always_first");
  const once = GW.classifyApprovalLabel("允许一次", "always_first");
  assert.ok(always.score > once.score);

  const oncePref = GW.classifyApprovalLabel("Allow once", "once_first");
  const alwaysPref = GW.classifyApprovalLabel("Always allow", "once_first");
  assert.ok(oncePref.score > alwaysPref.score);

  assert.strictEqual(GW.classifyApprovalLabel("拒绝并取消", "always_first"), null);
});

test("checkApprovalBlacklist catches keywords and /regex/i patterns", () => {
  const kHit = GW.checkApprovalBlacklist(
    "Execute tool delete_file on path src/main.cpp",
    GW.DEFAULT_APPROVAL_BLACKLIST_GENERAL
  );
  assert.strictEqual(kHit.blocked, true);
  assert.strictEqual(kHit.matched, "delete_file");

  const rHit = GW.checkApprovalBlacklist(
    "Running DROP DATABASE prod_db",
    "/drop\\s+database/i"
  );
  assert.strictEqual(rHit.blocked, true);

  const safe = GW.checkApprovalBlacklist(
    "Read file src/utils.cpp lines 1-50",
    GW.DEFAULT_APPROVAL_BLACKLIST_GENERAL
  );
  assert.strictEqual(safe.blocked, false);
});

test("evaluateScopedBranchRules respects code_only, strip_code, and excludePattern", () => {
  const md = "修复了之前的报错，现在 Build succeeded，0 Error(s)。\n```cpp\n// ... 省略其余代码\n```";
  const scoped = GW.buildScopedTextsFromRawMarkdown(md);
  const res = GW.evaluateScopedBranchRules(scoped, GW.GENERAL_BRANCH_RULES, 2, 5);
  assert.ok(res.exempted.some((e) => e.ruleName === "报错/异常原地修复"));
  assert.ok(res.match && res.match.ruleName === "反偷懒省略追责补全");
});

test("buildSessionHandoffSummary formats clear continuation prompt", () => {
  const summary = GW.buildSessionHandoffSummary({
    reason: "主动换窗续接",
    url: "https://gemini.google.com/app/abc123",
    presetName: "测试专案",
    mode: "queue",
    queueText: "第一步：清理代码\n---\n第二步：联机测试",
    queueIndex: 1,
    estTokens: 98000,
    lastSentPrompt: "请完成第一步",
    latestModelPreview: "第一步已全部通过"
  });
  assert.ok(summary.includes("主动换窗续接"));
  assert.ok(summary.includes("第 2/2 步"));
  assert.ok(summary.includes("98k Tokens"));
  assert.ok(summary.includes("第二步：联机测试"));
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
