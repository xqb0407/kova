"use client";

import type { FC, ReactNode } from "react";
import { ChangesPanel } from "./changes-panel";

/** 兼容既有调用方：路径/状态装饰仍从这里导出，实现拆到 git-file-status。 */
export {
  splitPath,
  StatusDot,
  StatusLetter,
} from "./git-file-status";

/**
 * 审查标签入口（保留原组件名，内部换成 Changes 面板外壳）：
 * 支持 review source（全部/未暂存/已暂存/检查点）、文件树与 diff 展示选项；
 * 检查点/评论/多仓库等 Kova 原有能力保留。
 */
export const GitReview: FC<{
  cwd: string;
  repoRoot?: string;
  checkpoint?: string;
  /** 检查点 v2 的 after 快照：与 checkpoint 组成 base→after 静态 diff */
  checkpointToHash?: string;
  /** 检查点归属文件清单（结算刻定格）：只审阅本轮自己的改动 */
  checkpointPaths?: readonly string[];
  /** 消息「编辑/写入」行定位进来的文件路径（绝对/仓库相对都认） */
  focusPath?: string;
  /** 头部左侧插槽（多仓库容器的仓库切换下拉） */
  headerSlot?: ReactNode;
}> = ({ cwd, repoRoot, checkpoint, checkpointToHash, checkpointPaths, focusPath, headerSlot }) => (
  <ChangesPanel
    cwd={cwd}
    repoRoot={repoRoot}
    checkpoint={checkpoint}
    checkpointToHash={checkpointToHash}
    checkpointPaths={checkpointPaths}
    focusPath={focusPath}
    headerSlot={headerSlot}
  />
);
