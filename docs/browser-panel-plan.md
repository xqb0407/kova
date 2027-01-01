# 内置浏览器改造方案

面板浏览器（`browser_*` 工具 + `apps/desktop` 的 browser tab）的能力边界、现状问题与分阶段改造计划。

对照对象：Codex 桌面端的四层浏览器能力（内置浏览器 / Chrome 扩展 / Computer Use / chrome-devtools-mcp）。

## 一、目标

1. agent 在**任何会话**都能用浏览器，且不抢用户当前视线；
2. 一个会话能**并行驱动多个 tab**，而不只是一个活动页；
3. agent 能看到 **console / network**，不只是 DOM 快照；
4. 换站点时**不必每次重新登录**（登录态可迁移），且明文凭据不进模型上下文。

## 二、现状

### 2.1 分层

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 工具 schema | `packages/pi-harness/src/tools/browser-tools.ts` | `buildBrowserTools` 注册 navigate / snapshot / click / type / press / hover / scroll / select / check / drag / evaluate / wait_for / state / dialog / back / forward / reload / shot |
| 开关 | `packages/pi-harness/src/tools/browser-config.ts` | `enabled`（总开关）、`pixelShot`（默认关）、`screenShot`（默认关） |
| 执行 | `apps/electron/main/browser.ts`（2132 行） | `pages` 表 + `createBrowserPage` + `runTool` 分发 |
| CDP | `apps/electron/main/browser-cdp.ts` | 懒 attach、命令串行、空闲 30s detach、`Page.javascriptDialogOpening` |
| 快照 | `apps/electron/main/browser-snapshot.ts` | 注入 `SNAPSHOT_JS`，ref 存 `window.__kovaRefs` |
| 权限 | `apps/electron/main/browser-permissions.ts` + `browser-permission-policy.ts` + `browser-site-permissions.ts` | 网页权限（媒体/地理位置/通知）+ 站点记录 |
| 前端 | `apps/desktop/components/agent-thread/agent-panel/browser-view.tsx`（1072 行）、`apps/desktop/lib/panels/panel-tabs.ts` | 每个 browser tab 一个 `<webview>`，非活动用 `invisible absolute` 隐藏 |
| 载体 | `persist:browser-panel` 单一分区 | 与用户真实浏览器完全隔离 |

### 2.2 与 Codex 的关键差异

| 维度 | Codex | 本仓现状 |
| --- | --- | --- |
| 浏览器归属 | 任务持有 tabs（`the task owns the tabs`） | 会话属主 + 唯一活动页 |
| 后台工作 | Chrome 扩展在自己的 tab group 里后台跑，不劫持用户 tab | 后台会话无浏览器实例 |
| tab 生命周期 | 任务结束保留，供事后审阅 | 随会话切换卸载，页面状态丢失 |
| 会话内并行 | 多 tab 并行，子 agent 各持一个 tab | 单活动页，不能并行 |
| 感知 | DOMSnapshot + 可访问性树、截图、console/network/性能（开发者模式） | 注入式 DOM 快照，无 console/network 工具 |
| 登录态 | 独立 profile 可导入 Chrome cookie/密码；Chrome 扩展直接继承真实会话 | 独立分区，无导入、无真实浏览器通道 |
| 形态 | 桌面 app / CLI（MCP）/ 云端 | 仅桌面宿主 |

## 三、问题清单

### 3.1 后台会话没有浏览器（最致命）

`panel-tabs.ts` 的 `liveBrowserTabs` 只在 `threadId === currentThreadId && activeId === tab.id` 时登记（`rebuildAllSnapshot`），`agent-panel/index.tsx` 只渲染登记过的 tab。后果：

- 切到别的会话 → 该会话的 webview 被卸载，页面状态全丢；
- 同一会话开第二个 browser tab → 第一个立刻不 live → 销毁；
- 后台会话的 agent 调 `browser_navigate`：`data-panelOpen` 只落桶不抢面板（`pi-client-base.ts` 已正确实现），但没有 webview，主进程等 `PANEL_WAIT_MS`（5s）后抛 `browser panel is not open`。

即：agent 要用浏览器，必须先让用户把视线切到那个会话。

### 3.2 一个会话只能驱动一个页面

`runTool(name, params, owner)` 只认 `selectedPage(owner)`（要求该会话恰有一个 `selected` 页），工具表里没有 `tabId` 参数。前端 `pages` 表虽按 `tabId` 存多页，agent 无法指定目标，也无法并行。

### 3.3 页面理解覆盖不全

- 只覆盖主框架，iframe 内容抓不到（工具描述已明示 `Covers the main frame only`）；
- `SNAPSHOT_JS` 没有 `shadowRoot` 采集，web components / 部分设计系统组件抓不到；
- 上限 200 元素 / 300 DOM 节点 / 400 行 / 20k 字符，且**每个动作回一份全量快照**，无 diff。

### 3.4 默认看不见画面

`pixelShot` 默认 false，canvas / WebGL / 图表 / 验证码在默认状态下全瞎，快照为空时模型只能报告"页面没有可访问元素"。

### 3.5 agent 读不到 console / network

console 已在主进程采集（`ConsoleMessageBudget`，1s/200 条预算），但 `browser_console_get` 只注册为 UI 命令，不在 agent 工具表；CDP 未订阅 `Network` / `Performance`。

