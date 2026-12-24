# 插件生态兼容二期：剩余缺口与实施计划

状态：**P0/P1 实施完成（2026-12-24）**；M6-1 外部 Codex 导入按产品决定暂不做，P2 项未开工。
范围：`packages/pi-harness/src/plugins/**`、`mcp`、`protocol` 与 `apps/desktop` 市场/详情 UI 的**剩余闭环**。
主体边界不变：`.kova-plugin/plugin.json`（Plugin Spec v2）是唯一原生模型；Codex / Agent Plugins / Claude / Cursor 只是兼容输入，由适配器归一，不允许外部清单获得额外权限。
上位文档：[codex-plugin-capabilities.md](codex-plugin-capabilities.md)（技术方案，其中 §2.2 是 2026-12-22 **落地前**的审计基线，不代表当前代码）。

---

## 0. 已完成基线（不要重复实现）

2026-12-22 的 `717c919c feat(plugins): 原生 v2 宿主能力、生态兼容层与包校验` 与
`acd20c16 fix(plugins): 修正 hooks 权限展示诊断与 MCP 组件 workspace 透传` 已经落地原审计 §2.2 的绝大多数条目。
当前 `bun test packages/pi-harness/test/plugins` 基线：**113 pass / 12 files**。

| 能力 | 落地位置/证据 |
| --- | --- |
| 双清单优先级（根 `plugin.json` + `.codex-plugin` overlay；`extensions["com.openai"]` 替换 overlay） | `plugins/compat/index.ts`、`compat.test.ts` |
| Agent Plugins 1.0/1.1 schema 白名单、根 `hooks.json` 直接 handler | `plugins/compat/agent.ts`、`compat/types.ts`、`manifest.ts` |
| Codex 顶层 `userConfig`（映射/数组、string/boolean/secret/sensitive）→ 原生 config；`CODEX_PLUGIN_OPTION_*` / `CLAUDE_PLUGIN_OPTION_*` | `manifest.ts` `normalizePluginConfig`、`plugin-config.test.ts` |
| 环境变量与占位符别名（`PLUGIN_ROOT`/`PLUGIN_DATA`/`KOVA_*`/`CODEX_*`/`CLAUDE_*`）；MCP/hooks 注入 + 技能/命令正文展开 | `plugins/expand.ts`、`mcp/mcp-manager.ts`、`agent/hooks.ts`、`skills/skill-use-tool.ts`、`commands/commands.ts` |
| `commands` 目录 + `.md` 文件/路径数组 | `commands/commands.ts`、`manifest.ts` |
| Codex `hooks` 嵌套形状 + `mcp_tool` handler（模板展开/超时/失败隔离） | `manifest.ts` `readHooksClaude`、`agent/hooks.ts`、`hooks-mcp-tool.test.ts` |
| `.app.json` / `apps` 解析、`interface` 全字段、根 `privacyPolicyUrl`/`termsOfServiceUrl`、便携 `assets/icon.*` | `manifest.ts`、`payloads.ts`、`plugin-preview-dialog.tsx` |
| `extensions.com.openai` 的 `hooks`/`apps`/`onboardingSkill`/`interface` | `manifest.ts` 归一分支、`compat.test.ts` |
| 原生 v2 `hostBindings`、`permissions`（默认拒绝）、showcases/exampleQueries、`backend` 绑定预检 | `host-capabilities.ts`、`permissions.ts`、`manifest.ts`、`host-capabilities.test.ts` |
| 包校验：路径 containment、`content_digest`（`sha256-tree-v1`）、确定性 ZIP 限制、安装前校验接入 | `plugin-package-validator.ts`、`marketplaces.ts`、`package-validator.test.ts` |
| 市场：Codex personal marketplace 自动发现（`~/.agents/plugins/marketplace.json`）、目录上限 1024、客户端搜索、`authPolicy` 解析展示、`manifestKind` 徽标 | `registry.ts`、`marketplaces.ts`、`marketplace-view.tsx`、`installed-plugins.tsx` |
| `configState`（configured/missing/stale）；安装后配置缺失/失配自动弹配置弹窗 | `plugin-config.ts`、`marketplace-view.tsx` 安装结果处理 |
| MCP Apps 工具面板渲染 | `mcp-tools.ts`（`mcpApp`）、`lib/panels/mcp-app-panel.ts` |

