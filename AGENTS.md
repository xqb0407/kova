# Agents

Kova（扣瓦）——跨平台桌面 AI 助手。仓库注释、文档、commit message 均用中文。

## 架构（三层，边界严格）

- **主进程** `apps/electron/main/`：Electron/Node——命令路由、fs/sqlite/pty/通知/托盘等系统能力；`preload/` 提供 `window.kovaHost`。
- **渲染层** `apps/desktop/`：Next.js + assistant-ui（静态导出）；`desktop-bridge/` 是桌面桥抽象（invoke/事件/窗口/对话框），渲染层不得直接触系统。
- **sidecar** `apps/sidecar/pi-agent/`：AI Agent 本体（bun 编译单文件二进制），经 stdio NDJSON 与宿主通信；`--acp` 可作为标准 ACP agent。
- **packages/**：`pi-protocol`（前后端共享协议类型，改协议先改这里）、`pi-runtime`（会话运行时/回放）、`pi-sandbox`（沙箱边界）、`pi-ai`/`pi-agent-core`/`uhp-protocol` 等。

## 常用命令（bun，非 npm/yarn；Node ≥ 20）

```bash
bun run dev            # 一条命令起三层热更（自动 next dev :3000 + Electron）
bun run typecheck      # pi-runtime/uhp-protocol/desktop/main 四包 tsc
bun run verify:goal    # 全量门禁：全部单测 + typecheck + check:type/patches/versions/changelog
bun run test:desktop   # 桌面端单测（bun test）
bun run test           # sidecar 测试
```

E2E：CDP 冒烟脚本在 `apps/electron/scripts/`（`e2e-smoke/e2e-chat/e2e-git…`），先以 `--remote-debugging-port=922x` 起 Electron。

## 约定与坑

- **版本单一事实源**：`apps/electron/package.json` 为打包权威；根与 `apps/desktop` 的版本由 `scripts/release.mjs` 同步，三处必须一致，不要手改其一。
- **依赖补丁**：`patches/` + 根 `package.json` 的 `patchedDependencies`；改动后跑 `bun run check:patches`。第三方 notices 由脚本生成（`generate-third-party-notices.mjs`），不手编。
- **CHANGELOG**：由 `scripts/build-changelog.mjs` 从 git 历史构建，勿手编 CHANGELOG.md；`bun run check:changelog` 校验。
- **数据目录**：打包版 `~/Library/Application Support/com.kova.assistant`，dev 用 `.dev` 后缀独立目录，`KOVA_DATA_DIR` 可覆盖（e2e 用）；有单实例锁。
- **密钥/安全边界**：API Key 本地加密存储，MCP secret 注入有专门边界——动相关代码前先读 `docs/secrets-storage-hardening.md`、`docs/mcp-secret-injection.md`、`docs/sandbox.md`。
- 内置插件机制已移除，插件由外部插件仓库经市场安装；canvas/office/ui-design 不在本仓。

## 文档索引

敏感区域先读对应文档再动手：`docs/`（uhp、acp、remote-access、im-channels、goal-mode-v2、turn-assembly、git-worktrees 等）、`docs/agents/`（checkpoint、subagent、shell-write-policy 等）。设计取舍见 `PLAN.md`，实现记录见 `PORTING-NOTES.md`。

# 设计规范
遵循@DESIGN.md@