### 3.6 登录态从零开始

单一分区 `persist:browser-panel`，无 cookie 导入、无接本机真实 Chrome 的通道。

### 3.7 只有桌面形态

standalone / ACP / CLI 形态没有浏览器后端。

### 3.8 权限粒度粗

全局 `enabled` 开关 + 网页权限白名单；没有 per-host 的 agent 授权，也没有把 `evaluate` / network / console 这类高权限单独门控。

## 四、改造方案

### P0 · 按会话保活（根因修复）

**目标**：会话有 browser tab 就保活，不再要求"当前可见且 active"。

改动：

1. `apps/desktop/lib/panels/panel-tabs.ts`
   - 新增 `keepAliveBrowserTabs: Set<tabId>`：会话桶里有 browser tab 即登记，只有 close tab 或 LRU 驱逐才移除；
   - `rebuildAllSnapshot()` 去掉对 `currentThreadId` 的依赖；
   - `isBrowserTabLive` 语义改为"保活"（或改名 `isBrowserTabKept`，视调用面）。
2. `apps/desktop/components/agent-thread/agent-panel/index.tsx`
   - 所有保活 browser pane 常驻挂载，非当前会话的沿用现有 `invisible absolute inset-0` 分支（只切可见性，不卸载）；
   - `key` 已是 `${threadId}:${tab.id}`，排序变化不会重建 DOM。
3. 保活预算与驱逐
   - 默认上限 4 个会话（可配置），超出按"最久未显示的会话"卸载；
   - 驱逐必须尊重 in-flight：`browser.ts` 的 `actionBusy` 标记为不可驱逐。
4. `apps/electron/main/browser.ts`
   - `waitForGuest` 语义由"等某会话的 guest 出现"改为"等该会话 tab 完成 attach"；
   - `PANEL_NOT_OPEN` 文案改为引导 `browser_open_tab`；
   - `runTool` 不再隐含"面板可见"前提。
5. 清理 `browser-tools.ts` 头注释里"推到前台"的过时描述。

**风险**

- 必须用 `visibility` / 定位隐藏，**不能 `display:none`**（后者停止渲染，页面可能被冻结）；
- 每个保活 webview 是一个渲染进程，上限 4 约多几百 MB；
- `backgroundThrottling` 保持默认：后台节流省 CPU，但会冻结定时器，需实测"后台页面等轮询结果"的场景；
- 后台 tab 的 title / loading / viewport 事件已按 `tabId` 过滤，保活后开始真正被消费，需确认不会打到当前 tab。

**验证**：单测覆盖登记 / 关闭 / 驱逐；`apps/electron/scripts/e2e-browser.mjs` 增加"后台会话 navigate 成功""切走再切回页面状态仍在"。

**实现进度（P0 已完成）**

- `panel-tabs.ts`：`liveBrowserTabs` → 保活台账 `keepAliveBrowserTabs`（导出改名 `isBrowserTabKept`）。进集合只有三个来源——新开/聚焦（含 agent 每个动作的 `data-panelOpen` 定靶）、会话成为当前显示（整组复活）、当前显示会话里被激活的标签；判定不再依赖 `currentThreadId`。
- 预算 `MAX_KEEP_ALIVE_BROWSER_TABS = 4`（另有单会话上限 `MAX_KEEP_ALIVE_BROWSER_TABS_PER_THREAD = 4`）+ LRU 驱逐：摘掉集合项即卸载 pane、guest 随元素销毁，标签本身留着（url/title 仍在，复活按记录重新加载）；复活只发生在重新打开/聚焦、或所属会话回到前台。唯一绝对免驱逐的是当前显示会话的激活标签；最近 30s 内被驱动过的标签只在排序上优先保留（主进程 `actionBusy` 的渲染端近似），不再豁免预算。
- `agent-panel/index.tsx`：pane 过滤改 `isBrowserTabKept`；常驻 + 只切可见性、`key = ${threadId}:${tab.id}` 原本已就位，未改。
- `browser.ts`：`selectedPage` → `targetPage`（优先 selected，否则该会话唯一的页），`runTool` 对所有动作都等一个 `PANEL_WAIT_MS` 窗口（过去只有 `browser_navigate` 等），`PANEL_NOT_OPEN` 文案改为引导重试 `browser_navigate`。
- 单测：`panel-tabs.test.ts` 新增保活 / 预算驱逐 / 当前会话不驱逐 / 关闭即释放四条；`bun run test:desktop` 1907 pass，`bun run typecheck` 通过。
- 未做：`e2e-browser.mjs` 的两条端到端断言（后台会话 navigate、切走再切回状态仍在）——需要在真实实例里操作会话列表，本次未执行。

**审计修正**：旧实现的 `rebuildAllSnapshot` 只加不删，`liveBrowserTabs` 实际是"曾经激活过"的粘性集合，所以"切会话丢页面"主要出现在恢复存档后从未被激活的标签、以及保活无上限带来的内存增长上；P0 把语义显式化并加上预算后，行为才可测。

**实现进度（P1 已完成）**