> 注：原审计 §2.2 第 1～9 条与第 10 条的大部分已由上述提交实现；本文件只列**仍未完成**的闭环。

---

## 1. 二期目标

一期解决了“清单能解析、字段不丢、组件能生效”；二期解决“装完之后真正可用、可迁移、可解释”：

1. **安装后闭环**：引导技能可被使用、授权策略有实际行为、Apps 能映射到 Connector。
2. **存量迁移与规范补齐**：Codex 已装插件/配置能导入，便携组件 `$schema` 严格校验，不支持的市场类型明确呈现。
3. **体验与对外输出**：`@` 插件提及、showcases 媒体渲染、MCP 授权扩展、原生→Codex 兼容导出。

非目标：不改原生 `.kova-plugin` 语义；不引入运行时 npm 依赖自动安装；不把第三方插件变成系统/工作区级配置；不信任兼容清单里的任何新权限字段。

---

## 2. 缺口总览

| 编号 | 缺口 | 当前证据 | 优先级 |
| --- | --- | --- | --- |
| M5-1 | `onboardingSkill` 只有解析/展示，没有安装后引导行为 | `manifest.ts:1396-1407`、`payloads.ts:314/455`、`plugin-preview-dialog.tsx:795` 只显示路径文案 | **P0** |
| M5-2 | `authPolicy` 只展示；缺统一就绪态与 ON_INSTALL / ON_USE 行为 | `marketplaces.ts:218` 解析、preview 仅展示；安装后只对 `configState` 弹配置弹窗；无 OAuth 待授权触发 | **P0** |
| M5-3 | `apps` 只解析/展示，未绑定 Kova Connector | `manifest.ts` `readPluginAppsFile`、preview 列表仅展示；`connectorForUrl` 只用于 MCP 行 | **P0** |
| M6-1 | Codex 已装插件（`~/.codex/plugins/cache`）与 `config.toml` 不能导入 | `registry.ts` 只发现 personal marketplace；无 import 命令/UI | **P1** |
| M6-2 | 便携 `hooks.json` / `mcp.json` 的 `$schema` 未校验版本一致 | `readPluginHooksValue` 直接忽略 `$schema`；`mcp.json` 同样未校验 | **P1** |
| M6-3 | 市场 `npm` source 直接跳过；`installationPolicy`/`deliveryTargets` 未解析 | `marketplaces.ts:334` 仅记诊断后跳过；marketplace 条目无这两个字段 | **P1** |
| M7-1 | `@` 插件提及与消息插件身份未实现 | 当前只有 `/` 菜单技能项与 `plugin:skill` 全名；无插件 `@` 项 | P2 |
| M7-2 | showcases 媒体只显示文字占位，不渲染真实图片/视频 | `plugin-preview-dialog.tsx` 媒体分支只输出“图片/视频 · alt” | P2 |
| M7-3 | `mcp.json` 的 `extensions.com.openai.auth` 未解析 | `mcp-config.ts` 无该字段解析 | P2 |
| M7-4 | 原生 → Codex 兼容导出脚本与作者文档缺失 | 仓库无 `scripts/build-compat.mjs` | P2 |

---

## 3. 详细设计

### M5-1 `onboardingSkill` 安装后引导闭环（P0）

**现状**：清单已校验 `onboardingSkill` 为相对 `.md` 路径并放进 `PluginManifest` / payload；技能发现把插件技能暴露为 `plugin:skill`（`skills/discovery.ts`、`composer-commands.ts`）。没有任何地方消费 `onboardingSkill`。

**产品契约**
1. **技能身份归一**：`parsePluginManifest` 新增派生字段 `onboardingSkillName`（不写入原生清单）：
   - 读取 `onboardingSkill` 指向文件的 frontmatter `name`，缺失时回退目录名/文件名；
   - 必须能对应到该插件已声明的 skill 之一（用现有 `declaredPluginSkillNames` 或等价校验）；对应不上则丢弃 `onboardingSkill` 并记诊断（不阻断安装）。
   - 全名 = `<plugin.manifest.name>:<skill name>`，与 `skillsPayload` 的 `qualifiedName` 一致。
