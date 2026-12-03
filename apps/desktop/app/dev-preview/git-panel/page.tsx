import type { Metadata } from "next";
import { GitPanelPreview } from "./preview";

/**
 * /dev-preview/git-panel：多项目 / 多仓库 Git UI 的纯前端原型。
 *
 * 只用于视觉与交互校对：所有项目、仓库、分支、文件都是 mock 数据，
 * 不会调用任何 git IPC。正式实现见 Git 面板 / 分支胶囊改造方案。
 */
export const metadata: Metadata = {
  title: "Git 多项目原型 · Kova",
};

export default function GitPanelPreviewPage() {
  return <GitPanelPreview />;
}
