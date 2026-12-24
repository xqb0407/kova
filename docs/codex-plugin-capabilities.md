# Kova 插件系统 v2：Codex 兼容层、MiniMax 能力对标与技术方案

状态：技术方案稿（2026-12-22）
架构定位：**Kova 自有插件规范（`.kova-plugin/plugin.json`，Plugin Spec v2）是唯一主体**；Codex / Agent Plugins / Claude / Cursor 只是兼容输入格式，由适配器归一进 Kova 模型，不参与原生语义定义。
范围：OpenAI Codex App / Codex CLI 插件规范、Agent Plugins v1.1 规范、Kova 现有插件实现差距、自研插件系统 v2 设计。

> **实施状态（2026-12-24）**：M0–M2 与 M3/M4 大部分已落地（`717c919c`、`acd20c16`；`test/plugins` 113 pass）。下文 §2.2 是落地前的审计基线，保留作历史对照；**当前剩余缺口与二期实施计划见 [plugin-compat-phase2-plan.md](plugin-compat-phase2-plan.md)**。
依据：
- 规范页：`https://developers.openai.com/plugins/build/plugins`（OpenAI 插件构建规范，含 Codex 兼容 overlay）、`https://learn.chatgpt.com/docs/plugins`（插件能力与运行面说明）、`https://agent-plugins.org/specification` + `schemas/1.1.0/*.json`（Agent Plugins 1.1.0 正式规范）。
- 生态样本：本机 `~/.codex/plugins/cache` 已装 OpenAI 插件 11 个；`awesome-codex-plugins` 仓库 `plugins/` 下 519 个插件目录（408 个 `.codex-plugin` 清单 + 111 个 Agent Plugins 根清单）、`.agents/plugins/marketplace.json` 470 个条目。
- Kova 当前实现：`packages/pi-harness/src/plugins/`、`packages/pi-harness/src/mcp/mcp-config.ts`、`packages/pi-harness/src/agent/hooks.ts`、`packages/pi-harness/src/commands/commands.ts`、`packages/pi-harness/src/skills/`。

---

## 0. 结论摘要

### 0.1 Codex 插件体系到底提供哪些能力

Codex App（以及 ChatGPT 桌面端内的 Codex）通过插件把能力打包为**可分发目录包**，插件可组合提供：

| 能力 | 载体 | 说明 |
| --- | --- | --- |
| **Skills** | `skills/<name>/SKILL.md` | 按需加载的方法论/流程指令；可带 `scripts/`、`references/`、`assets/` |
| **Commands** | `commands/` 或 `.md` 文件、`.codex-plugin/migrated-command-skills` | `/` 命令模板（Codex 旧生态仍大量使用） |
| **MCP servers** | 根 `mcp.json`（便携）或 `.mcp.json`（Codex 兼容）/清单内联 `mcpServers` | stdio / streamable-http / sse；工具、认证、超时、工具过滤、环境变量与密钥注入 |
| **Hooks** | `hooks/hooks.json`（Codex 兼容默认）或根 `hooks.json`（Agent Plugins 1.1 固定位置） | 生命周期事件；`command`（子进程）与 `mcp_tool`（直接调 MCP 工具）两种 handler |
| **Apps / Connectors** | `.app.json`（`apps` 映射） | 绑定已注册的 MCP server 映射 / 宿主 App / Connector；另有 MCP Apps UI 资源形态 |
| **Interface 元数据** | 清单 `interface`（Codex）/ `extensions.com.openai.interface`（Agent 1.0/1.1） | 展示名、简介、分类、能力标签、图标、品牌色、默认提示词、截图、官网/隐私/条款链接 |
| **装后配置** | Codex `userConfig`（实际生态位于 `.codex-plugin/plugin.json` 顶层）；Kova 原生 `config` | 安装后表单，敏感值走密钥库，环境变量注入 |
| **Onboarding** | `extensions.com.openai.onboardingSkill` | 安装后自动用一份技能开始引导会话 |
| **Marketplace 分发** | `.agents/plugins/marketplace.json`、`.claude-plugin/marketplace.json` 等 | local / git / git-subdir / url / npm source；安装/认证策略；分类、图标、搜索 |
| **运行时环境** | 子进程环境变量与占位符 | `PLUGIN_ROOT` / `PLUGIN_DATA`，Codex 生态额外用 `CODEX_PLUGIN_ROOT` / `CODEX_PLUGIN_DATA` / `CLAUDE_PLUGIN_*` |

Codex App 侧还提供了明确的产品面约束（来自 `learn.chatgpt.com/docs/plugins`）：
- 插件可同时用于 ChatGPT（Web/桌面/移动）与 Codex（ChatGPT 桌面端、Codex CLI、IDE 扩展）；其中 **IDE 扩展不支持插件**；
- **hooks 仅支持 Codex 桌面端手动安装的插件**，带 hooks 的插件不能进入公共插件目录；云端协调的 ChatGPT 任务不执行 hooks；
- MCP server 可能需要额外配置或认证；卸载插件会移除包，但已单独连接的 MCP 集成保留；
- API key 登录只支持部分 OpenAI curated 插件；插件运行权限沿用宿主（Codex 沙箱/审批策略）；
- 插件的 UI 能力主要通过 **MCP Apps / MCP UI 资源**与 Apps/Connector 映射提供，而不是任意清单内 UI 脚本。

### 0.2 对 Kova 现有实现的关键审计结论

用 Kova 的 `parsePluginManifest` 扫描社区 519 个 Codex 插件目录：**519 个全部可解析、0 个抛错**，说明主干兼容已经不错；但在“组件真正生效”层面存在明确的兼容缺口：

1. **双清单优先级错误（影响最大）**：111 个插件同时有根 `plugin.json`（Agent Plugins 1.0）与 `.codex-plugin/plugin.json`（Codex overlay）。Kova 先命中根 manifest 当作 `agent` 类型，**完全忽略** `.codex-plugin/plugin.json`；其中 66 个根清单没有 `extensions.com.openai`，导致 **55 个丢失 interface 元数据、10 个丢失 hooks 声明（其中 4 个使用非默认 hooks 路径）**。
2. **插件环境变量/占位符缺别名**：社区插件文本中 `$CLAUDE_PLUGIN_ROOT`/`${CLAUDE_PLUGIN_ROOT}` 出现 1300+ 次、`$CODEX_PLUGIN_ROOT`/`${CODEX_PLUGIN_ROOT}` 400+ 次、`CLAUDE_PLUGIN_DATA` 80+ 次；Kova 只注入/展开 `PLUGIN_ROOT`、`CLAUDE_PLUGIN_ROOT`、`PLUGIN_DATA`，缺 `CODEX_PLUGIN_ROOT`、`CODEX_PLUGIN_DATA`、`CLAUDE_PLUGIN_DATA`。307 个社区 `SKILL.md` 直接在命令里使用这些变量，技能正文也未做占位符展开。
3. **Agent Plugins 1.1 便携 hooks 未适配**：规范固定位置是根 `hooks.json`，形状为 `{ "$schema": "...hooks.schema.json", "hooks": { "Event": [ { "command": "...", "args": [...] } ] } }`；Kova 只探测 `hooks/hooks.json`，且只认 Claude/Codex 的嵌套 `{ hooks: [...] }` 形状。当前 470 条语料未命中裸便携 hooks.json，但这是规范要求（新插件会踩）。
4. **Agent Plugins 1.1 schema 不支持**：Kova 只接受 `.../1.0.0/plugin.schema.json` 精确 URI；当前规范已到 **1.1.0**（新增根级 `displayName`、`privacyPolicyUrl`、`termsOfServiceUrl`、`$schema` 版本联动）。现有 111 个语料都是 1.0.0，新插件用 1.1.0 会直接被判“不支持的 schema”。
5. **`extensions.com.openai` 只认 `interface`**：`onboardingSkill`（13 个语料插件）、`hooks`（2 个）、`apps`（1 个 + 顶层 apps 3 个）全部只记“不支持”诊断。
6. **`userConfig` 实际位置/形状不匹配**：真实 Codex 插件把 `userConfig` 放在 `.codex-plugin/plugin.json` **顶层**（映射或数组两种形状，含 `string`/`boolean`/`secret`、`sensitive`），并通过 `CODEX_PLUGIN_OPTION_<KEY>` 读取。Kova 只解析 `interface.userConfig`、要求字段自带 `env`/`header`、不支持 `boolean`，导致真实插件的配置字段全部被丢弃。
7. **`commands` 只支持目录**：Codex/社区清单常声明 `["commands/a.md", "commands/b.md"]` 文件路径数组，Kova 只按目录 `readdir`，文件路径声明加载不到（语料 8 个声明 commands 的插件中 2 个是文件数组）。
8. **OpenAI 内置插件依赖的 `hooks.mcp_tool` 未实现**：本机 `browser`、`unified-computer-use` 都用 `mcp_tool` 在 `Stop`/`Interrupt`/`SubagentStop` 调 `node_repl.turn_ended`，Kova 对非 `command` handler 直接忽略并记诊断。
9. **`apps` / `.app.json` 未接入**：语料 3 个插件声明 `.app.json`（如 `6Delta9/task-scheduler-codex-plugin`、`ValkyrLabs/GrayMatter`、`Graphify-Labs/graphify-codex-plugin`），Kova 只解析路径并记“暂不支持”。
10. **其他展示/分发差距**：`interface.brandColor/defaultPrompt/capabilities/screenshots/URLs` 未进入读模型和 UI；便携插件根 `assets/icon.png` 默认图标未发现；市场 `npm` source 跳过、目录 128 条截断、`policy.authentication` 未接授权流程；`~/.codex/config.toml` 与 `~/.codex/plugins/cache` 不能导入。
11. **4 个语料目录路径逃逸**（`../skills`、`../.mcp.json`、`../.agents/skills/`、`../assets/icon.png`）按 Agent Plugins 规范本应拒绝，Kova 的拒绝是**正确行为**，属于社区包镜像缺陷，不应放宽；另有 47 个 `.mcp.json` 声明缺失、57 个运行期依赖未安装，属于镜像/环境问题，不是解析器 bug。