2. **状态**（sidecar kv，跨窗口/重启一致；键 `pi.pluginOnboarding`）：
   ```json
   {
     "pluginId": {
       "skill": "<plugin>:<skill>",
       "status": "completed" | "dismissed",
       "at": "<ISO>"
     }
   }
   ```
   - 没有记录 = `pending`；只有 `pending` 才在安装成功后自动提示。
   - 插件升级：`onboardingSkillName` 变化 → 视为 `pending`（重新引导）；只升版本不变技能 → 保留原状态，不重复打扰。
   - 禁用/卸载不删记录；`mark_plugin_onboarding` 的 `reset` 动作或不认识的技能名可清掉旧记录。
3. **协议**：
   - `list_plugins` / 市场预览 payload 给已装插件附带 `onboardingSkillName` 与 `onboardingState`（`pending`/`completed`/`dismissed`）。
   - 新增命令 `mark_plugin_onboarding { pluginId, action: "completed" | "dismissed" | "reset" }` → 写 kv 并返回更新后的插件镜像（或最小状态）。
4. **UI 行为（仅桌面端）**：
   - 安装/更新成功（`plugin_op_result` 且 `ok`）后，若插件已启用、`onboardingSkillName` 有效、状态为 `pending`，弹出**非阻塞**引导卡/对话框：插件名 + 技能名 +「开始引导」「稍后」「不再提示」。
   - 预览弹窗与已装详情在有 `onboardingSkillName` 时始终保留「开始引导」入口（不依赖弹窗是否出现过）。
   -「开始引导」：在当前工作区新建或激活会话，把该技能按 `/` 菜单选中技能的同款芯片插入 composer（从 `cm-composer-input.tsx` 抽出可编程调用，如 `insertSkillToken(skill)`；不要手拼 directive 字符串），聚焦输入框；**不自动发送模型请求**，不自动调用工具。
   -「稍后」仅关闭本次展示（不落状态，可再次出现于详情入口）；「不再提示」写 `dismissed`；点击「开始引导」写 `completed`。
   - 自动化、IM 频道、standalone/ACP、headless 会话一律不触发引导，不自动建会话。
5. **安全**：路径 containment 已在清单层校验；只对已安装且启用的插件展示；技能正文展开沿用 `skill-use-tool.ts`。

**文件落点**
- 解析：`packages/pi-harness/src/plugins/manifest.ts`（派生 `onboardingSkillName`）
- 状态与协议：新建 `packages/pi-harness/src/plugins/onboarding.ts`（kv + 校验/状态），`protocol/handlers/plugins.ts`（`mark_plugin_onboarding`），`protocol/payloads.ts`（已装/预览字段）
- 客户端类型：`apps/desktop/lib/pi/pi-bridge.ts`、`apps/desktop/lib/plugins/plugins.ts`
- 交互：`apps/desktop/components/agent-thread/cm-composer-input.tsx`（抽出技能芯片插入入口）、`components/marketplace/marketplace-view.tsx`（安装成功触发）、`components/marketplace/plugin-preview-dialog.tsx`（常驻入口）、新引导对话框组件、`lib/i18n/locales/{zh,en}/marketplace.ts`
- 桌面端方案/协议注释：`packages/pi-harness/src/protocol/protocol.ts`

**测试**
- `compat.test.ts`/`plugins.test.ts`：`onboardingSkill` 派生技能名（frontmatter、回退、未声明技能→丢弃+诊断）。
- 新增 `plugins/onboarding.test.ts`：kv 读写、状态迁移、升级重置规则、`mark_plugin_onboarding`。
- `apps/desktop/lib/plugins/*.test.ts`：安装结果 → 是否提示的纯函数判定（启用/状态/技能有效性）；技能插入 helper 的可用性（在测试环境降级不抛错）。
- 手工/E2E 冒烟：本地安装带 `onboardingSkill` 的夹具 → 弹窗 → 开始引导后输入框带技能芯片且未自动发送。

---

### M5-2 `authPolicy` 与插件就绪状态（P0）

**现状**：`authPolicy`（`on_install`/`on_use`）只被解析、展示；安装后仅当 `configState` 非 configured 且有 `configSchema` 时弹出配置弹窗（`marketplace-view.tsx` 安装结果处理）。MCP 授权入口已在预览/设置页存在（`authorize_mcp_server`、`setMcpAuthHandler`），但未与 `authPolicy` 关联。

