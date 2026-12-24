# Harness 加固与远程扩展实施计划

状态：**已实施（2026-12-24）**；A/B/C/E/D1/D2 均已落地并通过定向测试；D1 的 Windows 真机 WSL 冒烟与 D2 的可选 P2-b（远程 `~/.kova` 推送）未在本机执行。
范围：对照 External 4.2 的 5 个方向重新定界——Bash 权限策略、运行时异常兜底与循环防护、MCP 动态目录、WSL 远程项目 + 跨机配置同步、会话生命周期治理。
原则：只列 Kova 尚未落地的缺口；以本仓当前代码为准，不重复已有实现；所有协议新增保持加性、可回滚；不改变「本地 runtime + 远端执行器」的远程架构。

> 对照材料（External 4.2 源文档，仅作案例参考，不复制实现）：
> `bash-tool-ast-permission-semantics.md`、`loop/model-anomaly-fallbacks.md`、`mcp-async-tool-catalog-cache.md`、`tool/19-tool-search.md`、`remote/data-sync.md`、`session-idle-deactivation.md`、`session-task-restart.md`。

---

## 实施状态（2026-12-24）

| 工作包 | 状态 | 主要落点 | 定向验证 |
| --- | --- | --- | --- |
| A Bash 权限策略 AST 精化 | ✅ 完成 | `packages/pi-harness/src/permissions/shell-policy-rules.ts`（新增）、`shell-policy.ts`；AST 引号/展开/未引用 glob 投影；sed/git/tar/unzip/curl/wget/rg 白名单与 `find -exec` dynamic 传播；`docs/agents/shell-write-policy.md` 同步 | `test/permissions`（单测+E2E）通过 |
| B 运行时异常兜底 | ✅ 完成 | `agent/model-anomaly.ts`（连续重复工具调用/重复结果 memory-only 提醒，排除轮询工具）、`agent/repetition-loop.ts`（deflate 比检测）+ `protocol/stream.ts` 丢弃半截重发（最多 2 次）+ `prompt-pipeline.ts` 压缩断路器与 continue 恢复 + `prepareNextTurn` 注入点 | `test/agent/model-anomaly`、`repetition-loop`、`context`、`e2e/repetition-loop-self-heal` 通过 |
| C MCP 动态目录与等待 | ✅ 完成 | `mcp/mcp-manager.ts` 通用 `warmMissingCatalog`（lazy 非 backoff 缺缓存服务器）；`mcp/mcp-tools.ts` search 自动预热+有界等待（`PI_MCP_SEARCH_WAIT_MS`，默认 1500ms）+ pending 列表、新增 `wait` 动作、`status` 补 `needsAuth/oauthAuthorized` 与授权指引 | `test/mcp` 203 通过 |
| E 会话生命周期治理 | ✅ 完成 | `sessions/registry.ts` idle TTL 扫描（`PI_SESSION_IDLE_TTL_MS` 默认 10 分钟）、`isEvictable` 补排队 prompt/后台任务/静默保护；`sessions/lifecycle.ts`（新增）`reloadSession` 单飞/中止/保留历史/跳过 SessionEnd；`resolve.ts` 重载等待闸；`handlers/sessions.ts` 新增 `reload_session`；桌面 `pi-client-base`/`pi-bridge`/`/reload` | sessions 测试（含 idle/reload）通过；protocol 234、desktop 2124 全通过 |
| D1 WSL 远程项目 | ✅ 完成（macOS 仅 fake 验证） | `types.ts` 的 `RemoteTarget = SshRemoteTarget \| WslRemoteTarget`；`tools/remote/wsl-exec.ts`（新增，`wsl.exe --list --quiet` UTF-16LE 解码、`PI_WSL_BIN` 测试覆盖、执行/超时/取消/后台句柄）；`exec.ts` 分发；`handlers/ssh.ts` `parseTarget`/`wsl_list_distros`；`resolve.ts`/`transcript.ts` 清洗与恢复；Electron main `wsl.ts`（新增）`wsl_list_distros/list_dirs/check_dir`、`pty.ts` WSL 终端（`-d <distro> --cd <posix cwd>`）；桌面远程项目模型 `kind: "ssh" \| "wsl"`、新建/编辑对话框 WSL 发行版+路径选择、远程徽标/设置列表按 WSL 显示 | `test/tools/wsl-exec`、`apps/desktop/lib/workspace/remote-projects.test.ts`、`apps/electron/test/wsl.test.ts` 通过；远程工具回归 397 通过 |
| D2 跨机配置同步 | ✅ 完成（不含可选 P2-b） | `sync/config-pack.ts`（新增：格式/脱敏/校验/AES-256-GCM+PBKDF2-SHA256 600k 整包加密/哈希/diff）、`sync/config-sync.ts`（新增：收集/导出/预览/备份后应用/热重载）、`protocol/handlers/config-sync.ts`（新增 `config_export_pack`/`config_preview_pack`/`config_apply_pack`）并注册；桌面 `components/settings/components/config-sync-settings.tsx`（备份与存储页内「配置同步」标签，导出向导+导入预览勾选+结果）与 zh/en i18n | `test/sync` 11 通过；desktop 2124 通过；新增桌面 E2E `apps/electron/scripts/e2e-config-sync.mjs`（真实 Electron/sidecar/设置 UI 导出/预览/应用）通过 |

**实现口径（对应第 8 节待确认决策）**
- B 重复循环：默认 3 次连续重复调用 / 最近 10 批内 2 个相同结果；重复文本检测窗口 4000、步长 256、deflate 比 < 0.08、最多重发 2 次；警告为英文模型可见文本，仅内存不落转录。
- E：保持 `MAX_RESIDENT_SESSIONS=8`，新增 10 分钟 idle TTL（环境变量可调）；reload 先 Stop 再重建，保留队列，不自动重发；SessionStart 可触发、SessionEnd 跳过。
- C：不引入 Native/Local ToolSearch；search 预热限流并发 2、最多 8 个非插件缺缓存服务器；等待默认 1500ms、上限 10s。
- D2：默认脱敏 MCP 全部 env/headers 值（保留 key 名，值写 `<redacted>`）与 hooks 命令疑似密钥；包含凭据强制口令整包加密；应用前备份覆盖项到 `<dataDir>/config-sync-backups/<timestamp>/`，永不删除本地独有配置；同名只读生态/插件技能默认 conflict 并跳过；`pluginRefs` 的已装插件仅提示重新安装，不迁移插件包文件。
- D1：WSL 终端用 `wsl.exe -d <distro> --cd <远端路径>`（需较新 WSL 支持 `--cd`；无该能力时终端会退出，工具/文件/搜索仍可用）；`wsl.exe` 自身输出按 UTF-16LE 识别，Linux 命令输出按 UTF-8。

**未执行/后续**
- D1 的 Windows 真机/CI WSL 冒烟（新建 WSL 项目 → 工具/文件树/图片预览/终端/重连）未在 macOS 执行；仅用 fake `PI_WSL_BIN` 单测与 fake `wsl` 终端参数单测验证。
- D2 的 P2-b（推送配置包到 SSH/WSL 的 `~/.kova/` 给远端 standalone/ACP 用）按计划后置，未实现。
- 最终全量 `bun run verify:goal` 未在本轮执行（按仓库约定改动跨包后建议合并前执行）。
- E2E：`bun test packages/pi-harness/test/e2e` 68 通过；`e2e-subagents.mjs`（Electron 设置页）与新增 `e2e-config-sync.mjs` 通过（均需本机 Node + Bun + Electron，隔离数据目录/凭据文件运行）。

---

## 0. 现状核对：原建议 vs Kova 实际

