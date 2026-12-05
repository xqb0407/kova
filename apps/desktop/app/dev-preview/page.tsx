/**
 * /dev-preview 路由索引页（占位）。
 *
 * 保留该路径避免旧书签/脚本直接 404；新原型页面上线时各占一个子路由
 * （mock 数据，不调 sidecar），再在这里列出入口。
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
        <p className="text-muted-foreground/70 mt-4 text-xs">
          暂无原型页面
        </p>
      </div>
    </main>
  );
}
