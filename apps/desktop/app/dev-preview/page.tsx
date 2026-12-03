/**
 * /dev-preview 路由占位页。
 *
 * 临时视觉校对页已全部移除，仅保留路由本身，避免旧书签/脚本直接 404；
 * 以后需要逐页校对时，在本目录下新建页面即可。
 */
export default function DevPreviewPlaceholderPage() {
  return (
    <main className="bg-background flex min-h-dvh items-center justify-center p-8">
      <div className="text-center">
        <p className="text-muted-foreground text-xs font-medium tracking-widest uppercase">
          Dev Preview
        </p>
        <h1 className="text-foreground mt-2 text-lg font-semibold">预览页已移除</h1>
        <p className="text-muted-foreground mt-1 text-sm">
          需要临时校对时，在 app/dev-preview 下新建页面。
        </p>
        <a
          href="/dev-preview/git-panel"
          className="text-primary mt-4 inline-flex items-center gap-1 text-sm font-medium hover:underline"
        >
          打开 Git 多项目原型 →
        </a>
      </div>
    </main>
  );
}
