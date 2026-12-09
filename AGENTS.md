# Agents

Kova（扣瓦）——跨平台桌面 AI 助手。仓库注释、文档、commit message 均用中文。

## 架构（三层，边界严格）

- **主进程** `apps/electron/main/`：Electron/Node——命令路由、fs/sqlite/pty/通知/托盘等系统能力；`preload/` 提供 `window.kovaHost`。
- **渲染层** `apps/desktop/`：Next.js + assistant-ui（静态导出）；`desktop-bridge/` 是桌面桥抽象（invoke/事件/窗口/对话框），渲染层不得直接触系统。
- **Agent 运行时（harness）** `packages/pi-harness/`：AI Agent 本体——会话、模型、工具、审批、自动化与 ACP。只经 workspace 包名依赖别处，不得反向依赖 desktop/electron/React（`bun run check:boundaries` 把关）。同一份运行时四种形态：桌面 host（`PI_SESSIONS_DIR`）、standalone（`--standalone`，无宿主自包含，见 `docs/standalone.md`）、ACP（`--acp`，见 `docs/acp.md`）、无宿主本地直跑（冒烟/旧测试）。
- **sidecar 壳** `apps/sidecar/pi-agent/`：只有薄入口与 `scripts/build-sidecar.ts`（bun 编译单文件二进制，产物路径不变）；入口只 `import "pi-harness/main"`，不写实现。
- **packages/**：`pi-harness`（Agent 运行时，改协议先改 `pi-protocol`）、`pi-protocol`（前后端共享协议类型）、`pi-runtime`（会话运行时/回放）、`pi-sandbox`（沙箱边界）、`pi-ai`/`pi-agent-core`/`uhp-protocol` 等。

## 常用命令（bun，非 npm/yarn；Node ≥ 20）

```bash
bun run dev            # 一条命令起三层热更（自动 next dev :3000 + Electron）
bun run typecheck      # pi-harness/pi-runtime/uhp-protocol/desktop/main 五包 tsc
bun run verify:goal    # 全量门禁：全部单测 + typecheck + check:type/patches/versions/boundaries/changelog
bun run test:desktop   # 桌面端单测（bun test）
bun run test           # Agent 运行时测试（pi-harness）
bun run check:boundaries  # 包边界：pi-harness 不依赖桌面壳，sidecar 壳只依赖 pi-harness
```

E2E：CDP 冒烟脚本在 `apps/electron/scripts/`（`e2e-smoke/e2e-chat/e2e-git…`），先以 `--remote-debugging-port=922x` 起 Electron。**必须同时设 `KOVA_DATA_DIR` 与 `KOVA_CREDENTIALS_FILE`（都指沙箱）**：桌面实例启动会整文件重建用户级 `~/.kova/credentials.json`（ACP/standalone 的共享凭据镜像），不隔离会把真实配置覆盖成测试数据；守门测试 `test/e2e-script-isolation.test.ts` 检查每个脚本都带这条隔离。

## 验证

- 改完代码先在受影响包跑定向测试；提交前跑 `bun run typecheck`。
- 跨包协议、发布、打包相关改动再跑 `bun run verify:goal`；不要把全量门禁当成每次编辑后的默认动作。
- 未执行或环境受限时如实说明。

## 约定与坑

- **版本单一事实源**：`apps/electron/package.json` 为打包权威；根与 `apps/desktop` 的版本由 `scripts/release.mjs` 同步，三处必须一致，不要手改其一。
- **依赖补丁**：`patches/` + 根 `package.json` 的 `patchedDependencies`；改动后跑 `bun run check:patches`。第三方 notices 由脚本生成（`generate-third-party-notices.mjs`），不手编。
- **CHANGELOG**：由 `scripts/build-changelog.mjs` 从 git 历史构建，勿手编 CHANGELOG.md；`bun run check:changelog` 校验。
- **数据目录**：打包版 `~/Library/Application Support/com.kova.assistant`，dev 用 `.dev` 后缀独立目录，`KOVA_DATA_DIR` 可覆盖（e2e 用）；有单实例锁。
- **密钥/安全边界**：API Key 本地加密存储，MCP secret 注入有专门边界——动相关代码前先读 `docs/secrets-storage-hardening.md`、`docs/mcp-secret-injection.md`、`docs/sandbox.md`。
- 内置插件机制已移除，插件由外部插件仓库经市场安装；canvas/office/ui-design 不在本仓。

## 文档索引

敏感区域先读对应文档再动手：`docs/`（uhp、acp、standalone、remote-access、im-channels、goal-mode-v2、turn-assembly、git-worktrees 等）、`docs/agents/`（checkpoint、subagent、shell-write-policy 等）。设计取舍见 `PLAN.md`，实现记录见 `PORTING-NOTES.md`。

# 设计规范
遵循@DESIGN.md@