| 方向 | 复核结论（本仓现状） | 本次真正要补 |
| --- | --- | --- |
| Bash 权限 | **已有 tree-sitter-bash WASM AST**：`packages/pi-harness/src/permissions/shell-policy.ts` 把 bash 分成 `inspect/verify/managed-write/inline-edit/dynamic`，`agent/modes.ts` 的 `modeBeforeToolCall` 用它对 Plan / Goal 协商期做只读门控；解析器不可用有保守 fallback。**不是手写正则从零开始**。 | 命令级规则仍粗糙：`sed` 用正则猜 `w/W/e`、`git` 只按子命令粗判、`tar/unzip` 按 flag 存在性判、`rg` 未拦 `--pre`、`curl` 漏 `--json`、`find -exec` 内层 `dynamic` 被降成 `managed-write`、未区分引号内外的通配符。补数据驱动 `safeFlags`/白名单与回归矩阵。 |
| 运行时异常兜底 | **已有**：`model/provider-retry.ts`（10 次预算、Retry-After 头 / HTTP-date / 抖动、429 独立预算、launch 前失败）、`protocol/stream.ts` 流中断自动续跑（3 次）、`agent/context.ts` 截断 toolCall 失败 + 溢出恢复压缩、`protocol/prompt-pipeline.ts` microcompact/阈值压缩/重复失败硬闸/截断自愈、pi-ai JSON 修复与参数校验→模型可见 tool error、`stop + toolCalls` 继续执行工具。 | 只缺三件：① 重复**成功**工具调用 / 相同结果 warning；② 单轮回复重复循环检测 + 丢弃重发；③ 连续压缩/快速回填挤爆的护栏。 |
| MCP 动态目录 | **已有**：单网关 `mcp`（`search/describe/call/status/resources/prompts/task_*`），search 内联参数摘要；懒连接 + 10 分钟空闲回收 + 断连可搜的 `mcp-cache`；`prewarm`（eager）、`warmCatalog`（插件）；`expose:"direct"` ≤32 工具 + `run_code` pending 命名空间等待；工具面不随连接抖动。 | ① 非插件 lazy 且无缓存服务器的目录预热；② `search` 空结果时的有界等待与 pending 状态；③ `mcp` 增 `wait` 动作 + `status` 补 `needsAuth/oauthAuthorized`。**不引入** External Native/Local ToolSearch 模式（网关已是 O(1) 工具 schema）。 |
| WSL + 配置同步 | 远程是「本地 runtime + 远端执行器」，`RemoteTarget` 仅 SSH（`tools/remote/{exec,ssh-exec,ssh2-client,remote-tool-call}.ts`、`protocol/handlers/{ssh,remote-fs}.ts`、`pty.ts` 终端）。**WSL 完全缺失**。跨机同步：远程会话的 harness（技能/MCP/插件/hooks）本来就在本机生效，External 式“推配置到远端”对远程项目无收益。 | D1 新增 Windows WSL 远程项目（目标类型、exec、fs、搜索、终端、项目 UI）。D2 把“跨机同步”重定义为**配置包导出/导入**（多设备迁移；可选推送到远端 `~/.kova` 供 standalone/ACP 用），复用备份加密与原子写约定。 |
| 会话生命周期 | **已有**：`sessions/registry.ts` 的 `running` Map + `runningBySession` 反查 + `MAX_RESIDENT_SESSIONS=8` LRU 驱逐 + `isEvictable`（活跃轮/运行中委派/挂起交互/planning）；`dropRun` 发 SessionEnd、释放能力注册表、取消 cacheWarmer；协议已有 `session_state` 的 `evicted` 相位；桌面 `usePiRuntime` 有 controller 淘汰。 | ① 无 idle TTL 定时清理（单个空闲会话永不释放）；② `isEvictable` 未保护排队 prompt / 活跃后台任务 / 在飞 prompt 请求；③ 无单任务重启（`/reload`）命令与 UI。 |

---

## 1. 工作包 A：Bash 权限策略 AST 精化（P0）

### 1.1 目标

保持现有 tree-sitter-bash AST 分类框架与五级分类不变，把**命令内参数语义**从启发式判断升级为数据驱动的策略表，堵住「标成 `inspect` 实际会执行/写盘」的绕过，并减少误报。**不引入第二套 parser**（`unbash` 仅当未来 WASM 体积/初始化成为问题时再评估）。

### 1.2 现状与具体缺口

| 位置 | 现状 | 缺口/绕过样例 |
| --- | --- | --- |
| `shell-policy.ts` `classifyCommand` → `sed` | `-i` → `inline-edit`；脚本文本用 `/(?:^|[;\n\s]|\d|\/)[wWe]\s+\S/` 猜写/执行 | `s/e /x/` 等合法替换误报；`-e` 多脚本、脚本后选项、转义/分隔符边缘不完整；应改为完整脚本白名单（参考 External：只允许 `-n/-E/-r/--posix/-z` + 纯打印脚本或 `s/.../.../` 无 `w/e` 标志） |
| `classifyGit` | 按子命令粗分：`diff/log/show/grep/...` 直接 `inspect` | `git diff --output=<file>` 写文件；`--ext-diff` 调外部 diff 程序；`git grep -O/--open-files-in-pager` 执行 pager；`git -c core.fsmonitor=<cmd> status` 执行配置命令；`git --config-env`；`git log --format=...` 之外的 `--output` |
| `tar` | `args.some(-t...)` 且无 `-c/-x` 即 `inspect` | 不要求 `-f`；未拦 `-I/--use-compress-program`、`--checkpoint-action=exec=...`；归档名含 `:` 触发 GNU tar 远程 `host:path`（rsh）；未拦未引用通配符展开成选项 |
| `unzip` | 任意参数含 `-l/-v/-t/-p` 即 `inspect` | `-Z`（zipinfo 模式会改写参数语义）、组合短选项、`--` 语义、`-O/-I` 带值；`-p` 是否保留需收敛到白名单 |
| `curl` / `wget` | `isCurlMutating` 覆盖 `-d/-F/-T/-X/--data*/--form/--upload-file` | `curl --json`（隐含 POST/body）漏判；`--form-string` 等同 `-F` 需覆盖；再核 `wget --body-data` 等 |
| `rg` / `grep` | 全部 `rg` 参数归 `inspect` | `rg --pre <cmd>` / `--pre=...` 会执行外部预处理命令；`--pre-glob` 需联动；`grep` 无执行参数 |
| `find -exec` | `classifyFindExecs` 累计 inner 分类，但返回固定 `managed-write`（只提前返回 `inline-edit`） | `find . -exec sh -c '...' \;`、`find . -exec node x.js \;` 的 `dynamic` 被降成 `managed-write`；应 `worse(out, "managed-write")` 传播 |
| 通配符 | `unquote` 后只拿到文本 | 无法区分 `'*.tar'` 与 `*.tar`；对带文件输出选项的命令，未引用 glob 可能展开出 `--option=...` 形态参数（External 已实测 `tar -tf - *` 触发 checkpoint exec）。需要基于 AST 节点类型保留 quoted/unquoted 信息 |
| fallback 扫描器 | 已有保守兜底 | 新增规则同步补测试（parser 不可用场景不回退为放行） |

### 1.3 设计

- 新增纯函数模块 `packages/pi-harness/src/permissions/shell-policy-rules.ts`（避免 `shell-policy.ts` 继续膨胀，可单测）：
  - `ShellArg = { raw: string; value: string; quoted: boolean; hasUnquotedGlob: boolean }`：从 `SyntaxNode` 收集 argument 节点（`string`/`raw_string` 视为 quoted；`word`/`concatenation`/`expansion` 标记未引用通配符 `*?[` 与依赖展开 → dynamic）。
  - 数据驱动策略表：`{ command: string; classify(args: ShellArg[], ctx): ShellOperationClass }`，`classifyCommand` 命中表项即委托，未命中维持 `dynamic`。
  - 通用工具：短选项簇解析（`-tf` 拆成 t/f）、带值选项表、`--` 终止、精确长选项白名单（拒绝缩写与未知形态）。
