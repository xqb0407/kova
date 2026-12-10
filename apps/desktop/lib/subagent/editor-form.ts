/**
 * 子智能体编辑器的纯逻辑：表单草稿 ↔ 定义草稿 ↔ YAML。
 *
 * 从组件里抽出来单独成模块，是为了能单测——这里曾经出过一次真实事故：
 * formToYaml 只序列化五个键，新增的能力维度（skills/mcp/knowledge/memory）
 * 在做「复制为系统级」时被静默丢弃，用户点了复制，能力全没了，且无任何报错。
 * 那类缺陷只有测试能挡住，靠渲染截图看不出来（被丢的字段本来就不显示）。
 *
 * 本模块不引 React、不碰 DOM：纯函数进出，可在 node 下直接测。
 */
import type { PiKnowledgeSource, SubagentDraft, SubagentEntry } from "./subagents";

/** 编辑目标：新建 / 编辑既有 / 复制为可编辑层 */
export type EditorTarget =
  | { mode: "create"; scope: "system" | "workspace" }
  | { mode: "edit"; entry: SubagentEntry }
  | { mode: "copy"; entry: SubagentEntry };

export type EditorScope = "system" | "workspace" | "builtin";

/**
 * 编辑器落盘的作用域：
 * - create：指定的系统/工作区层；
 * - edit：沿定义自身的层——内置保存为 kv 覆盖，其余落 YAML 文件；
 * - copy：复制成可编辑的系统级定义（内置/插件都如此）。
 */
export function editorScope(target: EditorTarget): EditorScope {
  if (target.mode === "create") return target.scope;
  if (target.mode === "copy") {
    return target.entry.scope === "workspace" ? "workspace" : "system";
  }
  // 插件层只读，理论上不会进 edit；万一进了也按系统级兜底
  return target.entry.scope === "plugin" ? "system" : target.entry.scope;
}

/** 记忆档位。缺省 none；独立于设置 → 记忆的全局开关 */
export const MEMORY_OPTIONS: Array<{
  value: NonNullable<SubagentDraft["memory"]>;
  label: string;
  hint: string;
}> = [
  { value: "none", label: "无", hint: "不注入、不给工具。每次委派都是冷启动。" },
  {
    value: "private",
    label: "私有",
    hint: "存在本工作区的专属目录里，跨委派累积，只有它自己看得见。",
  },
  {
    value: "shared",
    label: "共享",
    hint: "与主代理的工作区记忆同一目录。它写的内容会出现在你后续的对话里。",
  },
];

/** 表单草稿（maxTurns 用字符串承载，空 = 不设置） */
export type FormDraft = {
  name: string;
  description: string;
  backend?: "local" | "uhp";
  uhpServer?: string;
  uhpHarness?: string;
  uhpModel?: string;
  uhpCwd?: string;
  tools: string[];
  maxTurns: string;
  model: string;
  prompt: string;
  skills: string[];
  mcpServers: string[];
  knowledge: PiKnowledgeSource[];
  memory: NonNullable<SubagentDraft["memory"]>;
};

export const EMPTY_FORM: FormDraft = {
  name: "",
  description: "",
  backend: "local",
  uhpServer: "",
  uhpHarness: "",
  uhpModel: "",
  uhpCwd: "",
  tools: ["read", "glob", "grep"],
  maxTurns: "",
  model: "",
  prompt: "",
  skills: [],
  mcpServers: [],
  knowledge: [],
  memory: "none",
};

