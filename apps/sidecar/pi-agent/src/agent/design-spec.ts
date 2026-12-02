/**
 * 工作区设计规范（DESIGN.md）的发现与提示词指针。
 *
 * 与 instructions.ts 同款纪律：每次组装同步看盘，文件缺失/为空/是目录 → 空串
 * （默认提示词字节级不变）。但正文不注入——只给模型一个「有这个文件、做视觉
 * 任务前用 read 读全文」的指针。规范可能很长（20KB+），常驻会撑上下文；正文
 * 由模型按需读，读到的也是磁盘现值，文件改动不需要重组提示词。
 *
 * 只认项目根（configRoot）下的 DESIGN.md / design.md：不扫嵌套目录，避免一个
 * 会话里多份规范打架；monorepo 先由子包自己的根 + AGENTS.md 引用过渡。远程
 * 会话不读本地路径（由调用方按 remote 跳过），与 docs-index.ts 同口径。符号
 * 链接不认（lstat），防止工作区内的链接把区外文件带进上下文。
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";

/** 候选文件名：大小写各认一份（Linux 区分，macOS 默认不区分）。 */
export const DESIGN_SPEC_FILES = ["DESIGN.md", "design.md"] as const;

/** 找到项目根下第一份非空设计规范；没有返回 null。 */
export function findDesignSpecPath(configRoot: string): string | null {
  const root = configRoot.trim();
  if (!root) return null;
  for (const name of DESIGN_SPEC_FILES) {
    const path = join(root, name);
    try {
      // lstat 不跟随符号链接：isFile() 对 symlink 为 false，避免把工作区外
      // 内容带进上下文（与 docs-index 的根级文档扫描同口径）
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size <= 0) continue;
      return path;
    } catch {
      // 缺失/无权限：看下一个候选
    }
  }
  return null;
}

/** 系统提示词的设计规范段：没有文件返回空串（默认提示词字节级不变）。 */
export function designSpecPromptBlock(configRoot: string): string {
  const path = findDesignSpecPath(configRoot);
  if (!path) return "";
  return [
    "## Design system",
    `This workspace has a design spec at \`${path}\`.`,
    "Before any visual or frontend work (UI code in TSX/JSX/Vue/Svelte, styles in CSS/SCSS, HTML pages or prototypes, design drafts, slides), read it and follow its palette, typography, spacing, radius, and component rules exactly.",
    "If the spec names a token source (CSS variables, Tailwind config, tokens.json), take exact values from there.",
    "Before building, turn the relevant tokens and page hierarchy into a short plan; after building, check the result against the spec and fix mismatches.",
    "Skip it for non-visual tasks.",
    "The user's explicit style request wins.",
    "Re-read after context compaction or when the file changes.",
  ].join("\n");
}
