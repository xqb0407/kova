# 跨机配置同步（配置包导出/导入）

多台 Kova 设备/新机器迁移本机配置的显式打包通道；远程项目执行仍遵循
「本地 runtime + 远端执行器」，不把配置推给远端项目目录。

## 范围

- 导出类别（固定）：`skills`（应用数据 `skills/`）、`commands`（全局命令目录）、
  `subagents`（系统子智能体目录）、`mcpServers`（系统 `mcp.json` 的 `mcpServers`）、
  `hooks`（kv `pi.hooks`）、`pluginRefs`（市场登记 + 已装插件引用，**不含插件包文件**）。
- 不进包：会话转录/记忆/usage/自动化历史、项目级 `.kova` 配置、插件二进制/缓存、
  API Key/凭据库。
- 协议：`config_export_pack`、`config_preview_pack`、`config_apply_pack`（加性，见
  `packages/pi-harness/src/protocol/handlers/config-sync.ts`）；桌面入口：设置 →
  备份与存储 → 配置同步（`config-sync-settings.tsx`）。

## 格式与安全

- `format: "kova-config"`, `version: 1`，`categories` 按需出现；文件为普通 UTF-8 JSON。
- 默认导出脱敏：MCP `env`/`headers` 的值统一写成 `"<redacted>"`（保留 key 名与其他
  结构字段）；hooks 的 `command`/`args` 等里的 `KEY=...`、`Authorization: ...`、
  `Bearer ...` 与常见 token 前缀替换为 `<redacted>`。
- 显式勾选「包含凭据」时必须设置口令，整包加密为外层信封：
  `AES-256-GCM`（12B nonce / 16B tag）+ `PBKDF2-SHA256` 600,000 次（参数口径对齐
  `apps/electron/main/backup-stream.ts`）；缺口令、错口令明确报错，不落部分数据。
- 包内校验：上限 16MB/包、1MB/文件、2MB/技能；路径字段拒绝绝对路径、`..`、反斜杠、
  控制字符；重复 id/名称与缺字段拒绝；解析时重算 SHA-256 忽略包内声明值。
- 导入预览：`new`（默认勾选）、`update`（默认勾选）、`same`（不写）、`conflict`
  （默认不勾选且应用时跳过并返回 skipped；如本地只读生态/插件层已有同名技能）。

## 应用语义

- 只写选中的条目；**永不删除本地独有条目**。
- 应用前备份被覆盖内容到 `<dataDir>/config-sync-backups/<timestamp>/`（按类别分文件，
  技能按原文件/附属文件备份）；写文件用临时文件 + rename 原子替换。
- 脱敏占位不覆盖本地真实凭据：更新 MCP 同名服务器的 `env`/`headers` 时值为
  `<redacted>` 保留本地值；更新已有 hook 时命令字段含占位则保留本地命令。
- 应用后热重载：技能 `reloadSkills`、子智能体 `reloadSubagents`、MCP 连接池 diff
  （`activeMcpServers` + `mcpManager.applyConfig/prewarm/warmCatalog`）与工具表按在场
  重建；`reloadErrors` 非致命时在应用结果里返回。
- `pluginRefs`：市场登记可合并回写（内置市场由应用管理，跳过）；已装插件引用只提示
  「需在插件市场重新安装」，不复制插件文件。
- 默认选择由 `selectedByDefault` 决定；桌面导入向导可逐项勾选，应用后自动重算预览。
- 技能导入保留源 `SKILL.md` 原文（含第三方 frontmatter/格式）与目录形态；同名只读生态
  技能按递归布局（如 `~/.agents/skills/@org/<skill>/SKILL.md`）识别为 conflict。

## 已知边界/后续

- P2-b（把同一配置包推送到 SSH/WSL 的 `~/.kova/` 给远端 standalone/ACP 用）按计划
  后置，当前未实现；不写远端项目目录、不启远端守护进程。
- 导出/导入在 sidecar 本地进程内完成，口令只存在于本次请求内存；桌面导出经系统保存
  对话框 + `writeTextFile` 落盘，导入经打开对话框读取文件文本后交给 sidecar。
- macOS 上可完整运行配置包单测/集成测试与桌面 E2E：
  `bun test packages/pi-harness/test/sync`、`bun run --filter kova-electron-main e2e:config-sync`
  （隔离数据目录 + 真实 Electron/sidecar/设置 UI：导出脱敏 → 制造差异 → 选择文件 → 预览 →
  应用 → 校验原文/凭据合并/备份）；Windows 上涉及文件路径/权限的冒烟与 WSL 真机场景仍需
  在 Windows 环境验证。
