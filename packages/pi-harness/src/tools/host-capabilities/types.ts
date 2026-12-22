import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

/** 单个宿主能力适配器（browser/computer/...）的运行时形状 */
export type HostCapabilityAdapter = {
  id: string;
  version: number;
  title: string;
  description: string;
  /** 可用动作名（模型用 action 字段选择；同时接受宿主原工具全名） */
  actions: string[];
  /** 宿主设置门（每次构建/每次调用都检查） */
  availability():
    | { ok: true }
    | { ok: false; reason: string };
  /** 该 action 是否需要逐次审批（与宿主原工具审批策略一致） */
  requiresApproval(args: unknown): boolean;
  /** 调用底层宿主工具；返回值透传（含 image block/错误信息） */
  execute(
    action: string,
    input: Record<string, unknown>,
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<unknown>>;
};

export type HostCapabilityToolContext = {
  threadId: string;
  imagesReadable: boolean;
};

export type UnderlyingToolMap = Map<string, AgentTool>;
