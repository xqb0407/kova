# Git Worktree（受管工作树）

状态：已接入聊天任务生命周期（第一阶段）：聊天创建、原项目归属、会话恢复、执行占用与成果保护。
真实主进程冒烟 `bun run smoke:worktrees`；单测见 `apps/electron/test/git-worktrees.test.ts` 和 `worktree-sessions.test.ts`。
参照语义：主流编码 agent 的 managed worktrees 形态。调研结论：worktree-per-task 是并行 agent 会话的主流形态。

## 1. 问题

多个 agent 会话共用一个工作目录时：文件改动互相泄漏进对方上下文、git 索引争抢、分支切换互相干扰。需要按任务隔离工作区。

## 2. 目标与非目标

**目标**（对齐主流编码 agent managed-worktree 语义的实用子集）：
- 从受信 git 仓库创建受管 worktree：可选基线（默认分支 / 指定分支 / 当前分支含未提交改动）。
- 受管根统一存放（默认 `<appData>/worktrees`，kv `worktrees.root` 可改），注册表记录元数据。
- 会话 ↔ worktree 绑定：`projectId` 保留原项目归属、`worktreeId` 指向受管记录、`cwd` 是实际执行目录；会话列表和快照都携带关联。
- 新对话选择本地 Git 项目后，可在输入框选择「本地 / Worktree」；首条发送统一完成目录创建、会话绑定和执行，失败保留草稿选项与请求标识。
- 未提交改动跟随：tracked diff apply + untracked 文件拷贝；`.worktreeinclude` 语义（ignored 文件拷贝、跳过 symlink、不覆盖已存在、自动含 `AGENTS.override.md`）。
- 收尾：「创建分支」把创建期已建的任务分支（`kova/<slug>`）重命名为用户指定名，未提交内容仍需在 Git 面板提交；「删除」进 trash，7 天后只自动清理没有未保存成果的目录。
- Settings 管理：「Worktree」设置区，按仓库分组管理（新建/新会话/创建分支/删除/恢复/清空 trash）。

**非目标**：
- Handoff（会话在本地 ↔ worktree 搬移）、后台任务专用 worktree（后续）。
- 自动 merge / PR 创建（用户在 worktree 里用 git 自行收尾；GitHub PR 工作流另立）。
- 双向目录交接、自动环境初始化与远程 worktree 本轮不实现。
- 非 git 目录、worktree 嵌套 worktree。

## 3. 位置与信任边界

- 受管根：`worktreesRoot()` = env `KOVA_WORKTREES_DIR`（测试）→ kv `worktrees.root` → `<appDataDir>/worktrees`。不放在 task-workspace 下：task-workspace 支持整体迁移，搬移会破坏 worktree 的 `.git` 文件（绝对 gitdir 指针）。
- 注册表：`<worktreesRoot>/registry.json`（原子写 + mtime 缓存），记录 `{ id, repoRoot, path, base, branch?, createdAt, sessionIds[], creating?, creationFailed?, requests?, status: "active"|"trashed", trashPath? }`。`requests` 保存创建请求到预留会话 id 的映射，支持断线重试；会话绑定不再截断到最近 20 条。
- 宿主校验 worktree 的精确路径及原仓库所属项目；旧 cwd 会话在读取时补关联，项目歧义时保持无归属，但不会从侧栏消失。配置作用域可继承原项目，执行/沙箱根仍为 worktree，不自动加入原项目的附加目录。
- 信任扩展（全部以注册表为准，不做"父目录包含"式放行）：
  - git（`git.ts resolveWorkspace`）：cwd realpath 命中受管 worktree → 直接信任（不要求 kv workspace）；影子检查点按 worktree 独立建仓。
  - fs（`fs-cmds resolveRoot`）：cwd 位于受管 worktree 内 → root = 该 worktree。
  - 沙箱：会话 writeRoots 已包含会话 cwd（`sandbox-plan.ts` 生效根含 `realResolve(cwd)`），worktree 会话自动可写，无需改动。

## 4. 创建语义

1. 校验 repoRoot 是受信仓库：受信根本身，或**受信根的直接子目录**且自身是 git 仓库
   （多仓库工作区的常见形态；信任面仍收在一层以内）。受管 worktree 里不允许再建。
2. 若设置「创建前获取上游更新」开启：先 `git fetch --all --prune`（失败仅告警，不阻断）。
3. `base` 解析为 commit（`rev-parse <base>`）；`git worktree add -b kova/<slug> <path> <commit>`（创建即建任务分支并检出，不再 detached）。
4. `includeUncommitted`：
   - tracked：`git -C repo diff HEAD --binary` → worktree `git apply`；失败即整体失败并清理半成品。
   - untracked：`git ls-files --others --exclude-standard` 拷贝（跳过 symlink、上限 500 文件）。
5. `.worktreeinclude`（仓库根，gitignore 风格行）：`git ls-files --others --ignored --exclude-standard -- <patterns…> AGENTS.override.md` 命中者拷入（跳过 symlink、不覆盖已存在、单文件上限 64MB）。
6. 命名：分支 `kova/<slug>`、目录 `kova-<slug>`（slug 取名称，缺省 `task-<随机 8 位>`）；分支或目录重名时分别追加 `-2`、`-3`…。