**产品契约**
1. **统一就绪模型**（只作为读模型计算，不新增持久事实）：已装插件 payload 增加
   ```ts
   readiness?: {
     config?: "missing" | "stale";        // 复用既有 PluginConfigState
     auth: { policy: "on_install" | "on_use"; pendingServers: string[] };
     depsMissing?: boolean;                // 复用 pluginDepsStatus
   }
   ```
   - `pendingServers`：该插件 MCP 组件中 **http(s) 传输且端点命中 Connector 目录 OAuth 型**（桌面端用 `connectorForUrl` 映射）的服务器名；harness 不硬编码 Connector 目录，字段可由 payload 先给 `mcpServers[{name,url,auth?}]`，桌面端合成 `pendingServers`。**不发起网络探测**；真实连接状态仍以 MCP 镜像的 `status` 为准。
   - `auth.policy` 缺省时 `on_use`（不自动打扰）。
2. **ON_INSTALL**：安装/升级成功且 `auth.policy === "on_install"`、就绪未满时，打开一个统一的“配置与授权”流程（非阻塞）：先展示缺失/失配配置（复用 `PluginConfigDialog`），关闭后若还有 `pendingServers`，展示带「连接/授权」按钮的列表（复用预览弹窗现有 `startAuth`/`authorize_mcp_server` 与 `setMcpAuthHandler`）。每个插件版本只自动弹一次（kv `pi.pluginAuthPrompted`，key = pluginId + version + servers 摘要）；用户可稍后从详情页再次进入。
3. **ON_USE**：安装/启用时不自动弹；在插件详情/预览中展示“首次使用需授权”提示与内联授权按钮；首次启用仍不自动连接（沿用懒连接），首次调用触发握手需要授权时由现有 MCP 状态与授权入口呈现。本期不拦截工具调用做新的授权中间件（复用现有 MCP `needs-auth`/授权链路，若有缺口单列）。
4. **诊断/UI**：已装列表/预览显示待配置、待授权状态徽章；不把授权失败写成插件加载失败；授权成功/失败沿用现有 toast/i18n。

**文件落点**
- 就绪计算：`packages/pi-harness/src/plugins/plugin-config.ts` 旁新增 `plugin-readiness.ts`（或 payloads 内组合 `configState` + `deps` + 组件 url）；`protocol/payloads.ts`
- 授权提示去重：新建 `packages/pi-harness/src/plugins/auth-prompt.ts`（kv 读写；`mark_plugin_auth_prompted` 命令）或合并进 `onboarding.ts` 同类型小模块
- 协议：`protocol/handlers/plugins.ts`、`protocol/protocol.ts`、`apps/desktop/lib/plugins/plugins.ts`
- UI：`components/marketplace/marketplace-view.tsx`（安装结果统一就绪流程）、`plugin-preview-dialog.tsx`（复用 startAuth）、`installed-plugins.tsx`（徽章/入口）、新“配置与授权”列表组件、i18n

**测试**
- harness：readiness 组合（无 config / missing / stale / 命中 OAuth connector / 非 http / 未命中）、prompt 去重 kv、命令。
- desktop：安装结果 → 动作判定（`on_install` 只弹一次、`on_use` 不弹、无策略不弹、已 authorized 不弹）；复用 startAuth 的降级。

---

### M5-3 `apps` → Connector 绑定（P0）

**现状**：`.app.json` 已解析为 `PluginAppBinding[]`（`{ name, id?, provider? }`），payload 与预览已展示名称/目标；`connectorForUrl` 仅在 MCP 行按 URL 映射；Connector 目录是前端事实源（`lib/connectors/catalog.ts`），安装走 `saveMcpServer` 管道并写系统层 `connectorId`。

**产品契约**
1. **静态解析（前端纯函数）**：`lib/plugins/app-bindings.ts`
   - 输入：`PluginAppBinding[]` + `ConnectorCatalogEntry[]`（+ 可选插件 MCP 组件端点）；
   - 输出每项：`{ binding, connector?: ConnectorCatalogEntry, match: "id" | "provider" | "url" | "none" }`。
   - 按 `id` 精确匹配 `connector.id`；再按 `provider`（别名）匹配；`name` 作为最后兜底（大小写不敏感）；`id` 命中优先。
