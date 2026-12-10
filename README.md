# GeminiWatcher (`v1.2.0`)

**GeminiWatcher** 是一个基于 Chrome Manifest V3 的无人值守长程工程会话推进与自愈监控插件，专为 `https://gemini.google.com/` 复杂 C++ 逆向重构、多阶段里程碑验证与无人值守推演打造。

---

## 核心特性

### 1. 单会话隔离锁定与多专案预设档案 (Session Scope Lock & Presets) `v1.2 新增`
* **精准绑定 `tabId + convId`**：开启单会话锁定后，仅被锁定的主工程会话执行自动推进、队列游标步进与自愈刷新；同时打开的其他 Gemini 查资料副窗口自动进入 `OBSERVE_ONLY` 只读遥测模式，彻底杜绝多窗口串台抢游标（即使在同一标签页侧边栏误点切换到其他历史对话，也会自动保护停发）。
* **一键接管与 JSON 预设导入导出**：内置 **「通用长程编码推进」** 与 **「GMS v95.1 原版复刻 · M0 阶段专案」** 双预设档案，支持一键装载整套队列+铁律分支规则，以及 JSON 文件导入/导出。

### 2. 工具执行 / 深度思考 / 权限审批分级看门狗 `v1.2 新增`
* **Thinking & 工具运行长超时 (`toolStalledSec`)**：自动探测 `model-thoughts` 思考折叠块变化与进度条/Spinner，将常规 `75s` 首包超时动态放宽至 `360s~420s`，绝不在本地 C++ 全量编译或长耗时工具调用中途误刷新页面；同时在提取匹配文本时自动剔除内部思考草稿，防止草稿词汇误触发规则。
* **工具权限确认保护 (`WAIT_APPROVAL`)**：识别页面挂起的「允许 / 始终允许 / Allow」授权按钮，立即暂停超时刷新计时并推送系统通知（可选开启自动放行开关）。

### 3. 分作用域条件分支路由与负向豁免词 `v1.2 增强`
* **四种扫描作用域 (`matchScope`)**：
  * `strip_code`：**剥离所有 Markdown 代码块后仅扫描正文结论**（避免模型贴历史堆栈或写显式异常抛错代码时误触发报错重修）。
  * `code_only`：**仅扫描代码块内部**（精准拦截代码中的 `// ...其余省略`、`LoopbackServer` 假服或 `default: break;` 静默吞包）。
  * `tail_only`：**仅扫描回复末尾 450 字结论区**。
  * `full`：全文扫描。
* **负向豁免词 (`excludePattern`)**：如编译报错规则配置 `Build succeeded, 0 Error(s), 编译通过`——只要结论确认构建通过，即便前文复盘了报错也不再误拦截。

### 4. 截图 / 里程碑人工核验检查点 (`WAIT_REVIEW`) `v1.2 新增`
* 支持 `pause_checkpoint` 分支动作，以及 **「检测到回复内含新渲染图像 / PNG 截图产物时自动挂起」** 开关。
* 触发后冻结队列游标，在页面右下角 HUD 与侧边栏同步弹出琥珀色审批栏：
  * **`✓ 核验通过 · 继续`**：一键放行推进下一步主线队列；
  * **`✕ 打回重修`**：直接输入肉眼发现的像素/对齐/封包瑕疵批注，**不消耗步骤游标**原地打回重修。

### 5. 工程铁律守卫、周期性抬头锚点与高 Token 自动归档交接 `v1.2 新增`
* **内置 GMS v95.1 M0 六条铁律预设**：开箱内置「只读资产目录红线熔断 (`D:\BlueMS`)」「反 Loopback 假服拦截」「反 `default: break;` 静默空吞未实现封包」「x64 编译报错原地修复」「SDL2 截图与 Kinoko 握手人工核验挂起」。
* **周期性铁律抬头锚点 (`Periodic Pinning`)**：支持每隔 `N` 步自动在主线指令末尾附带工程铁律护栏，对抗超长上下文后期遗忘。
* **高 Token 水位自动归档交接 (`Context Handoff`)**：当估算上下文突破设定水位（如 `110k Tokens`）时，自动暂停新任务，注入阶段归档指令要求同步更新 `AGENTS.md` 并输出新窗口冷启动交接单，该轮回答完毕后自动优雅停机。

### 6. 四重防休眠与「防恐龙页」断网退避自愈
* `autoDiscardable: false` 防内存丢弃 + `Web Locks` + `1Hz/-100dB` 静音 `WebAudio` 防后台定时器限流 + `Screen WakeLock` + `MAIN` world 上游 `XHR/Fetch` 实时流量/TTFB 探针 + 断网退避连通性探测与跨刷新进度续接。

---

## 安装与升级到 `v1.2.0`

1. 拉取最新代码：
   ```bash
   git clone https://github.com/chunlan1995/GeminiWatcher.git
   # 若本地已有仓库：
   cd GeminiWatcher && git pull
   ```
2. 打开 `chrome://extensions/`（开启右上角开发者模式）：
   * 首次安装：点击 **加载已解压的扩展程序** 选择 `GeminiWatcher` 目录；
   * 已有旧版：点击 `GeminiWatcher` 卡片右下角的 **刷新图标**，随后刷新一次 `gemini.google.com` 标签页。
3. 点击侧边栏顶部的 **工程专案预设档案 -> 选择「GMS v95.1 原版复刻 · M0 阶段专案」 -> 点击「装载预设」**，然后在 M0 会话标签页右下角点击 **「锁定本页并启动」** 即可。

---

## 目录结构

```text
GeminiWatcher/
├── manifest.json        # MV3 扩展清单 (v1.2.0)
├── README.md            # 架构与使用指南
└── src/
    ├── presets.js       # 共享专案预设档案 (含 GMS v95.1 M0)、默认配置与分作用域分支匹配引擎
    ├── injected.js      # MAIN world 无侵入 XHR/Fetch 上游流遥测探针
    ├── background.js    # 单会话锁定校验、防丢弃锁、连通性探测与分级硬假死看门狗
    ├── content.js       # 防休眠保活、思考/工具/审批探针、人工核验审批栏、铁律锚点与 Shadow DOM HUD
    ├── popup.html       # Popup / SidePanel 控制台（预设切换、作用域规则编辑器、远程核验与沙盒）
    └── popup.js         # 控制台交互、JSON 导入导出与实时遥测同步
```