- 重点规则（每条都要有正反测试）：
  - **sed**：仅允许 `-n/--quiet/--silent`、`-E/-r/--regexp-extended`、`--posix`、`-z/--zero-terminated`；脚本须是白名单形态：`p`/`Np`/`N,Mp` 打印链，或单个 `s/…/…/flags`（分隔符 `/`、flags 仅 `g/p/i/I/m/M/1-9`、拒绝 `w/e` 与未知转义/控制字符）；`-e` 只接受一份白名单脚本，`-f`/`--file` → `dynamic`；`-i/--in-place` 维持 `inline-edit`；脚本后非 `-` 的 option 形参数拒绝。
  - **git**：全局参数区仅允许 `-C`（其值必须是字面目录，且与 `cd` 后同样的 cwd 跟踪可留作 P2）等安全项；**拒绝** `-c`/`--config-env`/`--exec-path`。按子命令分别校验：
    - `diff/log/show/grep/blame/rev-parse/ls-files/describe/shortlog` 等：拒绝 `--output`（`diff/log/show`）、`--ext-diff`、`--textconv`（若会执行外部）、`-O`/`--open-files-in-pager`（`git grep`）；
    - `branch/tag/stash/submodule/config/remote` 保持现有读写分流，但按 `--`/位置参数精确判；
    - `git --version`/`git <sub> --help` 仍可 `inspect`（帮助不执行外部程序；保留）。
  - **tar**：只允许列表操作（`t`/`--list`，含老式 `tar tzf`）且**必须指定 `-f/--file`**；拒绝 `--to-command`、`--checkpoint-action`、`-I/--use-compress-program`（固定解压 `-z/-j/-J/--zstd` 按 External 口径放行并在测试中固定）；归档名含 `:` 且未带 `--force-local` → 非 `inspect`；未引用 glob 参数 → 非 `inspect`。
  - **unzip/zipinfo**：只允许 `-l/-v/-t` 列表校验模式 + 白名单辅助选项（`-q`、`-C`、`-O/-I <charset>`）；拒绝 `-d/-o/-p/-x/-T` 与未知 `-` 开头词；`-Z` 必须作为首参数时走 zipinfo 列表 whitelist，否则拒绝；未引用 glob → 非 `inspect`。
  - **curl/wget**：`--json`、`--json-file`、`--form-string` 纳入 mutating；其余保持现有检测；对 `-o`/`-O`/`--output` 输出到项目内仍走 `managed-write` / redirect 规则。
  - **rg**：`--pre`/`--pre-glob`/`--hostname-bin`（若存在）→ `dynamic`；其余保持 `inspect`。
  - **find -exec / xargs**：内层分类 `worse(inner, "managed-write")` 传播（`inline-edit`/`dynamic` 不再被降级）。
  - **awk**：维持现有边界（脚本含 `system/getline/print >/print | "cmd"` → `inline-edit`；`-f`/`-i/--include/-l/--load` 非 inplace → `dynamic`）；补「脚本不完整可见」测试。
- `shell-policy.ts` 保留 AST 遍历、cwd 跟踪、redirect 分类、`classifyFallback`；`classifyNode`/`classifyCommandNode` 改为把带引号信息的参数同时传给规则表；fallback 扫描器只做保守兜底（不追求完整语义）。
- 文档：更新 `docs/agents/shell-write-policy.md` 的「实现/已知启发式取舍」章节，记录命令白名单与新增拒绝项。

### 1.4 文件落点

- `packages/pi-harness/src/permissions/shell-policy.ts`（参数提取、调用规则表、find/xargs 传播）
- 新增 `packages/pi-harness/src/permissions/shell-policy-rules.ts`（策略表 + sed 脚本解析器）
- `docs/agents/shell-write-policy.md`
- 测试：`packages/pi-harness/test/permissions/shell-policy.test.ts`、`packages/pi-harness/test/e2e/shell-policy.e2e.test.ts`（真实执行矩阵）

### 1.5 测试与验收

- 分类单测（至少覆盖）：`sed` 白名单/`w`/`e`/`-f`/`-e` 多脚本；`git -c core.fsmonitor=... status`、`git diff --output=x`、`git diff --ext-diff`、`git grep -O`、`git status` 正常；`tar -tf a.tar`、`tar -tf a.tar --checkpoint-action=exec=id`、`tar -tf host:a.tar`、`tar -tf *.tar`、`tar -I id -tf a.tar`；`unzip -l a.zip`、`unzip -Z a.zip`、`unzip -l -d dir a.zip`、`unzip -l *.zip`；`curl --json '{}' url`、`curl -o out url`、`curl url`；`rg --pre sh -n foo`、`rg foo`；`find . -exec node x.js \;`（dynamic 保持）、`find . -exec sed -i s/a/b/ {} \;`（inline-edit）；`ls $(touch /tmp/x)` 仍 dynamic（现有测试）。
- e2e：在临时目录用真实 `sed/git/tar/unzip/rg/curl`（存在才跑）逐条执行分类结果断言：被判 `inspect` 的命令运行前后项目目录无新增/变更文件；已知危险样例不得判 `inspect`。
- 现有 mode gate 测试（`test/agent/modes.test.ts`）全绿；Plan/Goal 协商期仍拒绝非 `inspect|verify`。

### 1.6 风险

- 白名单收紧会让少量只读命令在 Plan 下被拒（退化为审批/改用 read/grep），方向是宁严勿松；每条规则可单独扩展，不新增动态放行。
- 引号/通配符判断依赖 tree-sitter 节点类型，需要兼容不同 shell 写法；未知形态返回 `dynamic` 即可。

---

## 2. 工作包 B：运行时异常兜底补强（P0 → P1）

### 2.1 现状（已具备，勿重做）

- provider 重试：`packages/pi-harness/src/model/provider-retry.ts`（10 次预算、429 独立、`Retry-After` 毫秒/秒/HTTP-date、抖动、maxDelay 30s、onPayload 修补输出上限）。
- 流中断：`protocol/stream.ts` + `protocol/prompt-pipeline.ts` `recoverStreamBreak`（3 次 `MAX_LENGTH_CONTINUES`，自动续跑/让位队列/Stop 优先）。
- 上下文：`agent/context.ts`（microcompact、阈值/溢出压缩、截断续跑）、`prompt-pipeline.ts`（`augmentTruncatedToolCallErrors`、`augmentRepeatedFailureCalls` 连续 3 次失败硬闸）。
- 工具调用：`pi-agent-core` 对 `stopReason==="length"` 失败整批 toolCall；参数校验 `validateToolArguments` 失败 → 错误 toolResult；`stop` 但带 toolCalls 继续执行；`agent-loop.ts` 无硬 `maxToolCalls`。

### 2.2 B1：重复成功工具调用 / 相同结果 warning（非阻塞）

**产品契约**
- 只在当前 turn 内统计；新 turn（新用户消息）清零；不硬停、禁用工具或改工具表。
- 规则 1（连续同一调用）：同一 `toolName + stableJson(arguments)` 连续出现达到阈值（默认 3）时，在该 streak **首次**跨阈值的工具结果上追加一行模型可见 warning（含工具名与次数，不回显参数全文）；streak 被打断即重置，再次跨阈值才再提醒。
- 规则 2（相同调用 + 相同结果）：同一签名 + 结果文本 SHA-256 在当前 turn 最近 10 个已结算工具批次内第 2 次出现时，**首次重复即提醒**（不要求连续）；窗口内同一键只提醒一次。
- 轮询类工具排除：`task_output`、`task_stop`、`mcp` 的 `task_status/task_result`（按工具名 + args 判 action）、`todo_read`/`todo_write`、`get_bg_tasks`、`get_todo_state`、`get_goal_state`（实现时集中在一个常量集合，避免散落）。
- 每个 turn 的提醒注入上限默认 3 条（超出只记日志/诊断，不再追加），避免提醒自身成噪音。
- 注入方式与现有 `augmentTruncatedToolCallErrors`/`augmentRepeatedFailureCalls` 一致：**只在内存上下文的 toolResult 文本尾部追加**，带固定 marker 幂等、不写回转录（历史保真、刷新后消失无妨）。

**实现**
- 新增 `packages/pi-harness/src/agent/model-anomaly.ts`（纯函数，可单测）：
  - `stableJson(value)`：键排序、数组保序、剔除 `undefined`、处理循环 → `[Circular]`；
  - `collectTurnToolBatches(messages)`：从最后一个真实 user 消息起扫 assistant toolCall + toolResult 配对；
  - `applyModelAnomalyWarnings(messages, opts?)`：执行上述两条规则，返回 `{ warnings: AnomalyWarning[]; injected: number }`。
- 在 `prompt-pipeline.ts` 的 `makeMidTurnCompactionHook` 顶部（与 `augment*` 并列）调用；因为 `prepareNextTurnWithContext` 在每个 model step 前触发，能在下一次请求前生效。若该 hook 未来拆分，抽出独立 `prepareNextTurn` 调用点。
- 阈值与环境开关常量放模块内，允许测试注入（不默认暴露 UI 设置）。