---

## 1. 第三方插件规范页调研

### 1.1 两套并存的规范

Codex 插件生态同时存在两套格式，必须同时兼容：

| 格式 | 清单位置 | 状态 | 说明 |
| --- | --- | --- | --- |
| **Codex 兼容格式**（legacy + overlay） | `.codex-plugin/plugin.json` | 仍完全支持 | Codex 桌面端/CLI 现有大量插件在用；可内联 `hooks`/`mcpServers`、`interface`、`userConfig`、`commands` |
| **Agent Plugins 便携格式** | 根 `plugin.json`，`$schema` 指向 `agent-plugins.org/schemas/1.1.0/plugin.schema.json` | 开放标准，当前 1.1.0 | 组件固定位置：`skills/`、`mcp.json`、`hooks.json`、`assets/`；客户端扩展放 `extensions` |
| **双清单组合** | 根 `plugin.json` + `.codex-plugin/plugin.json` | 推荐发布形态 | `.codex-plugin/plugin.json` 作为 OpenAI/Codex 兼容 overlay；OpenAI 相关字段来自 `extensions["com.openai"]` 或 overlay |

官方文档对双清单优先级的明确规定（关键）：
- 根 `plugin.json` 的 `extensions["com.openai"]` **存在**时，它**替换**（不合并）`.codex-plugin/plugin.json` overlay；
- `extensions["com.openai"]` **不存在**时，`.codex-plugin/plugin.json` 作为兼容 overlay **提供 OpenAI 设置**；
- hooks、`.app.json` 等被引用的文件仍放在插件根目录（不在 `.codex-plugin/` 里；`.codex-plugin` 只放清单）。

### 1.2 Agent Plugins 1.1 规范要点

**目录布局（标准）**

```
my-plugin/
├── plugin.json            # 必需：$schema + name
├── mcp.json               # 可选：$schema + mcpServers（固定位置）
├── skills/<name>/SKILL.md # 可选：固定位置；每个含 SKILL.md 的直接子目录算一个技能
├── hooks.json             # 可选：$schema + hooks（固定位置）
├── assets/icon.png        # 可选：便携图标候选（小写 icon.<ext>）
├── <extension-namespace>/ # 扩展目录，如 com.openai/（可选）
└── ...
```

**`plugin.json` 顶层字段（封闭 schema，未知顶层字段非致命：报告并忽略）**

| 字段 | 要求 | 说明 |
| --- | --- | --- |
| `$schema` | 必需 | 必须为所支持版本的精确 URI，如 `.../1.1.0/plugin.schema.json`；客户端不得联网取 schema |
| `name` | 必需 | 1–64 字符；`a-z0-9.-`；首尾字母数字；禁止 `--` 与 `..` |
| `displayName` | 可选 | 人类可读名，优先于 `name` 展示 |
| `version` / `description` | 可选 | 仅按类型校验，不强制 SemVer |
| `author` | 可选 | 封闭对象：`name` / `email` / `url`（均字符串） |
| `homepage` / `repository` / `license` | 可选 | 字符串 |
| `privacyPolicyUrl` / `termsOfServiceUrl` | 可选 | 发布者隐私/条款链接 |
| `keywords` | 可选 | 字符串数组 |
| `extensions` | 可选 | 命名空间 → 对象；客户端不理解的命名空间必须忽略且不校验内容 |

**路径安全**：所有包内文件/目录解析后必须留在插件根内；符号链接不能指向根外；失败按组件隔离（MCP server 条目无效不影响其它组件；hook handler 无效不影响其它 handler；插件清单 schema 违反才是致命错误）。

**组件固定位置与各自配置 schema**