## 4.1 自动清理（设置）

- kv `worktrees.settings`：`fetchBeforeCreate` / `autoCleanup`（默认开）/ `autoCleanupLimit`（默认 15，clamp 1–50）。
- 语义：**活跃总数**（含受保护的）超过上限时，从最旧的**可清理** worktree 开始移入 trash。
- **保护口径**：创建/绑定中、初始化失败待重试、有未归档会话、运行中轮次/后台命令/终端/审批，或存在未提交改动和没有分支引用的独有提交时，不自动清理。已有目录都受保护时允许暂时超限，新目录不会成为本次清理对象。库不可用时保守保留。
- 轮次执行前取得宿主占用，结束或 sidecar 退出时释放；删除在实际移动前再次检查占用。创建成功后才解除初始化保护；启动先对账 SQLite 会话关联，再进行清扫。
- 清理触发点：创建后、启动清扫、设置变更（应答前同步完成）。
- trash 7 天后只自动清理没有未保存成果且未被使用的目录；有未提交改动/未固定提交则保留。手动「彻底删除」仍需明确确认。

## 5. 收尾与清理

- 「创建分支」：把创建期已建的任务分支重命名为 `kova/<slug>`（`git -C worktree branch -m <旧> <新>`），记录 branch；旧记录（无分支 / detached）仍走 `checkout -b`。
- 「删除」：确认后整目录 rename 到 `<worktreesRoot>/.trash/<id>-<ts>`（**不 prune**——trash 里的 `.git` 指针要留着支持恢复），registry 置 `trashed`。
- 「恢复」：trash 目录 rename 回原位（被占用则失败提示）。
- 「彻底删除」：rm trash 目录 + 主仓库 `git worktree prune` 清元数据。
- trash 自动清理：启动与每次删除后，检查 7 天前的条目；有未保存成果、运行占用或无法检查 Git 状态的目录继续保留。

## 6. UI（Settings → Worktree）

- 按仓库分组列出受管 worktree：分支/base、创建时间、绑定会话数。
- 新建表单：仓库选择（受信 git 仓库）、基线分支、是否跟随未提交改动、名称（可选）。
- 行动作：新建会话 / 创建分支 / 删除（两段确认）。trash 分组：恢复 / 彻底删除。
- 「新建会话」复用聊天入口：`new_session { worktree: { requestId, worktreeId } }`，宿主预留身份 → sidecar 建会话 → 完成绑定 → 跳转，前端不再单独执行绑定。
- 聊天入口：选项目 → 「本地 / Worktree」→ 起始分支与未提交选项 → 发送。选择基线不检出主仓库分支；首条发送使用宿主返回的执行目录。
- 侧栏在原项目下展示并标记 `WT`；无唯一项目的旧任务按目录兜底显示。空 Worktree 会话也出现在列表。
- 会话的 Worktree 状态放在右上角「快速查看」面板：显示分支/基线、执行路径、查看改动、恢复与管理入口；已清理目录阻止新轮次和终端执行，不回退主目录。输入框下方不再常驻状态行。

## 7. 验收

1. 主仓库工作区不受影响；worktree 内改动只存在于 worktree。
2. worktree 会话：agent 读写文件、跑测试、git 面板 diff/commit 全部可用（信任扩展生效）。
3. 未提交改动与 `.worktreeinclude` 文件按语义出现在新 worktree。
4. 删除 → trash 可恢复；7 天自动清理。
5. 设置页可完成 创建 → 会话 → 分支 → 删除 全闭环。

## 8. 风险

| 风险 | 处理 |
|---|---|
| 信任放行过宽 | 只认注册表精确路径（realpath），不做目录前缀推断；测试覆盖越界拒绝 |
| worktree `.git` 文件指向主仓库 `.git/worktrees`（绝对路径） | 受管根不参与 task-workspace 迁移；文档提示不要手动搬移 |
| 大仓库/依赖安装 | worktree 不含 `node_modules`（gitignored 不拷贝，`.worktreeinclude` 可按需加）；文档说明 |
| 分支占用冲突 | 分支名 `kova/<slug>` 自动唯一化（重名追加 `-2`）；沿用 `kova/` 前缀与用户分支区分 |
| 并发写 registry | 原子写 + mtime 缓存；写操作经模块内串行队列 |
| 创建中途崩溃留下孤儿目录 | 启动清扫把未登记 `wt-*` 移入 trash（可恢复） |

## 9. 冒烟（真实主进程）

```bash
bun run smoke:worktrees
```

构建 electron main → 用临时 `KOVA_DATA_DIR` 启动真实 Electron → 主进程内走**命令表**跑：
嵌套仓库发现 → 创建（跟随未提交改动）→ worktree 内 git 信任 → `new_session` 绑定
→ 同请求重试复用会话与目录 → 项目归属/空任务可见 → `worktree_list` 保护态（真实 sessions 表）→ 创建分支 → remove/restore/purge。
任一步失败退出码非 0；`[smoke:worktrees] PASS` 为通过。不接触用户数据目录。
