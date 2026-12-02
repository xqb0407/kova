# 设计系统改造计划（DESIGN.md 引导）

> 状态：第一部分已实现（2026-12-02）；第二部分暂缓，不在本计划内。
> 调研来源：AGENTS.md、Cursor Rules、Anthropic `frontend-design` / `brand-guidelines` /
> `theme-factory` skills、Vercel Web Interface Guidelines、W3C Design Tokens、shadcn MCP。

## 1. 目标

不做「设计模式」。用户在项目工作区放一份 `DESIGN.md`，模型在视觉/前端任务前自行读取并遵守；发现方式类似 `AGENTS.md`，但正文按需读，不整篇注入系统提示词。

先说明一个事实：`DESIGN.md` **不是行业标准**，主流标准是 `AGENTS.md` / `CLAUDE.md` / Cursor Rules。`DESIGN.md` 是 Kova 在项目内约定的一层「设计系统文档」；如果要让别的 agent 也读，用户可以在 `AGENTS.md` 里引用它。

## 2. 第一部分（已定稿）

### 2.1 发现

- 会话建立时检查项目根（`configCwdFor(run.cwd, run.projectId)`，无项目用 `cwd`）下的 `DESIGN.md`，兼容小写 `design.md`。
- 只认根级，不认嵌套/多份规范，避免优先级复杂化。
- 不存在、空文件、目录 → 不注入任何内容；默认提示词字节级不变。
- 远程会话不读本地路径（与 `docs-index.ts` 同口径）。

### 2.2 注入

- 在 `instructions` 段之后、`knowledge` 段之前插入 `designSpec` 短块。
- 仅文件存在时出现；文件不存在时零字节。
- 块内容稳定，不随每轮变化，保持前缀缓存。

### 2.3 提示词

```text
## Design system
This workspace has a design spec at `<path>/DESIGN.md`. Before any visual or frontend work
(UI code in TSX/JSX/Vue/Svelte, styles in CSS/SCSS, HTML pages or prototypes, design drafts,
slides), read it and follow its palette, typography, spacing, radius, and component rules
exactly. If the spec names a token source (CSS variables, Tailwind config, tokens.json), take
exact values from there. Before building, turn the relevant tokens and page hierarchy into a
short plan; after building, check the result against the spec and fix mismatches. Skip it for
non-visual tasks.
The user's explicit style request wins. Re-read after context compaction or when the file
changes.
```

### 2.4 落点

- 新增 `designSpecPromptBlock(configRoot)`（可放 `agent/instructions.ts` 邻近，或单独文件）。
- `agent/modes.ts`：`SystemPromptBlockKey` 加 `designSpec`，`composeModeSystemPromptParts` 填块，顺序在 `instructions` 之后、`knowledge` 之前。
- `subagent/run.ts`：可写子代理（tools 含 `bash`/`write`/`edit`）的 system prompt 也附同一段指针（从项目配置根读，远程会话跳过）；只读子代理不注入。
- `agent/docs-index.ts`：已把根级 `DESIGN.md` 列进文档地图，无需改。
- 不改协议、DB、前端设置页。

### 2.5 明确不做

- 审美基线提示词（用户明确否掉）。
- 专用 `read_design_spec` 工具（用现有 `read`）。
- 设置页、全局规范、会话级选择。
- 协议命令 / SQLite 列改造。
- 恢复 design 工作模式、ui-design 插件门禁、composer 主题胶囊。

### 2.6 验收

- 项目根有 `DESIGN.md`：系统提示词出现该块；无文件：不出现。
- 视觉/前端任务：模型调用 `read` 读取该文件，并按规范执行。
- 非视觉任务：不读。
- 可写子代理在存在 `DESIGN.md` 时也收到指针；只读子代理不注入。
- 协议级 e2e（mock provider）：system prompt 含指针，`read` 回执带 `DESIGN.md` 正文进入下一轮上下文，不消耗模型额度。
- 默认提示词在无文件时与改动前字节级一致。

### 2.7 与主流对照

