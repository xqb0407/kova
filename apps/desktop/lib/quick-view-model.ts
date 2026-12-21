/**
 * 快速查看浮层的展示模型（纯函数，不碰 store/hook）：
 * 组件层把各数据源喂进来，这里只做「数据 → 渲染行」的映射，
 * 让映射规则可以脱离 React 单测（groupArtifacts）。
 *
 * 2026-12 胶囊化：todo 行映射与后台/子智能体汇总迁去了 task-capsule-model
 * （输入框上方的状态胶囊）；Task 委派行提取（taskDelegations）随浮层分区
 * 一起删除——委派归属改由 subagent-runs 的会话索引记账，不再扫消息流。
 * 状态语义与右侧面板同源：产物页签（artifacts-tab）的打开模式判定在此
 * 有一份镜像，改动要两边对齐。
 */

import {
  openModeFor,
  type ArtifactOpenMode,
  type MessageArtifact,
} from "@/lib/panels/artifacts";

/* ------------------------------ 交付物分组 ------------------------------ */

export type QuickArtifactGroups = {
  /** 浏览器可预览（HTML 等）：file:// 喂原生 webview 那类 */
  preview: MessageArtifact[];
  /** 其余交付文件（代码/文档/压缩包…） */
  workspace: MessageArtifact[];
};

/** 产物按打开模式分两组（预览组仅桌面壳成立，file:// 预览在网页端不可用）。
 *  openMode 缺省时按扩展名推导（与产物页签的 ArtifactRow 同一款兜底） */
export function groupArtifacts(
  artifacts: readonly MessageArtifact[],
  options: { canPreview: boolean },
): QuickArtifactGroups {
  const groups: QuickArtifactGroups = { preview: [], workspace: [] };
  for (const artifact of artifacts) {
    const mode: ArtifactOpenMode = artifact.openMode ?? openModeFor(artifact.path);
    if (options.canPreview && mode === "browser") groups.preview.push(artifact);
    else groups.workspace.push(artifact);
  }
  return groups;
}