/** 定义条目 → 表单草稿（能力维度未声明时回落成空，控件统一按空值渲染） */
export function entryToForm(entry: SubagentEntry): FormDraft {
  const isUhp = entry.backend === "uhp";
  return {
    name: entry.name,
    description: entry.description,
    backend: isUhp ? "uhp" : "local",
    uhpServer: entry.uhp?.server ?? "",
    uhpHarness: entry.uhp?.harness ?? "",
    // Older/external YAML may put the UHP model at the top level. Normalize
    // it into the UHP field so the hidden local-model field cannot leak into
    // the UHP save path.
    uhpModel: entry.uhp?.model ?? (isUhp ? entry.model ?? "" : ""),
    uhpCwd: entry.uhp?.cwd ?? "",
    tools: entry.tools,
    maxTurns: entry.maxTurns !== undefined ? String(entry.maxTurns) : "",
    model: isUhp ? "" : entry.model ?? "",
    prompt: entry.prompt,
    skills: entry.skills ?? [],
    mcpServers: entry.mcpServers ?? [],
    knowledge: entry.knowledge ?? [],
    memory: entry.memory ?? "none",
  };
}

/**
 * 表单草稿 → 定义草稿。
 * 空值一律不落草稿：sidecar 据此判定"该维度未声明"；落了空数组会让
 * YAML 视图糊上一层空壳，也让"复制内置"带上无意义的空字段。
 */
export function formToDraft(form: FormDraft): SubagentDraft {
  const maxTurns = Number(form.maxTurns);
  const isUhp = form.backend === "uhp";
  return {
    name: form.name.trim(),
    description: form.description.trim(),
    ...(isUhp
      ? {
          backend: "uhp" as const,
          uhp: {
            ...((form.uhpServer ?? "").trim() ? { server: form.uhpServer!.trim() } : {}),
            ...((form.uhpHarness ?? "").trim() ? { harness: form.uhpHarness!.trim() } : {}),
            ...((form.uhpModel ?? "").trim() ? { model: form.uhpModel!.trim() } : {}),
            ...((form.uhpCwd ?? "").trim() ? { cwd: form.uhpCwd!.trim() } : {}),
          },
        }
      : {}),
    tools: isUhp ? [] : form.tools,
    prompt: form.prompt,
    // The editor hides local-only fields under backend=uhp. Do not serialize
    // stale values from the previous local configuration into the UHP YAML.
    ...(!isUhp && form.maxTurns.trim() && Number.isFinite(maxTurns) && maxTurns > 0
      ? { maxTurns: Math.floor(maxTurns) }
      : {}),
    ...(!isUhp && form.model.trim() ? { model: form.model.trim() } : {}),
    ...(!isUhp && form.skills.length ? { skills: form.skills } : {}),
    ...(!isUhp && form.mcpServers.length ? { mcpServers: form.mcpServers } : {}),
    ...(!isUhp && form.knowledge.length ? { knowledge: form.knowledge } : {}),
    ...(!isUhp && form.memory !== "none" ? { memory: form.memory } : {}),
  };
}

/**
 * 表单草稿 → YAML 文本（新建/复制时的初始展示；合法性与回读以 sidecar 解析为准）。
 * 五个维度必须全部写出——漏掉任一个就是上面注释里那起事故。
 */
export function formToYaml(form: FormDraft): string {
  const isUhp = form.backend === "uhp";
  const lines = [
    "# Kova subagent definition — managed via Settings → Subagents",
    `name: ${JSON.stringify(form.name.trim())}`,
    `description: ${JSON.stringify(form.description.trim())}`,
  ];
  if (isUhp) {
    lines.push("backend: uhp");
    lines.push("uhp:");
    if ((form.uhpServer ?? "").trim()) lines.push(`  server: ${JSON.stringify(form.uhpServer!.trim())}`);
    if ((form.uhpHarness ?? "").trim()) lines.push(`  harness: ${JSON.stringify(form.uhpHarness!.trim())}`);
    if ((form.uhpModel ?? "").trim()) lines.push(`  model: ${JSON.stringify(form.uhpModel!.trim())}`);
    if ((form.uhpCwd ?? "").trim()) lines.push(`  cwd: ${JSON.stringify(form.uhpCwd!.trim())}`);
  }
  lines.push(`tools: [${isUhp ? "" : form.tools.join(", ")}]`);
  const maxTurns = Number(form.maxTurns);
  if (!isUhp && form.maxTurns.trim() && Number.isFinite(maxTurns) && maxTurns > 0) {
    lines.push(`maxTurns: ${Math.floor(maxTurns)}`);
  }
  if (!isUhp && form.model.trim()) lines.push(`model: ${form.model.trim()}`);
  if (!isUhp && form.skills.length) lines.push(`skills: [${form.skills.join(", ")}]`);
  if (!isUhp && form.mcpServers.length) {
    lines.push("mcp:");
    lines.push(`  servers: [${form.mcpServers.join(", ")}]`);
  }
  if (!isUhp && form.knowledge.length) {
    // 一个 knowledge 键收全部条目：逐条 push 会产出重复的顶层键，
    // YAML 解析器按重复键报错（或后者覆盖前者），保存时静默丢源
    lines.push("knowledge:");
    for (const k of form.knowledge) {
      lines.push(`  - name: ${JSON.stringify(k.name)}`);
      lines.push(`    path: ${JSON.stringify(k.path)}`);
    }
  }
  if (!isUhp && form.memory !== "none") lines.push(`memory: ${form.memory}`);
  lines.push("prompt: |");
  const body = form.prompt.endsWith("\n") ? form.prompt : `${form.prompt}\n`;
  for (const line of body.split("\n")) lines.push(line ? `  ${line}` : "");
  return lines.join("\n");
}