2. **预览/已装 UI**：
   - 匹配到 connector：显示官方图标/名称（复用 `PluginIcon`/`connectorById`），按实际连接态显示「已连接 / 连接并授权 / 未安装连接器」；按钮复用 Connector 安装或 `authorize_mcp_server`/`startAuth`，**不在插件安装时自动安装或自动连接**。
   - 未匹配：显示“未知连接器（id/provider）”诊断样式，不提供伪造入口。
   - 若插件 MCP 行已通过 URL 命中同一 connector，两处合并为同一状态（不重复展示两个授权按钮）。
   - 若插件自带同 URL 的 MCP server 与已装系统 Connector 重复：仅提示“已有连接器可复用”，不修改插件层 MCP 配置、不写 `connectorId` 到插件层（保持 system/override-only 边界，见 `mcp-config.ts` 注释）。
3. **缺失依赖提示**：预览中若 apps 匹配到的 connector 未安装，提供「安装连接器」入口跳到现有 Connectors 段/直接走 `saveMcpServer`；不阻断插件安装。
4. **不含**：本期不做 apps 自动授权、不改插件 MCP 合并优先级、不实现通用 App/Connector 反向绑定。

**文件落点**
- 新增 `apps/desktop/lib/plugins/app-bindings.ts` + 测试；`lib/connectors/catalog.ts` 补按 provider/name 查询（如已有 `connectorById` 复用）
- UI：`components/marketplace/plugin-preview-dialog.tsx`（apps 段与 MCP 段合并状态）、`installed-plugins.tsx`（如需要徽章）
- 可选诊断：`packages/pi-harness/src/plugins/manifest.ts` `readPluginAppsFile` 补字段长度/重复项诊断（不改类型）
- i18n：zh/en marketplace 文案

**测试**
- 纯函数：id/provider/name 匹配优先级、未知、重复绑定合并、MCP URL 复用、大小写；Temurin 夹具。
- 不新增网络调用；断言 `connectorId` 不出现在 plugin 层 MCP 解析产物（防边界回归）。

---

### M6-1 Codex 存量插件与配置导入（P1）

**目标**：把用户已有的 Codex 插件与 MCP 配置显式迁移到 Kova；默认不改原文件、不启用、不覆盖同名项。
- **扫描来源**：`$CODEX_HOME`（缺省 `~/.codex`）
  - `plugins/cache/*/*/*`（含 `.codex-plugin/plugin.json` 或根便携 `plugin.json`，取最新/全部版本自检去重）；
  - `config.toml`（`mcp_servers.<name>` 条目；需确认 sidecar 是否可用 Bun TOML 解析，否则引入最小解析/依赖，仅读必要键）。
- **协议**：
  - `preview_codex_import`（只读）：返回候选列表
    - `plugins: [{ name, version, path, kind, compatible, conflictReason?, diagnostics[] }]`
    - `mcpServers: [{ name, transport, url?, command?, envKeys[], headerKeys[], reason? }]`（**不返回 env/header 值**，只返回 key 名）
  - `apply_codex_import { pluginPaths: string[], mcpServerNames: string[], workspace? }`：逐项显式应用；未知/冲突项拒绝；返回逐项结果。
- **应用规则**：
  - 插件：用现有 `installLocalPlugin` 从源目录拷贝物化（保留 `manifestKind` 兼容语义），标记来源 `codex-import`（记录 sourcePath）；默认安装后启用状态沿用 Kova 现有安装默认（启用）；若用户想只导入不启用，提供复选框（`enable: false` 走 `setPluginEnabled`）；
    - OpenAI 私有内置插件（如 `browser`/`unified-computer-use`/`computer-use`/`codex-app-tools`）允许导入但默认不勾选，并提示其依赖宿主私有服务，可能缺依赖；不承诺等价行为。
  - MCP：转换为 Kova user 层 MCP 配置条目（保留 transport/url/command/args/env key/header key/工具过滤字段等合法字段）；值含密钥的字段：
    - 预览中打码；
    - 应用时要求用户显式勾选“一并导入凭据”或跳过（默认跳过/置空），不写入日志与诊断；若跳过，目标条目保存并提示需要补值；
    - 不复制原生插件私有设置（如 Codex 自己的 `config.toml` 其他段）。
  - 冲突：与已装插件同名（pluginId/name）默认跳过并提供覆盖选项（显式二次确认）；MCP 同名默认跳过不覆盖。
