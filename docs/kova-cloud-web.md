# Kova 单用户云端交付与独立 Web 客户端设计

状态：草案（2026-12）。范围：单用户、单租户、无 Electron 的云端/远程交付。
相关实现：`packages/pi-harness`、`packages/pi-gateway`、`packages/kova-client`、
`packages/kova-cli`、`apps/sidecar/pi-agent`、根目录 `Dockerfile`。

> 优先级（2026-12 确认）：**Web 客户端不着急**。先完成无桌面的单用户云端交付
> （provider/model/token 配置、Docker/systemd/TLS、可靠性修复）；Web 客户端作为
> 后续可选阶段，不影响 CLI/SDK/API 直接使用。

## 1. 结论

1. **先做单用户云端可交付，不做多用户/多租户。**
   每套部署一个 dataDir、一个 token、一个 workspace；隔离靠容器/主机，不靠应用层租户。
2. **Web 客户端后续再做，不作为当前阻塞项。**
   CLI / SDK / `kova serve` 已经可以独立工作；浏览器界面是便利层，不是云端交付的前置条件。
3. **将来做 Web 时，不复用 `apps/desktop`。**
   它是 Electron 渲染层，使用 assistant-ui 运行时、`desktop-bridge`、`window.kovaHost`
   与桌面专属能力假设；直接拿静态产物当 Web 客户端会把桌面耦合带进云端。
4. **将来做 Web 时，新建轻量 `apps/web`。**
   React + Vite + TypeScript，静态构建，只通过 `kova-client` 的浏览器 WebSocket
   transport 连接 `kova serve`；当前 `WsTransport` 依赖 Node 的 `ws` 与 `node:fs`，
   需要新增浏览器实现，并让 `KovaClient` 去掉 `process.pid` 等 Node 假设。

## 2. 为什么不复用 `apps/desktop`

| 耦合点 | 影响 |
|---|---|
| assistant-ui 运行时与消息模型 | Web 端会被绑定到桌面端的组件/状态结构，无法只取协议 |
| `desktop-bridge` / `window.kovaHost` | 文件、终端、窗口、对话框等能力在浏览器不存在；大量分支需要重写 |
| Next.js 静态导出 | 产物可用，但页面假设桌面壳注入的宿主能力与路由环境 |
| 桌面专属命令 | browser/computer、screenshot、panel、teams、worktree 等只在 Electron 宿主注册 |
| 体积与依赖 | 复用会把编辑器、终端、图谱等桌面依赖带进 Web 包 |
| 安全边界 | 桌面端默认本机可信；Web 端需要重新做 token、Origin、CSP、XSS 边界 |

结论：复用静态产物只能做“演示页面”，不能做可维护的独立 Web 管理面。新客户端应只依赖
`kova-client` 与协议类型，不依赖 `apps/desktop`、`apps/electron`、assistant-ui。

## 3. 目标与非目标

### 目标

- 无 Electron 的单用户云端服务：`kova serve` + `kova-worker` 可独立部署与使用。
- 云端部署只需：二进制/镜像、dataDir、workspace、token、反向代理。
- 模型/凭据/token 可以在没有桌面的机器上配置。
- CLI / SDK / API 即可完成会话、聊天、审批、提问与历史恢复。
- Web 客户端作为后续可选层：浏览器打开后连接同一服务，不改变 runtime 事实源。

### 非目标（本阶段明确不做）

- 多用户、多租户、邀请、权限组、计费。
- Agent 间协作、Teams、worktree 管理面。
- 文件编辑器、内置终端、完整 IDE。
- Java/Python SDK、基于 `seq` 的增量恢复。
- 新的原生 GUI；native 实验已删除。
- 复用 assistant-ui 或 `apps/desktop` 组件。

## 4. 现状基线

已经可用：