- 工具表：新增 `browser_tabs` / `browser_open_tab` / `browser_close_tab` / `browser_focus_tab`；所有动作工具 + `browser_console` / `browser_network` 统一带可选 `tabId`（`browser-tools.ts` 的 `withTab`，`obj` 已别名成本地包装，漏加参数会被类型检查拦住）。`browser_tabs` 等标签工具**不发** `data-panelOpen`（否则 `open_tab` 会被前端的"同型复用"顶成同一个标签），改由主进程 `browser:tab-op` 事件驱动。
- 定靶：`targetPage(owner, tabId)` 按标签定靶并**校验属主**（跨会话 `tabId` 拿不到页），未指定时回落到活动标签/唯一页；`data-panelOpen` 带 `tabId` 时前端走 `setActivePanelTabFor`（激活那个标签），不带时 `focusTabIn` **优先复用当前 activeId 的同型标签**，没有活动同型标签才退回首项（早先是 `.find()` 取桶里第一个，导致"省略 tabId"实际跳回第一个浏览器标签）。
- 标签索引：渲染端 Base 每次 store 变更把**全部会话桶**的浏览器标签（tabId/url/title/active）镜像到主进程 `browser_tab_sync`（桶删除补空清单），`browser_tabs` 以它为准 + 已 attach 的页补真实 URL 与 mounted 标记。pages 表只有已挂载的 guest，光靠它列不全。
- 渲染端：新增 `browser:tab-op` 监听（open/close/focus 三条路都走 For 版 store 操作，后台会话只落自己的桶）；`panel-tabs.ts` 增 `setActivePanelTabFor`（激活同时复活保活）。
- 验证：`bun run typecheck` 通过；`packages/pi-harness/test/tools/browser-tools.test.ts` 增补工具表与必填项断言（6 pass）。
- 未做：e2e 的"两 tab 并行驱动"断言（需真实实例）。

- e2e 现状：`apps/electron/scripts/e2e-browser.mjs` 已补全部断言（双 tab 并行 + 渲染环境隔离、非活动 tab 定靶、切走再切回状态保住、跨会话 `tabId` 被拒、关标签回收），并适配稳定 ref 与增量快照（动作后断言改 `full: true`）。**运行前提**：实例必须已打开一个会话——欢迎页不渲染 `agent-panel`，没有 `<webview>` 可挂；裸沙箱（无模型配置）实测卡在这一步，脚本已把该前置写成明确报错。

**实现进度（P2 已完成 2.1 / 2.2 / 2.3-shadow / 2.4）**

- console：`browser_console { level?, limit?, clear? }` 读该页环形缓冲（最近 40 条、级别过滤、可清空），只回文本，不进整页日志。
- network：新增 `browser-network.ts`（按 guest 分桶、200 条上限的摘要环形缓冲），CDP attach 时 `Network.enable`，订阅 `requestWillBeSent / responseReceived / loadingFailed`，只在主框架导航时清空；工具 `browser_network { filter: failed|xhr|all, limit?, clear? }` 只回 method/url/status/耗时/失败原因，**不抓响应体与请求头**。
- 快照 shadow DOM：`SNAPSHOT_JS` 现在遍历 `document` + 所有**开放** shadow root（host 扫描有预算上限），web components 里的可交互元素能抓到了；ref 仍存页面内 Map，解析/点击链路不变。closed shadow root 取不到（浏览器语义）。
- 空快照指引：`formatSnapshot` 在"无交互元素"时追加一条可执行的下一步（开启像素截图后用 `browser_shot`），不再让模型猜页面是空白还是画出来的。
- **增量快照（2.3 已完成）**：ref 改为 `role|name|selector` 的 FNV-1a 哈希（跨快照稳定，冲突追加序号兜底），主进程存上一份 `SnapshotFrame` 并用 `browser-snapshot-diff.ts` 算 `added / removed / changed / unchanged`；`browser_snapshot { full: true }` 回全量，首次快照、页面导航（url 变）、空页面自动回全量，其余动作一律只回 delta 并带 `snapshotId`。delta 不重复页面文本树（token 下降的来源就在这里）。
- 未做：**iframe 采集**——要逐帧执行同一份 `SNAPSHOT_JS` 合并、跨域走 CDP contextId，单独一批更稳。

**实现进度（P3a 已完成）**

- 新增 `apps/electron/main/browser-cookie-store.ts`（纯逻辑：v10/v11 解密、只读拷贝读库、时间戳/samesite 换算、浏览器目录探测、钥匙串取密钥）与 `browser-import.ts`（写入 Electron 分区并回报摘要）。
- 命令 `browser_import_cookies { browser?, profile?, domains?, dryRun? }`：**只做 UI 命令，不给 agent 工具**——agent 不该能自己把真实身份搬进它可驱动的浏览器。返回值只有"每个配置档导入/跳过多少条、涉及哪些域名"，**永不含 cookie 值**；`dryRun` 只统计不写入。
- v20（app-bound）与解不开的记录跳过并计数；钥匙串被拒/缺失时整体跳过并说明。macOS/Linux 用钥匙串密码派生 AES-128-CBC；Windows 用 `Local State` 的 `os_crypt.encrypted_key` 经 DPAPI（PowerShell + `ProtectedData.Unprotect`）解出 32 字节 master key 走 AES-256-GCM。cookie 库同时兼容 `<Profile>/Network/Cookies`（Chrome 96+）与旧的 `<Profile>/Cookies`。
- 单测 `apps/electron/test/browser-import.test.ts`：v10/v11 往返、错密钥抛错、v20 拒绝、时间戳与 samesite 换算、按 Chromium 表结构读库（含只读拷贝路径），8 pass。
- 未做：设置页的勾选 UI（命令层已就绪，UI 另做）；3b 密码导入（fill-only）与 P4 未开始。