- **安全**：路径只认 `$CODEX_HOME` 内真实目录（realpath 含 containment）；拒绝 symlink 逃逸；不执行任何安装脚本/不跑 npm；不写 Codex 目录。
- **UI**：市场页「从 Codex 导入」按钮 → 对话框（插件/ MCP 两个分区、搜索/全选、冲突提示、导入结果）；或复用已有的本地导入对话框形态。
- **文件落点**：新建 `packages/pi-harness/src/plugins/codex-import.ts`；`protocol/handlers/plugins.ts`、`payloads.ts`（如需）、`plugins/plugin-mgmt-tools.ts`（供 agent 调用的预览/导入可选）；桌面 `lib/plugins/plugins.ts`、新 `components/marketplace/import-codex-dialog.tsx`、`marketplace-view.tsx` 入口、i18n。测试放 `packages/pi-harness/test/plugins/codex-import.test.ts`（临时 HOME fixture，不依赖真实 `~/.codex`）。

---

### M6-2 便携组件 `$schema` 校验与组件隔离（P1）

**规范要求**（Agent Plugins 1.1）：组件文件 `$schema` 必须与 `plugin.json` 的版本一致；不一致时该组件无效但不影响其他组件；没有 `$schema` 的旧生态文件保持现状。
- `readPluginHooksValue` / 根 `hooks.json` 读取：新增可选 `expectedSchemaVersion`（来自 `SelectedPluginManifest.schemaVersion`）；若 hook 文件顶层是对象且带 `$schema`：
  - 必须匹配 `https://agent-plugins.org/schemas/<version>/hooks.schema.json` 且版本一致，否则该 hooks 组件整体忽略 + 一条诊断（`hooks: $schema 与 plugin.json 版本不一致（...），已忽略该组件`）；
  - Agent 便携格式的 hooks 事件/直接 handler 解析维持现有超集（Claude/Codex 扩展继续支持），仅追加 `$schema` 版本闸门。
- `mcp.json` / `.mcp.json` 读取处（`mcp/mcp-config.ts` 或 `plugins/store.ts` 注入层）：同样在对象带 `$schema` 时校验 `mcp.schema.json` 版本与便携插件版本一致；不一致禁用该 MCP 组件并诊断（单个插件级隔离，其他组件/插件不受影响）。
- 旧的无 `$schema` 清单（Codex/Claude/1.0 语料）不触发新错误。
- **文件落点**：`plugins/manifest.ts`（readPluginHooksValue/File 新增参数）、`plugins/store.ts`（调用传入 schema）、`mcp/mcp-config.ts`（插件 mcp 读取/展开处）、`plugins/compat/index.ts`（如需透传）。
- **测试**：compat/plugins/mcp-config 单测：版本匹配通过、错版本/未知 URI 忽略组件 + 诊断、缺 `$schema` 兼容、不误伤其他组件。

---

### M6-3 市场 `npm` source 与安装策略字段（P1）

- **`installationPolicy` / `deliveryTargets`**：
  - 在 `CatalogPluginEntry` 上解析（`parseMarketplaceCatalog`）：`installationPolicy` 仅接受 `USER_MANAGED` / `DEFAULT_INSTALLED_UNREMOVABLE`；`deliveryTargets` 数组校验 `desktop`/`cloud`，缺省 `["desktop"]`；非法值记诊断并回落缺省。
  - 语义：`DEFAULT_INSTALLED_UNREMOVABLE` 只对内置/官方市场 id 生效；第三方市场同字段降级为 `USER_MANAGED` + 诊断（不授予不可卸载语义）。UI 详情显示徽标；官方预装条目卸载按钮禁用（可停用）。
  - 本期不对 `cloud` target 做实际分发，仅解析与展示“仅桌面/含云端（本端不适用）”。
- **`npm` source**：
  - 决策：本期**不实现** npm tarball 安装（依赖安装/供应链/完整性成本高，原生市场已有 git/local；与文档 §4.6 P2 评估一致）。
  - 但不再“静默跳过让条目消失”：`parseMarketplaceCatalog` 保留条目为不可安装项（`installable: false, unsupportedReason: "npm source 暂不支持"`），payload 传递，市场行禁用安装并悬停/详情说明；保留目录计数与搜索可见，避免用户误以为目录缺失。
- **文件落点**：`plugins/manifest.ts`（`CatalogPluginEntry` 类型）、`plugins/marketplaces.ts`（解析/安装入口拒绝 unsupported）、`protocol/payloads.ts`、桌面 `lib/pi/pi-bridge.ts` 类型、`marketplace-view.tsx`/`plugin-preview-dialog.tsx` 禁用逻辑、i18n。
- **测试**：marketplaces 解析单测（策略字段、非法值、npm 条目保留不可安装、第三方降级、内置卸载保护）；安装入口对不可安装项报明确错误。