- `kova-worker --standalone` / `--serve`：无宿主运行时与常驻 WebSocket 服务。
- `kova` CLI：`app-server --stdio`、`serve`、`--web`、`provider` / `model` / `token`、`-p` headless。
- `kova-client`：stdio 与 Node WebSocket transport。
- `pi-gateway`：pair/auth、id 重写、prompt 幂等、审批/提问、白名单、限速、静态托管。
- `Dockerfile` / `docker-compose.yml` / `docs/docker.md`（镜像尚未在本机实际 build）。
- 真实链路已验证：
  - 真实模型 headless：`kova -p` 返回精确文本并落盘会话。
  - 真实网关：`kova serve` + `WsTransport` + 真实 bash 工具 + 审批放行 + 历史读取 +
    SIGTERM 优雅退出。
  - 以上均未启动 Electron。

已知缺口：

- 浏览器可直接使用的 WebSocket transport 不存在（Web 阶段再做）。
- Docker 镜像未在真实 Docker 环境构建/运行验证。
- 桌面专属工具在 standalone/serve 中不可用，需要明确支持边界。
- 代码审查发现的可靠性问题（见 §10）。

## 5. 目标架构

```text
┌──────────────────────────────┐
│ Browser                      │
│ apps/web (React + Vite)      │
│  - 会话列表 / 聊天 / 审批     │
│  - BrowserWsTransport        │
└──────────────┬───────────────┘
               │ WebSocket /ws（token 或 pair）
               ▼
┌──────────────────────────────┐
│ kova serve                   │
│ pi-gateway                   │
│  - auth/pair、id 重写         │
│  - 白名单、限速、静态页       │
└──────────────┬───────────────┘
               │ 进程内 NDJSON
               ▼
┌──────────────────────────────┐
│ kova-worker --standalone     │
│ pi-harness                   │
│  - 会话/模型/工具/审批/持久化 │
│  - SQLite + sessions/*.jsonl │
└──────────────┬───────────────┘
               │
               ▼
        dataDir + workspace
```

原则：

- runtime 是会话、队列、审批、提问与持久化的唯一事实源。
- Web 客户端只做协议薄客户端与渲染；刷新/重连后通过 snapshot/history/pending 重建。
- 同一套 NDJSON 帧，stdio 与 WebSocket 语义一致。
- Web 产物由 `kova serve --web-dir` 同源托管，减少 CORS 与 Origin 复杂度。

## 6. `kova-client` 浏览器化改造

### 6.1 新增浏览器 transport

新增 `packages/kova-client/src/ws-browser.ts`：

- 使用浏览器原生 `WebSocket`，不引入 `ws`、`node:fs`、`node:path`。
- 实现现有 `ClientTransport` 接口：`onLine`、`onClose`、`onStatus`、`send`、`start`、`close`。
- 保留与 Node `WsTransport` 相同的握手语义：
  - `{"type":"auth","token"}` → `authed`
  - `{"type":"pair","code"}` → `paired` + token
  - 未认证错误、超时、心跳、指数退避重连、有界发送队列。
- 浏览器没有 token 文件：token 由 `localStorage` 或配对流程提供。

新增 `packages/kova-client/src/browser.ts` 作为浏览器入口：

```ts
export { KovaClient } from "./client";
export { BrowserWsTransport } from "./ws-browser";
export type { ClientTransport, TransportStatus } from "./transport";
```

`package.json` 增加：

```json
"exports": {
  ".": "./src/index.ts",
  "./browser": "./src/browser.ts"
}
```

### 6.2 去掉 `KovaClient` 的 Node 假设

- `nextId()` 当前使用 `process.pid`；浏览器不存在。改为：
  - 优先 `globalThis.crypto.randomUUID()`；
  - 退化为随机数 + 时间戳；
  - 保留 Node 下的可读前缀。
- `timer.unref?.()` 在浏览器是 number，可选链访问安全，但建议封装
  `unrefTimer()` 避免类型/运行时差异。