**实现进度（P3b 已完成）**

- 纯逻辑层 `apps/electron/main/browser-login-store.ts`：读 Chrome `Login Data`（只读拷贝 + v10/v11 解密，复用 cookie 的密钥派生）、origin 归一化（只留 `scheme://host:port`，非 http(s) 一律空串）、按 origin/用户名挑凭据（默认最近使用）、生成填表脚本。
- Electron 侧 `apps/electron/main/browser-logins.ts`：`safeStorage` 逐条加密后落 `browser-logins.json`（权限 0600，与 credentials 分文件）；`isEncryptionAvailable()` 为 false 时**拒绝导入**，绝不退化成明文。命令 `browser_import_logins` / `browser_logins_list` / `browser_clear_logins` 都只挂 UI，不给 agent。
- agent 侧只有 `browser_fill_login { username?, tabId? }`：主进程按当前页 origin 取凭据 → CDP `Runtime.evaluate` 注入（原生 setter + input/change 派发，React/Vue 受控组件也认；deep 查询覆盖开放 shadow root）→ 返回值只有"填了哪个账号、下一步做什么"，**密码永不回传**；两段式登录第一步只填账号并提示再调一次。凭据 origin **只认 `page.wc.getURL()`**——早先的 `url` 参数已从 schema 移除，也没有别的入口能替换目标 origin（否则在受控页面上传 `url: "https://bank.com"` 就能把别站密码注进当前文档再随表单提交走）。提交仍由 `browser_click` / `browser_press` 做，不绕过验证码。
- `browser_evaluate` 描述里加硬约束：禁止用它读密码/cookie/token。
- 单测 `apps/electron/test/browser-login-store.test.ts`：Login Data 读取（跳过 v20 与空密码）、origin 归一化、凭据挑选（含子域不匹配）、填表脚本转义与"返回值不含密码"，9 pass。

**实现进度（P4：只做 per-host 授权，远程后端按用户决策不做）**

- 新增 `apps/electron/main/browser-debug-policy.ts`（纯决策表）：`evaluate` / `console` / `network` **默认全部放行**（对齐主流浏览器 agent：按站点授予访问权、之后不再逐次打断）。记录复用 `browser-site-permissions.json`，键名 `agent.evaluate` / `agent.console` / `agent.network` 与网页权限同库不同维度（清站点数据一并撤销）。
- 收紧靠显式记录：设置页「AI 站点授权」按 origin + 能力改为 `deny`（该站禁用）或 `ask`（每次在面板里问一次），三种值都落盘；删除记录才回到默认放行。决策优先级 `deny` > `allow` > `ask` > 会话临时授权 > 默认放行——用户显式选「每次询问」时，会话内的临时放行不该把它盖掉。
- `ask` 时询问复用现有网页权限气泡（`browser:permission-request` / `browser_permission_resolve`，20s 未答按拒绝）：允许一次 → 会话内有效；始终允许 → 落盘 allow；不允许 → 落盘 deny。**不认自动化标记**：`ensureAgentDebugConsent` 里 `isBrowserAutomationActive()` 的自动放行已删除（那个标记每个普通动作都会打、结束后还留 3 秒，拿它免询问等于相邻/并发动作都能放行 evaluate 并写进整个应用会话）；E2E 需要固定结果时用 `browser_debug_consent_set` 预写站点记录。
- 拒绝文案点名站点 + "不要用别的工具绕过" + "请用户到设置页放开后重试"；`browser_clear_data` 同时清空内存里的会话授权。
- 命令 `browser_debug_consent_list` / `browser_debug_consent_set { origin, capability, decision }` 供设置页读写；气泡文案表补了三个 `agent.*` 标签。
- **样式通道不再走这道门**：`browser_inject_css { css, id?, clear? }` 只接受 CSS 文本（不执行脚本、读不到页面数据），默认放行；校验在 `apps/electron/main/browser-css.ts`（禁 `@import`，`url()` 只认 `data:` 与 `#片段`）。注入用 `insertCSS(cssOrigin:"user")`，导航后由 `did-finish-load` 重放，同一 `id` 覆盖、`clear` 撤销。
- 单测 `apps/electron/test/browser-debug-policy.test.ts`（默认口径、deny/ask 优先级、会话授权语义、origin 归一化、拒绝文案、授权键隔离）与 `browser-css.test.ts`（注入校验）。
- 未做（已与用户确认不做）：`remote-cdp` 后端抽象——它要新增"连本机 Chrome / standalone 也能用浏览器"的配置面，属于独立工程。


### P1 · tab 成为一等公民

**目标**：模型可指定目标 tab，同一会话多 tab 可并行。

改动：