---

### M7-1 `@` 插件提及与消息插件身份（P2，先做交互确认）

- 目标：Composer 的 `@` 提及菜单新增已启用插件（或按方案合并到现有触发面板）；选中后插入可撤销的插件提及芯片；消息持久化携带 plugin 身份，编辑/撤销后保持一致；模型侧收到插件说明（轻量，不展开全部技能正文）。
- 现状基础：`composer-commands.ts` 已把插件技能作为 `/` 菜单 `type: "skill"` 项，全名 `plugin:skill`；`@` 提及走 `cm-composer-input.tsx` directive 芯片；消息序列化在协议层。
- 需先确认：`@` 菜单容量与分组、消息字段是否新增（还是复用现有 mention directive + 插件上下文注入）、跨端（IM/远程）展示。**本期先出交互与协议字段评审，不直接改消息 schema**；确认后拆为“菜单+芯片插入”与“协议插件身份+模型上下文”两步。
- 文件候选：`composer-commands.ts`、`cm-composer-input.tsx`、`cm-directive.ts`、`lib/composer/*`、`protocol/*`、`sessions/*`；测试优先纯函数（item 构造、序列化/反序列化、撤销恢复）。

### M7-2 Showcases 媒体实际渲染（P2）

- 现状：`PluginShowcaseItem.media` 已解析类型/path，payload 带 items；预览只显示文字占位。
- 方案：预览 payload 为每个媒体项解析安全描述 `{ type: "image"|"video", mime, src }`：
  - 路径 containment 复用；仅允许 image：png/jpeg/webp/gif（SVG 拒绝或作为不可信文本不渲染），video：mp4/webm；单文件大小上限（如 2MB 图片 / 10MB 视频，超限回退文字占位）；
  - 通过新协议 `get_plugin_asset`（或扩展现有 `get_plugin_panel_asset` 语义，但避免面板权限耦合）按 `pluginId + media relPath` 读取并返回 base64/流式；不暴露任意文件读取；
  - UI 渲染缩略图/海报与视频预览，加载失败回退文字；点击仍 `usePrompt`。
- 文件：`plugins/manifest.ts`（媒体路径校验/大小）、`protocol/handlers/plugins.ts`、`payloads.ts`、`plugin-preview-dialog.tsx`、i18n；测试走 fixture。

### M7-3 便携 MCP `extensions.com.openai.auth`（P2）

- 解析 `mcp.json` server 条目 `extensions["com.openai"].auth`（`none`/`oauth`/`mixed`/`api_key`，含 `authorizationUrl`/`tokenUrl`/`registrationUrl` 等，只接受 HTTPS），映射到 Kova `mcp-config` 的 OAuth 元数据/提示；不联网抓取；不支持的字段记诊断；与现有 `mcp-oauth.ts` 授权流程衔接。文件：`mcp/mcp-config.ts`、`mcp/mcp-oauth.ts`、payloads/UI 授权提示；测试覆盖合法/非法 URL/缺字段/隔离。

### M7-4 原生 → Codex 兼容导出 + 作者文档（P2）

- 新增 `scripts/build-compat.mjs`：输入 `.kova-plugin/plugin.json` + 组件，输出 `.codex-plugin/plugin.json`（interface/skills/mcpServers/hooks/apps/userConfig 映射），必要时生成本地市场夹具；仅单向映射、不读覆盖原生清单；对无法映射字段列出告警。
- `docs/plugin-development.md` 增加“兼容 Codex/Agent Plugins 发布”章节与本地验证命令；测试用临时目录断言产物与字段映射。

---

## 4. 状态归属与安全边界（所有里程碑共同遵守）

- **单一事实源**：插件清单/组件路径/权限以 harness 解析结果为准；引导/授权提示状态只在 sidecar kv；桌面只做展示与触发。
- **不做隐式副作用**：安装/导入不自动连接 MCP、不自动发送模型请求、不自动授权；所有 OAuth/外部动作由用户显式点击触发。
- **凭据**：不打印、不回传 env/header 值；导入预览只给 key 名；secret 继续走 hostdb；`connectorId` 只在 system/override 层有效。
- **路径**：所有生态路径继续 containment 校验；导入/媒体/资产读取同样校验 realpath 与大小上限。
- **兼容不扩权**：外部清单字段不能获得原生 `permissions`/`hostBindings` 之外的新权限。