- `client.ts` 只依赖 `pi-protocol/agent-protocol` 与 transport 接口，不能引入 Node 内建模块。
- 增加浏览器 transport 单测：握手、pair、重连、队列、重复 `accepted` 结算。

### 6.3 配对链接

`kova serve` 已输出：

```text
http://<host>:<port>/#h=<base64url({v:1,host:wsUrl,code})>
```

Web 客户端启动时：

1. 读取 `location.hash` 中的 `h`。
2. 解析出 `wsUrl` 与 6 位配对码。
3. 调用 `pair` 换取 token。
4. token 存 `localStorage`，清除 hash，避免 token/配对码留在地址栏历史。
5. 后续直接用 token `auth`。

注意：配对码是短期凭据；Web 端应有“退出/清除配对”入口。

## 7. Web 客户端范围（MVP）

### 页面结构

```text
┌────────────────────────────────────────────┐
│ 顶栏：Kova / 当前会话 / 连接状态 / 设置      │
├──────────────┬─────────────────────────────┤
│ 会话列表      │ 聊天转录                     │
│ - 新建会话    │ - 用户/助手消息              │
│ - 历史会话    │ - 思考、工具、错误            │
│              │ - 审批卡 / 提问卡             │
│              ├─────────────────────────────┤
│              │ Composer + 模型/审批档        │
└──────────────┴─────────────────────────────┘
```

MVP 功能：

- 连接/配对/退出。
- 会话列表、新建会话、打开历史会话。
- 流式正文、思考内容、工具调用与结果、错误。
- 工具审批：允许 / 拒绝 / 允许并记住（按 `canRemember`）。
- Question：单选、多选、自由文本、Skip/Cancel。
- 模型切换：`list_models` + `set_model`（服务端白名单已放行）。
- 审批档切换：`set_mode` 的 `approvalLevel`。
- 断线重连：`onStatus` + `syncSession` 重新对齐。
- 刷新页面：重新 `list_sessions` / `get_history` / `list_pending`。

MVP 不做：

- 文件树/编辑器/终端。
- MCP/技能/子代理/自动化管理。
- 附件上传（可放二期；协议已支持 `attachments`）。
- 多标签、分屏、主题系统。

### 技术选型

- **React 19 + Vite + TypeScript**：静态构建，产物可直接 `--web-dir` 托管。
  不使用 Next.js，避免 SSR/路由/桌面导出耦合；如后续需要 SEO 或服务端渲染再评估。
- **不使用 assistant-ui**：消息渲染用轻量组件；Markdown 使用 `marked`/`react-markdown`
  并强制 sanitize，禁止 raw HTML。
- 状态：`useReducer` + 一个薄 store；只存视图状态，不复制 runtime 会话事实。
- 样式：CSS Modules 或轻量 Tailwind；复用现有设计 token 时只复制数值，不依赖桌面组件。

### 浏览器端会话状态

- `sessionId` / `threadId` 只作为当前视图选择。
- 不在本地持久化消息；刷新后从 runtime 拉取。
- prompt 进行中刷新页面：旧 `PromptRun` 已丢失，重新 `get_history` + `list_pending` 对齐。
- 断线时提示“连接断开，正在重连”；重连后自动 `syncSession`。

## 8. 无桌面的配置面

云端机器通常没有桌面端，必须能独立配置模型与凭据。

### 推荐：本地 CLI 命令

新增 `packages/kova-cli/src/config.ts`，命令通过本地 stdio worker 的管理命令执行
（同 dataDir 的本地 stdio 不受 `--serve` 白名单限制），或直接操作本地配置存储。

```bash
# provider（密钥从环境变量读取，避免出现在 shell history）
kova provider add \
  --id custom-deepseek \
  --name DeepSeek \
  --base-url https://api.deepseek.com \
  --api openai-chat \
  --model deepseek-chat \
  --api-key-env DEEPSEEK_API_KEY

kova provider list
kova provider remove custom-deepseek

# 模型
kova model list
kova model set custom-deepseek/deepseek-chat

# 服务 token
kova token show --data-dir /data
kova token rotate --data-dir /data
```