**文件**：新增 `agent/model-anomaly.ts`；修改 `protocol/prompt-pipeline.ts`（调用）；`types.ts` 如需记录运行态计数（建议纯函数扫描，尽量不加状态）；测试新增 `test/agent/model-anomaly.test.ts`、扩展 `test/protocol/stream.test.ts`（若涉及）。

**验收/测试**
- 连续 3 次相同成功调用（参数相同）→ 第 3 个结果带 warning；第 4 次不重复带。
- 中间夹一次不同调用 → streak 重置。
- 非连续但结果完全相同（间隔其它工具）→ 第 2 次带 warning；结果变化不触发。
- 轮询工具不触发；每个 turn 最多 3 条；两个 turn 之间计数清零。
- marker 幂等：重复调用 `applyModelAnomalyWarnings` 不重复追加；原始转录未被修改。

### 2.3 B2：流式重复循环检测与丢弃重发

**产品契约**
- 对 `text_delta`、`thinking_delta` 各自检测（若 pi-ai 事件提供工具参数增量 `toolcall_delta`，按 toolCallId 同接一路；先核对事件类型再纳入）。
- 检测：单路累计 ≥4000 字符后，每新增 256 字符用 `node:zlib` deflate 压缩最近 4000 字符，压缩后/原字节 < 0.08 判为重复循环（正常中文/英文/表格远高于该值）。
- 触发时：丢弃本次回复的未完成输出，走现有 stream recovery 通道**原样重发同一请求**；同一模型请求最多重发 2 次（`repetitionLoopMaxResends=2`），用尽后不再检测，按原样跑完；重发预算与 `MAX_LENGTH_CONTINUES` 独立，但重发仍占一次流恢复预算（避免无限重试）。
- 用户 Stop 优先；队列有用户新消息时按现有让位规则处理（不重发）。重发过程 UI 复用 `data-retry` 提示（`code: "MODEL_REPETITION_LOOP"`），不把半截输出当最终回答。
- 不增加持久消息/协议大改；日志记录路（text/thinking）、压缩比、字符数（重复片段截断 ≤80 字符）。

**实现**
- 新增 `packages/pi-harness/src/agent/repetition-loop.ts`：`createRepetitionDetector()`（纯逻辑，receives delta → `{ triggered, path, ratio }`），阈值常量集中。
- `types.ts`：`Running` 增 `repetitionLoopResends?: number`、`repetitionLoop?: { path: "text" | "thinking" | string; ratio: number }`（或运行时 Map 挂 run）。
- `protocol/stream.ts` 的 `message_update` 分支：在转发 `text_delta`/`thinking_delta` 前先 `detector.push()`；触发时：
  - 记录 `run.repetitionLoop`、中止当前 agent 流（复用 `abortRun`/agent abort 同一中断路径，区分 Stop：不置 `stopRequested`）；
  - 在 `message_end`/`turn_end` 处理中识别该标记（优先于普通 error 分支）：若 `repetitionLoopResends < 2` 且未 Stop、队列为空 → `repetitionLoopResends++`，置 `run.streamRetryPending = { message: <续跑文本>, attempt: ..., errorMessage?: "model repetition loop" }`，由 `recoverStreamBreak` 走现有重发链；否则清除标记按正常结束/错误收尾。
  - 模型请求正常完成（非触发重发）时清零 `repetitionLoopResends`。
- 注意：被丢弃的 partial 不得再作为最终 assistant 文本持久化/展示；若现有 stream recovery 保留失败消息的语义，需确认复用路径与 `streamRetryPending` 的 transcript 处理一致（必要时给失败 assistant 消息打 internal 标记并在重发成功后按现有替换逻辑处理；以现有 `stream-break-self-heal.e2e` 行为为准）。

**文件**：新增 `agent/repetition-loop.ts`；`types.ts`、`protocol/stream.ts`、`protocol/prompt-pipeline.ts`（recoverStreamBreak 识别 reason/code）、`agent/context.ts`（续跑文本 helper，如复用 `makeAutoContinueMessage`）；测试：新增 `test/agent/repetition-loop.test.ts`、`test/e2e/repetition-loop-self-heal.e2e.test.ts`（fake streaming provider 重复输出 → 自动重发成功）。

### 2.4 B3：压缩快速回填熔断

**现状**：mid-turn 阈值压缩每次 `prepareNextTurn` 都会判定 `needsCompaction`，无「刚压完马上又满」的保护；微压缩有 90% 触发与 5 条保留，但仍可能连续重压。

**设计**
- `Running` 记录本轮内 mid-turn 阈值压缩事件队列（时间戳 + 当时的工具批次序号/消息数），新用户 turn 时清零。
- 熔断条件（任一命中）：① 最近 3 个工具批次内已发生 ≥2 次阈值压缩；② 当前 turn 阈值压缩总数 ≥3；命中则本次 `prepareNextTurn` **跳过自动阈值压缩**并记录日志/诊断（不阻断本轮；微压缩仍可执行；溢出恢复路径 `recoverOverflow` 仍保留每 model step 一次机会，显式 `/compact` 不受限）。
- 不引入新的用户可见协议；日志一行 `compaction breaker tripped`。

**文件**：`agent/context.ts` 或 `protocol/prompt-pipeline.ts`（`makeMidTurnCompactionHook` 计数）、`types.ts`、测试 `test/agent/context.test.ts`。

### 2.5 验收

- 新增单测全绿：`bun test packages/pi-harness/test/agent/model-anomaly.test.ts packages/pi-harness/test/agent/repetition-loop.test.ts packages/pi-harness/test/agent/context.test.ts`。
- e2e：`stream-break-self-heal.e2e.test.ts` 回归不破；新增重复循环重发 e2e（fake provider）。
- 用户 Stop 时任何重发/提醒都不执行；正常长文本（中英混排、表格、代码）不触发循环检测（样本集测试）。

---

## 3. 工作包 C：MCP 动态目录与等待/状态投影（P1）

### 3.1 现状（已具备）

- 工具面：单个 `mcp` 网关（`mcp-tools.ts` `buildMcpTool`），action 含 `search/describe/call/status/resources/resource_read/prompts/prompt_get/task_status/task_result/task_cancel`；search 结果内联参数摘要（`mcp-schema-summary.ts`），复杂 schema 才需要 describe；`expose:"direct"` 工具名 `mcp__server__tool`，上限 32、名称 ≤64、schema ≤16KB，仅主代理，连接后不自动重建（前缀缓存优先）。
- 目录/连接：`mcp-manager.ts` 懒连接（默认 10 分钟空闲回收）、`ensureConnected` 单飞、退避（30s 起至 300s）、`prewarm(eager)`、`warmCatalog(plugin)`、状态 `idle|connecting|ready|backoff` + `needsAuth/oauthAuthorized`；`mcp-cache.ts` 持久化工具/资源/prompt 元数据（7 天 TTL，配置哈希校验）；断连状态也能 search/describe。
- `run_code` PTC：`pendingDirectMcpNamespaces` / `connectDirectMcpNamespace` / `resolvePendingDirectMcpTool` 已支持等 pending 直连命名空间（≤60s）。
- 结论：External 的 ToolSearch 解决的「工具 schema 挤爆上下文」在 Kova 已由网关架构解决；**不新增 ToolSearch 模式**。

### 3.2 缺口与方案

#### C1 通用目录预热（非插件 lazy 也覆盖）
- 现状：`buildMcpTool` 只对 `layer === "plugin"` 调 `warmCatalog`；用户手动添加的 lazy 服务器若从未连接且无缓存，首次 `mcp search` 返回空（`executeSearch` 的预热也只筛 plugin）。`executeSearch` 空结果时最多等 2.5s 且限定插件。
- 方案：
  - `McpManager` 增/改 `warmCatalog(defs, { concurrency=2, maxServers=8, includeAll=true })`（保留插件调用点；新调用点在会话装配 `buildMcpTool` 的 fire-and-forget 区）：对所有启用、`status.state === "idle"`、无 live tools 且无有效缓存（`getValidTools(def)` 为空）的服务器做后台握手；跳过 `backoff`；不阻塞装配；失败交给现有退避/审计。
  - 配置变更/设置页保存后的 `reloadMcpConnections`/`reloadMcpToolsIfPresenceChanged` 路径同样触发一次（有界）。
  - 防抖/并发控制避免多会话同时唤醒：manager 内已有 `connecting` 单飞，再加进程级 `warmInFlight` 集合按 def 名+configHash 去重。