---

## 5. 里程碑与验收

| 里程碑 | 内容 | 验收 |
| --- | --- | --- |
| **M5（P0 闭环）** | M5-1 引导、M5-2 就绪/授权、M5-3 Apps→Connector | 三类夹具端到端：安装带 onboardingSkill 插件→引导入口可用且不自动发送；`on_install` 只弹一次统一配置/授权且不自动连；apps 命中/未知 connector 状态正确且不重复授权 |
| **M6（P1 迁移/规范）** | M6-1 Codex 导入、M6-2 `$schema`、M6-3 市场策略/npm 呈现 | 临时 HOME 夹具导入预览/应用/冲突/脱敏通过；`$schema` 错版本组件级隔离；npm 条目可见不可装；策略字段第三方降级 |
| **M7（P2 体验/输出）** | `@` 插件提及（先评审）、showcases 媒体、MCP auth 扩展、兼容导出 | 媒体安全渲染/失败回退；MCP auth 解析映射单测；导出脚本产物校验；`@` 提及按评审结论拆单 |

**验证命令（每个里程碑）**
```bash
bun test packages/pi-harness/test/plugins
bun test packages/pi-harness/test/mcp   # 如涉及 mcp-config
bun run typecheck
# 触及桌面端组件/工具时：
bun run test:desktop
```
（当前环境 `bun` 可能不在默认 PATH，可用 `~/.bun/bin/bun`。）

## 6. 待确认的产品决策

1. **开始引导的落点**：推荐“激活/新建会话 + 技能芯片填入输入框，由用户补一句需求再发送”；不自动发送。若想更省事可允许预填一条默认提示词但需用户按发送。
2. **`on_use` 的触发点**：推荐“首次启用 + 首次需要授权的工具用例”由现有 MCP 授权入口承接，不新增调用拦截；若要求强制门禁需另立审批/授权中间件需求。
3. **Codex 导入默认启用**：推荐导入即安装但默认不自动启用 OpenAI 私有内置插件；普通第三方插件沿用默认启用还是默认停用？建议预览里提供“导入后启用”复选框（默认勾选普通插件、不勾内置）。
4. **npm source**：建议明确不支持（保留可见不可安装条目）；若业务需要再单独立项。
5. **`@` 插件提及**：先评审消息协议/交互，不在本期硬改 schema。

## 实施状态（2026-12-24）

- **M5-1 已完成**：`onboardingSkillName` 派生（`manifest.ts`）、`plugins/onboarding.ts` kv 状态、`mark_plugin_onboarding` 协议、已装/预览 payload 字段、桌面安装后引导弹窗/预览入口与技能芯片插入（`lib/composer/skill-directive.ts`）。
- **M5-2 已完成**：`plugins/readiness.ts` 就绪模型 + payload `readiness`、`plugins/auth-prompt.ts` 去重状态、`plugin_auth_prompted` / `mark_plugin_auth_prompted` 协议；桌面安装后 ON_INSTALL 配置→授权顺序提示（配置弹窗结束后弹授权，待授权服务器按 Connector 目录 OAuth 列表计算）。
- **M5-3 已完成**：`lib/plugins/app-bindings.ts` 纯函数（id > provider > name > none）+ 测试；预览弹窗 apps 段显示 Connector 图标/状态与连接入口，未知连接器诊断样式。
- **M6-2 已完成**：便携 hooks / 插件 mcp.json 的 `$schema` 版本一致性闸门（忽略组件 + 诊断，缺 `$schema` 兼容旧格式）。
- **M6-3 已完成**：市场目录解析 `installationPolicy`（非官方 `DEFAULT_INSTALLED_UNREMOVABLE` 降级 + 诊断）与 `deliveryTargets`（`desktop/cloud` 白名单）；预览显示徽标；npm source 仍明确跳过。
- **M6-1 未做**：按 2026-12-24 产品决定，外部 Agent（Codex 等）配置导入暂不做。
- **测试**：新增 `test/plugins/phase2.test.ts`、`apps/desktop/lib/plugins/phase2.test.ts`；插件/工具/搜索测试回归通过。