/* ---------------------------------------------------------------------------
 * 能力多选框的选项：清单条目 → 按名去重
 *
 * 技能清单刻意带着被遮蔽的同名条目（设置页要展示"被谁盖住"），MCP 清单也可能
 * 跨层同名。但子智能体的白名单按**名字**声明，sidecar 也只拿名字去生效集合里取
 * （capabilities.ts skillsBlock）——同名在这里只能是一个选项，否则 React 直接
 * 报重复 key，列表还会多出一个点了等于没点的幽灵项。
 * 去重保留"会生效"的那条（未被遮蔽且启用）的描述做提示；都不生效就取第一条。
 * ------------------------------------------------------------------------- */

export type NamedOption = { value: string; label: string; hint?: string };

export function uniqueNameOptions(
  entries: readonly {
    name: string;
    description?: string;
    enabled?: boolean;
    shadowed?: boolean;
  }[],
): NamedOption[] {
  const byName = new Map<string, { option: NamedOption; effective: boolean }>();
  for (const e of entries) {
    const effective = e.enabled !== false && e.shadowed !== true;
    const option: NamedOption = {
      value: e.name,
      label: e.name,
      ...(e.description ? { hint: e.description } : {}),
    };
    const prev = byName.get(e.name);
    if (!prev) {
      byName.set(e.name, { option, effective });
    } else if (effective && !prev.effective) {
      // 后到的那条才是生效的：换成它的描述，但保持首次出现的位置
      byName.set(e.name, { option, effective });
    }
  }
  return [...byName.values()].map((v) => v.option);
}

/* ---------------------------------------------------------------------------
 * 知识源路径：选择器结果 → 知识源 path
 *
 * 知识源统一来自资料库：用 `library:` 逻辑前缀而不是绝对路径，资料库换位置
 * 后声明仍然有效；旧定义里的工作区相对路径仍按原样读取（表单只读展示）。
 * 抽成纯函数是因为它有真实的分支（前缀、分隔符、尾斜杠），
 * 而这些分支在 UI 里没法可靠地手测。
 * ------------------------------------------------------------------------- */

/** 一个知识源默认收哪些文件：目录下全部（检索侧会跳过二进制与超大文件） */
export const KNOWLEDGE_GLOB_SUFFIX = "/**/*";

/**
 * 资料库知识源的逻辑前缀。资料库默认在应用数据目录、工作区外，工作区相对
 * path 表达不了；用前缀而不是绝对路径，资料库换位置后声明仍然有效。
 * 事实源在 sidecar（subagent/knowledge.ts 按同一前缀以资料库根为基准解析）。
 */
export const LIBRARY_KNOWLEDGE_PREFIX = "library:";