#### C2 `search` 的有界等待 + pending 状态
- `executeSearch`：
  - `buildToolIndex` 后若为空，对范围内（`allowedServers` 白名单优先）所有可预热服务器触发 `warmCatalog`（不限 plugin），等待**有界**（默认 1500ms，可 `PI_MCP_SEARCH_WAIT_MS` 调；每次 100ms 轮询重建索引；abort 立即返回）；命中即停。
  - 返回结果追加 pending 说明：把 `statusFor(def).state` 为 `connecting`/`idle`（缓存仍空）或 `backoff` 的服务器名附在结果/空态文案里（如 `Still connecting: a, b — retry search or call mcp({action:"wait"})`）；`details` 增 `pendingServers: string[]`，结构化 `details.hits` 不变。
  - 空态不再只给「问用户去设置页」，而是列出 pending/backoff/needs-auth 状态（`status.state === "backoff"` 提示 message）。
- `executeStatus`：补齐 `needsAuth`、`oauthAuthorized` 字段到文本/结构化结果（`statusFor` 已产出，当前 `executeStatus` 没拼），方便模型区分「未连接」与「需要授权」。
- 新增 `mcp({ action: "wait", server?, timeoutMs? })`：
  - 参数：`server` 可选（缺省等范围内全部 connecting/idle 服务器）；`timeoutMs` 可选（缺省 10s，钳制 500ms–30s，受调用 `signal` 中止）。
  - 行为：对目标服务器触发/加入 `ensureConnected`；等待其结束或超时；返回每台状态行（state、tools 数、needsAuth、message）。超时返回仍 pending 列表，不抛错（模型可继续其他工作）。
  - 更新 `buildMcpTool` 描述：`search` 已内联参数，pending 时可 `wait` 或稍后重试；`call` 首次握手可能等待（保持现状）。
  - 安全：`wait` 同样受 `allowedServers` 白名单约束，不可借它等待未授权服务器。

#### C3 明确不做 / 边界
- 不实现 `toolSearchMode: auto|local|off` 或 Native Anthropic ToolSearch；不改变 `mcp` 网关 schema 与工具表按需重建条件（保持 prompt 前缀字节稳定）。
- 直连工具仍只在已连缓存存在时声明（首次会话无缓存 → 下一步调用后按配置/启停变化重建）；`run_code` 已覆盖 pending 直连发现，不扩展新投影。

### 3.3 文件落点

- `packages/pi-harness/src/mcp/mcp-manager.ts`（通用 warm、去重）
- `packages/pi-harness/src/mcp/mcp-tools.ts`（`buildMcpTool` 预热、`executeSearch` 等待/pending、`executeStatus` 字段、`wait` action schema+handler、描述文案）
- `packages/pi-harness/src/mcp/mcp-cache.ts`（如需记录 pending 不落缓存；基本不动）
- `packages/pi-harness/src/sessions/resolve.ts`（若需要在 resolve 后触发 warm）
- 文档：`docs/mcp-skill-optimization.md` 或本文件记录决策；`docs/plugin-runtime-known-issues.md` 如涉及
- 测试：`packages/pi-harness/test/mcp/mcp-tools.test.ts`、`mcp-manager.test.ts`、`mcp-cache.test.ts`（新增 pending/wait/warm-all 用例）

### 3.4 验收

- 无缓存 lazy 服务器：会话装配后后台开始握手（fake server 可观察 connected）；`mcp search` 在 1.5s 内有界等待并返回工具或 pending 列表；`mcp wait` 可等到 ready 并列出工具数；`status` 显示 `needsAuth/oauthAuthorized`。
- 网关工具 schema 在连接/断连/新增工具期间保持字节稳定（现有快照逻辑测试保持通过）。
- 发送到 `search` 的 query 在无匹配时与之前行为兼容；`details.hits` 结构不破坏 PTC 脚本。
- 全部测试：`bun test packages/pi-harness/test/mcp`。

---

## 4. 工作包 D：WSL 远程项目 + 跨机配置同步（P1 / P2）

### 4.1 D1 WSL 远程项目（Windows，P1）

**背景与目标**
- 现有远程项目 = 本地 runtime + 远端执行器（`docs/remote-ssh-projects.md`），仅支持 SSH 密钥/agent/密码主机。WSL 场景（Windows 用户在 Linux 发行版里写代码）需要同等能力：项目会话的 bash/read/write/edit/glob/grep/search/文件树/图片预览/终端均在指定 WSL 发行版内执行；harness、模型、会话存储、审批、沙箱门控不变。
- 非目标：不在 WSL 内起 sidecar/daemon；不把配置/技能自动复制进 WSL（除非 D2 配置包）；不替代 Windows 本地项目。

**协议与数据契约**
1. 目标类型统一（保持旧会话兼容）：
   ```ts
   // packages/pi-harness/src/types.ts
   export type RemoteTarget =
     | { kind?: "ssh"; host: string; port?: number; username?: string; privateKeyPath?: string; password?: string }
     | { kind: "wsl"; distro: string; user?: string };
   export type RemoteTargetPayload = // 渲染层可见（无秘密）
     | { kind?: "ssh"; host: string; port?: number; username?: string; privateKeyPath?: string; hostId?: string }
     | { kind: "wsl"; distro: string; user?: string };
   ```
   - `sanitizeRemoteForHeader`、`parseTarget`（`protocol/handlers/ssh.ts`）、`sanitizeRemoteTargetInput`（`sessions/resolve.ts`）统一支持；旧 header 无 `kind` 视为 `ssh`。
   - 校验：`distro` 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；`cwd` 必须是 POSIX 绝对路径（`/…`），拒绝 Windows 盘符/UNC；`user?` 字符白名单；拒绝 NUL/控制字符。
2. 传输实现：新增 `packages/pi-harness/src/tools/remote/wsl-exec.ts`
   - 常量：`PI_WSL_BIN` 环境变量可覆盖 `wsl.exe` 路径（测试用 fake 可执行脚本，macOS/Linux 单测可跑）。
   - 发现发行版：`wsl.exe --list --quiet`（输出为 UTF-16LE，含 NUL/CRLF；`decodeWslOwnOutput` 去 BOM/NUL 后按行 trim）。非 Windows 直接抛明确错误；未安装 WSL 返回可读错误。
   - 执行：`spawn(wslBin, ["-d", distro, "--", "/bin/sh", "-c", remoteScript(command, cwd)], { windowsHide: true, stdio: [...] })`——**不用 shell 拼接**，脚本仍复用 `remoteScript`/`remoteBashScript` 的 POSIX 包装（cd 失败 exit 127、stderr 合流），不依赖新版 `--cd`。
   - 输出：Linux 侧 `stdout/stderr` 是 UTF-8；若读到含 NUL 的 UTF-16（wsl.exe 自身错误）再解码。超时/输出上限/取消与 `ssh-exec.ts` 同口径（`timeoutMs`、`maxOutputBytes`、AbortSignal）；stop 杀子进程（Windows 用 `taskkill /pid <pid> /T /F` 兜底，或 `child.kill()`；WSL 内子进程清理尽力而为，写进已知限制并在 Windows 验证是否随 wsl.exe 终止）。
   - `listDirs`：`wsl.exe -d distro -- sh -c 'cd <dir> && pwd && ls -1p'`，复用 `ssh_list_dirs` 返回形状。
   - 后台任务：`startWslBash` 同 `startRemoteBash` 返回 `{ stop, whenDone }`；退出码/输出回调一致。
3. 分发：`tools/remote/exec.ts` 的 `remoteExec/remoteExecBash/startRemoteBash` 按 `target.kind === "wsl"` 路由到 wsl 分支；`hasPassword` 只对 ssh。上层 `remote-tool-call.ts`、`protocol/handlers/remote-fs.ts`、`search/project-search.ts`、`tools.ts` 的 `remoteExec`/`remoteListFiles` 调用无需改语义（POSIX 路径与命令同 SSH；写根校验 `assertWriteInRoot` 继续按 cwd 前缀）。
4. 协议命令：新增（或泛化现有 `ssh_*`）：
   - `wsl_list_distros` → `{ id, type: "wsl_distros", ok, distros: [{ name, default? }], message? }`
   - `wsl_list_dirs { target: {kind:"wsl",distro}, path }` → 与 `ssh_list_dirs` 同形（可复用实现函数，按 target 分发）
   - `remote_fs_*` 已通过 `parseTarget` 接受新 target，无需新增帧。
