# GeminiWatcher

**GeminiWatcher** 是一个基于 Chrome Manifest V3 的无人值守会话推进与自愈监控插件，专为 `https://gemini.google.com/` 长程多轮开发、自动化推演与大任务分步执行设计。

---

## 核心特性

### 1. 四重防休眠与防后台限流 (Multi-Layer Anti-Sleep)
* **Tab 防丢弃锁定**：Service Worker 自动将所有 Gemini 标签页设为 `autoDiscardable: false`，阻止 Chrome 内存回收器冻结或卸载后台标签页。
* **Web Locks 保活**：持有活跃 `navigator.locks` 锁，降低 Chromium 后台标签页降级优先级。
* **极低频静音 WebAudio 保活**：可选开启 `1Hz / -100dB` 完全不可闻静音振荡器，彻底绕过 Chrome Background Timer Throttling（最小化或切到其他窗口也能毫秒级响应流结束）。
* **Screen WakeLock + SW 双向长连接心跳**：前台防锁屏，后台每 4 秒与 Service Worker 双向心跳同步。

### 2. 网络抗抖动与安全失活自愈 (Resilience & Safe Auto-Refresh)
* **MAIN-World 上游流式探针 (`src/injected.js`)**：无侵入旁路监听 `StreamGenerate` / `/_/BardChatUi/` 的 `XHR` 与 `fetch` 响应，精确捕获 `HTTP 状态码`、`TTFB 首包延迟`、`实时接收 KB` 与流中断异常，而非仅凭 DOM 猜测。
* **断网退避保护（防恐龙错误页）**：无论是原地重试还是失活刷新前，都会通过 Service Worker 主动探测 `gemini.google.com` 连通性。若遇网络抖动断网，自动挂起进入 `NET_JITTER` 退避等待，待网络恢复后再自动刷新或续发，绝不会在断网时把页面刷新成 `chrome-error://` 导致脚本失联。
* **两级故障自愈**：
  1. **软失活**：识别页面报错横幅（如 `Something went wrong` / `出了点问题`）或上游超时（默认 `75s`），优先触发页面原地重试按钮或重发指令；重试仍失败则保存会话快照并安全刷新。
  2. **硬假死看门狗**：若渲染进程主线程卡死导致心跳中断超过 `45s`，由后台 `chrome.alarms` 看门狗接管并强制刷新恢复。
* **刷新后无缝续接**：刷新前持久化会话 ID（`/app/<id>`）、轮次计数与最后一条发出指令；页面重载水合后自动检查上一问是否已被回答——未回答则补发/重试，已回答则直接衔接下一轮。

### 3. 双模式持续推进与终止守卫
* **循环督促模式 (`Loop`)**：每轮结束后自动注入预设督促指令持续推进。
* **任务队列模式 (`Step Queue`)**：支持以 `---` 或换行编排多阶段剧本，每完成一步自动推进游标，全部跑完自动停机并发送系统通知。
* **完成标志词守卫 (`Stop Keywords`)**：当上游回复中出现指定完成暗号（如 `[TASK_DONE]`、`[全部完成]`）时立即优雅停机。

### 4. 全维度可视化感知界面 (Shadow DOM HUD + SidePanel)
* **页面内可拖拽毛玻璃 HUD**（Shadow DOM 样式隔离 + 纯 DOM 构建，完全兼容 Google Trusted Types CSP）：
  * **状态机与进度条**：实时显示 `PAUSED` / `STREAMING` / `SILENCE_WAIT` / `WAITING_UPSTREAM` / `NET_JITTER` / `RECOVERING` / `COMPLETED` 及倒计时进度条。
  * **连接与保活**：在线状态、探测 RTT 延迟、SW/WebLock/Audio 锁状态。
  * **上游流通道**：HTTP 状态码、已接收 KB、首包延迟 TTFB、流式生成字速（`字/s`）。
  * **上下文规模**：会话 ID 落盘检查、User/Model 轮数、总字符数与 Token 估算（超 120k 自动高亮预警）。
  * **最新回复摘要与实时状态流日志**：尾部文本实时滚动预览 + 最近状态流转记录。
* **Popup & Chrome SidePanel 双形态控制台**：支持一键固定在浏览器侧边栏常驻调参与导出 JSON 运行日志。

---

## 安装方式

1. 克隆或下载本仓库到本地：
   ```bash
   git clone https://github.com/chunlan1995/GeminiWatcher.git
   ```
2. 打开 Chrome 浏览器访问 `chrome://extensions/`。
3. 开启右上角 **开发者模式 (Developer mode)**。
4. 点击左上角 **加载已解压的扩展程序 (Load unpacked)**，选择 `GeminiWatcher` 根目录。
5. 打开 `https://gemini.google.com/`，右下角将出现 **GeminiWatcher** 实时遥测面板（建议先手动发起首条对话使 URL 生成 `/app/<id>`，再点击 **启动自动推进**）。

---

## 目录结构

```text
GeminiWatcher/
├── manifest.json        # MV3 扩展清单（含 MAIN world 探针与 SidePanel 声明）
├── README.md            # 架构与使用说明
└── src/
    ├── injected.js      # MAIN world 无侵入 XHR/Fetch 上游流遥测探针
    ├── background.js    # 防丢弃锁、连通性探测、硬假死看门狗与安全刷新调度
    ├── content.js       # 多重防休眠、推进状态机、刷新后会话续接与 Shadow DOM HUD
    ├── popup.html       # Popup / SidePanel 响应式控制台界面
    └── popup.js         # 实时遥测同步、队列管理与日志导出
```
