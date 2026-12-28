import Link from "next/link";

const PREVIEWS = [
  {
    href: "/dev-preview/codex-thread",
    title: "Codex Thread",
    desc: "按 Codex 的 thread 样式复刻：折叠行、workflow 过程块、产物与改动卡片",
  },
  {
    href: "/dev-preview/team",
    title: "Team Panel",
    desc: "团队面板视觉原型：成员运行卡、步骤时间条、详情展开",
  },
  {
    href: "/dev-preview/theme-editor",
    title: "Theme Editor",
    desc: "主题编辑器三套布局变体",
  },
];

export default function DevPreviewPlaceholderPage() {
  return (
    <main className="bg-background flex min-h-dvh items-center justify-center p-8">
      <div className="w-full max-w-md text-center">
        <p className="text-muted-foreground text-xs font-medium tracking-widest uppercase">
          Dev Preview
        </p>
        <h1 className="text-foreground mt-2 text-lg font-semibold">开发预览</h1>
        <p className="text-muted-foreground mt-1 text-sm">
          纯前端原型，全部使用 mock 数据，不调用 sidecar。
        </p>
        <div className="mt-6 flex flex-col gap-2 text-left">
          {PREVIEWS.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="border-border/60 bg-card hover:bg-muted/60 block rounded-lg border px-4 py-3 transition-colors"
            >
              <span className="text-foreground block text-sm font-medium">
                {item.title}
              </span>
              <span className="text-muted-foreground mt-0.5 block text-xs">
                {item.desc}
              </span>
            </Link>
          ))}
        </div>
      </div>
    </main>
  );
}
