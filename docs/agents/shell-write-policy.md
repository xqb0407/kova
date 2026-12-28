# Shell 写入策略

## 目的

Kova 的逐文件 diff / checkpoint 只覆盖 `write` / `edit`。如果模型用
`sed -i`、重定向、heredoc、`tee` 直接改文件，改动没有逐文件 diff，
回滚只能靠整轮快照。

这份策略把“查看 / 验证 / 命令自身写 / 手工改 / 动态”分开，保证手工编辑
必须走 `write` / `edit`，同时不误伤测试、构建、formatter、codegen。

## 分类

| 分类 | 典型命令 |
|---|---|
| `inspect` | `sed -n '1,5p'`（打印白名单）、`sed 's/a/b/'`（仅标准输入）、`cat`、`head`、`tail`、`grep`、`rg`（无 `--pre`/`-z` 等外部执行参数）、`ls`、`git status/diff/log/show`（无写盘/外部 diff 参数）、`git stash list/show/log`、`git tag`（无标签名/`-l`）、`git config <key>`、`git submodule status`、`tar -t`（必须 `-f` 归档 + 白名单参数；含老式 `tar tzf`）、`unzip -l/-v/-t/-p`（或首参数 `-Z` 的 zipinfo 列表）、`sips -g`、`curl` 的 GET/HEAD 且无落盘、`wget --spider` 或 `-O -` |
| `verify` | `pnpm test`、`bun test`、`npm run build`、裸子命令 `pnpm build/typecheck/lint`（与 `run` 同判）、`tsc`、`eslint`（无 `--fix`）、`prettier --check`、`cargo test`、`go test`、`pytest` |
| `managed-write` | `prettier --write`、`eslint --fix`、包管理器安装、`npm ci`、`pnpm test -u`（快照更新）、`git checkout/commit`、`git branch <名>`（以及 `-u/--set-upstream-to/-d/-m` 等写 flag）、`git remote add/set-branches`、`git tag <名>`、`git config <key> <value>`、`cp/mv/rm/mkdir/touch`、`curl -o`/`-O`/`--json` 之外的落盘输出、`wget <url>`（默认落盘）、`wget -O <file>`、`sips -s/--out`、`find -delete`、`find -exec` 非编辑器命令 |
| `inline-edit` | `sed -i`、`sed` 脚本里的 `w/W/e` 命令或替换 flag（含 `s///e`、`s///w file`）、`perl -i`、`awk -i inplace`、`tee`、输出重定向到项目文件、heredoc 写文件、`patch`、`git apply/am`、`dd`、`truncate`、`find -exec sed -i`（任意一段）、`xargs sed -i` |
| `dynamic` | 命令替换、子 shell、循环/函数、`eval`/`source`、解释器与脚本文件（`python/node/ruby/php`、`perl 脚本`、`sed/awk -f`、`gawk -i/--include/-l/--load`（非 inplace））、`awk '"cmd" | getline'` 管道执行、带数据或非 GET 的 `curl/wget`、`curl --json/--form-string/--quote/-K`、`wget --method=POST/-e`、`rg --pre/--search-zip`、`git -c/--config-env/--exec-path` 或只读子命令的 `--output/--ext-diff/--textconv`/`git grep -O`、`tar -I/--checkpoint-action/--use-compress-program/--to-command` 或未 `--force-local` 的 `host:path`、`unzip -Z` 以外危险/未知 flag、`kill/pkill`、无法解析或未知命令 |

原则：脚本来源在命令行上可见才允许静态判断——`perl -e`/`sed '...'`/`awk '{...}'`
的内容就在参数里，可以检查写通道；`perl 脚本.pl`、`sed -f`、`awk -f`、
`gawk -i/--include/--load` 的内容在磁盘上，分类器看不见，一律 `dynamic`
（Agent 弹审批、Plan 拒绝），不静默当只读。

重定向目标：

- 落在项目根（cwd + 项目附加根）→ `inline-edit`；
- 落在 `/dev/null`、`/dev/stdout`、`/dev/stderr` 或临时目录 → 不算项目手写；
- 落在项目外真实路径 → `managed-write`。

## 模式策略

| 模式 | inspect | verify | managed-write | inline-edit | dynamic |
|---|---|---|---|---|---|
| Plan | 允许 | 允许 | 拒绝 | 拒绝 | 拒绝 |
| Goal 验收协商期 | 允许 | 允许 | 拒绝 | 拒绝 | 拒绝 |
| Agent / Goal 正常轮 | 允许 | 允许 | 允许（现有审批） | 拦截 | 允许（现有审批） |
| Ask | 无 bash | — | — | — | — |
| 无人值守自动化 | 保持原有策略 | | | | |

