# 内置浏览器：tab 模型与权限边界

实现状态以 [browser-panel-plan.md](./browser-panel-plan.md) 的进度小节为准；本文只描述**现在真实成立的模型与边界**，改动这块代码前先读它。

## 一、三层职责

| 层 | 位置 | 负责 |
| --- | --- | --- |
| 工具层（harness） | `packages/pi-harness/src/tools/browser-tools.ts`、`browser-config.ts` | schema、开关门控、每动作发 `data-panelOpen` |
| 执行层（主进程） | `apps/electron/main/browser.ts` + `browser-cdp.ts` / `-snapshot` / `-network` / `-permissions` / `-debug-policy` / `-cookie-store` / `-login-store` | `pages` 表、定靶、CDP、快照、console/network 缓冲、权限与凭据 |
| 展示层（渲染端） | `apps/desktop/lib/panels/panel-tabs.ts`、`agent-thread/agent-panel/*` | tab 记录与保活台账、`<webview>` 挂载与可见性、标签操作执行 |

事实源划分（别弄反）：

- **tab 记录与"哪些 tab 存在"** → 渲染端 store（`panel-tabs.ts`），主进程通过 `browser_tab_sync` 拿镜像（`tabIndex`）；
- **"哪些页真的挂载了"** → 主进程 `pages` 表（每个 `<webview>` did-attach 后 `browser_bind_guest` 登记）；
- **"agent 该打哪一页"** → 主进程 `targetPage(owner, tabId)`。

## 二、tab 生命周期

```
openPanelTabFor / focusPanelTabFor ──► tab 记录（id/url/title，持久化）
                                        │
                    keepBrowserTabAlive │ 进保活台账（与"是否显示"无关）
                                        ▼
                        常驻挂载 <webview>（hidden 用 visibility + 绝对定位）
                                        │ did-attach
                                        ▼
                        主进程 pages 表登记 {owner, tabId, selected, visible}
                                        │
        关标签 / 会话删除 ─────────────► 摘台账 + 卸载（guest 销毁）
        保活预算超限（默认 4 个）─────► LRU 驱逐（pane 卸载，标签记录留着；不会自动复活）
```

硬约束：

1. **隐藏只能用 `visibility` / 定位，不能用 `display:none`** —— 后者停止渲染，页面会被冻结，后台会话的 agent 就等不到结果。
2. 保活预算默认 4 个（`MAX_KEEP_ALIVE_BROWSER_TABS`，同一会话另有 4 个的上限）。只有**当前显示会话的激活标签**绝对免驱逐；其余标签（含当前显示会话里的其他标签）一律参与预算，最近 30s 内被驱动过的只在排序上优先保留（主进程 `actionBusy` 的渲染端近似），不再豁免。
3. 驱逐 = 从保活集合 `keepAliveBrowserTabs` 里摘掉（**没有独立的 evicted 台账**）：pane 卸载、guest 销毁，标签**记录**仍在（url/title 可恢复）。被驱逐的标签**不会自动复活**——只有重新打开/聚焦它、或所属会话回到前台，才重新进保活集合；复活时按记录里的 url 重新加载。
4. 冷启动/刷新不主动拉起历史浏览器标签（`isPageReload` 直接丢弃 browser tab），只有进保活台账才挂载。

## 三、定靶与跨会话隔离

- `targetPage(owner, tabId)`：给了 `tabId` 就按标签找，**并且校验 `owner`**——跨会话的 `tabId` 拿不到页；没给则优先 `selected`，再退到该会话唯一页。
- 前端把"该会话当前激活的浏览器标签"标成 `selected`；后台隐藏的 pane 可能 `selected=true` 但 `visible=false`——这不算"面板没开"。
- 动作类工具（含 `browser_console` / `browser_network` / `browser_fill_login`）都接受可选 `tabId`；`browser_tabs` / `browser_open_tab` / `browser_close_tab` / `browser_focus_tab` 是标签层工具。
- **ref 的稳定性与作用域**：ref 是 `role|name|selector` 的 FNV-1a 哈希，存在页面（每个 frame 各一份）的 `window.__kovaRefs` 里，**跨快照稳定**——元素没被换掉就还是同一个 ref，所以增量 diff 才成立；只有元素本身被替换（selector 变化，ref 随之变化）或所在 frame 被卸载/页面导航，旧 ref 才会报 stale。反过来，正因为 ref 只由元素自身特征派生，**结构相同的两个页面（或两个标签）里同形元素会命出同一个 ref**：工具调用必须带 `tabId` 定靶，且不要相信来自另一个标签上一次快照的旧 ref（它可能正好落在"长得一样但不是原元素"的节点上，静默点错）。

## 四、三条控制回路（别混用）

| 通道 | 发起方 | 消费方 | 用途 |
| --- | --- | --- | --- |
| `data-panelOpen` chunk | 工具层（每个浏览器动作） | `pi-client-base.ts` → 落属主会话的桶 | 动作前确保有 tab 可打；带 `tabId` 时激活该标签，否则**优先复用当前活动（activeId）的同型标签**，没有活动同型标签才退回首项 |
| `browser:tab-op` 事件 | 主进程 `runTabTool` | `agent-thread/base.tsx` | 建 / 关 / 激活标签（标签层工具专用） |
| `browser_tab_sync` 命令 | 渲染端 store 变更 | 主进程 `tabIndex` | 让主进程能列出"存在但没挂载"的标签 |

