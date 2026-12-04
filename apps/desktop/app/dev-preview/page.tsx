/**
 * /dev-preview 路由索引页。
 *
 * 纯前端原型的入口：原型的页面各占一个子路由（mock 数据，不调 sidecar），
 * 这里只负责列出入口，避免旧书签/脚本直接 404。
 */
export default function DevPreviewPlaceholderPage() {
  return (
    <main className="bg-background flex min-h-dvh items-center justify-center p-8">
      <div className="text-center">
        <p className="text-muted-foreground text-xs font-medium tracking-widest uppercase">
          Dev Preview
        </p>
        <h1 className="text-foreground mt-2 text-lg font-semibold">开发预览</h1>
        <p className="text-muted-foreground mt-1 text-sm">
          纯前端原型，全部使用 mock 数据，不调用 sidecar。
        </p>
        <div className="mt-4 flex flex-col items-center gap-2">
          <a
            href="/dev-preview/resident-agent"
            className="text-primary inline-flex items-center gap-1 text-sm font-medium hover:underline"
          >
            打开常驻智能体原型 →
          </a>
        </div>
      </div>
    </main>
  );
}
