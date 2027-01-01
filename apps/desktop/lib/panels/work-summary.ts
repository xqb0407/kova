import type { PartState } from "@assistant-ui/react";
import { toolCategory } from "@/lib/tools/tool-category";
import { toolFilePath } from "./message-turns";

/**
 * 不在过程块里逐条渲染的工具：任务清单的进度在右侧面板「计划」标签呈现
 * （模型面工具名是 TodoWrite/TodoRead），code_comment 有自己的留痕位置。
 * 挂出来只是倾倒原始 JSON 噪音。
 */
export const HIDDEN_TOOL_NAMES = new Set([
  "TodoWrite",
  "TodoRead",
  // 旧版 todo 工具：模型面已下线，但历史会话里还留着它的调用记录，
  // 回放时不该渲染成一行看不懂的兜底行。这是显示过滤，不是工具表。
  "todo",
  // Agent 行级评论工具：现名 code_comment，旧名 code_review_comment（改名前）。
  // 工具行本身不渲染——评论落在代码行内联卡 + 每轮评论汇总卡上。
  "code_comment",
  "code_review_comment",
]);

/**
 * 委派子智能体的工具名：Task 是委派本体；TaskWait/TaskStop/SendMessage 是对
 * 已有委派的操作，同族计数。委派行自带「子智能体名 · 描述」，组头不重复数它
 * ——「调用 1 个其他工具」是全块最没信息量的兜底文案。
 */
const DELEGATION_TOOL_NAMES = new Set([
  "Task",
  "TaskWait",
  "TaskStop",
  "TaskList",
  "SendMessage",
]);

/**
 * 工作块的类别汇总：父层已订阅 message.parts，顺着 GroupedParts 给的 indices
 * 算一次传下去——块内不再各挂一个 useAuiState（流式期间每 token 的 store
 * 订阅数从「组数」降到 0）。
 *
 * 用具名字段而不是拼接串：字段是跨渲染边界的契约，拼接串一旦两侧少改一处就
 * 会静默错位（组头显示别人的计数或 NaN）。
 *
 * 口径：隐藏工具（见 {@link HIDDEN_TOOL_NAMES}）不计入；委派（见
 * {@link DELEGATION_TOOL_NAMES}）不计入组头——行的专属 UI 已表达完整语义；
 * 「改动文件」按 file_path 去重（4 次编辑落在 2 个文件上显示 2），拿不到路径
 * 时退回调用次数。
 */
export type WorkSummary = {
  inspect: number;
  terminal: number;
  /** run_code（PTC 代码模式）：不归命令，也不算「其他」 */
  code: number;
  /** 去重后的文件数 + 拿不到路径的调用次数（那几次无法去重，按次计） */
  modify: number;
  browser: number;
  /** MCP 工具（网关 mcp + 直连 mcp__server__tool） */
  mcp: number;
  skill: number;
  opened: number;
  other: number;
  thoughts: number;
  /** 去掉隐藏工具后**实际会渲染**的工具行数（含委派）。组头计数会剔除委派，
   *  但委派行本身仍要上屏；只用类别和判断「块是否为空」会把纯委派块整块吞掉。 */
  visibleCalls: number;
};

export function packWorkSummary(
  parts: readonly PartState[],
  indices: readonly number[],
): WorkSummary {
  let inspect = 0;
  let terminal = 0;
  let code = 0;
  /** 拿不到 file_path 的编辑调用（去重口径算不进集合，退化成调用次数） */
  let noPathCalls = 0;
  let browser = 0;
  let mcp = 0;
  let skill = 0;
  let opened = 0;
  let other = 0;
  let thoughts = 0;
  let visibleCalls = 0;
  const modifiedFiles = new Set<string>();

  for (const i of indices) {
    const p = parts[i];
    if (!p) continue;
    if (p.type === "reasoning") {
      thoughts += 1;
      continue;
    }
    if (p.type !== "tool-call") continue;
    if (HIDDEN_TOOL_NAMES.has(p.toolName)) continue;
    visibleCalls += 1;
    if (DELEGATION_TOOL_NAMES.has(p.toolName)) continue;
    switch (toolCategory(p.toolName)) {
      case "terminal":
        terminal += 1;
        break;
      case "browser":
        browser += 1;
        break;
      case "mcp":
        mcp += 1;
        break;
      case "modify": {
        const path = toolFilePath(p.args);
        if (path) modifiedFiles.add(path);
        else noPathCalls += 1;
        break;
      }
      case "inspect":
        inspect += 1;
        break;
      default:
        // 兜底桶之前只有「已调用 N 个工具」，但它和整个块同义（块里全是工具
        // 调用）——两类高频动作单列成可读的名字：加载技能、往面板里打开文件。
        if (p.toolName === "use_skill") skill += 1;
        else if (p.toolName === "open_file") opened += 1;
        else if (p.toolName === "run_code") code += 1;
        else other += 1;
    }
  }

  return {
    inspect,
    terminal,
    code,
    modify: modifiedFiles.size + noPathCalls,
    browser,
    mcp,
    skill,
    opened,
    other,
    thoughts,
    visibleCalls,
  };
}

/** 过程块是否还有实际会渲染的内容：委派行也算，隐藏工具不算。
 *  组头类别和（inspect/terminal/…）剔除了委派，不能直接拿它判空。 */
export function workSectionHasVisibleContent(summary: WorkSummary): boolean {
  return summary.visibleCalls + summary.thoughts > 0;
}