1. 新增工具
   - `browser_tabs`（列 `{tabId, url, title, active}`）
   - `browser_open_tab { url? }` / `browser_close_tab { tabId }` / `browser_focus_tab { tabId }`
   - 前两个需要主进程驱动前端建/关 tab：新增命令 `browser_tab_op`，复用 `browser:open-panel` 通道。
2. 动作工具加可选 `tabId`。`hostToolCall` **不需要改签名**——`tabId` 放在 `params` 里原样透传到宿主（`hostdb.ts` 的 `params` 是自由 Record）。
3. `apps/electron/main/browser.ts`
   - `const target = tabId ? pageById(tabId) : selectedPage(owner)`；
   - `pageById` **必须校验 `page.owner === owner`**，否则 `browser-owner.ts` 的跨会话防串控会从 `tabId` 漏出去。
4. `data-panelOpen` 载荷扩展为 `{ type: "browser", url?, tabId?, newTab? }`：
   - `pi-client-base.ts` 消费处按 `newTab` 走 `openPanelTab`（而非只会复用的 `focusPanelTabFor`）；
   - 同步更新 `packages/pi-harness/src/protocol/protocol.ts` 中该 chunk 的协议注释。
5. 工具描述补充：同一会话可多 tab、动作默认打当前活动 tab、ref 与 tab 绑定——ref 只由 `role|name|selector` 派生，跨 tab 不会报错而是**可能命中同形元素**，所以定靶必须靠 `tabId`（不能只写"跨 tab ref 无效"）。

依赖：必须在 P0 之后，否则多 tab 一切走就销毁。

### P2 · 补感知

#### 2.1 console（最便宜，先做）

主进程已有环形缓冲（`ConsoleMessageBudget`）。先确认缓冲是全局还是 per-page；若全局则改为条目带 `tabId` 或 per-page 数组。新增命令 `browser_console_read { tabId?, sinceId?, level?, limit? }` + agent 工具 `browser_console`。

#### 2.2 network

复用 `browser-cdp.ts` 的 attach 生命周期：attach 时按需 `Network.enable`，订阅 `Network.responseReceived` / `Network.loadingFailed`，只存摘要（method / url / status / mime / 耗时 / 失败原因），有界环形缓冲；30s 空闲 detach 时清空。工具 `browser_network { filter: "failed" | "xhr" | "all", limit? }`。

#### 2.3 快照升级

- **增量**：`browser_snapshot` 返回 `snapshotId`，后续动作返回 `{ snapshotId, added, removed, changed }`，`full: true` 才回全量。前提是把 ref 从"每次重建的顺序 eN"改为由稳定 key（selector 路径 + role + name 的 hash）派生。
- **shadow DOM**：`SNAPSHOT_JS` 递归 `el.shadowRoot`（仅 open shadow），ref 路径带分隔段；`resolveScript` / `selectScript` 等改为按段查找，不能依赖单次 `querySelector`。
- **iframe**：`webContents.frames` 逐帧执行同一份 `SNAPSHOT_JS` 合并，ref 加 `f{n}:` 前缀；动作按前缀路由到对应 frame。跨域 frame 优先走 CDP（`Runtime.evaluate` + contextId）。

#### 2.4 截图策略

`pixelShot` 仍默认关，但快照为空或元素数低于阈值时，工具返回明确提示"如需看画面请在设置中开启像素截图"，而不是让模型猜。

### P3 · 登录态

拆成两个子步，密码与 cookie 分开决策。

#### 3a cookie 导入

- 数据源：`~/Library/Application Support/{Google/Chrome,Microsoft Edge,BraveSoftware/...}/{Default,Profile *}/Cookies`，只读拷贝打开（Chrome 运行时锁库）；
- 解密：keychain `Chrome Safe Storage` → `PBKDF2-SHA1(password, "saltysalt", 1003, 16)` → AES-128-CBC（v10 前缀，iv = 16 空格）；
- Windows 解密：`Local State` 的 `os_crypt.encrypted_key`（base64 去 `DPAPI` 前缀）经 DPAPI（PowerShell + `ProtectedData.Unprotect`）得到 32 字节 master key → AES-256-GCM（`v10` + 12B nonce + 密文 + 16B tag），cookie 与密码同一把 key；
- 写入：`session.fromPartition(BROWSER_PARTITION).cookies.set(...)`，`expirationDate` 由 `expires_utc / 1e6 - 11644473600` 换算，SameSite 做映射；
- 安全：导入前明示"全站身份将进入 agent 可驱动的浏览器"；支持按域名勾选；导入记录落盘可查并与 `browser_clear_data` 联动一键撤销；
- 落点：新增 `apps/electron/main/browser-import.ts` + 命令 `browser_import_cookies`（主进程执行，渲染端只发指令）；
- 兼容策略：支持 v10；遇到 app-bound（v20）跳过并计数告知，不硬解。

#### 3b 密码导入（fill-only）

**取舍**：导密码可以，但明文不得进入模型上下文。