5. 桌面端：
   - `apps/desktop/lib/workspace/remote-projects.ts`：`RemoteProject` 加 `kind?: "ssh" | "wsl"`（缺省 `ssh`）与 `distro?`；`resolveRemoteTargetPayload` 对新类型返回 `{kind:"wsl", distro}`；`findRemoteProjectByPath`、冲突检测（同 distro+path 唯一、名称唯一）、`isRemoteWorkspace` 不变；`remember/everRemotePaths` 不变；测试 `remote-projects.test.ts` 补 WSL。
   - `apps/desktop/components/agent-thread/workspace-create-dialog.tsx`：新建/编辑工作区对话框增加「WSL」位置选项（仅 Windows 可用；macOS/Linux 隐藏或提示不支持）：发行版下拉（`wsl_list_distros`）+ 远端路径（`RemotePathPicker` 支持 target）。保存后走现有 `saveRemoteProject`。
   - `apps/desktop/components/agent-thread/remote-path-picker.tsx`：props 从 hostId 扩为 target（ssh hostId 或 wsl distro），目录列表命令按类型选 `ssh_list_dirs` / `wsl_list_dirs`。
   - `apps/desktop/components/agent-thread/composer.tsx`、`thread-list.aui.tsx`：远程徽标 / 文案按项目显示 WSL 标记（与 SSH 区分，避免「SSH」误导）。
   - 会话创建：`pi-client-base.ts` 的 `resolveRemoteTargetPayload` 已按项目返回 payload，类型扩展即可；`new_session`/prompt 的 `remote` 帧继续由 sidecar 清洗/持久化。
   - 终端：`apps/electron/main/pty.ts` 的 `remoteHostId` 泛化为 `remoteTarget`（保留旧字段兼容）——WSL 用 `node-pty` spawn `wsl.exe -d <distro>`（`cwd` 使用合法本地目录，如 homedir；可传 `--` 启动登录 shell），或复用 `wsl.exe -d <distro> --cd <posix cwd>`（需检测可用性/失败回退）；携带 `remoteTarget` 的终端打开调用点（`terminal-dock`/`pi-bridge` 的 pty_open 参数）同步透传。
6. 安全与边界：
   - 写根：`remote-tool-call.ts` 的 `assertWriteInRoot` 保持 POSIX 前缀校验；`cwd` 必须 `/` 开头且规范化后不逃逸；`/mnt/c` 等跨盘地址按普通 POSIX 路径处理（由用户选定 cwd 授权，行为同 SSH）。
   - 沙箱/审批：与 SSH 相同——本地审批链保留，远端跳过本地 sandbox；不新增密码/凭据。
   - 命令注入：`distro` JSON/白名单校验，spawn 使用 argv 数组，不经过 Windows shell。

**文件落点**
- harness：`tools/remote/wsl-exec.ts`（新）、`tools/remote/exec.ts`、`types.ts`、`protocol/handlers/ssh.ts`（或新 `wsl.ts` 并注册进 `protocol.ts`）、`protocol/handlers/remote-fs.ts`（parseTarget 复用）、`sessions/resolve.ts`（target 清洗/恢复）、`agent/git-prompt.ts`（若 remote git 需补 WSL：目前 remote 未走 git prompt，确认不回归）。
- desktop：`lib/workspace/remote-projects.ts`、`components/agent-thread/workspace-create-dialog.tsx`、`components/agent-thread/remote-path-picker.tsx`、`components/agent-thread/composer.tsx`、`thread-list.aui.tsx`、`lib/pi/pi-runtime/pi-client-base.ts`（类型）、i18n `lib/i18n/locales/{zh,en}/chat.ts`/`remote.ts`。
- electron：`main/pty.ts`，相关 preload/bridge 类型（若 pty_open payload 透传）。
- 测试：`packages/pi-harness/test/tools/wsl-exec.test.ts`（fake `PI_WSL_BIN`：distro 列表 UTF-16 解码、执行参数/退出码/超时/取消、listDirs、路径校验）、`apps/desktop/lib/workspace/remote-projects.test.ts`（WSL 项目 CRUD/目标解析/冲突）、`apps/electron/test/pty-remote.test.ts`（如可注入 spawn 断言参数）。

**验收**
- Windows 真机（或 CI Windows）冒烟：新建 WSL 项目 → 会话内 read/write/edit/glob/grep/bash/后台任务 → 文件树/图片预览 → 终端在发行版内打开 → 中断恢复/重启后远端绑定仍在（header 持久化）。macOS/Linux 只能跑 fake-wsl 单测，结果需如实标注。
- 远端写越界、`distro` 非法、无 WSL/发行版不存在给出明确错误，不回落本地执行（与 SSH 主机删除的 fail-closed 语义一致）。

### 4.2 D2 跨机配置同步（P2）

**定位（先纠正）**：Kova 远程项目由本机 harness 执行，技能/插件/MCP/hooks 本来就在本机生效，**不需要**像 External 那样把配置推给远端 daemon。此项的真实用途：
1. 多台 Kova 设备 / 新机器迁移本机配置（选择性导出/导入、带回滚；
2. 未来/现有的远端 standalone、ACP、TUI worker 需要 `~/.kova` 配置时的显式下发；
3. 插件市场与已装清单的迁移/重建（插件二进制默认不进包，按名称+来源重装）。

**配置包格式**
```jsonc
// .kova-config.json（可选 gzip + 可选加密外层）
{
  "format": "kova-config",
  "version": 1,
  "createdAt": "2026-…",
  "source": { "appVersion": "1.3.10", "platform": "darwin" },
  "categories": {
    "skills":      [{ "id": "my-skill", "relPath": "skills/my-skill", "sha256": "…", "files": { "SKILL.md": "…" } }],
    "commands":    [{ "id": "review.md", "content": "…", "sha256": "…" }],
    "subagents":   [{ "id": "reviewer.yml", "content": "…", "sha256": "…" }],
    "mcpServers":  [{ "name": "github", "def": { /* 结构字段；env/header 值按策略脱敏或置空 */ } }],
    "hooks":       { /* kv pi.hooks 原形状 */ },
    "pluginRefs":  { "marketplaces": [...], "installed": [{ "pluginId", "name", "marketplaceId", "version" }] }
  },
  "secrets": { /* 仅显式勾选且加密时存在；见下 */ }
}
```
- 类别 v1：`skills`（`~/.kova/skills`）、`commands`（`~/.kova/commands`）、`subagents`（`~/.kova/subagents`）、`mcpServers`（系统层 `~/.kova/mcp.json` 的 `mcpServers` 条目）、`hooks`（kv `pi.hooks`）、`pluginRefs`（市场 + 已装引用，**不含插件包文件/缓存**）。会话/记忆/usage/automation 运行历史不进包；项目级 `.kova` 不进包。
- 脱敏规则：MCP 的 `env`/`headers` 值、hooks 命令里的疑似密钥默认不导出明文值（保留 key 名 + `"<redacted>"` 占位）；导出时若用户显式勾选「包含凭据」：
  - 默认强制设置口令，用 AES-256-GCM + PBKDF2-SHA256（参数/格式复用 `apps/electron/main/backup-stream.ts` 的 KDF 约定，抽共享纯模块或在新模块内实现同规格）加密整个包；不带口令不允许导出明文秘密。
  - 导入时缺口令/口令错误明确报错，不落部分数据。
- 文件写入：UTF-8 无 BOM、普通文件；路径拒绝 `..`/绝对/符号链接逃逸；单文件与包大小上限；导入前备份被覆盖项到 `<dataDir>/config-sync-backups/<timestamp>/`。