- `inline-edit` 在审批之前拦截，`完全访问` 也拦；
- Plan / Goal 协商期的 `managed-write` / `dynamic` 拒绝是结构性的，不依赖提示词；
- 子代理与主代理共用同一 gate。

错误文案：

```text
Shell hand-edits are blocked: this command would modify project files outside
write/edit, bypassing the per-file diff and checkpoint. Use edit for partial
changes or write for new/full files (write with mode "append" to extend a large
file in parts). Do not retry the same change through another shell command.
```

## 实现

- `packages/pi-harness/src/permissions/shell-policy.ts`
  - `tree-sitter-bash` + `web-tree-sitter`：WASM 随 sidecar 编译产物嵌入；
  - 启动闸门内 `initShellPolicy()`；解析器不可用时退回保守扫描器；
  - 参数节点投影为 `ShellArg { raw, value, quoted, dynamic, hasUnquotedGlob }`：
    变量展开/命令替换/花括号拼接标 `dynamic`，未引用 `* ? [` 标 `hasUnquotedGlob`；
  - `classifyShellCommand(command, { cwd, roots, tempRoots })` 同步分类：重定向/`cd` 跟踪、
    包装器（`bash -c`/`env`/`sudo`/`xargs` 等）与 `find -exec` 内层分类在这里处理，
    内层 `dynamic`/`inline-edit` 不再被降级为 `managed-write`。
- `packages/pi-harness/src/permissions/shell-policy-rules.ts`（数据驱动规则表）
  - **sed**：选项只认 `-n/--quiet/--silent`、`-E/-r/--regexp-extended`、`--posix`、
    `-z/--zero-terminated`（脚本前；`-i` 仍 `inline-edit`，`-f` 与 `-e`/未知选项 `dynamic`）。
    脚本必须是打印白名单（`-n` + `p`/`Np`/`N,Mp` 分号链，可带字面量文件）或单条
    `s/pattern/replacement/flags`（`/` 分隔、白名单转义、flags 只允许 `g/p/i/I/m/M` + 单个 1-9；
    只处理 stdin、不接受 `-n/-z`/文件参数）。出现 `w/W/e` 命令或替换 flag 归 `inline-edit`，
    其余非白名单脚本归 `dynamic`。
  - **git**：全局 `-c/--config-env/--exec-path` 直接 `dynamic`；`diff/log/show/blame/grep/...`
    拦截 `--output/--ext-diff/--textconv` 与 `git grep -O/--open-files-in-pager`；
    `branch --edit-description`、`submodule foreach`、`tag -v` 归 `dynamic`；
    `branch -u/--set-upstream-to/-d...`、`remote set-branches` 归 `managed-write`；
    只读结论在参数含展开/未引用 glob 时降级 `dynamic`（防选项注入）。
  - **tar**：只读必须列表模式（`-t`/`--list`，含老式 `tzf`）+ 显式 `-f/--file` 归档；
    选项白名单（`-v/-z/-j/-J`、`--force-local`、`--wildcards`、`--exclude` 等）；
    `--use-compress-program`/`--checkpoint-action`/`--to-command`/`-I`/`-C`/`-T` 等归 `dynamic`；
    未带 `--force-local` 的 `host:path` 归档、未引用 glob/展开归档归 `dynamic`。
  - **unzip**：只读模式 `-l/-v/-t/-p` + 白名单辅助（`-q/-C/-O/-I` 带值）；写类 flag（`-d/-o/-x...`）→
    `managed-write`；未知 flag、`--`、未知 `-` 词、非首参数 `-Z`、展开/glob → `dynamic`；
    首参数 `-Z` 仅放行 zipinfo 列表 flag（拒绝 `-M` 等）。
  - **curl/wget**：按短选项簇/长选项解析。curl 补 `--json/--form-string/--quote/--mail-*`、
    `-K` 配置文件、短簇 `-o/-D/-c/-O/-X/-d/-F/-T` 等，写盘输出 → `managed-write`，
    `-o -` 显式 stdout 保持 `inspect`；wget 默认下载落盘 → `managed-write`，
    `--spider` 或 `-O -`（且无 log 输出）→ `inspect`，`--post-*`/`--method` 非 GET/HEAD/`-e` → `dynamic`。
  - **rg**：`--pre/--pre-glob/--hostname-bin/--search-zip` 与短选项簇 `-z` → `dynamic`。
  - 以上只读命令遇到 `dynamic` 参数或未引用 glob 一律降级 `dynamic`（不猜运行时展开结果）。
