import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { SandboxPlan } from "pi-sandbox";

/** 单个宿主能力适配器（browser/computer/web/...）的运行时形状 */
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

export type WorkspaceToolMap = {
  read: AgentTool;
  write: AgentTool;
  edit: AgentTool;
  glob: AgentTool;
  grep: AgentTool;
};

export type WorkspaceAccess = { read: boolean; write: boolean };

export type HostCapabilityToolContext = {
  threadId: string;
  imagesReadable: boolean;
  /** 当前会话工作区（联网/面板/生图/工作区等复用宿主工具时透传） */
  cwd: string;
  /** 沙箱计划读取（联网/生图工具必须沿用会话自己的沙箱策略，不能绕过） */
  getSandbox?: () => Promise<SandboxPlan | null> | SandboxPlan | null;
  /** 宿主工作区工具实例（由 buildTools 注入，避免复制/绕过检查点与沙箱逻辑） */
  workspaceTools?: WorkspaceToolMap;
  /** 当前插件 `permissions.filesystem` 的工作区读写授权 */
  workspaceAccess?: WorkspaceAccess;
};

export type UnderlyingToolMap = Map<string, AgentTool>;
