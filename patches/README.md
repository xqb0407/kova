# 依赖补丁

> 2026-10-01 修正：早前版本的本 README 曾错误记载「pi-agent-core 0.99.2 上游已修
> estimateTokens」——当时 node_modules 里残留着未走 patch 注册流程的手工守卫，被误判
> 为上游自带。`bun patch` 重置后核实：**0.99.2 原始代码三处分支全部裸访问**。两个包
> 均需 patch，已全部注册。
>
> 2026-10-17（pi 1.3.0 升级）：`pi-agent-core` 1.0.0 移除了 experimental harness，
> compaction/skills 代码已迁到 `packages/pi-harness/src/vendor/pi-harness/`
> （见该目录 NOTICE.md）。`pi-agent-core` 的 patch 因此删除；同类守卫改由 vendored
> `estimateTokens` 承担。`pi-ai` patch 已重生成到 1.3.0。
>
> 2026-11-09（pi 1.5.0 vendor）：`pi-ai` / `pi-agent-core` 已以源码 vendor 进
> `packages/pi-ai`、`packages/pi-agent-core`（1.5.0），`pi-ai` 补丁退役；本目录
> 当前只保留 `@assistant-ui/core` 的补丁。下方 pi-ai 章节保留为历史记录。

## @earendil-works/pi-ai@1.3.0（已退役，保留为历史）

### 1. estimate.js（token 估算守卫）

`estimateMessageTokens` assistant 分支三类块裸访问（toolCall 分支改为显式
`block.type === "toolCall"` 前置，原 else 会把任何未知块类型当 toolCall 取
`block.name.length`）；`estimateTextAndImageContentChars` 的 text 分支补
`typeof block.text === "string"`（对应上游 issue #6819 更正诊断：畸形
toolResult 触发此函数，且 `clampMaxTokensToContext` 每次请求前都跑）。

### 2. anthropic-messages.js / openai-completions.js（空 text 块过滤）

构建请求体时对 text 字段调 `.trim()`，畸形块会让请求 400。补丁过滤
`typeof b.text === "string" && b.text.trim().length > 0`。

### 3. transform-messages.js（用户图片不降级）

pi-ai 原版 `downgradeUnsupportedImages` 会在 `model.input` 不含 `"image"` 时把
user 消息里的图片静默替换成占位文本。Kova 的既定行为是「用户图片一律放行，
端点不支持时报错可见，好过静默吞图」，所以补丁移除 user 分支；toolResult
分支保留（provider 兼容）。回归门：`test/api/transform-images.test.ts`。

### 已知纵深缺口（评估后不修，勿当活跃 bug）

- anthropic-messages / openai-completions 的 `block.thinking.trim()`：
  消毒层 normalizeBlock（sidecar transcript.ts）已保证 thinking 块仅在
  thinking 为 string 时放行，活跃路径封死。
- mistral-conversations 的同类访问：项目不使用 mistral provider。

## @assistant-ui/core@0.3.44

0.3.44 起 `useRemoteThreadListRuntime` 对没有 `unstable_Provider` 的 adapter（Kova 的
pi/cloud adapter 都是）走新的 `RemoteThreadList` store client，旧
`RemoteThreadListThreadListRuntimeCore` 只在 `unstable_Provider` 分支保留且已标记
deprecated。补丁因此改打在活跃路径
`dist/react/client/RemoteThreadList.js`（同时也适用于旧类在未来升级中被彻底移除的
情况；若后续上游恢复使用旧类，需把下面两处按同样口径迁移）：

1. **断连类 thread list 加载失败降级日志**
   `getLoadThreadsPromise` 的 catch 与 `loadMore` 的 catch 里，上游固定
   `console.error`。与桌面端网关断开时列表加载失败是必然的预期状态，React Native
   开发构建会把 `console.error` 弹成 LogBox 红条盖住 UI。补丁按错误文案识别
   connectivity 类失败（connection closed / not connected / failed to fetch /
   network error / timeout / unauthorized / ...）降级为 `console.log`；其它错误照旧
   `console.error`，不掩盖真问题。

