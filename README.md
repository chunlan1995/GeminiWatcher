# GeminiWatcher v3.0.0

极速轻量、事件驱动、零额外后台标签页的 **Gemini Web & Gemini App** 增强插件。

## v3.0.0 核心升级
- **默认主会话附带 `gw-options` 选项块（零额外标签页）**
  - 开箱即用：主会话回复末尾附带极简 `gw-options` JSON 块，自动填充到输入框上方统一托盘（点选填入聊天框、`↗` 直接发送、`1~5` 快捷键填充、支持「展开/收起」）。
  - 配合内置 `SKILL.md` 上传至 Gemini 后，可勾选「我已上传 SKILL.md」，从此**免追加提示行、0 额外输入 token**。
  - 原先的独立 Hydrogen 分析页改为**按需拉起 + 闲置 5 分钟自动关闭释放内存**（仅在显式切换为「独立 Hydrogen 分析页」模式时启动）。
- **原生支持官方 Gemini App + 最新 Gemini Web**
  - `config/geminiwatcher-SKILL.md` / `skills/geminiwatcher-options/SKILL.md`：符合开放 Agent Skills 规范，可上传至 **Gemini Web / macOS App** 的 `Settings > Skills > Upload`（同步到 Windows / 移动端与 Gemini in Chrome 157+）。
  - 统一路由解析（`parseGeminiRoute`）：兼容 `/app/<id>`、`/app` 草稿、`/agent`、`/tasks`、`/customize`、`/skills`，非聊天页彻底休眠不污染会话配置。
  - 混合前置挂载：同时支持 **`@插件/应用/MCP`** 与 **`/技能`** 开关（点击仅切换开关，发送时自动前置）。
  - 独立桌面 App 窗口启动器：见 `desktop/`（`macOS` / `Windows` / `Linux`）。注：Chrome 137+ 官方品牌版忽略 `--load-extension`，首次需在 `chrome://extensions` 开发者模式加载一次；未品牌化的 Chromium 会自动加载。
- **事件驱动 & 100× 级核心路径优化**
  - **存储写放大降低 >1,000×**：单体 `sessionConfigs` 改为稀疏独立键 `s:<convId>` / `d:<tabId>` + `sessionIndex`（自动无损迁移旧版数据）。
  - **空闲态 0 轮询**：空闲无流时彻底停表，移除 `30s` `gw-watchdog` 闹钟、Popup `2s` 三连轮询与空闲常驻 WebAudio 振荡器。
  - **选项 JSON 解析提速 >300×**、**长文本点点点判空提速 >30×**。
  - **全流式 API 监听防误重发**：`src/injected.js` 透明透传 `getReader()` / `values()` / `[Symbol.asyncIterator]()` / `pipeThrough()` / `pipeTo()`（零 `clone()` / 零背压），并收窄 `postMessage` 至 `location.origin`。
  - **修复已知 Bug**：修复复盘/引用「请回复继续」误触发、移除分离节点 `.innerText` 与双重深拷贝、修复 Popup 防抖期覆写用户输入、清理 `gw_recovery_tab_*` 孤儿快照。
- **GitHub 并发自更新（免 `git pull`）**
  - 6 并发下载池 + 私有库 Token 透传 `raw.githubusercontent.com` + 旧版废弃文件自动清理 + 兼容 `v2.5.0` 原地无缝升级到 `v3.0.0`。

## 安装与使用
1. **Chrome / Edge 扩展**：下载 Release ZIP 解压（或 `git clone`）→ 打开 `chrome://extensions` 开启开发者模式 →「加载已解压的扩展程序」选择仓库根目录。
2. **从 `v2.5.0` 升级**：打开控制台 →「更新」→ 一键原地更新并自动重载（无需 `git pull`）。
3. **装入官方 Gemini App**：在控制台或自更新中心点击「下载 SKILL.md」→ 打开 Gemini Web / Mac App 的 `Settings > Skills > Upload` 上传即可。
4. **独立桌面 App 窗口**：运行 `desktop/` 目录下对应系统脚本（或在浏览器菜单将 `gemini.google.com` 安装为应用 / PWA）。

## 本地验证
```bash
node tests/run-tests.js
```