标签层工具**不发** `data-panelOpen`：否则 `browser_open_tab` 会被前端的「复用当前活动同型标签」逻辑顶成同一个标签。

## 五、权限边界（从外到内）

1. **总开关**：`browser-config.ts` 的 `enabled` 关掉 → 整组工具不注入；`pixelShot` 关 → `browser_shot` 不注入。execute 内还有一道实时门控。
2. **分区隔离**：面板用 `persist:browser-panel`，与用户真实浏览器完全隔离；`browser_clear_data` 清空存储、缓存、站点权限与内存授权。
3. **网页权限**（页面要摄像头/定位等）：`browser-permission-policy.ts` 默认拒绝，敏感权限走气泡（`browser:permission-request` → 用户四态 → `browser_permission_resolve`，20s 未答按拒绝），自动化期间直接拒绝。
4. **agent 能力授权**（P4，站点维度）：记录在 `browser-site-permissions.json`，键名 `agent.evaluate` / `agent.console` / `agent.network`。
   - `console` / `network` 只读，**默认放行**；
   - `evaluate` 能在页面里执行任意脚本，**首次在某 origin 使用问一次**；允许一次=会话内有效，始终允许=落盘，拒绝=落盘，关闭/超时=本次拒绝；
   - 本地 `file://` 页没有 http origin，按 `file://` 作为一个站点键参与同一套授权（否则本地 html 预览页永远用不了 evaluate）；
   - 页面还没导航/是空白页时拿不到可授权站点，报错会明确要求先 `browser_navigate`，**不冒充"用户拒绝"**（两回事，文案分开）；
   - **不认任何自动化标记**：`ensureAgentDebugConsent` 早先的 `isBrowserAutomationActive()` 自动放行已删除——那个标记每个普通动作都会打、结束后还留 3 秒，拿它当"免询问"等于相邻调用或并发动作都能放行 evaluate 并写进整个应用会话。所以任何 agent 动作（含 e2e 驱动）都走站点询问；E2E 需要免询问时用 `browser_debug_consent_set` 预写站点记录（与"用户点了始终允许"同一条路径）；
   - 改判入口：`browser_debug_consent_list` / `browser_debug_consent_set`，设置页「智能体 → 浏览器 → AI 站点授权」已接（按 origin + 能力逐条 允许 / 禁止 / 每次询问）。
   - **有意的例外**：`browser_fill_login` 自己用 CDP `Runtime.evaluate` 往页面里注入填表脚本（原生 setter + input/change 派发），**不经过上面 `agent.evaluate` 的按站授权**——否则填一次密码要先让用户给站点开"执行任意脚本"，等于为了小口子开大口子。约束是：只用**当前页 origin 精确匹配**的已存凭据（origin 只认 `page.wc.getURL()`，没有任何入参能替换目标站点），且**密码永不回传给模型**（返回值只有填了哪个账号 + 下一步）。残余风险：填表脚本跑过之后，若该站点授权过 `agent.evaluate`，模型能用 `browser_evaluate` 把密码框的值读回来——这是软约束（提示词 + 工具描述里禁止），**不是安全边界**。
5. **登录凭据**（P3）：
   - cookie 导入与密码导入都**只挂 UI 命令，不给 agent 工具**；返回值只有计数与域名，永不含值；
   - 密码用 `safeStorage` 逐条加密落 `browser-logins.json`（0600），钥匙串不可用时**拒绝导入**；
   - agent 侧只有 `browser_fill_login`（按 origin 精确匹配、密码注入页面、**永不回传**）；提交仍走 `browser_click` / `browser_press`，不绕过验证码；
   - `browser_evaluate` 的描述里写明禁止读取密码/cookie/token。

## 六、已知限制

- **iframe**：快照已逐帧合并（ref 前缀 `f<n>:` = frameTreeNodeId，n 跨快照稳定）；`browser_type` / `browser_select` / `browser_check` / 带 ref 的点击/滚动/截图按前缀路由到对应 frame。同源 iframe 的可信点击靠逐层 `window.frameElement` 叠偏移；**跨域 iframe 拿不到坐标**，`browser_click` 退到页面内合成点击（无 user activation），hover/drag 明确报错并建议显式 x/y。单次快照最多读 12 个 iframe，超出的在头部标注数量；
- **增量快照**：已做（ref 稳定哈希 + `browser-snapshot-diff.ts`）；`browser_snapshot { full: true }` 回全量，首次/导航后自动回全量；
- **面板未挂载即无浏览器**：`<webview>` 只能活在渲染端，面板组件被卸载（如切到非聊天视图）时后台会话也打不了浏览器，工具会等到 `PANEL_WAIT_MS`（5s）后报错；
- **Windows 密码导入**：DPAPI 解不了，明确报"暂不支持"；
- **非桌面形态**（standalone / ACP）没有浏览器后端；
- 设置页「智能体 → 浏览器」分区已接入上面全部命令（能力开关、导入 Chrome 登录状态、已存密码清单与清空、数据清理、AI 站点授权逐站点改判），原先"只有命令层"的记录已过期；
- 标签管理只做了最小面（关闭当前 / 关闭其他）：拖动排序、固定/分组、重命名、复制标签、标签缩略图、下载列表、书签、最近访问均未做（理由见 `browser-panel-plan.md` 第八节）。