| 组件 | 固定位置 | 文件 schema 要点 |
| --- | --- | --- |
| Skills | `skills/<dir>/SKILL.md` | 不递归搜索更深层；是否合法按 Agent Skills 规范；无效技能跳过 |
| MCP | `mcp.json` | `{ "$schema": ".../1.1.0/mcp.schema.json", "mcpServers": {...} }`；顶层封闭；server 必须含 `type`：`stdio`（`command`/`args?`/`env?`/`cwd?`）或 `streamable-http`/`sse`（`url`/`headers?`）；各 variant 封闭，未知字段使该 server 条目无效 |
| Hooks | `hooks.json` | `{ "$schema": ".../1.1.0/hooks.schema.json", "hooks": { "SessionStart": [...], ... } }`；handler 为封闭对象 `{ command, args?, extensions? }`；固定 5 个事件：`SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `Stop` |

**Agent Plugins hooks 执行契约**（与 Claude/Codex 嵌套格式不同）：
- 每个 handler **新进程**：`command` + `args`，cwd = 插件根，stdin 写一行事件 JSON（后关闭），stdout 读 JSON 结果；`exit 0` + 空输出/`{}` 区别：`{}` 不是 no-op；非零退出 = handler 失败而非决策；
- 便携变量展开只作用于 `args` 字符串和 MCP 的 `args`/`env` 值/`cwd`；**不展开 `command`、env 键、固定组件位置**；不递归展开；
- 事件为封闭 schema，版本与 `plugin.json` 的 `$schema` 不一致 → 该组件无效但不影响其他组件。

**扩展 `extensions["com.openai"]`（OpenAI/Codex overlay）**

| 字段 | 形状 | 语义 |
| --- | --- | --- |
| `interface` | 对象 | 展示元数据（见下表） |
| `hooks` | string \| string[] \| object \| object[] | 路径/内联 hooks；显式值**替换**默认 `hooks/hooks.json` 发现，不叠加 |
| `apps` | string（路径） | 指向根级 `.app.json`，仅用于已注册 MCP server 映射 |
| `onboardingSkill` | string（路径） | 安装后在新会话（或当前会话）自动加载的 `SKILL.md` |

`interface` 字段：`displayName`、`shortDescription`、`longDescription`、`developerName`、`category`、`capabilities[]`、`websiteURL`、`privacyPolicyURL`、`termsOfServiceURL`、`defaultPrompt[]`、`brandColor`、`composerIcon`、`logo`、`logoDark`、`screenshots[]`、`supportURL`。

**Codex 兼容 manifest（`.codex-plugin/plugin.json`）额外约定**
- 旧字段：`skills`（默认 `skills/`）、`mcpServers`（路径/数组/内联对象，默认 `.mcp.json`）、`hooks`（路径/数组/内联对象/内联数组，默认 `hooks/hooks.json`）、`commands`（目录或 `.md` 文件路径/数组）、`apps`（`./.app.json`）、`interface`、顶层 `userConfig`（生态实况，详见 §1.4）、`interface.userConfig`（Kova 旧实现按此解析）；
- Codex 插件 hooks 使用 **Claude 风格嵌套形状**（与 Agent Plugins 1.1 根 `hooks.json` 不同）：
  ```json
  { "hooks": { "PreToolUse": [ { "matcher": "Bash|Write", "hooks": [ { "type": "command", "command": "...", "timeout": 60 } ] } ] } }
  ```
  以及 Codex handler 扩展字段：`type: "command" | "mcp_tool"`、`commandWindows`、`async`、`onFailure: "block" | "continue"`、`statusMessage`；`type: "mcp_tool"` 形如 `{ server, tool, input }`（`input` 值支持 `${hook_event_name}` / `${session_id}` / `${turn_id}` / `${agent_id}`）。

### 1.3 环境变量与占位符

- Agent Plugins 规范强制：所有插件子进程（stdio MCP、hook handler）必须提供 `PLUGIN_ROOT`（解析后的插件根绝对路径）与 `PLUGIN_DATA`（宿主管理的持久可写目录，跨更新保留，安装时创建并保证可写）；`env` 不可覆盖这两个保留名。
- MCP stdio 默认 cwd = 插件根；hook handler 的 cwd 也 = 插件根。
- 占位符展开：只对 MCP 的 `args`/`env` 值/`cwd` 与 hook 的 `args` 做一次非递归 `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` 替换；不展开 `command`。
- **Codex/Claude 生态实况扩展**：社区大量使用 `CODEX_PLUGIN_ROOT`、`CODEX_PLUGIN_DATA`、`CLAUDE_PLUGIN_ROOT`、`CLAUDE_PLUGIN_DATA`（含不带花括号 `$CLAUDE_PLUGIN_ROOT`），以及 `CODEX_PLUGIN_OPTION_<KEY>` / `CLAUDE_PLUGIN_OPTION_<KEY>`（userConfig 注入），并常写在 `SKILL.md` 正文的 shell 命令里。宿主必须注入别名并提供展开/替换，否则技能里命令执行时变量为空、路径退化为根目录 `/`。

### 1.4 生态观察：`userConfig`、`commands` 与非规范字段

- **`userConfig`**：官方构建规范页未记载；真实第三方 Codex 插件（如 `armoriq/armorCodex`、`bowmark-ai/plugin`）正在使用：
  - 位置：`.codex-plugin/plugin.json` **顶层 `userConfig`**（不是 `interface.userConfig`）；
  - 两种形状：映射 `{ key: { type: "string"|"boolean", title, description, sensitive? } }` 或数组 `[{ key, type: "secret", label, description, sensitive: true }]`；
  - 注入：插件脚本读取 `CODEX_PLUGIN_OPTION_<KEY大写>`（兼容 `CLAUDE_PLUGIN_OPTION_<KEY>`）与 `CODEX_PLUGIN_DATA`；
  - 字段本身通常没有 `env`/`header`（安装名由宿主生成）。
- **`commands`**：Codex 兼容清单可出现目录（`"./commands/"`）或 `.md` 文件数组（`["commands/setup.md", "commands/status.md"]`），后者在社区插件中存在（`PyModel/designer-skill`、`Pythoughts-labs/designer-skill`）。
- 非规范字段：部分插件带 `requires_local_executor`、`review`、`publication`、`bundledContentVariant`、`extensions["com.openai"]` 之外的扩展键；按规范客户端应忽略未知字段/未知扩展命名空间。
- Marketplace 条目/目录大小：`awesome-codex-plugins` 470 条全部是 `source: "local"` + `policy.installation=AVAILABLE` + `authentication=ON_INSTALL`，说明社区分发以本地镜像插件目录为主，认证策略主要是安装时授权占位。

### 1.5 Codex 内置插件（本机 11 个）分别提供什么

| 插件 | 组件形态 | 能力 |
| --- | --- | --- |
| `documents` | skills | Word `.docx` 创建/编辑/批注/渲染检查（带 `render_docx.py` 等） |
| `spreadsheets` | skills + `.app.json` | 表格创建/分析/导出；绑定 `connector_openai_codex_document_control` |
| `pdf` | skills | PDF 读取/创建/渲染/校验 |
| `presentations` | skills | 演示文稿创建/编辑/导出 |
| `template-creator` | skills | 从文档/邮件/Slack/站点创建可复用模板 |
| `plan` | skills | 规划/澄清/权衡 |
| `visualize` | skills + assets | 交互式可视化/图表/地图/仪表盘 |
| `browser` | `.codex-plugin` hooks(`mcp_tool`) + docs/assets | 应用内浏览器控制；依赖宿主 `node_repl` MCP 服务 |
| `unified-computer-use` | `.mcp.json` + hooks(`mcp_tool`) | 统一电脑/浏览器控制；依赖宿主安装路径与 `node_repl` |
| `computer-use` | 清单元数据 + assets | 桌面控制声明（宿主原生实现） |
| `codex-app-tools` | `.mcp.json` | Codex App 内部线程/自动化工具（默认 `enabled: false`） |

> 注意：`browser`/`unified-computer-use` 等内置插件依赖宿主私有路径和内部服务，不是纯通用包；兼容层应解析其格式并对缺失依赖给出诊断，不能承诺第三方宿主的行为等价。

---

## 2. Kova 现有实现兼容性审计（代码 + 语料）

### 2.1 语料扫描基线

用当前 `parsePluginManifest` 扫描 `awesome-codex-plugins/plugins` 下 519 个插件目录：

- 解析成功 519，抛错 0；其中 `manifestKind = codex` 408、`agent` 111。
- 清单字段分布（`.codex-plugin` 约 500 份）：`skills` 463、`mcpServers` 219、`hooks` 67、`commands` 8、`apps` 3、`interface` 475；根 Agent 清单 111 份全部为 `1.0.0`，全部同时带 `.codex-plugin/plugin.json`。
- 诊断：运行期依赖未安装 57、声明组件路径缺失 47（多为镜像漏 `.mcp.json`/`dist`）、路径逃逸 4、其他 ignored 形状若干。

### 2.2 具体不兼容点（按优先级）

| # | 规范/生态要求 | Kova 当前行为 | 语料证据 | 严重度 | 修复方向 |
| --- | --- | --- | --- | --- | --- |
| 1 | 双清单：`extensions.com.openai` 缺失时由 `.codex-plugin` overlay 提供 OpenAI 设置；存在时替换 overlay | 根 Agent 清单优先命中后完全不读 `.codex-plugin`；不合并 overlay | 111 个双清单插件中 66 个根清单无 `extensions.com.openai`：55 个丢 `interface`；10 个丢 hooks 声明（4 个自定义路径：`vshulcz/deja-vu`、`haabe/mycelium`、`dooly6276/claude-bulkhead`、`MetaMask/agent-skills`） | **P0** | 解析根便携清单时同时读取 `.codex-plugin` overlay，按官方优先级合并/回退 |
| 2 | 子进程应提供 `PLUGIN_ROOT`/`PLUGIN_DATA`；Codex/Claude 生态使用 `CODEX_PLUGIN_ROOT`/`CODEX_PLUGIN_DATA`/`CLAUDE_PLUGIN_DATA`/`CLAUDE_PLUGIN_ROOT`；技能正文命令也依赖这些变量 | hooks 注入 `CLAUDE_PLUGIN_ROOT`/`PLUGIN_ROOT`/`PLUGIN_DATA`；MCP 只注入 `PLUGIN_ROOT`/`PLUGIN_DATA`；占位符只展开 `${PLUGIN_ROOT}`/`${CLAUDE_PLUGIN_ROOT}`/`${PLUGIN_DATA}`；`SKILL.md` 正文不展开、shell 无这些变量 | 社区文本出现 `${CLAUDE_PLUGIN_ROOT}` 1000+、`${CODEX_PLUGIN_ROOT}` 180+、`$CODEX_PLUGIN_ROOT` 270+、`CLAUDE_PLUGIN_DATA` 80+；307 个 `SKILL.md` 使用这些变量 | **P0** | 所有插件子进程注入/覆盖全部别名；展开器支持全部别名；技能/命令正文渲染时按所属插件展开根/数据路径（或受控注入环境） |
| 3 | Agent Plugins 1.1：固定位置根 `hooks.json`，`{ $schema, hooks: { Event: [{ command, args? }] } }`；与 `plugin.json` `$schema` 版本一致；5 个事件 | 仅探测 `hooks/hooks.json`；只认 `{ hooks: { Event: [{ hooks: [{ type:"command", command }] }] } }`；不校验 `$schema` 版本 | 当前 470 条语料未命中裸便携 `hooks.json`，但规范强制、新插件会踩 | **P0（规范缺口）** | 增加便携 hooks 解析分支：根 `hooks.json` 优先/default；支持直接 handler；校验 `$schema`；与 Claude 嵌套形状并存 |
| 4 | Agent Plugins 1.1 根 `plugin.json` 允许 1.1.0 schema（含根 `displayName`/`privacyPolicyUrl`/`termsOfServiceUrl`），未知顶层字段非致命 | 只识别精确 `1.0.0` URI，其余抛“不支持的 schema”；根 `privacyPolicyUrl`/`termsOfServiceUrl` 未映射 | 语料 111 个都是 1.0.0，但线上新包/规范页已是 1.1.0 | **P0（向前兼容）** | 支持 1.0/1.1 白名单版本；映射新增字段；未知字段诊断不拒绝 |
| 5 | `extensions.com.openai` 支持 `hooks` / `apps` / `onboardingSkill` / `interface`；显式 hooks 替换默认 hooks 文件 | 仅 `interface` 被归一；其余三个记 unsupported 诊断 | `onboardingSkill` 13 个（如 `27painter/dsh-moli`、`MetisFoundry/metis-plugins`）；`hooks` 2 个（`Sandyzzx/codex-external-bridge`、`mr0b0t0/plinth`）；`apps` 1 个（`Graphify-Labs/graphify-codex-plugin`） | **P0** | 统一按 overlay 语义解析 `extensions.com.openai.*`；补 onboarding 流程与 apps 路径 |
| 6 | Codex `userConfig`（顶层，映射/数组，string/boolean/secret，`sensitive`）→ 装后配置 + `CODEX_PLUGIN_OPTION_<KEY>` 注入 | 只读 `interface.userConfig`；要求每字段有 `env`/`header` 否则丢弃；不支持 boolean；不注入 `CODEX_PLUGIN_OPTION_*` | `armoriq/armorCodex`（顶层映射、boolean）、`bowmark-ai/plugin`（顶层数组、secret）均会被丢弃全部字段 | **P0** | 解析顶层与 `interface`/overlay 的 `userConfig`；支持 boolean；默认注入 `CODEX_PLUGIN_OPTION_<KEY>`/`CLAUDE_PLUGIN_OPTION_<KEY>`；secret 走加密库/env 绑定 |
| 7 | `commands` 可为目录或 `.md` 文件路径数组 | 只按目录 `readdir` 加载 | 8 个声明中 `PyModel/designer-skill`、`Pythoughts-labs/designer-skill` 为文件数组 | P1 | 命令路径兼容目录与单文件；校验文件存在 |
| 8 | `hooks.mcp_tool`（OpenAI 内置 browser / unified-computer-use 依赖）；Codex handler 支持 `commandWindows`/`async`/`onFailure`/`statusMessage` | command 已支持这些延伸字段；`mcp_tool` 被忽略并记诊断 | 本机 cache 两个内置插件 6 处 `mcp_tool`；语料 hooks 基本 command | **P1** | 新增 `mcp_tool` handler 解析 + 执行（解析 server/tool、模板变量展开、超时、失败隔离、防递归、审计） |
| 9 | `apps` / `.app.json` 映射已注册 MCP/app；MCP Apps UI 资源 | 只把 `apps` 路径记诊断；不读 `.app.json`；无 MCP Apps 宿主 | 3 个语料 `.app.json`（`ValkyrLabs/GrayMatter`、`6Delta9/task-scheduler-codex-plugin`、`Graphify-Labs/graphify-codex-plugin`） | P1 | 解析 `.app.json` → 绑定 Kova Connector（`connectorId`）/标记待授权；MCP Apps UI 单列 P2 |
| 10 | `interface` 全字段、便携 `assets/icon.*`、根隐私/条款 URL | 只映射 displayName/description/category/author/homepage/icon；brandColor/defaultPrompt/capabilities/screenshots/URLs 丢失；不发现 `assets/icon.png` | 470 条 interface 中 `brandColor` 297、`defaultPrompt` 392、`capabilities` 425、`screenshots` 138；便携插件根 assets 图标普遍存在 | P1 | 扩展 manifest 元数据字段 + payload + 详情/预览 UI；默认图标探测 `assets/icon.{png,svg,...}` |
| 11 | Marketplace：`npm` source（package/version/registry 约束、不跑脚本）、`policy.authentication=ON_INSTALL/ON_USE`、大目录 >128、`~/.codex` 已装/市场导入 | npm 跳过；authPolicy 仅展示；`MAX_CATALOG_PLUGINS=128` 截断；无 Codex 导入 | `awesome-codex-plugins` 470 条（全部 displayName + icon 386）；Codex 本机 cache 11 个 | P1/P2 | 目录分页/扩容；认证检查点接入现有 OAuth/密钥链路；评估 npm tarball；迁移助手读取 `~/.codex/config.toml`/cache |
| 12 | Agent `agents/`、Agent Plugins extension 的 hooks/apps/onboardingSkill | `agents` 目录记 unsupported；extensions 三项未接 | 语料当前 0 个 `agents/` 目录；extensions 见 #5 | P2 | 可按 Kova subagent YAML 映射或在详情提示手动迁移 |
| 13 | 便携 `mcp.json` 的 `extensions.com.openai.auth`（none/oauth/mixed/api_key，含 authorizationUrl/tokenUrl/registrationUrl 等） | 未解析 auth 声明；`oauth`/`headers` 映射仅支持基础 HTTP 字段 | 规范页定义；语料多为远程 HTTP MCP | P2 | 解析 auth 声明并与现有 MCP OAuth 链路对接（端点校验 HTTPS） |
| 14 | 路径必须留在插件根内 | 已严格拒绝逃逸路径 | 4 个坏包（`ejentum/ejentum-mcp`、`gustavo-meilus/superpipelines`、`epicsagas/epiccounty/epic-harness`） | ✅ 正确 | 保持拒绝，文案标明包不合法即可 |

补充已验证兼容良好的部分（无需重写）：
- Agent 根清单默认 `skills/`、`mcp.json`/`.mcp.json` 发现；Codex `.codex-plugin` 路径/数组/内联 `hooks` 与 `mcpServers` 归一；`interface.userConfig`（旧假设）→ `PluginConfigField` 归一、密钥库/绑定、`configState` 三态；MCP Codex 字段（`cwd`/`env_vars`/`env_http_headers`/`bearer_token_env_var`/timeout/工具过滤/启动文件预检/依赖安装提示）已落地；占位符缺失时禁用 server 不启动；沙箱插件根只读 + `PLUGIN_DATA` 可写；Windows `.mcp.windows.json` 选择与 hooks `commandWindows` 已有单测。

---

## 3. MiniMax Code 插件系统调研（能力补齐参考）

来源：本地 `minimax-code` 仓库 `docs/plugins/{README,package-format-v1,host-bindings,showcases}.md`、`schemas/plugins/*.schema.json`、`packages/local-runtime-v2/src/service/plugin-system/`。

### 3.1 原生格式与能力面

MiniMax Code 的插件是自有的一等格式：`.minimax-plugin/plugin.json`（`schemaVersion: 1`，封闭 schema，严格校验），能力类型如下：

| 能力 | 清单/文件形态 | 关键约束与宿主行为 |
| --- | --- | --- |
| **Apps / Connector 引用** | `apps: ["*.app.json"]` → `{ "schemaVersion": 1, "provider": "<connector-provider-id>" }` | 包内只存 provider id（`[a-z0-9_-]{1,64}`）；名称、图标等由 Connector 目录权威元数据填充；单插件最多 256 个 App |
| **MCP servers** | `mcpServers: ["*.mcp.json"]` → `{ "schemaVersion": 1, "mcpServers": {...} }` | 仅 `stdio`（`command` 必须在 PATH 中、不得含 `/` 或 `\`；args 不得是绝对路径）、`streamable-http`、`sse`；支持 `env`/`headers`/`timeout`/`description`/静态 `tools[]`（含 `inputSchema`）；官方包不接受 `http` alias、`auth`、OAuth、refresh |
| **Skills** | `skills: ["skills/<name>/SKILL.md"]`（精确文件路径列表） | UTF-8 无 BOM；frontmatter `name` 必须与目录名一致、`description` 非空；单插件去重；运行时名 `<plugin>:<skill>`；Composer `@` 选插件、`/` 菜单带插件技能；`plugin://name@source` 深链 |
| **Hooks** | `hooks: ["*.json"]` | Claude/Codex 嵌套形状 `{hooks:{Event:[{matcher,hooks:[{type:"command",command,timeout,commandWindows}]}]}}`；官方 V1 只执行同步 `command`（`timeout` 1–10s，无 `async`）；matcher 只允许精确工具名、`\|`/`,` 列表或 `*`，无正则（工具名用 MiniMax 原生 `bash/read/write/edit/task`，不接受兼容别名）；cwd 是当前 turn workspace；注入 `PLUGIN_ROOT`/`PLUGIN_DATA` 及 `MINIMAX_/CLAUDE_/CODEX_` 别名；静态校验解释器与包内文件引用，禁止直接执行 `.sh` |
| **Host Bindings** | `hostBindings: ["bindings/*.binding.json"]` | 声明复用宿主原生能力的 Binding：`bindingId`、`logicalToolName`、`hostCapability {id, version}`、`requiredSkills[]`、`allowedSurfaces: ["interactive"]`；如 `browser.use@1`、`computer.use@1`。宿主把获批能力直接曝光为工具（如 `mcp_browser`，参数 `{action,input}`）或经 `mcp_invoke` 网关暴露 `tool_ref`；要求所需 Skill 已在本轮可用；每次调用仍过 PreToolUse/权限/产品策略与 provenance；不启动额外进程、不新增端口 |
| **MiniApp**（`package.json#mcode` + `miniapp/miniapp.json`） | `package.json` 的 `mcode: { schemaVersion: 1|2, miniApp|liveboard }`；`miniapp.json` 声明 `artifacts.client/node`（位于 `miniapp/` 下、排除 `node_modules`）、`runtime`（`kind:"process"`、`entry` `.js/.mjs/.cjs`、按需启动）、`surface.path`、`mcpEndpoints[{server,path}]`、`hostConnectorAccess.providers[]` | 插件打包“客户端 UI + Node 后端进程 + 自有 MCP endpoint”，宿主按需启动/发布/重启/停止；Connector 访问默认 deny-all，只能访问显式 allowlist；按 generation 做原子发布与缓存协调 |
| **Showcases / 示例** | `.minimax-plugin/showcases.json` + `showcase/` 原始媒体；`manifest.exampleQueries` 为回退 | items 顺序展示，每项 `{id, text, query, media?}`；纯文字最多 3 项，带媒体最多 10 项；媒体仅图片（PNG/JPEG/WebP）或视频（MP4/H.264 + AAC + poster）；点击案例用完整 query；变更需升级包版本；缺失配置沿用 `exampleQueries`，空 items 隐藏 Showcase |
| **品牌/元数据** | `displayName`、`version`（严格 SemVer）、`description`、`author`（字符串）、`icon`（必填 PNG/JPEG/WebP）、`darkIcon`（生产暂禁）、`category` 10 个固定枚举、`exampleQueries`（≤3，每条 ≤4096 字符） | 名称规则 `^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$`；Marketplace、目录名、manifest name 三处闭合 |

### 3.2 分发、打包与安全模型

- **Marketplace**：`.minimax-plugin/marketplace.json`（`schemaVersion: 1`）条目字段 `name`、`path: "plugins/<name>"`、`deliveryTargets: ["desktop"|"cloud"]`（1–2 个）、`installationPolicy: "USER_MANAGED" | "DEFAULT_INSTALLED_UNREMOVABLE"`（省略默认 USER_MANAGED；后者默认安装不可卸载，但可停用/重启用）。
- **Package 契约**：Universal path（仅 ASCII `[A-Za-z0-9._-]+`，禁 `..`/绝对路径/反斜杠/Windows 保留名/大小写冲突/符号链接/硬链接/特殊文件）；iframe/archive 安全上限（原包 ≤64 MiB、≤2048 entries、≤1024 files、单文件 ≤16 MiB、总解压 ≤64 MiB、path ≤512 bytes、≤16 段）；确定性 ZIP 仅 `STORE`、固定时间戳/权限；`content_digest` 算法 `sha256-tree-v1:<hex>` 覆盖全部普通文件；`archive_sha256` 校验下载字节。
- **静态 Validator**：schema、跨文件闭包（manifest 引用与文件树一致、未引用能力文件拒绝）、Skill frontmatter、无原生二进制、无 `package.json` 生命周期脚本、禁止直接 `.sh` 执行、禁止宿主绝对路径、MCP/hook 命令与参数限制；Marketplace validator 与本地 `validate-plugin.mjs` 共用同一段实现。
- **安装/更新/官方同步**：官方包经 Registry 全量状态对账（official reconciler）物化到内容寻址 cache，支持 desktop/cloud 分发；本地插件目录 watcher；GitHub 仓库/zip 导入（preview → staging → import）；卸载/停用状态持久化；无法识别的旧版 V2 manifest 由 Desktop reader 只读兼容。
- **兼容读取器实测能力边界**：MiniMax 对 Codex/Claude 兼容读取（`compatibility-reader.ts`）只读 `.codex-plugin` 的 `skills`（目录/数组）、`.mcp.json` + 内联 `mcpServers`、`hooks`（含默认 `hooks/hooks.json`）以及少量展示元数据；Agent Plugins 读取器（`agent-plugin-reader.ts`）只支持 1.0.0 的 `skills/` + `mcp.json`，**不支持 hooks、apps、commands、userConfig、interface、onboarding、overlay**。代码里也明确写了“不实现任意 marketplace 注册/GitHub URL CLI 暴露”，本地导入走 Desktop/CLI 的受控入口。

### 3.3 与 Codex / Kova 的能力对照（Kova 可借鉴点）

| 能力维度 | Codex / Agent Plugins | MiniMax Code | Kova 现状/规划 |
| --- | --- | --- | --- |
| 原生清单 | Codex `.codex-plugin` + 便携 `plugin.json` | `.minimax-plugin/plugin.json`（严格封闭 schema） | `.kova-plugin/plugin.json` v2（严格封闭 + 兼容层） |
| Skills / Commands | skills + migrated commands + commands | skills（精确路径）+ 命名空间 + `@` 插件、`/` 命令 | skills 命名空间已有；补 commands 文件/目录、`@` mention 与 `/plugin:skill` 展示 |
| MCP | `.mcp.json`/内联，字段丰富含 http_headers 等 | `*.mcp.json` 精简官方 schema + 静态 tools 声明 | 已有 Codex 超集；补静态 tools 声明/预检披露 |
| Hooks | command + `mcp_tool`，多事件，异步/继续 | 仅同步 command、5 类事件？实际 Desktop reader 支持嵌套事件；严格 matcher/timeout、文件闭包校验 | 已有 command 超集；补便携 hooks、严格静态校验、mcp_tool 防递归 |
| Apps/Connector | `.app.json` 映射 | `*.app.json` 仅 provider ID + 目录元数据 | 采纳 provider 引用模型，映射 Kova Connector |
| 宿主能力复用 | 无统一声明（内置插件靠宿主私有耦合） | **Host Bindings**（capability id/version + requiredSkills + surface + 逐调用策略） | **强烈建议采纳**：Kova 原生 `hostBindings` 对接 `browser.use`/`computer.use` 等 |
| 插件 UI / 后端 | MCP Apps UI | **MiniApp**：client + node process + MCP endpoints + connector allowlist，按需发布/重启 | Kova 已有 `panels.json` 静态面板；可升级为可选 node 后端 + MCP endpoint 的 MiniApp 形态 |
| 展示与发现 | interface 元数据 + defaultPrompt | Showcases（图文/视频案例）+ exampleQueries + `@` 插件提及 + 详情页 | 纳入原生：showcases、exampleQueries、@ 选择、详情页案例点击填 composer |
| 配置/密钥 | userConfig 顶层约定 | 官方 V1 不声明配置（Connector provider 由宿主权威元数据） | Kova 原生 config/secret 是优势；兼容 Codex userConfig |
| 打包完整性 | 无统一 digest/zip 规范 | STORE-only deterministic ZIP + content_digest + archive_sha256 + 静态 validator + 文件闭包 | 采纳：`content_digest`、安装前静态校验、闭包检查、无执行位/生命周期脚本策略 |
| 分发/安装策略 | git/url/npm source + policy auth | 官方 Registry 对账 + deliveryTargets + installationPolicy + GitHub 导入 + 本地 watcher | 补 installationPolicy/deliveryTargets、安装策略、导入流程；Kova 仍保留 git/url 市场 |
| 安全边界 | 路径 containment、依赖显式安装 | 路径契约 + archive 限制 + 禁止脚本/原生二进制 + Host 逐调用安全检查 | Kova 已有沙箱/路径/密钥；补 static validator 与包 digest |
| Codex 兼容 | 本体 | 窄兼容：仅 `.codex-plugin` 基础 skills/mcp/hooks | Kova 已更广（Agent 1.0/1.1、overlay、userConfig 等）——保持不降级 |

### 3.4 Kova 应吸收 / 不应照搬

**建议吸收到 Kova 原生 v2**：
1. **Host Bindings**：把宿主已实现的高价值能力（`browser.use@1`、`computer.use@1`、后续 `panel.open` 等）以声明式 binding 复用，不让插件重复造进程/端口；`requiredSkills` 作为能力启用前置；`allowedSurfaces` 限制桌面交互会话；宿主逐次调用仍走审批/权限/审计。
2. **MiniApp / 插件后端（可选增强 panels）**：在现有 `panels.json` 静态 HTML 桥之上，允许插件声明 `client + node process + MCP endpoints + connector allowlist`，按需启动、内容摘要（digest）寻址、发布/重启/停用协调；与现有面板宿主共用桥与权限模型。
3. **Showcases + exampleQueries + `@` 插件提及**：市场/详情页展示案例（点击直接带完整 query 发起对话）；Composer `@` 选择插件并保持消息身份；承担插件发现与首屏体验。
4. **包完整性与静态校验**：`content_digest`（覆盖全部普通文件）、确定性安装/archive 校验、manifest 引用闭包、前端/安装前显示真实命令与路径；禁止执行位、原生二进制、`install` 生命周期脚本（Kova 依赖安装继续显式 `--ignore-scripts`）。
5. **安装策略/分发元数据**：`deliveryTargets`（desktop/cloud 视 Kova 是否支持）、`installationPolicy`（至少官方/预装插件支持“不可卸载但可停用”）、官方 Registry 同步可参考其 reconciler 原子物化模型；本地 GitHub 导入 preview/staging 流程。
6. **严格安全默认**：插件路径 portable ASCII 契约（原生新包强制；兼容包保持规范路径规则）、MCP/hooks 静态命令校验、matcher 不做任意正则、hooks 文件引用闭包检查。

**不照搬 / 保持 Kova 超集**：
- 不限制 hooks 只有同步 `command`：Kova 原生保留 `mcp_tool`、异步/继续策略与更多事件，但默认安全上限与审计到位；
- 不限制 MCP 只有三种 transport / 无 OAuth：Kova 已有 http_headers、OAuth/密钥注入、工具审批、沙箱；按需保留并明确信任边界；
- 不照搬 MiniMax 的“无 commands / 无 userConfig / 无 overlay”兼容范围：Kova 的 Codex 兼容层继续更宽；
- MiniMax 的 `DEFAULT_INSTALLED_UNREMOVABLE` 只用于 Kova 官方/内置市场策略，不开放给第三方市场。

---

## 4. Kova 插件系统 v2 技术方案（原生为主体，Codex 仅兼容层）

### 4.1 分层定位

```
                 ┌──────────────────────────────────────┐
                 │        Kova Plugin Spec v2（主体）      │
                 │  .kova-plugin/plugin.json            │
                 │  capabilities + permissions + runtime │
                 └──────────────▲───────────────────────┘
                                │ 归一化（内部唯一模型）
        ┌───────────────────────┴────────────────────────┐
        │            plugins/compat/* 适配器              │
        │  Agent Plugins 1.0/1.1 · Codex legacy/overlay   │
        │  Claude plugin · Cursor plugin                  │
        └────────────────────────────────────────────────┘
```

- **原生规范定义一切**：清单、能力、权限、运行时环境、面板协议、配置/密钥、诊断结构、市场模型都以 Kova 原生为准。
- **兼容层是输入适配器**：只负责把第三方格式翻译成原生 `ResolvedPlugin`，外部字段不能扩展/改写原生语义（例如不能凭外部清单获得额外权限）。
- **优先级**：目录里存在 `.kova-plugin/plugin.json` 即走原生分支，不再探测生态清单；没有原生清单时才按 `Agent portable (+Codex overlay) → .codex-plugin → .claude-plugin → .cursor-plugin` 适配。

### 4.2 Kova 原生插件规范 v2（`.kova-plugin/plugin.json`）

#### 4.2.1 版本与兼容

- 缺省 `schemaVersion` 视为 v1（现有 Kova 插件继续可用）；
- `"schemaVersion": 2` 启用 v2 字段（新能力 opt-in，旧字段语义不变）；
- 清单仍是目录内 `.kova-plugin/plugin.json`；`name` 必须匹配目录名且满足 `^[a-z0-9][a-z0-9._-]{0,127}$`；
- 未知字段：v2 作为 warning 诊断报告并忽略（不阻断安装）。

#### 4.2.2 清单示例

```json
{
  "schemaVersion": 2,
  "name": "team-review",
  "displayName": "Team Review",
  "version": "1.0.0",
  "description": "团队代码审查与规范检查工作流",
  "author": { "name": "Kova Team", "url": "https://example.com" },
  "icon": "icon.svg",
  "category": "开发效率",
  "keywords": ["review", "lint"],
  "homepage": "https://example.com/team-review",
  "license": "MIT",
  "skills": ["skills"],
  "commands": ["commands"],
  "mcpServers": [".mcp.json"],
  "hooks": ["hooks.json"],
  "subagents": ["subagents"],
  "panels": "panels.json",
  "apps": "apps.json",
  "onboardingSkill": "skills/setup/SKILL.md",
  "exampleQueries": ["审查这次改动并列出高风险点", "检查仓库规范并给出修复建议"],
  "showcases": "showcases.json",
  "hostBindings": ["bindings/browser.binding.json"],
  "miniapp": "miniapp/miniapp.json",
  "config": [
    {
      "key": "token",
      "title": "API Token",
      "type": "secret",
      "required": true,
      "header": "Authorization"
    }
  ],
  "permissions": {
    "filesystem": { "workspaceRead": true, "pluginData": true },
    "network": { "hosts": ["api.example.com"] },
    "shell": false,
    "secrets": ["token"]
  }
}
```

#### 4.2.3 原生能力模型

| 能力 | 字段/约定 | v2 变化 |
| --- | --- | --- |
| **Skills** | `skills: string[]`（目录数组） | 支持多根；技能正文内插件根/数据占位符由宿主按所属插件展开 |
| **Commands** | `commands: string[]`（目录或 `.md` 文件） | 新增单文件支持；与工作区/全局命令同一合并链 |
| **MCP servers** | `mcpServers` 路径数组（推荐 `.mcp.json`） | 统一 Codex 扩展字段；多平台 `.mcp.windows.json`；显式启动预检/审计/输出护栏 |
| **Hooks** | `hooks` 路径/内联；事件全集；handler `command` + `mcp_tool` | 原生支持 `mcp_tool`；handler 统一 `{ type, ... }` 判别联合 |
| **Subagents** | `subagents` YAML 目录 | 保持原生 YAML 规范；生态 `agents/` 仅兼容映射 |
| **Panels** | `panels` → `panels.json` + 自包含 HTML / `kova-ui-plugin/1` 桥 | 原生独有 UI 能力：可绑定工作区文档、面板权限声明、宿主沙箱；Codex 无等价物 |
| **Apps/Connectors** | `apps` → `apps.json` 绑定 Kova Connector（`connectorId`/内置 App） | 新增；可声明 OAuth/密钥注入与缺失连接器提示 |
| **配置与密钥** | `config: PluginConfigField[]`：`string`/`secret`/`enum`/`boolean` | 新增 `boolean`；不强制 `env/header`，默认注入 `KOVA_PLUGIN_OPTION_<KEY>`；敏感值只进加密密钥库，`configState` 三态 |
| **Onboarding** | `onboardingSkill: string`（SKILL.md 相对路径） | 新增；安装后引导会话调用该技能 |
| **Host Bindings（借鉴 MiniMax）** | `hostBindings: string[]` → `bindings/*.binding.json`：`bindingId`、`logicalToolName`、`hostCapability { id, version }`、`requiredSkills[]`、`allowedSurfaces[]` | 声明复用宿主已实现能力（如 `browser.use@1`、`computer.use@1`、`panel.open@1`），不启动额外进程/端口；`requiredSkills` 必须先加载；宿主逐调用执行权限/审批/来源审计（provenance）；旧宿主不认识该字段时拒绝新包，不支持静默降级 |
| **MiniApp / 插件后端（借鉴 MiniMax）** | `miniapp` → `miniapp/miniapp.json`（或兼容 `package.json#mcode`）；`artifacts.client/node`、`runtime { kind:"process", entry, lifecycle:"on-demand" }`、`surface.path`、`mcpEndpoints[{server,path}]`、`hostConnectorAccess.providers[]` | 插件可携带前端 UI + Node 后端进程 + 自有 MCP endpoints；与 `panels` 共用面板宿主/权限模型；按内容 digest 寻址，按需启动/发布/重启/停用；Connector 访问默认 deny-all，仅显式 allowlist |
| **Showcases / 示例问题（借鉴 MiniMax）** | `showcases` → `showcases.json` + `showcase/` 原始媒体；`exampleQueries: string[]`（≤3） | 详情页图文/视频案例，点击以完整 `query` 发起对话；纯文字≤3、带媒体≤10；变更需升版本；无 showcases 时回退 exampleQueries；空 items 隐藏 Showcase |
| **Permissions（新）** | `permissions`: `filesystem` / `network.hosts` / `shell` / `secrets` | 声明式最小权限；与 `sandbox-plan.ts` 对接，安装前可审查；默认拒绝未声明能力 |
| **扩展位** | `extensions["com.kova"]` / 未来组件注册表 | 原生能力按 `schemaVersion` 演进，不污染兼容字段 |

能力接入统一走组件注册表，`plugins/` 保持叶子模块，不反向依赖 skills/mcp/hooks/commands/subagents/panels。

#### 4.2.4 原生运行时契约

- **环境变量（原生）**：`KOVA_PLUGIN_ROOT`、`KOVA_PLUGIN_DATA`、`KOVA_PLUGIN_OPTION_<KEY>`；同时提供通用别名 `PLUGIN_ROOT`、`PLUGIN_DATA`（Agent Plugins 命名）。导入的第三方插件由兼容层追加其 L1 约定的别名（`CODEX_*` / `CLAUDE_*`），原生插件不依赖这些别名。
- **目录与权限**：插件安装根只读；`plugin-data/<pluginId>`（`KOVA_PLUGIN_DATA`）可写、跨更新持久，安装/首次使用前创建；插件不得写安装根或宿主密钥库；`config` 普通值进 kv，`secret` 进 hostdb 并生成目标 env/header 绑定。
- **占位符**：原生支持 `${KOVA_PLUGIN_ROOT}`、`${KOVA_PLUGIN_DATA}`、`${PLUGIN_ROOT}`、`${PLUGIN_DATA}`、`${WORKSPACE}`、`${BUN}`；单次非递归；MCP 的 `args/env 值/cwd` 与 hooks 的 `args`（按兼容语义可含 command）展开；`command` 保留可执行 token 语义（按宿主约定解析）。
- **配置与注入**：`config` 字段显式 `env`/`header` 优先；未声明时默认注入 `KOVA_PLUGIN_OPTION_<KEY>`；`boolean` 存 `"true"/"false"`；`secret` 禁止 default、永不回显；未满足 required 时 `configState = missing`，绑定失配为 `stale`。
- **Hooks 引擎**：统一 `command` / `mcp_tool`；`command` 新进程、cwd=插件根、事件 JSON stdin、stdout 决策 JSON、超时/异步/`onFailure`/`statusMessage`；`mcp_tool` 解析 server（插件 MCP 优先，其次合并链可见 server）→ 模板展开 input（`${hook_event_name}` 等）→ 调工具 → 按 hook 输出协议解析；防递归、审计、失败隔离。
- **Panels**：`panels.json` 权限与入口继续用现有 `kova-ui-plugin/1` 桥；面板只能访问声明的资产与桥方法。
- **Diagnostics**：`{ code, severity, source, params }` 结构化 + i18n；组件级失败不影响其它组件；清单结构/名字错误才是安装级致命错误。

### 4.3 兼容层：`plugins/compat/*`

#### 4.3.1 结构

```
plugins/
├── manifest.ts            # 原生清单解析 + 统一 ResolvedPlugin 类型 + 诊断
├── compat/
│   ├── index.ts           # 探测顺序 + 适配器调度
│   ├── agent.ts           # Agent Plugins 1.0 / 1.1 便携格式
│   ├── codex.ts           # .codex-plugin（legacy + overlay + userConfig + commands）
│   ├── claude.ts          # .claude-plugin
│   └── cursor.ts          # .cursor-plugin
├── store.ts / marketplaces.ts / ...
```

适配器输出统一的 `ResolvedPlugin`（原生模型 + `compat: { format, version, diagnostics }`）；原生运行时只消费原生模型。

#### 4.3.2 解析与合并规则

1. `.kova-plugin/plugin.json` 存在 → **直接原生分支**，结束；
2. 否则探测根 `plugin.json`（`$schema` 属于 `agent-plugins.org`，接受 1.0.0 与 1.1.0）：
   - 便携固定位置始终参与：`skills/`、`mcp.json`、`hooks.json`、`assets/icon.*`；
   - `extensions["com.openai"]` 是对象 → 以其为 Codex overlay（**替换** `.codex-plugin/plugin.json` 的 OpenAI 设置，不合并）；
   - 否则若 `.codex-plugin/plugin.json` 存在 → 以它为 Codex overlay 补齐 OpenAI 设置与 legacy 字段；
3. 否则按 `.codex-plugin` → `.claude-plugin` → `.cursor-plugin` 探测（现有逻辑）；
4. 归一为原生模型：
   - `interface` → 原生 `interface` 元数据；`userConfig`/`config` → 原生 `config`（含 boolean/secret 归一与默认别名映射）；
   - `apps`/`extensions.apps` → 原生 `apps`；`onboardingSkill` → 原生 onboarding；
   - `commands` 文件/目录 → 原生 commands；
   - hooks 形状三态：Agent 便携直接 handler、Claude/Codex 嵌套形状、Kova 原生数组形状，全部归一到原生 handler 联合；
   - **兼容环境别名**：对 `compat.format` 非原生的插件，子进程追加 `PLUGIN_ROOT`/`PLUGIN_DATA`/`CLAUDE_PLUGIN_ROOT`/`CLAUDE_PLUGIN_DATA`/`CODEX_PLUGIN_ROOT`/`CODEX_PLUGIN_DATA` 及 `CODEX_PLUGIN_OPTION_*` / `CLAUDE_PLUGIN_OPTION_*`；占位符展开器识别全部别名；插件技能/命令正文按所属插件展开这些路径写法；
   - 路径 containment 对所有格式一致生效（逃逸即拒绝或条目级隔离）。

#### 4.3.3 审计问题在适配器中的落点

| 审计问题（§2.2） | 适配器修复 |
| --- | --- |
| 双清单优先级错误 (#1) | `agent.ts` 读取同目录 `.codex-plugin/plugin.json`，按“extension 替换 overlay / 缺 extension 用 overlay 补齐”语义归一 |
| 环境变量别名 (#2) | 兼容层 env 白名单统一追加别名；`expand.ts` 支持全部别名；skills/commands 加载时展开对应插件根/数据路径 |
| 便携 hooks (#3) | `agent.ts` 优先根 `hooks.json`，解析 `{hooks:{Event:[{command,args}]}}` 直接 handler；校验 `$schema` 与 plugin schema 版本一致 |
| Agent 1.1 (#4) | schema 白名单 `1.0.0`/`1.1.0`；根 `privacyPolicyUrl`/`termsOfServiceUrl` 映射到原生 `interface` 元数据 |
| `extensions.com.openai` (#5) | 接入 `hooks`/`apps`/`onboardingSkill`/`interface`；显式 hooks 替换默认 `hooks/hooks.json` 发现 |
| `userConfig` (#6) | `codex.ts` 读顶层 `userConfig`（映射/数组、`string`/`boolean`/`secret`/`sensitive`），归一到原生 config；默认注入 `CODEX_PLUGIN_OPTION_<KEY>` + `CLAUDE_PLUGIN_OPTION_<KEY>` |
| `commands` 文件路径 (#7) | `codex.ts`/`agent.ts` 声明归一到 commands 路径；`commands.ts` 支持目录与单 `.md` 文件 |
| `mcp_tool` hooks (#8) | 原生 hooks 引擎直接支持，适配器只做解析归一；OpenAI 内置插件可运行（依赖宿主私有服务除外） |
| `apps` (#9) | `.app.json` 解析为原生 `apps`（Connector 绑定/缺失提示）；MCP Apps UI 作为 P2 独立宿主 |
| interface/icon (#10) | `interface` 全字段映射；便携 `assets/icon.*` 默认图标发现 |
| 市场 source/policy (#11) | 分离原生市场模型与 Codex/Claude 市场导入适配器；分页、auth policy、npm tarball、Codex 导入 |

#### 4.3.4 反向兼容导出（原生 → Codex）

Kova 原生插件是唯一源码事实源；提供 `scripts/build-compat.mjs`（可选、构建期）从 `.kova-plugin/plugin.json` 生成 Codex 兼容产物：
- `.codex-plugin/plugin.json`（interface/skills/mcpServers/hooks/apps/userConfig 映射）；
- 便携 `plugin.json` + 约定位置布局（如需要），便于插件同时发布到 Codex 生态市场；
- 导出只做单向映射，不读取/覆盖原生清单；Codex 特有字段（如 proprietary apps/interface 扩展）仅作为导出参数。

### 4.4 分发、市场与生命周期

- **Kova 原生市场模型为主**：`marketplace.json`、`source`（local/directory/git/git-subdir/url）、`installed.json`、cache/local 目录、内置官方市场保持现状并扩展：
  - 目录上限解除/分页（470+ 条目可检索）；搜索覆盖 category/keywords/description；
  - `policy.installation`（`INSTALLED_BY_DEFAULT` 支持）与 `policy.authentication`（`ON_INSTALL` 安装后配置/授权向导，`ON_USE` 首次启用/调用触发；复用 OAuth/密钥绑定）；
  - 兼容导入 Codex personal marketplace；提供从 `~/.codex/config.toml` + `~/.codex/plugins/cache` 的迁移助手（用户显式确认，不默认导入专有内置插件）；`npm` source 按规范 tarball + integrity、不跑生命周期脚本（P2 评估）。
- 安装/更新：按 `pluginId` 串行锁；原子替换、staging/backup 清理；依赖显式安装（`--ignore-scripts`），更新后提示重装依赖；卸载清理 kv/密钥/数据目录（可选保留）。
- **包完整性与静态校验（借鉴 MiniMax）**：
  - 原生/市场归档采用确定性 ZIP（仅 `STORE`）或等价的规范化目录；对全部普通文件计算 `content_digest`（`sha256-tree-v1:<hex>`），安装前与下载/导入后校验；
  - portable path 契约（ASCII 段 `[A-Za-z0-9._-]+`、禁 `..`/绝对路径/反斜杠/Windows 保留名/大小写冲突/符号链接/硬链接/特殊文件），体积/文件数/路径长度上限；
  - 静态 validator：manifest schema、跨文件能力闭包（引用必须存在且无未引用能力副本）、Skill frontmatter、禁止直接执行 `.sh`/宿主机绝对路径/原生二进制/`package.json` 生命周期脚本、MCP/hooks 命令与解释器校验；
  - 兼容格式（Codex/Agent/Claude/Cursor）保持规范路径规则，不强制 MiniMax 的 ASCII 文件名限制。
- **分发/安装策略（借鉴 MiniMax）**：市场条目支持 `deliveryTargets`（Kova 当前先支持 `desktop`，为未来 `cloud` 预留）与 `installationPolicy`（`USER_MANAGED` / `DEFAULT_INSTALLED_UNREMOVABLE` 仅用于官方/内置插件；可停用但不可卸载）；官方 Registry 同步采用全量状态对账 + 内容寻址缓存 + 原子切换。
- 安装前审查：列出 MCP command/args/hooks 命令与 `mcp_tool` 目标、声明权限、网络域名、密钥名、Host Bindings 能力；高风险项显式确认。

### 4.5 协议 / 存储 / UI 改动

- **protocol / payloads**：`pluginsPayload`、预览响应增加 `schemaVersion`、`interfaceMeta`、`apps`、`onboardingSkill`、`permissions`、结构化 `diagnostics`、`compat.format/version`；`get_plugin_component_doc` 支持 `app`/`onboardingSkill`；兼容字段保留旧字段回退。
- **manifest/store**：新增原生 `ResolvedPlugin` / `PluginManifest v2` 类型；`manifestKind` 区分 `kova` 与兼容来源；store 缓存签名覆盖 overlay 文件 mtime；`manifest.ts` 拆出 `compat/` 后保持导出兼容。
- **UI**：
  - 市场卡片/预览/已装详情：展示 `interface` 全字段（品牌色装饰、能力标签、默认提示词填入 composer、截图懒加载、隐私/条款链接）、showcases 媒体案例（点击用完整 query 发起对话）、exampleQueries、apps/onboarding/权限/Host Binding 摘要；
  - Composer：支持 `@` 选择已启用插件（消息携带 plugin 身份并通过编辑/撤销保持），插件技能以 `/plugin:skill` 或短名进入菜单；插件未启用/不可用给出明确提示；
  - 配置弹窗支持 `boolean`/`enum`/`secret` 与 `userConfig` 标签；三态提示（missing/stale/configured）；
  - 诊断面板按 severity 分组并可定位来源清单/字段；中英文 i18n；
  - 兼容徽标（Codex / Agent Plugins 等）展示在插件详情，与原生插件视觉区分。
- **测试维护**：更新现有 `plugin-config.test.ts`、`plugins.test.ts` 对 `interface.userConfig` 的假设，补顶层 `userConfig`、1.1 便携 hooks 等夹具。

### 4.6 里程碑（原生先行，兼容层按需补齐）

| 里程碑 | 内容 | 主要文件 | 验收 |
| --- | --- | --- | --- |
| **M0 原生规范定稿** | 冻结 `schemaVersion: 2` 清单 schema、`ResolvedPlugin` 内部模型、诊断结构、`plugins/compat/*` 接口；v1 原生向后兼容 | `plugins/manifest.ts` 类型、`docs/plugin-development.md` | 类型/文档评审通过；v1 现有测试全绿 |
| **M1 原生运行时能力** | 原生 config（boolean/secret/默认 `KOVA_PLUGIN_OPTION_*`）、permissions 声明/沙箱接线、onboardingSkill、apps 原生声明、interface 元数据、showcases/exampleQueries、`hostBindings` 能力注册与逐调用鉴权、`miniapp` 声明（先解析/发布，运行宿主可随后续里程碑）、`mcp_tool` hooks 引擎、统一占位符/环境变量契约 | `manifest.ts`、`plugin-config.ts`、`sandbox-plan.ts`、`agent/hooks.ts`、`mcp/*`、`skills/*`、`payloads.ts`、`host-capability/*`、插件 UI | 原生示例插件端到端：配置→密钥→MCP/hook 子进程→权限拒绝/允许；hooks `command`+`mcp_tool` 测试通过；Host Binding 未加载 requiredSkill 时拒绝、加载后仅暴露授权能力 |
| **M2 兼容适配器** | `agent.ts`（1.0/1.1 + overlay 优先级 + 便携根 hooks/直接 handler + extensions hooks/apps/onboarding/interface + 根元数据）、`codex.ts`（legacy/overlay、顶层 `userConfig`、commands 文件、mcp.json 兼容）、`claude.ts`/`cursor.ts` 现有逻辑迁移；环境别名与技能正文展开 | `plugins/compat/*`、`commands/commands.ts`、`plugins/expand.ts`、`skills/` | 519 社区语料回归 0 抛错、overlay 字段不丢；合成夹具覆盖全部 §2.2 审计项；OpenAI 内置 11 插件解析出 interface + mcp_tool |
| **M3 市场与迁移** | 目录分页/470+ 搜索、`policy.installation/authentication`、Codex marketplace/cache 导入、npm 决策实现/诊断、兼容徽标 | `marketplaces.ts`、`registry.ts`、`plugin-mgmt-tools.ts`、市场/设置 UI | 470 条市场尾部可搜；ON_INSTALL 安装后配置引导；Codex 插件导入后热重载 |
| **M4 安全与体验收尾** | 安装前命令/权限/Host Binding 审查、诊断 i18n、并发锁/备份清理、包完整性 `content_digest` + 静态 validator + 能力闭包、`@` 插件提及与 showcases 详情页、安装策略/deliveryTargets、MCP Apps UI 宿主、Windows `node.cmd` shim、插件作者文档与兼容导出脚本 | `plugin-permissions.ts`、`plugin-package-validator.ts`、`runtime-shims.ts`、`plugin-preview-dialog.tsx`、composer、marketplace UI、`scripts/build-compat.mjs` | 权限越界/路径逃逸/未引用能力文件被拒；安装前可核对真实执行命令；`@` 插件选择与 showcases 点击填 query 可用；Windows 无 Node 插件冒烟通过 |

### 4.7 验证计划

1. **原生规范单测**：v1/v2 清单解析、未知字段 warning、config 类型/注入、permissions 沙箱、`mcp_tool` hooks、环境变量保留名（原生 `KOVA_PLUGIN_ROOT`/`PLUGIN_ROOT` 不可覆盖）与路径 containment。
2. **兼容层语料回归**：对 `awesome-codex-plugins` 519 目录 + `~/.codex/plugins/cache` 11 个内置插件运行解析脚本；断言 0 崩溃、overlay 元数据/hook 路径不丢失、便携 `hooks.json`/1.1 schema 可解析、`userConfig` 字段可归一。
3. **适配器夹具**（合成、版权安全）：双清单 overlay（有/无 `extensions.com.openai`）、Agent 1.1 便携 hooks/根 hooks、Codex legacy `hooks`/`commands` 文件数组/`userConfig` map+array、Claude/Cursor 既有夹具、`assets/icon` 默认发现。
4. **端到端**：`installLocalPlugin` → 热重载 → 技能/命令/MCP 工具/hooks/面板/配置 → 卸载清理；市场 `policy` / 导入迁移。
5. **安全**：密钥不出现在日志/payload/诊断；插件根只读、数据目录可写；子进程环境白名单 + 声明项；未启用插件不加载组件；兼容清单不能越权。

---

## 5. 参考与代码索引

| 主题 | 位置 |
| --- | --- |
| 官方 OpenAPI 插件构建规范 | `https://developers.openai.com/plugins/build/plugins` |
| 插件能力与产品面说明 | `https://learn.chatgpt.com/docs/plugins` |
| Agent Plugins 1.1 规范 | `https://agent-plugins.org/specification`、`https://agent-plugins.org/schemas/1.1.0/{plugin,mcp,hooks}.schema.json` |
| 清单解析/overlay/元数据 | `packages/pi-harness/src/plugins/manifest.ts` |
| MCP 字段兼容与解析 | `packages/pi-harness/src/mcp/mcp-config.ts`、`mcp-manager.ts` |
| Hooks 解析/执行 | `packages/pi-harness/src/agent/hooks.ts`、`packages/pi-harness/src/plugins/store.ts` |
| 插件配置与密钥 | `packages/pi-harness/src/plugins/plugin-config.ts`、`apps/desktop/components/marketplace/plugin-config-dialog.tsx` |
| 命令加载 | `packages/pi-harness/src/commands/commands.ts` |
| 插件技能加载 | `packages/pi-harness/src/skills/discovery.ts`、`skill-use-tool.ts` |
| 市场/安装 | `packages/pi-harness/src/plugins/marketplaces.ts`、`registry.ts` |
| 协议与前端镜像 | `packages/pi-harness/src/protocol/payloads.ts`、`apps/desktop/lib/plugins/plugins.ts` |
| 已知边界 | `docs/plugin-runtime-known-issues.md`、`docs/plugin-development.md` |