**协议与交互**
- 新模块 `packages/pi-harness/src/sync/config-pack.ts`（纯函数：收集/序列化/解析/哈希/差异/解密校验）与 `config-sync.ts`（读写本机路径、调用现有 reload helpers）。
- 协议命令（加性）：
  - `config_export_pack { categories?: string[], includeSecrets?: boolean, passphrase?: string }` → `{ type: "config_pack", dataBase64: string, summary: {...} }`（或返回 JSON 文本，由桌面 `save` 对话框落盘；包体积上限内联。更稳妥：桌面调用 `save` 获取路径，由 sidecar 直写本地文件——桌面前端无 fs 权限时可走现有 `save` + `writeTextFile`，二选一在实现时按桌面桥现有能力定）。
  - `config_preview_pack { data, passphrase? }` → `{ type: "config_preview", categories: [{ id, items: [{ id, status: "new"|"update"|"conflict"|"same", sha256, localSha256?, selectedByDefault }] }] }`
  - `config_apply_pack { data, selections, passphrase? }` → 原子写 + 备份 + 热重载（`reloadSkills`、`reloadSubagents`、commands 缓存、hooks kv/save + `initHooks`、MCP 配置失效与连接池 diff、pluginRefs 仅回写/提示重装）+ 返回逐项结果。
- 差异/合并规则：`same` 不写；`new` 默认写入；`update` 默认勾选（本地内容哈希与包不同）但 UI 显示本地/来源摘要；`conflict` 指同名但目标类型不同/结构性冲突（如本地同名技能来自插件/生态只读层）默认不勾选；**永不删除本地独有条目**；v1 不做自动双向同步/冲突合并。
- UI（`apps/desktop/components/settings` 新组件或挂到通用/数据与统计页）：导出向导（类别勾选、是否包含凭据 → 口令输入 → 保存文件）；导入向导（选择文件 → 口令 → 分组预览 diff → 勾选 → 应用结果）；中英文 i18n；复用现有 Dialog/Switch 组件。可选入口：设置搜索/关于页。
- P2-b（可选，暂不阻塞）：把同一配置包推送到 SSH 主机或 WSL 发行版的 `~/.kova/`（经 `remoteExec`/wsl-exec 写文件 + 读取远端现状做 diff，只针对远端 standalone/ACP 用途并明确提示）；不写远端项目目录、不启远端守护进程。

**文件落点**：新增 `packages/pi-harness/src/sync/{config-pack,config-sync}.ts`；`protocol/handlers/` 新 `config-sync.ts` 并注册；复用 `skills/`、`commands/`、`subagent/`、`agent/hooks.ts`、`mcp/mcp-config.ts`、`plugins/registry.ts` 的路径/状态接口与 reload 函数；桌面新组件 + `lib/pi/pi-bridge.ts`/`lib/plugins` 类型 + i18n；测试 `test/sync/config-pack.test.ts`、`config-sync.test.ts`（fixture 临时目录，含脱敏、加密/错口令、差异状态、apply 不覆盖/不删除、备份、冲突跳过）。

**验收**：两份临时 `HOME` 之间导出→导入：技能/命令/子代理/钩子/MCP 字段一致（脱敏项为空/占位）；同名不同内容可预览选择；导入后同名生态只读层不被覆盖；无本地删除；所有凭据默认不出现在包中；`bun test packages/pi-harness/test/sync` + `test:desktop` 通过。

---

## 5. 工作包 E：会话生命周期治理（P1）

### 5.1 现状（已有）

- `sessions/registry.ts`：`running`/`runningBySession`/`activeTurns`；`MAX_RESIDENT_SESSIONS=8`；`enforceResidency(justLoaded)` 在 `resolveSession` 末尾裁到上限；`isEvictable` 跳过活跃轮、运行中委派、挂起交互、planning；`dropRun` 发 SessionEnd hook、`getCapabilityRegistry().disposeSession`、取消 `cacheWarmer`；`touchSession` 续 `lastSeenAt`。
- 协议：`session_state` 支持 `running|idle|evicted`（`pi-protocol/src/stamp.ts`）；`resolveSession` 支持从 JSONL/DB 冷恢复（历史、挂起交互、goal/todo 回放）。
- 桌面：`usePiRuntime` 有 controller 淘汰 15s 宽限；`pi-running` 基于 thread_event/list_running 维护运行态。

### 5.2 E1：idle 回收（TTL + 保护态补齐）

**契约**
- `IDLE_EVICT_TTL_MS = 10 * 60_000`（环境变量 `PI_SESSION_IDLE_TTL_MS` 可覆盖，测试用）；周期扫描 `IDLE_SWEEP_INTERVAL_MS = 60_000`（`setInterval(...).unref?.()`）。
- 保持 `MAX_RESIDENT_SESSIONS=8` 作为容量上限（现有 `enforceResidency` 不变）；TTL 扫描只回收**满足** `isEvictable` 且 `Date.now() - run.lastSeenAt >= TTL` 的会话。
- `isEvictable` 补齐（现有检查保留）：
  - `threadQuiescent(threadId)`（`activeTurns` 无、`isTurnBusy` 无、`isPromptActive` 无）；
  - 该线程无排队 prompt：`queueSnapshot(threadId).length === 0`（注意 prompt-queue 模块与 registry 的循环依赖，用动态 import 或把判定放进 `threadQuiescent` 已有实现）；
  - 无活跃后台 bash 任务：查宿主后台任务表（`bg-tasks.ts`/hostdb `bgTasksList(threadId)` 或运行时缓存）存在非终态（running/queued）行 → 不可驱逐；实现时确认同步/异步获取路径（isEvictable 目前同步；若需异步查询，则把后台任务活跃标记挂在 `Running` 上，由 bg 任务注册/结算时维护，保持判定同步）。
  - 保留：运行中委派、`hasPendingInteractions`、`planning !== "inactive"`、会话级重载中（E2 `reloadInFlight`）。
- 驱逐动作复用 `dropRun` + `forgetThreadStates` + `sendSessionState(run.sessionId, "evicted")` + 日志 `session-idle-evict`；`dropRun` 增加可选 reason（`evict`/`reload`/`delete`），非 `evict` 场景按需跳过/调整。
- 定时器在 `run.ts` 启动装配时启动一次；测试暴露 `sweepIdleSessions(now)` 纯入口 + `resetIdleSweepForTest`。
- 桌面端：确认 `session_state evicted` 无需界面动作（刷新后 re-resolve 恢复）；若当前打开的会话被驱逐（理论上用户查看过即 `touchSession`，但长时间无操作后仍可能被扫）→ 下一轮 prompt/操作前 `resolveSession` 冷恢复；可在 `pi-running`/thread store 收到 evicted 时清掉该 session 的瞬态流（如有），保留草稿。

**文件**：`packages/pi-harness/src/sessions/registry.ts`、`packages/pi-harness/src/run.ts`（启动 sweep）、`packages/pi-harness/src/tools/bg-tasks.ts`（活跃标记如需要）、`agents/...` 无；测试 `packages/pi-harness/test/sessions/sessions.test.ts` 新增 describe。

**测试**：idle 超 TTL 驱逐（`lastSeenAt` 回拨）；未超不驱逐；活跃轮/排队 prompt/挂起交互/运行委派/planning/活跃 bg 任务全豁免；`touchSession` 刷新；被驱逐后 `resolveSession(sessionId)` 恢复历史与 sessionId；`session_state evicted` 帧发出；sweep 幂等。

### 5.3 E2：单任务重启（`reload_session` / `/reload`）

**契约**
- 产品语义：释放当前驻留实例并从持久转录重建；**保留** sessionId、持久历史、会话配置（模型/模式/审批档位/cwd/remote/项目归属/标题/goal/todo/plan 文件）、前端未提交草稿；**不自动重发**上一条用户指令、不自动跑工具；挂起的审批/提问随中止结算为 cancelled；正在跑的轮次先按 Stop 语义中止并等待空闲。
- 协议命令（加性）：
  - `{ type: "reload_session", id, threadId?, sessionId? }` → `{ id, type: "session_reloaded", threadId, sessionId, ok: true }`（失败走标准 error 帧）。
  - 兼容桌面 threadId 与 sessionId 漂移：优先按 `threadId` 找驻留 run；找不到按 `sessionId` 反查（`findRunBySession`）；两者都无且给的是已存在 sessionId → 直接在目标会话上恢复并返回（无 live run 时等价 no-op/轻量重建）。
