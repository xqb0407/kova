# Kova（扣瓦）

简体中文 | [English](README_EN.md)

跨平台桌面 AI 助手：Electron 桌面壳 + Next.js/assistant-ui 前端 + 本地 pi-agent
sidecar（经 stdio NDJSON 与宿主通信）。模型 API Key 由使用者自行配置，密钥与
会话数据全部落本地。

**关键词**：跨平台桌面 AI 助手 · pi agent runtime（pi-ai / pi-agent-core）·
MCP（Model Context Protocol）· ACP · Electron + Next.js + assistant-ui ·
本地优先密钥加密存储 · 钉钉 / 飞书 / 企业微信机器人 · cloudflared 隧道 ·
Expo 移动端配对

架构三层：**主进程**（Electron/Node——命令路由、窗口、终端、文件、通知、托盘
等系统能力）· **渲染层**（Next.js + assistant-ui 会话界面）· **sidecar**
（pi-agent——AI Agent 本体，bun 单文件二进制）。

## 界面预览

| | | |
|---|---|---|
| ![主界面](docs/assets/home.png) | ![插件 / 技能市场](docs/assets/plugin-market.png) | ![自动化](docs/assets/automations.png) |
| ![资料库](docs/assets/knowledge-base.png) | ![子智能体](docs/assets/subagents.png) | ![技能](docs/assets/skills.png) |
| ![外观主题](docs/assets/settings-appearance.png) | ![通用设置](docs/assets/settings-general.png) | ![智能体配置](docs/assets/settings-agent.png) |

**链路追踪**——Agent/LLM/工具调用的 span 瀑布图，每轮耗时、Token 用量与缓存一目了然：

![链路追踪](docs/assets/trace-view.png)

**上下文用量与缓存命中率**——容量占比、构成明细与逐轮命中率，一键压缩：

![上下文用量](docs/assets/context-usage.png)

**功能一览**

- **AI 会话**：流式对话、逐文件检查点回滚、记忆条目化、自定义智能体、目标（goal）模式
- **统一收件箱**：跨会话汇总审批、提问、目标暂停、自动化/子代理/后台任务终态，
  可批准/作答/恢复/重跑，已读归档跨端同步