约束：

- 不在命令行参数里直接传 API Key；只接受 `--api-key-env` 或交互式输入。
- 不打印 token 全文；`token show` 默认只显示指纹，`--reveal` 才输出。
- provider 配置写入现有 dataDir 存储，与服务端共享同一份事实。

### 备选：配置文件

`<dataDir>/config.json` 声明 provider/model，启动时加载。适合 IaC，但需要定义 schema、
迁移与密钥引用方式；优先级低于 CLI。

### 不做

- 不做浏览器内管理 provider/密钥的 MVP 页面；Web 端只消费已配置模型。
- 不把密钥放进 Web 客户端或 `localStorage`。

## 9. 部署

### Docker

已有 `Dockerfile` / `docker-compose.yml`，但当前开发机没有 Docker，未实际 build/run。
交付前必须补：

```bash
docker build -t kova-server .
docker run -d --name kova \
  -p 127.0.0.1:8787:8787 \
  -v kova-data:/data \
  -v kova-workspace:/workspace \
  -e DEEPSEEK_API_KEY=... \
  kova-server
```

验收：

- 容器内只有 `kova` + `kova-worker`，无 Electron。
- `/healthz` 正常。
- 挂载 workspace 可读写。
- SIGTERM 优雅退出，`server.lock` 清理。
- 非 root（uid 10001）运行。

### systemd

提供 `deploy/kova.service` 示例：

```ini
[Unit]
Description=Kova Agent Server
After=network.target

[Service]
Type=simple
User=kova
WorkingDirectory=/srv/kova
Environment=KOVA_STANDALONE_DATA_DIR=/var/lib/kova
Environment=KOVA_SERVER_HOST=127.0.0.1
Environment=KOVA_SERVER_PORT=8787
EnvironmentFile=/etc/kova/env
ExecStart=/usr/local/bin/kova serve
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

### TLS / 反向代理

- 默认只绑定 `127.0.0.1`；公网由 Caddy/nginx 终结 TLS。
- Caddy 示例：

```caddyfile
kova.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

- nginx 必须保留 WebSocket 升级头。
- `KOVA_SERVER_PUBLIC_URL=https://kova.example.com` 用于生成配对链接。
- Web 客户端与 `kova serve` 建议同源托管（`--web-dir apps/web/dist`），减少 Origin/CORS 面。
- 网关应增加 Origin 校验：只允许配置的 Web 源，避免任意网页连接本地 WS。

## 10. 可靠性修复（与 Web 客户端同期）

来自代码审查，属于交付前必须处理：

| 问题 | 位置 | 处理 |
|---|---|---|
| WS 请求超时后仍在队列，重连补发非幂等命令 | `packages/kova-client/src/client.ts` / `ws.ts` | 超时时移除队列项；只对明确幂等命令做 outbox |
| 网关关闭时 `closed` 帧可能被 `terminate()` 抢掉 | `packages/pi-gateway/src/index.ts` | 先 flush/等待，再关闭连接 |
| CLI 第二次 SIGINT/SIGTERM 不转发 | `packages/kova-cli/src/worker.ts` | 用已发送标记替代 `child.killed` 判断 |
| 动态 token provider 异常、背压、路径穿越无回归测试 | `pi-gateway/test` | 补测试 |
| `seenPrompts` 全局去重可能跨客户端碰撞 | `pi-gateway/src/index.ts` | 按连接/客户端隔离，或要求 requestId 全局唯一并在协议中声明 |
| `KOVA_WEB_DIR` 空白值阻断 fallback | `pi-harness/src/server/serve.ts` | 空白按未设置处理 |

## 11. 分阶段计划

### Phase 1：无桌面配置 + 部署 + 可靠性（当前优先）

已完成：