2. **切线程乐观翻转 `mainThreadId`**
   `selectThread` 上游要等新线程 runtime 附着完成（`ensureThread` /
   `isThreadAttached`）后才 `assignMainThreadId(current.id)`，等待窗口内 UI 一直
   渲染上一条会话（移动端叠加路由转场后「先闪上次对话，再骨架，才加载」肉眼可见）。
   补丁在进入 `try` 后立刻乐观 `assignMainThreadId(targetId)` 并通知
   `notifyRemoteId`：`getMainThreadRuntimeCore` 落到 `EMPTY_THREAD_CORE`
   （`isLoading=true`、`messages=[]`），thread UI 直接进入历史骨架态；附着失败或
   线程在切换中途消失（`newThread && current.status !== "new"` 等）时回滚到原
   线程并原样抛错。副作用（均为改善）：`onThreadIdChange` 提前触发、切换窗口内对
   主线程发消息落到 inert 空核报错而不是误发进旧线程。

3. **线程项查找缓存（`ClientThreadListRuntimeCore.js`）**
   上游 `getItemById` 每次都 `state.threadItems.find(...)` 线性扫全部会话，且
   `threadItems` getter 每次 `items.some(...)` 逐项比对；侧栏每行有多个
   `useAuiState(s => s.threadListItem…)` 选择器，切会话的一次 store 通知就触发
   上百次调用（247 个会话时 4x CPU 降速 profile 里占 ~15ms 等效主线程）。
   补丁让 getter 在同 state 身份下 O(1) 命中缓存；返回的 `threadItems` Map 保持
   只按 id 键控（`ThreadListClient` 会 `Object.keys` 它逐项建资源，混入 remoteId
   别名会在 `id !== remoteId` 的新会话上产生重复列表项），另建只含 id/remoteId
   的 lookup Map 给 `getItemById` 查；未命中再走原 `__internal_getThreadBody` /
   pending 兜底链。state 变化（标题/状态更新）时重建 Map。

旧 0.3.27 补丁改的是 `RemoteThreadListThreadListRuntimeCore.js`；升级到 0.3.44 后该
文件已不是 Kova adapter 的活跃路径，保留旧补丁只会误导，已随升级替换。

## @assistant-ui/store@0.3.26

文件：`dist/utils/thread-viewport-auto-scroll.js`（`client.js` 仅 re-export 该模块，dev 与打包构建共用）。

背景：Kova 的轮次折叠（`TurnProcess`）与共享 `Collapsible` 自带滚动协调器
（`components/agent-thread/fold-scroll-coordinator.ts`）。此前协调器里的 `suspendViewportScroll`
只能暂停我们自己的 `ViewportScrollManager`，管不到框架内部的 `followGrowth`——展开折叠时框架
仍逐帧调用 `scrollToBottom({ top: scrollHeight, behavior: "instant" })` 把视口往下拽，协调器又
反向补 `scrollTop`，观感就是「点收起先抬高再掉下去 / 展开时被顶一下」。

补丁仅改 `followGrowth` 与 `handleScroll` 两处入口（均带 `[kova patch]` 注释）：
开头检查视口是否带 `data-fold-suspend` 属性：挂起期间既不写 `scrollTop`，也不翻转
`followBottom` / `intent` / `followPaused` 状态（只同步 `lastScrollTop`、`lastScrollHeight`、
`atNativeBottom` 几何基准，防止摘除挂起后把动画造成的位移误判成用户向上滚）。折叠协调器在动画
会话创建时给聊天视口挂上该属性，最后一个会话结束时摘除（不派发合成 scroll 事件）。
补丁不改上游 `pauseFollowOnExpand` 等状态机逻辑，避免对视口内输入框区域的展开控件误置
`followPaused` 导致后续流式回复不再贴底。

门禁：`bun run check:patches`（`scripts/check-patches.mjs`）。

## 升级指引（同上）

升级任一包版本时：`bun patch <pkg>@<ver>` 后**逐处核对**守卫是否需要迁移——
不要以 node_modules 现状判断「上游已修」（它可能混着未注册的手工改动），
以 `bun patch` 重置后的 pristine 内容为准。pi-agent-core 的 harness 能力已
vendor 到 sidecar，不要再从 core 恢复同名导入。