- **Agent 运行时**：内嵌 [pi](https://github.com/earendil-works/pi) sidecar——工具调用、
  审批边界、子智能体、MCP（Model Context Protocol）
- **ACP**：同一个 sidecar 二进制可用 `--acp` 作为标准 ACP agent 被 Zed 等编辑器拉起
  （stdio JSON-RPC；见 [docs/acp.md](docs/acp.md)）
- **standalone**：同一个 Agent 运行时不需要桌面壳也能跑（`kova-worker --standalone`，
  stdio NDJSON + 本地 SQLite），是本地直跑 / 以后的云端常驻、TUI 等形态的起点
  （见 [docs/standalone.md](docs/standalone.md)）
- **UHP**：内置 pi-agent 可作为标准 UHP harness 被外部 Client/CI 驱动；Task 子代理也可
  通过 UHP 把任务委派给外部 HarnessRouter（见 [docs/uhp.md](docs/uhp.md)）
- **插件系统**：技能 / MCP / hooks / 子智能体 / UI 面板的打包分发（目录市场与
  git 市场，随装随用；官方插件仓库独立维护）
- **IM 渠道**：钉钉 / 飞书 / 企业微信机器人双向接入（webhook 与 stream SDK 双形态）
- **远程访问**：Expo 移动端配对、cloudflared 隧道监管、SSH 远程项目
- **安全**：API Key 本地加密存储、密钥注入与脱敏、MCP secret 注入边界
  （见 [docs/secrets-storage-hardening.md](docs/secrets-storage-hardening.md)）

## 目录结构

```
apps/desktop/            前端（Next.js；desktop-bridge/ 是桌面桥——invoke/事件/
                         窗口/对话框/路径等能力的 Electron 实现）
apps/electron/           Electron 壳
  main/                  主进程：命令路由与系统能力（fs/sqlite/pty/通知/托盘等，约 8.8k 行）
  preload/               window.kovaHost + __KOVA_DESKTOP__ 桌面标记 + 拖拽区桥
apps/sidecar/pi-agent/   sidecar 薄入口 + 编译脚本（bun 编译为单文件二进制 kova-worker）
packages/pi-harness      AI Agent 运行时（会话/模型/工具/审批/自动化/ACP，可脱离桌面运行）
packages/pi-protocol     前后端共享协议类型
packages/pi-runtime      会话运行时状态与回放
packages/pi-sandbox      沙箱执行边界
docs/                    架构与功能文档（见下）
scripts/                 构建/打包/发版/改名校验脚本
```

插件（canvas / office / ui-design 工作台等）不在本仓：随包分发的内置插件机制已
移除，改由外部插件仓库经「插件 → 添加市场」安装（目录市场或 git 市场）。

## 快速开始

前置：[bun](https://bun.sh)（依赖与构建）、Node ≥ 20、macOS/Windows。

```bash
bun install                    # 首次；Electron 二进制缺失时补跑 apps/electron/node_modules/electron/install.js

# 开发模式（一条命令，三层各自热更）
bun run dev                    # 需要时自动起 next dev(:3000) 并拉起 Electron

# 生产构建（三条链，可分别执行）
bun run build:sidecar          # 侧车 → apps/electron/binaries/kova-worker
bun run build:renderer         # 前端静态导出 → renderer-out
bun run build:main             # 主进程/preload → apps/electron/dist
bun run build && bun run start # 全量构建并运行（无热更，等价装机版）
```

首次在设置里填入你自己的模型 API Key（OpenAI 兼容 / Anthropic 等格式均可）。

### 数据目录

| 渠道 | 目录 | 说明 |
|---|---|---|
| 正式（打包版） | `~/Library/Application Support/com.kova.assistant` | macOS；Windows 在 %APPDATA% |
| dev（`--dev`） | `…/com.kova.assistant.dev` | 独立，不污染正式库 |
| 覆盖 | `KOVA_DATA_DIR=/tmp/xxx` | e2e/多实例调试 |

app 有单实例锁（按数据目录）：同一渠道重复启动只会唤回已有窗口。

## 测试与端到端

```bash
bun run verify:goal            # 全量门禁：goal/桌面/协议/运行时测试 + 三包 typecheck
bun run test:desktop           # 桌面端单测
bun run test:protocol          # 协议单测
```

CDP 驱动的端到端冒烟（`apps/electron/scripts/`）：

```bash
./node_modules/.bin/electron . --remote-debugging-port=9222     # 或 dev 模式 922x
node apps/electron/scripts/e2e-smoke.mjs 9222                   # 渲染层：桥标记/invoke 往返/DOM/控制台错误
node apps/electron/scripts/e2e-chat.mjs 9223                    # 聊天端到端（沙箱数据目录）
node apps/electron/scripts/e2e-git.mjs 9224 /tmp/repo           # git 13 命令（含检查点 diff/还原）
node apps/electron/scripts/e2e-remote.mjs 9226 18787            # 远程网关（配对/id 往返/拒绝帧）
```

## 打包与发布

```bash
./scripts/build-release.sh                 # 预检 → sidecar → 前端 → 主进程 → dmg + SHA256SUMS
node scripts/release.mjs <版本号> --dry-run # 同步 root/desktop/electron 三处版本号
node scripts/release.mjs <版本号>           # 提交 + tag + 推送（CI 出 Draft Release）
```

CI：`.github/workflows/release.yml`（tag 触发，macos-15 构建 dmg + zip）。
macOS 包用固定证书签名（Apple Development / 自签名，见
[docs/versioning.md](docs/versioning.md)）；未公证，首次安装需一次 GUI 放行，
之后的应用内更新不再重授权。

## 文档

| 主题 | 文档 |
|---|---|
| [更新日志（CHANGELOG）](CHANGELOG.md) | 版本变更记录；发版规范见 [docs/versioning.md](docs/versioning.md) |
| 密钥存储加固 | [docs/secrets-storage-hardening.md](docs/secrets-storage-hardening.md) |
| MCP secret 注入 | [docs/mcp-secret-injection.md](docs/mcp-secret-injection.md) |
| 远程访问与配对 | [docs/remote-access.md](docs/remote-access.md) |
| UHP 协议接入 | [docs/uhp.md](docs/uhp.md) · [测试与联调](docs/uhp-testing.md) · [一致性测试](docs/uhp-conformance.md) · [Full/可选能力路线图](docs/uhp-roadmap.md) |
| IM 渠道接入 | [docs/im-channels.md](docs/im-channels.md) |
| 插件开发 | [docs/plugin-development.md](docs/plugin-development.md) |
| 沙箱边界 | [docs/sandbox.md](docs/sandbox.md) |
| Agent 运行时独立运行(standalone) | [docs/standalone.md](docs/standalone.md) · ACP 接入见 [docs/acp.md](docs/acp.md) |
| Goal 模式 | [docs/goal-mode-v2.md](docs/goal-mode-v2.md) |
| 会话组装 | [docs/turn-assembly.md](docs/turn-assembly.md) |
| 统一收件箱 | [docs/agent-inbox.md](docs/agent-inbox.md) |
| 动态模型发现(autoDiscover) | [docs/dynamic-model-discovery.md](docs/dynamic-model-discovery.md) |
| 事件触发 + Headless | [docs/event-triggers-headless.md](docs/event-triggers-headless.md) |
| Git Worktree(受管工作树) | [docs/git-worktrees.md](docs/git-worktrees.md) |
| 插件配置 | [docs/plugin-config.md](docs/plugin-config.md) |
| 项目虚拟目录(多代码工程合并) | [docs/project-virtual-dirs.md](docs/project-virtual-dirs.md) |
| 远程项目(SSH 执行) | [docs/remote-ssh-projects.md](docs/remote-ssh-projects.md) |
| 视觉辅助(see_image) | [docs/vision-tool.md](docs/vision-tool.md) |
| 子代理对话 | [docs/agents/subagent-conversation.md](docs/agents/subagent-conversation.md) |
| Shell 写入策略 | [docs/agents/shell-write-policy.md](docs/agents/shell-write-policy.md) |
| Bot 协作层(多 Agent 团队) | [docs/agents/bot-team.md](docs/agents/bot-team.md) |
| 自定义 Agent 记忆 | [docs/agents/custom-agent-memory.md](docs/agents/custom-agent-memory.md) |

**开发向设计与评审笔记**:[Checkpoint 实现计划](docs/agents/checkpoint-plan.md) · [子代理对话审查](docs/agents/subagent-conversation-review.md) · [Harness 体感升级计划](docs/harness-alignment-plan.md) · [MCP/Connector/ACP 路线图](docs/mcp-connectors-acp-plan.md) · [MCP 网关与技能加载优化](docs/mcp-skill-optimization.md) · [项目实体改造审查](docs/project-model-review.md) · [Question 与审批边界](docs/question-approval-boundary.md) · [工作流引擎能力差距](docs/workflow-engine-gap.md) · [E2E 验收:资料库回路](docs/e2e/library-loop/ACCEPTANCE.md) · [E2E 报告:工具策略](docs/e2e/tool-policy/REPORT.md) · [E2E 报告:Goal 模式](docs/e2e/goal-mode-v2/REPORT.md)

## 参考与致谢

- [pi](https://github.com/earendil-works/pi)（MIT）—— 内嵌的 agent 运行时（pi-agent sidecar / pi-ai / pi-agent-core）
- [assistant-ui](https://github.com/assistant-ui/assistant-ui)（MIT）—— 会话界面组件库
- [Plate](https://platejs.org/)（MIT）—— 资料库 / 产物面板的富文本编辑器；列表渲染裁剪自官方 Plate UI 模板（MIT）
- 官方插件（canvas / office / ui-design）：独立仓库分发，依赖与第三方声明见对应仓库
- 桌面壳：[Electron](https://www.electronjs.org/)（MIT）
- 开发笔记：`PLAN.md`（设计取舍）· `PORTING-NOTES.md`（实现记录）

## 许可证

本项目以 [Apache-2.0](./LICENSE) 发布；主要第三方依赖及其许可见
[NOTICE](./NOTICE) 与 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 免责声明

- 本项目按「现状」提供，不附带任何明示或默示的担保，详见 [LICENSE](./LICENSE) 第 7、8 条（免担保与责任限制）。
- 本项目是调用大模型 API 的客户端：**AI 生成内容的准确性与适用性不作任何保证**，请自行核验后使用，由此产生的后果由使用者承担。
- 模型服务与 API Key 由使用者自行配置；使用模型服务须遵守对应服务商的服务条款与所在地法律法规。本项目与任何模型服务商无隶属或背书关系。
- 远程访问、IM 接入、SSH 等能力会将本机部分能力暴露给外部通道，请自行评估并设置安全边界；配对码、token、主机地址等均应按凭据妥善保管。
- **AI 执行的动作**：工具调用、shell 命令与文件修改的审批边界由使用者配置；在自动批准或宽松策略下执行 AI 生成内容的后果由使用者承担，执行前请自行确认。
- **第三方插件**：插件市场与第三方插件由各自作者维护，未经本项目审核或背书；安装、运行第三方插件（含其工具调用、hooks 与 UI 面板）的风险由使用者自行承担。
- **访问加速（第三方公共镜像）**：GitHub 加速前缀**默认为空 = 直连官方源**，默认流量不经任何第三方镜像；是否启用加速由用户显式选择——可在「设置 → 系统 → 访问加速」选 ghproxy 系镜像站或加自定义规则，启动前设置环境变量 `PI_GITHUB_MIRROR` 可设置分发默认（置空 = 不改写）。镜像只代理**不带凭据的读流量**（raw 文件、发行包、源码包下载与 git clone/fetch；带 Authorization/token 的请求与 git push 永不经镜像，边界见 `packages/pi-harness/src/tools/url-mirror.ts`）。第三方镜像站的可用性与返回内容由其运营方负责，请自行评估后使用。
- **第三方依赖**：本项目使用的开源第三方库，其著作权与许可归各自作者所有，完整清单与许可见 [NOTICE](./NOTICE) 与 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；这些依赖（含以源码 vendor 或带本地补丁的组件）均按其原始许可「现状」提供，作者不对其功能、安全性或合规性作额外担保。清单中的 LGPL / MPL / EPL / OFL 等组件按其各自许可条款使用。再分发本项目或其修改版时，须保留 [LICENSE](./LICENSE)、NOTICE 及相应第三方许可声明，并自行履行各许可项下的义务。清单由安装树生成，随版本与平台不同，以对应发行版本附带的声明为准。
- **本地数据**：API Key、会话与插件数据均存储在本地，请自行做好备份；因设备故障、误删、升级或重装造成的数据丢失，作者不承担责任。
- 使用者因下载、安装或使用本软件造成的任何直接或间接损失，作者不承担责任。