- `kova provider/model/token` 命令（provider 增删查、模型列表/默认模型、token 查看/轮换）。

待完成：

- Docker 实际 build/run 验证。
- systemd unit、TLS 示例、Origin 校验。
- 可靠性修复与回归测试。

验收：

- 全新 Linux 主机/容器，不装桌面端，只用 CLI 配置 provider，启动 serve，用 CLI/SDK 完成对话与审批。
- token 轮换后旧连接被踢，新 token 可用。
- Docker 镜像内只有 `kova` + `kova-worker`，无 Electron。

### Phase 2：浏览器 transport + 最小 Web 聊天（后续可选）

交付：

- `kova-client` 浏览器入口与 `BrowserWsTransport`。
- `apps/web`：连接、会话列表、聊天、审批、提问、断线重连。
- `--web-dir apps/web/dist` 同源托管。
- 浏览器 e2e：真实 `kova serve` + mock provider；再接真实模型。

验收：

- 浏览器审批一次真实 bash 工具。
- 刷新/断线后历史与 pending 恢复。
- 全程无 Electron 进程。
- 移动端宽度可用（不要求完整响应式设计）。

### Phase 3：体验补齐

- 模型选择器、审批档选择器、会话重命名/删除/归档。
- Markdown 代码块、复制、错误重试。
- Question 多选/自由文本完整交互。
- 附件上传（可选）。

### Phase 4：按需迁移桌面能力

- 浏览器/computer use、截图、文件预览等逐项评估。
- 不在本阶段承诺完整 IDE。

## 12. 风险与开放问题

- **浏览器 transport 与 Node transport 行为漂移**：需要共享协议测试向量，双端跑同一组用例。
- **token 存 `localStorage` 的 XSS 风险**：严格 CSP、无 raw HTML、依赖最小化；后续可评估
  HttpOnly cookie + 同源代理，但会改变鉴权模型。
- **Origin 校验**：WebSocket 默认不执行同源策略；必须显式校验 `Origin` 或只允许同源托管。
- **单用户安全边界**：拿到 token 等于服务进程用户，可执行 bash；公网部署必须 TLS + 强 token +
  最小权限容器。
- **模型配置**：无桌面配置命令是 Phase 1 的关键，否则云端只能手工拷贝 `credentials.json`。
- **Web UI 优先级**：如果只用 CLI/SDK，Web 客户端可以整体后置；但一旦要做，建议按本文新写，
  不复用 assistant-ui。

## 13. 文件计划

新增：

- `apps/web/`：Vite + React + TypeScript。
- `packages/kova-client/src/ws-browser.ts`
- `packages/kova-client/src/browser.ts`
- `packages/kova-client/test/ws-browser.test.ts`
- `packages/kova-cli/src/config.ts`（Phase 1）
- `deploy/kova.service`、`deploy/Caddyfile`（Phase 1）

修改：

- `packages/kova-client/package.json`：`./browser` export。
- `packages/kova-client/src/client.ts`：去掉 `process.pid` 假设。
- `packages/pi-gateway/src/index.ts`：Origin 校验、关闭 flush、幂等隔离。
- `packages/pi-harness/src/server/serve.ts`：`--web-dir` 空白处理。
- `docs/kova-cli.md`、`docs/docker.md`、`docs/agent-protocol.md`：补 Web/配置/部署说明。

## 14. 验收命令（目标态）

```bash
# 单测与类型
bun run test:client
bun run test:gateway
bun run test:cli
bun run typecheck
bun run check:boundaries

# 构建 Web
bun run --filter kova-web build

# 启动服务并托管 Web
kova serve --host 127.0.0.1 --port 8787 \
  --data-dir /tmp/kova-cloud \
  --web-dir apps/web/dist

# 健康检查
curl -fsS http://127.0.0.1:8787/healthz

# 浏览器：打开配对链接 → 新建会话 → 真实模型对话 → 审批 bash → 刷新恢复历史
```
