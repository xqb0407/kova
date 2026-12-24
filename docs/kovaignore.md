# 工作区忽略规则（`.kovaignore`）

对齐 External `.externalignore` 的单一真相源语义：

- 工作区根 `.kovaignore`（gitignore 语法）存在时，文件搜索/检索只遵循它；
- 缺失时回退根 `.gitignore`；
- 再缺失回退内置默认排除（`node_modules/`、`.git/`、`dist/`、`build/`、`out/`、`target/`、`.next/`、`.turbo/`、`vendor/`、`__pycache__/`、`.venv/`、`venv/`）。
- `.kovaignore` 自身永远不进入搜索候选。

已接入：`glob` / `grep` 工具（本地与远程结果后过滤）、项目域搜索（本地与远程）与正文补扫（`search/project-search.ts`）。规则解析支持 UTF-8 BOM。模块：`packages/pi-harness/src/agent/workspace-ignore.ts`、`packages/pi-harness/src/tools/remote/workspace-ignore.ts`。测试：`test/tools/workspace-ignore.test.ts`。

未完成：设置页编辑/从 `.gitignore` 同步 UI 与 `get/set_workspace_ignore` 协议命令（后续增量）。
