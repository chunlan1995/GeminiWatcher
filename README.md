# GeminiWatcher

**GeminiWatcher** 是一个基于 Chrome Manifest V3 的无人值守会话推进与自愈监控插件，专为 `https://gemini.google.com/` 长程多轮开发、自动化推演与大任务分步执行设计。

---

## 核心特性

### 1. 四重防休眠与防后台限流 (Multi-Layer Anti-Sleep)
* **Tab 防丢弃锁定**：Service Worker 自动将所有 Gemini 标签页设为 `autoDiscardable: false`，阻止 Chrome 内存回收器冻结或卸载后台标签页。
* **Web Locks 保活**：持有活跃 `navigator.locks` 锁，降低 Chromium 后台标签页降级优先级。
* **极低频静音 WebAudio 保活**：可选开启 `1Hz / -100dB` 完全不可闻静音振荡器，彻底绕过 Chrome Background Timer Throttling（最小化或切到其他窗口也能毫秒级响应流结束）。
* **Screen WakeLock + SW 双向长连接心跳**：前台防锁屏，后台每 4 秒与 Service Worker 双向心跳同步。

### 2. 条件分支路由引擎 (Conditional Branching & Dynamic Templates) `v1.1 新增`
在每轮模型输出结束后、发送下一条主线队列/循环指令前，按优先级自上而下扫描最新回复内容，动态切换追问策略：
* **三种匹配模式**：
  * `任一关键词 (keywords)`：逗号分隔多个报错或特征词（大小写不敏感）。
  * `同时含关键词 (all_keywords)`：多个关键词同时出现在回复中才触发。
  * `正则表达式 (regex)`：支持复杂代码占位符或结构化特征匹配（如 `/(\/\/\s*\.\.\.|其余代码保持不变)/i`）。
* **四种路由动作**：
  1. **原地修正 (`inject_hold`)**：发送针对性修正模板，且**冻结当前队列步骤游标不前进**——直到下一轮回复不再命中异常规则后，才继续推进主线下一步；支持配置**单步连续原地修正上限**（默认 `3` 次），超限自动暂停并通知，严防死循环。
  2. **分支推进 (`inject_advance`)**：使用命中的分支话术替代默认话术发送，并将队列游标 `+1`。
  3. **跳转步骤 (`goto_step`)**：发送分支话术并将任务队列游标直接跳转到指定步号（支持验收失败回退重做或条件跳步）。
  4. **条件停机 (`stop`)**：立即优雅停机并弹出系统通知。
* **动态插值变量**：话术模板内支持 `{{matched}}`（命中的具体词/片段）、`{{snippet}}`（命中处前后上下文摘录）、`{{step}}`（当前队列步号）、`{{turn}}`（推进轮次）、`{{rule}}`（命中规则名）。
* **内置开箱即用预设与实时沙盒**：内置「报错/异常原地修复」「反偷懒省略追责补全」「遇到询问方案自动拍板」三条工程规则，并在控制台提供**分支规则实时演练沙盒**，粘贴任意样本即可一键预览命中规则与渲染后的实际话术。

### 3. 网络抗抖动与安全失活自愈 (Resilience & Safe Auto-Refresh)
* **MAIN-World 上游流式探针 (`src/injected.js`)**：无侵入旁路监听 `StreamGenerate` / `/_/BardChatUi/` 的 `XHR` 与 `fetch` 响应，精确捕获 `HTTP 状态码`、`TTFB 首包延迟`、`实时接收 KB` 与流中断异常。
* **断网退避保护（防恐龙错误页）**：无论是原地重试还是失活刷新前，都会通过 Service Worker 主动探测 `gemini.google.com` 连通性。若遇网络抖动断网，自动挂起进入 `NET_JITTER` 退避等待，待网络恢复后再自动刷新或续发，绝不会在断网时把页面刷新成 `chrome-error://` 导致脚本失联。
* **两级故障自愈 + 刷新后无缝续接**：软失活优先原地重试，硬假死由后台 `chrome.alarms` 看门狗接管刷新；刷新前持久化会话 ID、轮次、分支修正计数与最后发出指令，重载水合后自动补发或衔接下一轮。

### 4. 全维度可视化感知界面 (Shadow DOM HUD + SidePanel)
* **页面内可拖拽毛玻璃 HUD**（Shadow DOM 样式隔离 + 纯 DOM 构建，100% 兼容 Google Trusted Types CSP）：实时展示状态机与倒计时进度条、连接 RTT 与保活锁、上游 HTTP/KB/TTFB、上下文 Token 估算、队列与分支修正进度、最新回复尾部预览及事件流日志。
* **Popup & Chrome SidePanel 双形态控制台**：支持固定在浏览器侧边栏常驻编排队列、编辑条件路由规则与导出 JSON 日志。

---

## 安装与更新方式

1. 克隆或拉取最新代码：
   ```bash
   git clone https://github.com/chunlan1995/GeminiWatcher.git
   # 若已克隆过：
   cd GeminiWatcher && git pull
   ```
2. 打开 Chrome 访问 `chrome://extensions/`，开启右上角 **开发者模式 (Developer mode)**。
3. 点击 **加载已解压的扩展程序** 选择 `GeminiWatcher` 目录（已安装用户点击插件卡片上的 **刷新图标** 即可升级到 `v1.1.0`）。
4. 打开或刷新 `https://gemini.google.com/` 即可使用。
