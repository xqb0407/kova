"use client";

/**
 * /dev-preview/preview-cards —— 交付物/产物卡片的外观工装（纯 mock，不连 sidecar）。
 *
 * 要解决的问题：
 * - 一次生图三四张时，答案下方是三条等高的文件行，把正文区撑出小半屏；
 * - 悬停时三颗图标（复制 / 默认应用 / Finder）+「打开」并排，操作条压在卡片上。
 *
 * 这里并排摆出「单张」「多张收起」「多张展开」「混合类型」四种形态，改完直接
 * 在浏览器里看，不用等真实生图。
 */
import type { ReactNode } from "react";
import { PreviewCardsFold } from "@/components/agent-thread/preview-cards";
import type { PreviewCandidate } from "@/lib/panels/preview-cards";

const CWD = "/Users/herther/Desktop/kova-electron";

const imageCards = (): PreviewCandidate[] =>
  [
    "1798821722162-agnes-image-2.5-flash.png",
    "1798821725889-agnes-image-2.5-flash.png",
    "1798821723854-agnes-image-2.5-flash.png",
  ].map((name, index) => ({
    kind: "image" as const,
    absPath: `${CWD}/.kova/imagegen/${name}`,
    relPath: `.kova/imagegen/${name}`,
    title: name,
    position: index,
  }));

const mixedCards: PreviewCandidate[] = [
  {
    kind: "pdf",
    absPath: `${CWD}/out/report.pdf`,
    relPath: "out/report.pdf",
    title: "report.pdf",
    position: 0,
  },
  {
    kind: "markdown",
    absPath: `${CWD}/docs/guide.md`,
    relPath: "docs/guide.md",
    title: "guide.md",
    position: 1,
  },
  {
    kind: "website",
    url: "http://localhost:5173",
    title: "localhost:5173",
    position: 2,
  },
];

function Section({
  title,
  desc,
  children,
}: {
  title: string;
  desc: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h2 className="text-foreground text-sm font-medium">{title}</h2>
        <p className="text-muted-foreground text-xs">{desc}</p>
      </div>
      {children}
    </section>
  );
}

export default function PreviewCardsPreviewPage() {
  return (
    <main className="bg-background text-foreground min-h-screen px-8 py-10">
      <div className="mx-auto flex w-[52rem] max-w-full flex-col gap-10">
        <header className="flex flex-col gap-1">
          <h1 className="text-lg font-semibold">产物 / 交付物卡片</h1>
          <p className="text-muted-foreground text-sm">
            对齐检查点卡：单张卡壳，头部即折叠开关，默认收起；展开后逐行列出
            文件（图标 + 名称 + 目录 + 打开/更多操作）。
          </p>
        </header>

        <Section
          title="单张 · 默认收起"
          desc="头部显示「1 张图片」，点开列出该文件。"
        >
          <PreviewCardsFold cards={[imageCards()[0]!]} cwd={CWD} />
        </Section>

        <Section
          title="多张 · 默认收起"
          desc="三张生图收成一行「3 张图片」，不再把正文区撑长。"
        >
          <PreviewCardsFold cards={imageCards()} cwd={CWD} />
        </Section>

        <Section
          title="多张 · 展开"
          desc="点开后逐行列出文件与操作。"
        >
          <PreviewCardsFold cards={imageCards()} cwd={CWD} defaultOpen />
        </Section>

        <Section
          title="混合类型"
          desc="头部「N 个产物」+ 类型并集。"
        >
          <PreviewCardsFold cards={mixedCards} cwd={CWD} defaultOpen />
        </Section>
      </div>
    </main>
  );
}
