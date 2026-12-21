"use client";

/**
 * 团队 agent 的吉祥物头像（Aora Bot）。
 *
 * - 身份按成员名确定性派生（同一成员在任何会话/刷新后都是同一只）；
 * - 动画态跟随成员状态（running→working、needs_attention→alerting…），
 *   即「运行动画」；
 * - AgentPortrait 在没有 CharacterStageProvider 时自己起一个引擎；团队 ≤6 人，
 *   直接用它即可，不必为小头像接 stage。
 */
import type { FC } from "react";
import { AgentPortrait } from "@aora-bot/react";
import { teamMemberAvatarAgent, teamMemberAvatarState } from "@/lib/teams/team-avatar";

export const TeamAgentAvatar: FC<{
  name: string;
  status?: string;
  /** 外圈直径 px（默认 28，与 BotIcon 行内尺寸一致） */
  size?: number;
  className?: string;
  /** false = 静态帧（完成态的列表小头像不值得各起一个引擎） */
  animated?: boolean;
}> = ({ name, status, size = 28, className, animated = true }) => {
  const agent = teamMemberAvatarAgent(name);
  return (
    <span
      aria-hidden
      draggable={false}
      onDragStart={(event) => event.preventDefault()}
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full select-none ${className ?? ""}`}
      style={{ width: size, height: size }}
    >
      <AgentPortrait
        agent={agent as never}
        sizePx={size}
        state={teamMemberAvatarState(status) as never}
        still={!animated}
      />
    </span>
  );
};

export default TeamAgentAvatar;