- 存储：走 Electron `safeStorage` 加密落盘（复用 `secret-crypto.ts` 的形态，但**不复用同一密钥路径**），主进程独占；
- agent 接口只有一个 `browser_fill_login { username?, tabId? }`：主进程按**当前页 origin**（只认 `page.wc.getURL()`，没有 `url` 参数可替换目标站）取凭据，自己用 CDP `Runtime.evaluate`（userGesture）把用户名/密码注入表单；
- 这是权限模型里**有意的例外**：填表脚本不经过 `agent.evaluate` 的按站询问。约束是"只填当前页 origin 精确匹配的已存凭据 + 密码永不回传"，真正的边界是「用户有没有导入这条凭据」；残余风险是用户授权过 evaluate 的站点可以用 `browser_evaluate` 读回密码框内容——那是软约束（工具描述里禁止），不是安全边界；
- 返回值只有"已填充，账号 xxx"，**永不回显密码**；提交走正常的 click / press；
- 提示词与文档必须写明：不可用 `browser_evaluate` 读密码框的值。

**已知难点**

- Electron `<webview>` 没有密码管理器，自动填充要自己做；登录页形态差异大（两段式、iframe 表单、禁止粘贴），成功率不会 100%；
- 同一 origin 多账号需要用户选择或按最近使用排序；
- keychain 授权弹窗可作为用户显式确认的天然节点。

**测试**：构造 sqlite fixture 做 v10 加解密往返，不依赖真实 Chrome。

### P4 · 形态与权限

- **后端抽象**：`browser_*` 语义工具层不变，执行后端抽象为 `local-webview` / `remote-cdp`，落到 sidecar `tool-exec` 的 remote 分支（`remote-tool-call.ts` 已有同签名形态）。注意 `pi-harness` 不得反向依赖 electron，由 `check:boundaries` 把关。
- **per-host 授权**：把 `evaluate` / network / console 归为 `browser.debug` capability，站点维度 allow/block 复用 `browser-site-permissions` 存储，但记录维度从"网页权限"扩为"agent 授权"，对齐 Codex 开发者模式的逐站审批。

## 五、阶段依赖与验收

| 阶段 | 依赖 | 主要落点 | 验收 |
| --- | --- | --- | --- |
| P0 | 无 | `panel-tabs.ts`、`agent-panel/index.tsx`、`browser.ts` | 后台会话 navigate 成功；切会话不丢页面；单测 + e2e-browser |
| P1 | P0 | `browser-tools.ts`（schema）、`browser.ts`（定靶）、`pi-client-base.ts`、`protocol.ts` | 两 tab 并行驱动；跨会话 `tabId` 被拒 |
| P2 | 2.1 / 2.2 独立；2.3 与 P1 定靶相关 | `browser.ts`（console）、`browser-cdp.ts`（network）、`browser-snapshot.ts` | console / network 返回有界摘要；增量快照 token 下降 |
| P3 | 无 | 新增 `browser-import.ts` | fixture 解密往返；导入后已登录站点可直接访问；密码不回显 |
| P4 | P1 / P2 接口稳定 | `tool-exec` remote 分支、权限层 | standalone 形态可跑浏览器工具 |

每阶段收口：

```bash
bun run typecheck
bun run test:desktop   # 桌面端单测
bun run test           # pi-harness
bun run verify:goal    # P1 / P4 等跨包改动
```

e2e 一律带 `KOVA_DATA_DIR` 与 `KOVA_CREDENTIALS_FILE` 沙箱隔离（`apps/electron/test/e2e-script-isolation.test.ts` 会检查）。

## 六、明确不做

- 无头 / 云端浏览器服务：需要服务端，另立项；
- Chrome 扩展：先用 CDP 连本机 Chrome（`--remote-debugging-port`）顶替；
- 密码明文提供给模型：与 3b 的 fill-only 设计冲突，不做。

## 七、顺带要修的

- `packages/pi-harness/src/tools/browser-tools.ts` 头注释仍写"执行转发 Rust 宿主（browser.rs）/ unstable 多 webview"，与现状（Electron 主进程 + `<webview>`）不符；
- P0 / P1 落地后补一份浏览器 tab 模型与权限边界的说明，并在本文件更新实现进度。

## 八、进度（截至 2026-12-12）

已完成：P0（按会话保活 + 4 个预算 LRU）、P1（`browser_tabs` / `open_tab` / `close_tab` / `focus_tab` + 全量 `tabId` 定靶 + 索引镜像）、P2.1–2.3（console / network 摘要、shadow DOM、稳定 ref + 增量快照）、P3a（cookie 导入，只回摘要）、P3b（密码 fill-only，`safeStorage` 加密）、P4 per-host 授权（`console`/`network` 默认放行，`evaluate` 首次按 origin 询问）+ **设置页 UI**（独立「智能体 → 浏览器」分区：能力开关、单行「导入 Chrome 登录状态」、已存密码清单与清空、数据清理、AI 站点授权逐站点改判）。

iframe 采集（原待办 3）：