- 核心函数 `reloadSession({ threadId?, sessionId? })`（放 `sessions/registry.ts` 或新 `sessions/lifecycle.ts`，由 handler 调用）：
  1. 解析目标（sessionId/threadId 规范化为当前驻留键）；
  2. 单飞：`reloadInFlight: Map<sessionKey, Promise<Result>>`，同键重复请求复用同一 Promise；
  3. 若存在活跃轮：调用现有中止链（`abortRun` 的 thread 作用域路径，确保 pending approvals/questions 清理、`compactionPromise` 等待、Queue 保留而非清空），`await whenThreadIdle(threadId)`；
  4. 记录恢复所需值（sessionId，必要时 cwd/remote/projectId 已在转录 header/DB；重载不新传请求参数）；
  5. `dropRun(threadId, { reason: "reload" })`：跳过 SessionEnd hook（重启不是结束；仍 `cacheWarmer.cancel()`、`getCapabilityRegistry().disposeSession`、清理 `runningBySession`），`forgetThreadStates(threadId)`（内存 todo/goal/skills/MCP 审批清掉，持久 goal/todo 由 resolve 重放）；
  6. 用 `resolveSession(threadId, sessionId, …)` 重建（内部不走 reload 等待闸，防止自锁）；确认恢复出的 `run.sessionId === sessionId`、消息/模型/模式/cwd/remote/goal/todo 与重载前一致；新实例触发正常初始化（SessionStart hook 可照常触发，见决策）；
  7. 返回 `{ threadId, sessionId }`；handler 回帧。
- 并发闸：`dispatchPrompt`/`runPromptTurn` 在 `resolveSession` 之前 `await reloadInFlight`（按 threadId 与 sessionId 两个键查）；重载期间到达的新 prompt 排队等重载完成后再执行（不清队列、不丢消息）。`/reload` 本身不产生 message、不改草稿。
- 桌面：
  - `composer-commands.ts` 内置命令新增 `/reload`（前端动作命令，不写入 prompt）：调用 `reloadSession` 后刷新当前会话快照（复用现有 snapshot 拉取/刷新路径），清空瞬态流式状态，保留 composer 内容；失败 toast。
  - 线程/会话更多菜单加「重新加载任务」（可选但建议）。
  - `pi-client-base.ts` / `pi-bridge.ts` 增加命令方法与应答类型；i18n zh/en 文案。
  - 远程/IM/自动化会话：`reload_session` 是管理命令，IM/自动化可由协议层统一限制为仅本机交互会话或同样允许（默认同现有管理命令策略：不额外限制，但无自动入口）。

**文件**：`sessions/registry.ts` 或新 `sessions/lifecycle.ts`、`protocol/handlers/sessions.ts`、`protocol/protocol.ts`、`sessions/registry.ts` 的 `dropRun` 签名、`protocol/prompt-pipeline.ts`（等待闸）、`types.ts`（可能新增 reload 标记）、桌面 `components/agent-thread/composer-commands.ts`、`lib/pi/pi-runtime/pi-client-base.ts`、`lib/pi/pi-bridge.ts`、`lib/i18n/locales/{zh,en}/chat.ts`、可选线程菜单组件；测试 `packages/pi-harness/test/sessions/sessions.test.ts` 新增、`apps/desktop` 纯 helper 测试。

**测试/验收**
- 空闲会话 reload：sessionId 不变、转录消息数不变、设置（模型/模式/cwd/remote）保持、`SessionEnd` 未触发、新实例可正常续聊。
- 运行中 reload：当前轮被中止（UI 收到正常停止态），挂起审批/提问取消，**没有自动重发**；随后用户发新消息正常执行。
- 排队消息：reload 不清队列，重载后队列按原顺序执行；reload 期间新 prompt 等待重载完成。
- 并发 reload 合并为一次；未知 session 报错；被驱逐后 reload 等价恢复；草稿不被命令触碰（渲染层状态不在协议中）。
- 全部回归：`bun test packages/pi-harness/test/sessions`、`bun test packages/pi-harness/test/protocol`、`bun run typecheck`、`bun run test:desktop`。

---

## 6. 里程碑、依赖与建议顺序

| 工作包 | 优先级 | 规模 | 依赖 | 说明 |
| --- | --- | --- | --- | --- |
| A Bash 权限策略 | P0 | 中 | 无 | 独立、纯函数可测，先做收益最大（安全边界） |
| B 异常兜底 B1/B2/B3 | P0/P1 | 中 | 无 | B1 纯函数→B2 stream→B3 压缩；可拆三个 PR |
| E 会话生命周期 E1/E2 | P1 | 中 | 无 | E1 先（sweep + 保护态），E2 复用同一 `dropRun` 边界 |
| C MCP 动态目录 | P1 | 小-中 | 无 | 纯 mcp 模块，可与 A/B 并行 |
| D1 WSL 远程项目 | P1 | 大 | 无（跨 harness/desktop/electron） | Windows 真机验收；macOS 仅单测 |
| D2 跨机配置同步 | P2 | 中 | 复用 A/D1 之外的现有写路径 | 先做本机 pack 导出/导入，远程推送后置 |

建议执行顺序：**A → B → E → C → D1 → D2**（A/B/E/C 互不冲突，可并行开发、分别合并）。

---

## 7. 验证命令与说明

```bash
# 单包定向（当前环境 bun 不在默认 PATH）
/Users/herther/.bun/bin/bun test packages/pi-harness/test/permissions
/Users/herther/.bun/bin/bun test packages/pi-harness/test/agent
/Users/herther/.bun/bin/bun test packages/pi-harness/test/protocol
/Users/herther/.bun/bin/bun test packages/pi-harness/test/mcp
/Users/herther/.bun/bin/bun test packages/pi-harness/test/sessions
/Users/herther/.bun/bin/bun test packages/pi-harness/test/sync
/Users/herther/.bun/bin/bun test packages/pi-harness/test/tools
# 类型与桌面
/Users/herther/.bun/bin/bun run typecheck
/Users/herther/.bun/bin/bun run test:desktop
```

- 本机为 macOS：D1 的真实 WSL 行为无法在本机验证，只能跑 fake `PI_WSL_BIN` 单测；需在 Windows 真机/CI 跑 WSL 冒烟并如实记录。
- 涉及 `pi-protocol` 类型新增时同时更新协议注释（`protocol/protocol.ts`）与前端类型（`apps/desktop/lib/pi/pi-bridge.ts`）；不改既有字段语义、不加必填字段，保证旧数据/旧客户端可读。
- 每个工作包完成后先跑该包定向测试，再跑 `bun run typecheck`；跨包/协议改动再跑 `bun run verify:goal`。

---

## 8. 待确认决策

1. **B2 重复循环默认阈值**：沿用 External 的 `窗口 4000 字符 / 步长 256 / deflate 比 < 0.08 / 最多重发 2 次`，还是先在 Kova 线上样本上校准？建议先按默认值实现并做成常量/环境变量，测试样本固定。
2. **B1 警告文案语言**：现有截断/重复失败提示为英文模型可见文本，建议保持一致英文；用户侧不新增 UI。
3. **C1 预热范围**：是否默认对所有启用 lazy 服务器后台预热（会多起连接/进程）？建议只预热「缺缓存且非 backoff」的服务器，并发 2、最多 8，且在会话装配与设置变更时触发。
4. **E2 运行中 reload**：是「先 Stop 再重建」（推荐，符合单任务重启语义）还是「运行中拒绝并提示先停止」？以及 reload 是否触发 SessionStart hook（建议触发，SessionEnd 不触发）。
5. **E1 TTL/水位数**：沿用现有常驻上限 8 + 新增 10 分钟 idle TTL；是否需要把上限调到 16/低水位 8（参考 External）？建议先保持 8 + TTL，观察内存数据。
6. **D1 终端集成**：WSL 项目终端是否首期一并支持（`pty.ts` 泛化），还是先只做工具/面板、终端后置？建议一并支持，失败可只读提示。
7. **D2 凭据策略**：导出默认完全不含 env/header 值（包括非密钥值）还是仅脱敏疑似密钥字段；包含凭据是否强制口令加密？建议默认脱敏 + 显式勾选 + 强制加密。是否本期就做远端 `~/.kova` 推送（P2-b），还是只做本机导出/导入？
8. **MCP Auth 状态**：`status`/`search` 的 `needsAuth` 是否需要给模型可见的授权指引文案（指向设置页/预览授权按钮），还是仅列状态？建议列出状态 + 简短指引，不暴露凭据细节。
