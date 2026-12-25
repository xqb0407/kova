# Docker 部署（独立 Agent 服务）

`kova serve` 是无 Electron 的独立 Agent 服务，可直接装进容器。仓库根目录提供：

- `Dockerfile`：多阶段构建，Builder 编译 Linux 版 `kova` + `kova-worker`，运行阶段基于
  `debian:bookworm-slim`，非 root（uid 10001 `kova`）运行。
- `docker-compose.yml`：默认数据卷、工作区卷、健康检查、常用环境变量与回环端口映射。
- `.dockerignore`：只把 `packages/*`、`apps/sidecar/pi-agent` 与 `apps/electron/package.json`
  送进构建上下文，不拉 `apps/desktop` / Electron 依赖。

> 运行阶段镜像内包含 `git`、`bash`、`curl`、`ripgrep`、`openssh-client`、`tini`；`tini` 作 PID 1
> 转发信号，`/app/kova serve` 启动时自动拉起同目录 `/app/kova-worker`。
> 服务模式默认白名单（只放行会话/聊天/交互/队列/模型切换/收件箱/只读查询）；管理面需
> `--allow-admin` 或 `KOVA_SERVER_ALLOW_ADMIN=1`。

## 快速开始（docker run）

```bash
docker build -t kova-server .

docker run -d --name kova \
  --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v kova-data:/data \
  -v kova-workspace:/workspace \
  -e ANTHROPIC_API_KEY=sk-ant-... \
  -e KOVA_SERVER_PUBLIC_URL=https://kova.example.com \
  kova-server

docker logs kova
```

启动日志（stderr）会输出一行 `{"event":"listening",...}` 与配对链接；若未设置
`KOVA_SERVER_TOKEN`，token 自动生成并写入容器内 `/data/server/token`（0600）：

```bash
docker exec kova cat /data/server/token
# 或显式指定（至少 16 字符）：
# -e KOVA_SERVER_TOKEN=<32+ 位随机串>
```

浏览器打开配对链接（或 `http://<host>:8787/#h=...`），或用 `packages/kova-client` 的
`WsTransport` 连接 `ws://<host>:8787/ws`。健康检查：`curl http://127.0.0.1:8787/healthz`。

## Docker Compose

```bash
cat > .env <<'EOF'
# 模型凭据（按需）
ANTHROPIC_API_KEY=sk-ant-...
# 公网地址（经反向代理时填写，用于生成配对链接）
KOVA_SERVER_PUBLIC_URL=https://kova.example.com
# 可选：显式固定 token（>=16 字符）；留空则自动生成到 /data/server/token
# KOVA_SERVER_TOKEN=
# 可选：放行管理命令（默认关闭）
# KOVA_SERVER_ALLOW_ADMIN=1
# 可选：宿主端口 / 绑定地址
# KOVA_PORT=8787
# KOVA_BIND_ADDR=127.0.0.1
EOF
docker compose up -d --build
docker compose logs -f kova
```

数据与工作区使用命名卷 `kova-data`（`/data`）与 `kova-workspace`（`/workspace`）。
需要挂载宿主机项目目录时把 `kova-workspace:/workspace` 换成
`/path/to/project:/workspace`，并确保容器 uid `10001` 对该目录有读写权限
（或按项目调整镜像/Compose 的 user；不要用 root 运行）。

### 托管现有网页界面（可选）

`apps/desktop` 静态产物 `apps/electron/renderer-out`（`bun run build:renderer` 生成）可挂载到
`/app/web`，`kova serve` 会自动探测 `/app/web` 并托管；也可显式 `--web-dir /app/web`：

```yaml
volumes:
  - ./apps/electron/renderer-out:/app/web:ro
command: ["serve", "--web-dir", "/app/web"]
```

不挂载时 `/` 返回提示页，API `/ws` 与 `/healthz` 正常可用。

## 公网访问与反向代理

默认镜像内监听 `0.0.0.0:8787`，但 Compose 只映射宿主机 `127.0.0.1:8787`，推荐由同机
Caddy/nginx 终结 TLS 或走 Tailscale/WireGuard：

```caddyfile
kova.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

nginx 需保留 WebSocket 升级头：`proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection "upgrade"; proxy_set_header Host $http_host;`。

- 设置 `KOVA_SERVER_PUBLIC_URL=https://kova.example.com`，让配对链接使用公网地址；
- **不要**把 8787 直接裸奔公网；公网只开放反向代理的 443；
- 单 owner 模型：拿到 token/配对码的客户端等价于容器用户，可在 `/workspace` 执行 bash/git 等工具；
  不要把 Docker socket、宿主机敏感目录挂进容器；
- 默认不允许管理面命令；需要远程改模型/凭据时显式开启 `--allow-admin`/`KOVA_SERVER_ALLOW_ADMIN=1`
  并确保只暴露给可信客户端（或改用环境变量注入模型凭据）。

## 数据与运维

- `/data`：`state.db`、`sessions/`、`server/token`、`server.json`、插件/技能/主题等，按卷备份；
- `/workspace`：Agent 默认工作目录；会话可在 prompt/new_session 里指定其下或其它已挂载目录；
- 镜像 `HEALTHCHECK` 每 30s 访问 `/healthz`；`docker stop` 通过 `tini` → `kova` → `kova-worker`
  优雅关闭（在飞轮次结算、工具进程收尾）；
- 模型凭据优先通过环境变量（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、
  `GEMINI_API_KEY`、`OPENROUTER_API_KEY`、`ZAI_API_KEY` 等）；共享凭据文件
  `~/.kova/credentials.json` 默认不挂载（桌面端加密导出与容器机器密钥通常不匹配）；
- 多架构：在目标平台（amd64/arm64）构建即可，Builder 按容器架构编译对应 Bun 单文件二进制；
- 若使用 SSH 远程项目，镜像已带 `openssh-client`，挂载 `~/.ssh` 时注意只读与 known_hosts 信任边界。

## 已知边界

- 这是**单用户 Agent 服务**，不是多租户沙箱；`/workspace` 里工具拥有容器用户权限，需要更强隔离时
  请拆容器或使用外层沙箱；
- 服务模式不注册桌面专属工具（browser/computer、screenshot/open_file、plan_* HITL、teams/worktree 等），
  见 [standalone.md](standalone.md)「工具」；
- `kova-automation` 未放进运行镜像：`serve` 模式下定时任务由 worker 进程内调度器负责；
- 镜像默认不内置静态网页产物，需要网页时按上面的方式挂载 `renderer-out`。