- `packages/pi-harness/src/agent/modes.ts`
  - `modeBeforeToolCall`：Plan / Goal 协商期拦截；
  - `gateToolCall`：Agent/Goal 正常轮在审批前拦截 `inline-edit`；
  - `subagentToolGate` 复用同一入口。
- `packages/pi-harness/src/tools/tools.ts`：bash 描述说明 shell 手写会被拒绝。

## 边界

- `formatter` / `codegen` / 包管理器 / git 写属于 `managed-write`：普通模式允许，
  Plan/Goal 协商期拒绝；它们仍只有整轮快照 diff，没有逐文件回滚。
- `python -c` / `node -e` 归 `dynamic`：Plan 拒绝，普通模式走审批。
- 复杂 shell（函数、循环、嵌套 heredoc）可能归 `dynamic`，不会静默当只读。
- Windows/Linux 的 OS 级沙箱隔离不在本策略范围内。

### 已知启发式取舍（保守方向，刻意保留）

- 项目内重定向日志（如 `pnpm test 2>err.log`）按手写拦截：日志应发
  `/tmp`（bash 工具描述里已写明），换取 workspace 内所有 shell 写文件都可拦。
- `sed` 白名单外的脚本若含有 `w/W/e` 形态（文本匹配兜底）仍归 `inline-edit`：
  白名单内的脚本按结构解析不误报；白名单外无法完整解析的脚本宁严勿松。
- `sed 's/a/b/' a.txt`（替换 + 文件参数）与 `sed -e ...` 不在只读白名单内，归
  `dynamic`（Plan 拒绝、Agent 走审批）；需要只读查看时用 `sed -n 'N,Mp'` 或 `read`/`grep`。
- `wget <url>` 默认把内容写进当前目录，归 `managed-write`；只想探测不落盘用
  `wget --spider` 或 `wget -O -`。`curl` 无 `-o/-O` 时输出到 stdout，才是 `inspect`。
- 只读命令（git/tar/unzip/curl/wget/rg/sed/awk）遇到变量展开、命令替换、花括号拼接或
  未引用 `* ? [` 通配符时归 `dynamic`，不假设展开后的参数形态；写成引号（字面量）即可放行。
- `git branch` 的 `-u/--set-upstream-to/-d/-m` 等写配置/分支的 flag 即使没有位置参数也归
  `managed-write`；`--edit-description`（拉起编辑器）归 `dynamic`。
- `cd` 只在 `&&` 链上跟踪字面量路径（`cd /tmp && cat > x` 按真实落点判临时写，
  不再误拦）；`;`/换行/`||`/变量 `cd`/子 shell 边界仍按原 cwd 保守解析，
  fallback 扫描器不跟踪 `cd`。bash 工具描述同时指引临时脚本写绝对 `/tmp` 路径。
- `diff <(sort a) <(sort b)`、`export FOO=$(date)`、`mktemp` 归 `dynamic`：
  Plan 下被拒，代价是少量只读命令的可用性。
- `.json` 的 `append` 校验的是“已有内容 + 追加”的最终结果：每一步都必须保持
  合法 JSON，所以大 JSON 用“先写合法骨架、再用 edit 扩展”，append 只适合纯文本。
- Plan 档同时拒绝 `kill/pkill` 与带数据/非 GET 的 `curl/wget`：只读边界不只
  覆盖本地文件，也覆盖进程与远端状态。

## 测试

- `test/permissions/shell-policy.test.ts`：分类器覆盖 inspect/verify/managed-write/
  inline-edit/dynamic、重定向路径、wrapper、fallback、`&&` 链 cd 跟踪及其保守边界；
  规则表覆盖 sed 白名单、git 精确参数/子命令、tar/unzip 白名单与 `-Z`/`--`、
  curl/wget/rg 参数簇与落盘语义、find/xargs/wrapper 的 dynamic 传播。
- `test/e2e/shell-policy.e2e.test.ts`：真实宿主 + 模式/审批/子代理场景；新增真实执行
  只读形态（sed/cat/grep/tar/git status/unzip -l/rg）前后工作区快照一致断言。
- `test/agent/modes.test.ts`：Plan / Goal 协商 / Agent/auto 的模式门控。
- Electron 用户场景见 `docs/e2e/tool-policy/REPORT.md`。