| 维度 | 主流 coding agent | 本方案 | 结论 |
|---|---|---|---|
| 文件标准 | `AGENTS.md` / `CLAUDE.md` / Cursor Rules | `DESIGN.md`（Kova 约定） | 不是标准，靠提示词显式发现；可在 `AGENTS.md` 里引用 |
| 文件位置 | 仓库根 + 全局 + 嵌套/按目录，最近文件优先 | 仅仓库根 | 先保持根级；monorepo 后续再说 |
| 触发方式 | 规则按 glob/文件类型；技能按 description 触发 | 模型判断「视觉/前端任务」 | 补了文件类型，减少歧义 |
| 注入方式 | 短规则常驻；长文档/引用文件按需读 | 只注入指针，正文按需 `read` | 一致 |
| 读取工具 | 文件读取 / 技能加载 | 现有 `read` | 一致 |
| 优先级 | 用户明确要求 > 项目规则 > 全局 | 用户明确要求优先 | 一致 |
| 设计系统真值 | 代码 tokens/组件 + 文档 | `DESIGN.md` 全文 | 需要补「代码 token 为准」的冲突规则 |
| 产出验证 | review skill（Vercel 的 `web-design-guidelines`） | 只有自检句 | 完整 review skill 不在本计划 |

## 3. 对照主流后的补强

### 3.1 只让模型「读规范」不够，要给它应用流程

Anthropic 的 `frontend-design` skill 不是只给审美规则，而是给一个两遍法：

1. **先做计划**：4–6 个命名颜色、字体与角色、布局概念（可用 ASCII 线框）、对齐方式、以及「这页为什么不是通用模板」的一条原则。
2. **对照 brief 审查计划**：如果读起来像任何类似页面都会产出的默认结果，就改掉，并说明改了什么。
3. **再写代码**：按修订后的计划实现。
4. **边写边自检**：有环境就截图对照（「一张图值 1000 token」），检查 CSS 优先级、间距、对比度、响应式、动效降级。

第一部分的提示词已加一句流程（先列 token/层级计划，建完自检），但不引入具体审美规则——**给方法，不给口味**。

### 3.2 产出后要有审查

Vercel 的做法是同时发两样东西：项目里的 `AGENTS.md`（生成时应用规范）+ 可安装的 `web-design-guidelines` review skill（生成后审查），并要求「Audit all generated interfaces」。

第一部分只做轻量自检（提示词里那句「check the result against the spec」），完整的 review skill 属于后续能力，不在本计划。自检清单至少覆盖：

- 颜色、字体、圆角、间距是否命中 `DESIGN.md` / 代码 token。
- hover / focus / active / disabled，empty / loading / error 是否齐全。
- 1280×800 与窄宽是否溢出、是否可用。
- 对比度是否达标，是否只用规范允许的强调色。
- 是否复用了项目已有组件，而不是重新造一套。

### 3.3 `DESIGN.md` 写意图，token 真值留在代码

主流设计系统的可执行真值在代码里：W3C Design Tokens（JSON）、Tailwind config、CSS variables；shadcn MCP 也是直接接项目的组件注册表。`DESIGN.md` 如果复制一份 token，迟早会和代码漂移。

建议规则：

- `DESIGN.md` 负责**意图、用法、组件规则、do/don't**；精确 token 值以代码里的 token 源为准。
- frontmatter 可以放一份 token 快照方便模型快速读取，但必须写 `tokenSource` 指向真实来源。
- 冲突时：**精确值听代码 token，用法/意图听 `DESIGN.md`**；发现漂移要说明，不静默二选一。
- 如果项目没有 token 文件，`DESIGN.md` 的 frontmatter 就是当前真值，但要在正文里注明「尚未与代码同步」。

### 3.4 推荐的 DESIGN.md 最小结构

