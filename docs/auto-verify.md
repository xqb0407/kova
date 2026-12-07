# autoVerify（编辑后自动验证）

autoVerify 是一次 **run 结束后的验证提醒**，不是“每次编辑后自动跑全量构建”。

它只在开关开启、且本轮确有成功写入时触发：系统在 `agent_end` 结算点注入一条隐藏的
`[[auto-verify]]` followUp，让模型在下一轮按项目脚本优先做验证检查，发现问题再修。

## 默认与设置

- 默认关闭；关闭时 `agent_end` 不注入额外 followUp，autoVerify 本身不产生额外请求。
- 设置路径：设置 → 模型 → 编辑后自动验证。
- 事实源：sidecar SQLite kv `pi.autoVerify`（`{ enabled: boolean }`）。
- 桌面端只做镜像缓存：模块加载时 `get_auto_verify` 水合，保存走 `set_auto_verify`；
  保存失败会回滚本地镜像。
- 协议入口：`packages/pi-harness/src/protocol/handlers/preferences.ts` 的
  `get_auto_verify` / `set_auto_verify`。

## 触发条件

全部满足才注入：

1. 开关为 `enabled: true`。
2. 非 goal 模式（goal 有自己的验收闭环，互斥跳过）。
3. 非 automation 线程（无人值守不叠加后台轮）。
4. 本轮没有 `stopRequested`（用户 Stop 优先）。
5. 尾部 assistant 的 `stopReason` 为 `undefined` 或 `stop`（失败/截断/中止轮不注入）。
6. 本轮从最后一次真实用户消息起（排除 `[[auto-verify]]` / `[[auto-continue]]` /
   `[[capability-reminder]]` 等隐藏注入），至少有一个成功返回的 `write` / `edit` toolResult。
7. 同一用户轮内注入次数未达到上限。

上限：`AUTO_VERIFY_MAX_CONTINUES = 2`。同一个用户轮内最多注入 2 次，防止
“验证 → 修复 → 再验证”死循环。每轮用户 prompt 开始时由 prompt-pipeline 重置计数。

触发集只扫主转录中成功的 `write` / `edit`；`bash` 里的 formatter/codegen/package
manager、MCP 工具和子代理写入不会进入这个触发集。这是当前实现的已知边界，不在
本次改造范围内。

## 注入文案与隐藏

注入内容以 `[[auto-verify]] ` 开头。`pi-protocol` 的 `isAutoContinueText` /
`isAutoContinueMessage` 同时识别 `[[auto-continue]]` 和 `[[auto-verify]]`，桌面投影层
会跳过这条 user 消息，不把它渲染成用户气泡，也不打断 assistant 合并。

文案是固定中文，不随用户语言变化；只列出前 6 个修改文件，触发判定统计完整集合。
路径抽取失败时用 `toolCall:<id>` 占位。

## 验证策略

注入正文要求模型：

1. 先看项目的 `package.json` scripts、`AGENTS.md` / `CLAUDE.md` 或其他构建/测试配置。
2. 优先运行项目自己的 `typecheck` / `lint` / 相关单测。
3. 只有改动涉及构建配置、打包产物，或用户明确要求时，才运行完整 `build`。
4. 如果这一轮只是部分实现、用户还在迭代，或 dev server 正在运行，不要跑全量生产
   构建；说明跳过了什么、为什么。
5. `bash` 只跑验证类命令（不改源码）；结果正常简要报告通过，发现错误先修复再验证，
   不修改与修复无关的文件。

目标是把“每轮编辑后默认 build”改成“按项目脚本和当前任务阶段选择最便宜的检查”。
`build` 不是禁词；当它是唯一有意义的检查、或用户明确要求时，仍然要跑。

### 与 shell-write-policy 的关系

autoVerify 只应运行 `docs/agents/shell-write-policy.md` 中 `verify` 分类的命令
（测试、lint、typecheck、build 等）。它仍然走正常工具表、审批、沙箱和 loop-guard，
没有额外的写权限；验证类命令不改源码，不代表命令不产生构建产物；修复错误仍走正常的
`write` / `edit` 工具。

## 与项目指令的分工

- 通用层只定义“何时验、选什么、怎么如实报告”。
- 项目 `AGENTS.md` 里点名的验证命令和完成标准优先于通用默认
  （见 `packages/pi-harness/src/agent/instructions.ts` 的 `BLOCK_GUIDE`）。
- 项目指令不能覆盖权限、安全、信任边界。
- plan mode 的计划需要写 verification section；agent/goal 模式携带共享验证策略；
  ask 模式不能跑命令，因此不注入执行策略。

## 测试与排查

定向测试：

```bash
cd packages/pi-harness
bun test test/agent/verify-run.test.ts test/agent/modes.test.ts
```

相关协议/UI 过滤：

```bash
cd packages/pi-harness
bun test test/protocol/protocol.test.ts

cd ../..
bun run test:desktop
```

全量门禁：

```bash
bun run verify:goal
```

排查时看 `auto-verify` 事件日志：

- `auto-verify #N: X file(s) edited, injecting verify follow-up`
- 未注入时先检查开关、`run.mode`、automation、`stopRequested`、尾部 `stopReason` 和
  本轮是否有成功写入。
