import type { Metadata } from "next";
import { ResidentAgentPreview } from "./preview";

/**
 * /dev-preview/resident-agent：常驻智能体 UI 的纯前端原型。
 *
 * 只用于视觉与交互校对：智能体、会话、记忆、习惯全部是 mock 数据，
 * 不会调用 sidecar。正式方案见 docs/agents/resident-agent-implementation.md。
 */
export const metadata: Metadata = {
  title: "常驻智能体原型 · Kova",
};

export default function ResidentAgentPreviewPage() {
  return <ResidentAgentPreview />;
}
