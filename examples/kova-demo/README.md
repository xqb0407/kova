# Kova Demo

独立 Agent（无 Electron）+ 统一 NDJSON 协议的演示与验收入口，使用本地离线 mock provider，
不消耗真实模型额度。

## 1. 自动验收 demo（stdlib 与 ws）

```bash
# stdio：SDK spawn kova-worker --standalone，跑完整链路
bun examples/kova-demo/main.ts

# ws：先起 standalone 服务（需要 --allow-admin 让 demo 配置 mock provider）
bun packages/pi-harness/src/main.ts --serve --data-dir /tmp/kova-serve --port 8787 \
  --token demo-token-0123456789 --allow-admin &
bun examples/kova-demo/main.ts --transport ws \
  --url ws://127.0.0.1:8787/ws --token demo-token-0123456789 --data-dir /tmp/kova-serve
```

覆盖：新建会话 → prompt 流式 text/tool 事件 → 审批 (`tool_confirm`) → 落盘 →
Question (`question_answer`) → 慢响应 abort → 断开重连后会话/历史恢复。

## 2. 交互式终端 demo

```bash
bun examples/kova-demo/interactive.ts
```

默认使用离线 mock provider 与临时 data dir；也可接真实服务或已配置的模型：

```bash
bun examples/kova-demo/interactive.ts --real --data-dir ~/.kova/standalone
bun examples/kova-demo/interactive.ts --ws-url ws://127.0.0.1:8787/ws --token <token>
```

命令：直接输入文本发送；`/new` 新会话；`/history` 历史条数；`/list` 会话列表；`/quit` 退出。
工具审批会等待 `y/N`，Question 会列出选项等待选择。

## 3. CLI

统一入口 `kova`（`packages/kova-cli`）见 [docs/kova-cli.md](../../docs/kova-cli.md)：

```bash
bun packages/kova-cli/src/index.ts --help
```