- `collectSnapshot` 逐帧执行同一份 `SNAPSHOT_JS` 再合并，子框架元素的 ref 加 `f<n>:` 前缀（n = frameTreeNodeId，跨快照稳定），头部列出 iframe 清单与超出预算被跳过的数量；
- 动作按前缀路由：主框架仍走 CDP（保留 dialog 竞速），子框架用 `WebFrameMain.executeJavaScript` 直达（跨域同样可用），且**一律不带 userGesture**——跨进程 iframe 的 dialog 事件到不了我们的 CDP 会话，拦不住的原生模态框正是历史上 `UnknownVizError` 的成因；
- 坐标类动作（点击/悬停/拖拽/截图 clip）用 `resolveScript` 的 `left/top` + 逐层 `window.frameElement` 偏移换算顶层坐标；跨域那一级读不到位置时抛 `CrossOriginFrameError`：左键单击退到页面内合成点击并在结果里注明，其余动作报错建议显式 x/y；
  **跨域 iframe 的单击是在该 iframe 内用页面脚本执行的**（ref 保留 `f{n}:` 前缀，路由到那个 frame 自己的文档），不是退到顶层文档去点——早先剥掉前缀会让脚本落在顶层，顶层恰好有同 `role|name|selector` 的元素时就会点错元素；右键/双击没有等价退路，会如实报错而不是假装点过。
- `browser_wait_for` 的探测与 `browser_state` 的 iframe 摘要都覆盖子框架。

截图可用性（两个坑都实测到过）：

- **纯文本模型不该有截图工具**：图片块在请求侧会被剥成一句"媒体已省略"（`resolveImageCapability`），模型既看不到像素也学不到，只会反复截。`buildTools` 现在按三态判据（`supportsImage` 三态，缺省回退 `input`）在不支持图像时**不注册** `browser_shot` 与 `screenshot`；开启视觉辅助（`see_image` 桥）时照常下发——那时图片会变成 `imageId` 占位、可再用 `see_image` 读回。
- **空白帧守卫**：隐藏标签（面板切走时 `<webview>` 只是 `visibility:hidden`）或未渲染页面会拍到纯色帧，而且是合法编码、尺寸正常，之前会被当成功交给模型。现在整页/视口截图（未显式给 `clip`/`ref`）先做 32×32 缩略图判白（与中心像素差 >36 的点占比 <0.5% 视为纯色），可疑就等一拍重拍一次，仍白则回 `blank: true`，工具层明说「这张图不可信」；e2e 也独立实现同一判据断言截图非纯色。

门禁：`bun run typecheck` + `bun run test:desktop`（1907）+ `apps/electron`（568）+ `pi-harness` 浏览器工具用例通过。

顺带修掉的两个真问题：

- **JS dialog 必须常驻拦截**：CDP 空闲 detach 后 `confirm()` 会退回 Electron 原生模态框，盖在主窗口并阻塞主进程（表现为后续 IPC 抛 `UnknownVizError`）。`browser-cdp.ts` 已改为 guest 存活期间保持 attach，并给 dialog 加了 120s 无处理自动放行。
- **拿不到 origin 时不再冒充"用户拒绝"**：空白页/加载中说"先 browser_navigate"，与用户拒绝分开；本地 `file://` 页按 `file://` 作为站点键参与授权。

待办（都需要在真实实例上验证，代码侧已就绪）：

1. `e2e-browser.mjs` 的 dialog / 多标签 / iframe 断言需在打开会话的真实实例上跑通；
2. P3 导入后的真实连通性实测（读真实 Chrome 数据 + 钥匙串授权）；
3. `UnknownVizError` 的残余触发路径：guest 未 attach 期间（例如用户先开 DevTools 后页面自己 `alert()`）以及跨进程 iframe 的 dialog 仍会退回原生模态框，需要实例复现后决定是否补 `Target.setAutoAttach` 订阅 OOPIF 的 dialog 事件。

已与用户确认**暂不做**（不是遗漏，是主动砍的）：

- **最近访问 / 浏览历史**：要新增主进程持久层（url/标题/时间、去重、上限）+ 菜单二级列表，收益是「关标签/重启后找回看过的页」，但当前不做。若将来做，最小面是主进程记录最近 200 条（同 URL 60s 去重，与 `browser-site-permissions` 同款 JSON 落盘）+ ⋯ 菜单「最近访问 ▸」列 12 条、点击在新标签打开，并让 `browser_clear_data` 联动清掉。
- **下载列表 / 书签 / 网页另存为**：前两者没有数据模型（下载只有 `will-download` 拦截、书签无存储），后者要新增主进程 IPC（`savePage` + 保存对话框），一并延后。
- **标签页增强**：拖动排序、固定/分组、重命名、复制标签、空白「新标签页」模型、标签缩略图预览，均未做；右键菜单已有「关闭当前 / 关闭其他」。

## 九、2026-12-25：门控拆组（核心常驻 + 扩展按需）

起因：技能门控上线后，会话里用到 `browser_*` 的比例明显下降（12-07 前 `browser_*` : `WebFetch` ≈ 7.5:1，之后 ≈ 2:1，且集中在少数主动加载技能的会话），根因是「门控靠模型先想到 `use_skill` 才生效」——工具不在表里，模型就直接退回无头抓取；叠加技能描述写好「只读就用 WebFetch」，浏览器变成调试专用。

改动：