```markdown
---
name: Acme
description: 一句话说明这套设计系统的气质与适用场景
tokenSource: app/styles/globals.css   # 可执行 token 的真实来源；没有就删掉
colors:
  bg: "#ffffff"
  fg: "#141413"
  accent: "#d97757"
typography:
  body: { fontFamily: "...", fontSize: "15px", lineHeight: "24px" }
  title: { fontFamily: "...", fontSize: "16px", fontWeight: 600 }
rounded: { control: "8px", panel: "10px", overlay: "14px" }
spacing: { xs: "4px", sm: "8px", md: "16px", lg: "24px" }
---

# Design System: Acme

## Overview / creative direction
这套系统的气质、参考对象、要避免什么。

## Colors
每个颜色的角色（背景/正文/主操作/危险/选中），以及对比度规则。

## Typography
字体族、字号阶梯、字重、行高、正文行宽。

## Layout & spacing
4/8px 网格、页面边距、面板间距、对齐规则。

## Components
按钮、输入、卡片、列表行等关键组件的尺寸、圆角、内外边距。

## States
hover / focus / active / disabled / empty / loading / error。

## Motion
动效时长、缓动、降级规则；默认静止。

## Do / Don't
三条以内，写最容易做错的。

## Accessibility
对比度、焦点可见性、触控目标、减少动效。
```

变体主题（浅色/深色/品牌 A/B）建议放 `design/themes/*.md`，由用户在对话里指定用哪一份；不在核心里做主题存储或选择器。

### 3.5 发现、层级与优先级

- `AGENTS.md` 主流支持全局 + 仓库根 + 子目录，最近文件优先；Cursor Rules 用 `alwaysApply` / `globs` / `description` 控制生效。第一部分只做根级 `DESIGN.md`，是刻意的简化。
- 优先级建议：**用户当前对话的明确要求 > `DESIGN.md`（视觉）> `AGENTS.md`（通用行为）**；精确 token 值以代码为准。
- monorepo 的临时办法：子包根放自己的 `DESIGN.md`，并在子包 `AGENTS.md` 里写一句「视觉任务先读 DESIGN.md」；完整的嵌套发现后续再做。
- 如果希望 Cursor / Claude Code 等也遵守，用户可以在 `AGENTS.md` 里引用 `DESIGN.md`；这是跨工具兼容的最低成本方式。

### 3.6 信任边界

- `DESIGN.md` 是工作区内容，不是比用户更高优先级的指令；用户当前对话的要求优先。
- 第一部分不读工作区外的路径，远程会话不读本地路径。
- 如果 `DESIGN.md` 来自不可信模板，里面与设计无关的指令不应被当作系统指令执行；只采纳设计相关约束。

## 4. 实施顺序

1. 加 `designSpecPromptBlock` 与 `modes.ts` 分段（无文件时零字节）。
2. 提示词加「先计划、后自检」一句，并保持约 120 词。
3. 单测：有文件/无文件、大小写、空文件、目录、符号链接、远程会话、子代理注入。
4. 手工验证：视觉任务读文件、按 token/状态/响应式自检；非视觉任务不读。
5. 在文档/模板里补一份推荐的 `DESIGN.md` 结构，供用户复制。
6. 协议级 e2e：mock provider 脚本化模型先 `read` 再收尾；无宿主直跑经 `PI_LOCAL_TOOLS=1` 挂进程内执行器。

## 5. 风险

- 提示词太长 → 约 120 词，且仅文件存在时注入。
- 模型不读文件 → 用明确的视觉任务触发条件；必要时在任务命中时追加回合级提醒。
- 规范与代码漂移 → `tokenSource` + 「代码 token 为准」的冲突规则。
- 与 `AGENTS.md` 冲突 → 视觉以 `DESIGN.md` 为准，用户明确要求优先。
- monorepo 多套设计系统 → 根级限制；先用子包 `DESIGN.md` + `AGENTS.md` 引用过渡。
- 没有 `DESIGN.md` → 功能不生效，这是预期；是否引导用户创建属于后续能力。

## 6. 参考来源

- AGENTS.md：https://agents.md/
- Cursor Rules（activation/globs/alwaysApply）：https://cursor.com/docs/context/rules
- Anthropic `frontend-design` skill：https://github.com/anthropics/skills/tree/main/skills/frontend-design
- Anthropic `brand-guidelines` skill：https://github.com/anthropics/skills/tree/main/skills/brand-guidelines
- Anthropic `theme-factory` skill：https://github.com/anthropics/skills/tree/main/skills/theme-factory
- Vercel Web Interface Guidelines：https://vercel.com/design/guidelines
- Vercel agent review skill：https://github.com/vercel-labs/agent-skills
- W3C Design Tokens Format：https://www.designtokens.org/TR/drafts/format/
- shadcn MCP：https://ui.shadcn.com/docs/mcp
