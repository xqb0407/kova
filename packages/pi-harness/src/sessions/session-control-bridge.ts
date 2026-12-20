/**
 * 会话控制工具的运行时桥。
 *
 * `resolve.ts` 负责构建工具表，`prompt-pipeline.ts` 又依赖 `resolve.ts`；
 * 工具实现如果直接 import prompt 管线会形成模块环。这里只保留一个可注入的
 * 窄接口：prompt 管线在模块加载时注入真实的会话创建/解析/派发/中止函数，
 * `resolve.ts` 只读桥构建工具。桥缺席（测试或旧路径）时工具不注册。
 */
import type { Running } from "../types";
import type { SessionWorktree, WorktreeSessionRequest } from "pi-protocol";

export type ControlledSession = {
  sessionId: string;
  threadId: string;
};

export type SessionPromptOutcome = {
  ok: boolean;
  errorText?: string;
};

/** 团队 teammate 的建会话请求：受管 worktree + 独立会话。 */
export type TeammateSessionRequest = {
  /** 宿主 worktree 请求（requestId 用于幂等重试） */
  worktree: WorktreeSessionRequest;
  /** 新会话初始模型（缺省继承父会话当前模型） */
  model?: { provider: string; modelId: string } | null;
};

export type TeammateSessionResult = {
  sessionId: string;
  threadId: string;
  worktree: SessionWorktree;
  warnings: string[];
};

export interface SessionControlBridge {
  /** 在父会话的项目/工作目录下创建一个新的独立会话。 */
  createControlledSession(parent: Running): Promise<ControlledSession>;
  /**
   * 在父会话项目下创建一个绑定受管 worktree 的独立会话（团队 teammate）。
   * 仅桌面宿主可用；standalone/ACP 无宿主时实现方应抛可读错误。
   */
  createTeammateSession?(
    parent: Running,
    input: TeammateSessionRequest,
  ): Promise<TeammateSessionResult>;
  /** 首轮投递被拒/成员没跑起来时回收刚建的 session + worktree（best-effort）。 */
  discardTeammateSession?(input: {
    sessionId: string;
    threadId?: string;
    worktreeId?: string;
  }): Promise<void>;
  /** 把已有会话解析成驻留 run；冷会话按需物化，不恢复用户界面。 */
  resolveExistingSession(sessionId: string): Promise<ControlledSession>;
  /** 经真实 prompt 管线派发一轮；settle 时回调 outcome。 */
  dispatch(
    requestId: string,
    msg: Record<string, unknown>,
    onOutcome?: (outcome: SessionPromptOutcome) => void,
  ): Promise<void>;
  /** 中止目标会话当前在跑的执行。 */
  abort(sessionId: string, threadId: string): void;
}

let bridge: SessionControlBridge | undefined;

export function installSessionControlBridge(next: SessionControlBridge | undefined): void {
  bridge = next;
}

export function getSessionControlBridge(): SessionControlBridge | undefined {
  return bridge;
}