- `browser-skill.ts` 拆分工具面：**核心组**（18 个：navigate / snapshot / tabs / open_tab / close_tab / focus_tab / click / type / press / hover / scroll / select / check / back / forward / reload / state / wait_for）只受总开关管、常驻工具表；**扩展组**（9 个：console / network / evaluate / inject_css / fill_login / dialog / shot / resize / drag）仍按 `control-browser` 加载结果门控（技能缺失/禁用/同名遮蔽的回退语义不变）。
- `tools.ts` 按组注册；IM 驱动轮次（threadId 形如 `im:<sessionId>`，没有 `<webview>`）两组都不注入，与 `open_file` / `Question` 同口径；`browser_navigate` 描述补一句「扩展组需 use_skill 解锁」。`resolve.ts` 的 `reloadSkills` 比对标记从 `browser_navigate` 换成 `browser_evaluate`（核心常驻后用 navigate 会永远相等）；`wanted` 同步算上 IM / 无桌面 UI / ACP 三种不注入的形态，避免技能保存时白重建。
- 内置技能 `control-browser` 的口径改为「网页任务优先用可见面板，纯文本/API 才用 WebFetch」，并写明核心常驻、扩展组要加载；`bun run builtin-skills` 重新生成嵌入产物（版本哈希变化，升级后自动重 seed）。
- **禁用语义收紧**：`browser-skill.ts` 把「用户显式禁用内置技能」从「找不到生效条目」里拆出来（`findDisabledBuiltinSkillEntry`）——禁用时扩展组也不下发（核心组照旧）。设置页的内置卡片是锁死的（Switch disabled），正常拼不出这个状态；这条防的是旧数据/手改，以及将来解锁开关。未 seed / 被同名技能遮蔽 / 手造同名非 managed 技能仍回退为全量。
- **体量实测**：18 个核心工具的 schema 共 15.9KB（≈4k tokens，比计划估算翻倍）。工具定义在缓存前缀里，首轮/缓存失效才付这笔钱；若在意前缀大小，按计划里的备用清单把 hover/select/check/state/wait_for 移回扩展组（可降到 ≈2.9k tokens）。
-  knowingly 留下的缺口：加载台账仍只在内存（`secrets.ts`），重启后扩展组需要再 `use_skill` 一次；后端抽象（Chrome 扩展 / headless CDP）与「合并成单一 browser 元工具」仍不做。
- 验证：`browser-skill-gate` 12 pass（含 IM 排除）、`browser-tools` / `browser-config` / `image-tool-gating` 24 pass、`builtin-skills` 8 pass、`standalone.e2e` + gate 19 pass / 2 skip、`tools` / `skills` 广集 126 pass、`bun run typecheck` 五包 + `check:boundaries` 通过。全量 `bun test` 在本机受既有 Windows 临时目录清理问题（state.db-wal 句柄、EBUSY）干扰，不是有效信号。

## 十、2026-12-30：设备模式发糊（光栅比例）

反馈：面板切到设备模式（如桌面 1280）后，右侧内容看起来糊。

根因：设备模式给 `<webview>` 设 1280 逻辑尺寸，再用 CSS `transform: scale()` 缩进四五百像素的面板。但 `<webview>` 是独立进程的 guest：**光栅分辨率由它自己的 `deviceScaleFactor` 决定，宿主的 transform 只把纹理重采样**，于是整页被插值缩小（小字号受损最重；右侧正文区看着最明显）。对照：DevTools 设备模式不糊，是因为它同时设了 `deviceScaleFactor`——本地 Chromium 实测 `dsf=0.54` 时输出纹理 1280→691，而 `innerWidth` 仍是 1280（布局不变），跨导航保持。

改动：

- `browser-cdp.ts` 新增 `setDeviceEmulation()`（覆盖挂在 `CdpState` 上，`ensureCdp` 后连同 `Page.enable` 一起重放）；
- `browser.ts` 新增 `applyEmulation()` / `browser_viewport_scale` 命令：`dsf = clamp(displayScale, 0.1, 4)`、`mobile:false`；`bindPage` 每次 guest 换人补一次；
- 渲染端上报 `displayScale = effScale × devicePixelRatio`（拖拽中与没缩小时报 1，主进程清覆盖：页面要跟手重排）；DPR 变化用 `matchMedia("(resolution: Xdppx)")` 跟；面板未挂载时命令会落空，退避重试 3 次；
- 截图：设备模式下截图输出会跟着 dsf 缩小（dsf=0.359 时实测 460×287），`withCaptureRaster()` 取图期间临时抬到 2x（实测 2560×1600，再由 maxDim 预算裁到 ~1920），拍完按当前状态恢复。
- 后续补丁：`applyEmulation` 的参数改在 `await` 之后读（并发交错时最新状态胜出，不会旧参数盖新状态）；整个函数体进 try（处处 `void` 调用，不能让「面板属于另一个会话」逃成未处理 rejection）；挂载时读视口加退避重试（保活驱逐复活不再静默退回自适应）；关掉 DevTools 时在生命周期已有的 `devtools-closed` 监听里重放覆盖。

验证：`bun run typecheck` 八包通过；`browser-cdp` 单测 14 pass（新增 3 条覆盖重放用例；`sendCdpRacingDialog` 三个旧用例在本机 bun 1.3.14/Windows 上原本就挂，与本改动无关）。真实 Electron `<webview>` 实测（最小复现工程，非整包）：覆盖被接受（`devicePixelRatio` 1 → 0.359，`innerWidth/Height` 回到 1280×800）、清除后恢复 1、**导航与 reload 后覆盖仍在**、截图输出从 460 宽抬到 2560 宽；3× 放大对照下现状路径笔画发虚、修复后紧实。**未** 做完整 app 的目视验收。