/** 资料库内 rel（文件或目录，库根相对）→ `library:` 逻辑路径 */
export function libraryPathForRel(rel: string): string {
  const clean = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return clean
    ? `${LIBRARY_KNOWLEDGE_PREFIX}${clean}`
    : LIBRARY_KNOWLEDGE_PREFIX;
}

/** 是否资料库路径（前缀大小写不敏感，与 sidecar 解析口径一致） */
export function isLibraryKnowledgePath(path: string): boolean {
  return (
    path
      .trim()
      .slice(0, LIBRARY_KNOWLEDGE_PREFIX.length)
      .toLowerCase() === LIBRARY_KNOWLEDGE_PREFIX
  );
}

export type RelGlobResult =
  | { ok: true; glob: string }
  | { ok: false; reason: "outside" | "invalid" };

type RelResult = { ok: true; rel: string } | { ok: false; reason: "outside" | "invalid" };

/** 绝对路径（目录或文件）→ 工作区相对 rel；目录恰好是工作区本身时 rel 为空串 */
function pathToWorkspaceRel(absPath: string, cwd: string): RelResult {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = norm(absPath);
  const w = norm(cwd);
  if (!a || !w) return { ok: false, reason: "invalid" };
  // 大小写不敏感比较：macOS/Windows 默认文件系统大小写不敏感，
  // 用户从选择器拿到的路径大小写与工作区记录未必一致
  const al = a.toLowerCase();
  const wl = w.toLowerCase();
  if (al === wl) return { ok: true, rel: "" };
  if (!al.startsWith(`${wl}/`)) return { ok: false, reason: "outside" };
  return { ok: true, rel: a.slice(w.length + 1) };
}

/**
 * 绝对目录 → 工作区相对 glob。
 * 不在工作区内就拒绝：检索侧按 `path.join(cwd, rel)` 解析，绝对路径会被拼成
 * `cwd + 绝对路径` 这种无意义的串，静默搜不到任何东西。
 */
export function dirToWorkspaceGlob(dir: string, cwd: string): RelGlobResult {
  const r = pathToWorkspaceRel(dir, cwd);
  if (!r.ok) return r;
  return {
    ok: true,
    glob: r.rel ? `./${r.rel}${KNOWLEDGE_GLOB_SUFFIX}` : `./${KNOWLEDGE_GLOB_SUFFIX.slice(1)}`,
  };
}

/**
 * 绝对文件 → 工作区相对单文件路径。检索侧对不含通配的 path 走存在性直查
 * （knowledge.ts expandGlob），所以单个文件本身就是合法的知识源，不必是目录或 glob。
 */
export function fileToWorkspaceRel(file: string, cwd: string): RelGlobResult {
  const r = pathToWorkspaceRel(file, cwd);
  if (!r.ok) return r;
  // 文件不可能恰好等于工作区根，真撞上就是调用方给了目录或脏路径
  if (!r.rel) return { ok: false, reason: "invalid" };
  return { ok: true, glob: `./${r.rel}` };
}

/**
 * 知识源只收文本：PDF/Office/图片/音视频/压缩包在检索侧读不了（二进制），
 * 资料库选择弹窗据此把这类条目置灰，避免选完保存才被拒。
 * SVG 虽然是文本，但它是图形资源，知识检索把它当文档只会带来噪声——按用户
 * 口径一并禁止。
 */
const UNSUPPORTED_KNOWLEDGE_FILE =
  /\.(pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|bmp|ico|svg|avif|tiff?|heic|mp4|mov|webm|mkv|mp3|wav|flac|m4a|aac|ogg|zip|7z|rar|tar|gz|dmg|exe|bin)$/i;

export function isKnowledgeFileSupported(name: string): boolean {
  return !UNSUPPORTED_KNOWLEDGE_FILE.test(name.trim());
}

/** 知识源名称自动填充：取路径末段去扩展名（产品手册.pdf → 产品手册） */
export function knowledgeNameFromPath(file: string): string {
  const base = file.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? file;
  const stem = base.replace(/\.[^./]+$/, "");
  return stem || base;
}
