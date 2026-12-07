/**
 * MCP OAuth 回调落地页：sidecar 是编译出的单文件二进制，浏览器里没有可引用的
 * 静态资源，所以整页自包含（内联样式 + data URI 猫标 + data URI favicon）。
 *
 * 这一版把「授权结果」做成一张交接单：左边是结论，右边是一条竖向三步轨
 * （浏览器授权 → 建立连接 → 关闭页面）。页面不是一张居中的结果卡——用户
 * 扫一眼轨道就知道进行到哪一步，失败时也知道停在哪一步。
 *
 * 这里只负责「把结果画出来」；回调路由、state 校验与结算留在 mcp-oauth.ts。
 */
export type CallbackPageState =
  | { status: "success"; serverUrl: string }
  | { status: "error"; serverUrl: string; message: string }
  | { status: "not-found"; serverUrl: string };

/** 64×64 的扣瓦猫标；sidecar 编译后没有静态资源目录，只能内联 */
const LOGO_URI = "data:image/png;base64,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";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatClock(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

type StepTone = "done" | "active" | "pending" | "failed" | "neutral";

type Step = {
  num: string;
  name: string;
  state: string;
  tone: StepTone;
};

type PageCopy = {
  title: string;
  meta: string;
  message: string;
  hint?: string;
  steps: Step[];
  showTrack: boolean;
  trackTone: "done" | "failed";
  noteLabel: string;
  noteValue: string;
};

function pageCopy(state: CallbackPageState, now: Date): PageCopy {
  switch (state.status) {
    case "success":
      return {
        title: "授权完成",
        meta: "MCP · AUTHORIZATION",
        message: "扣瓦已收到授权，正在与 MCP 服务器建立连接。可以关闭此页面，回到应用。",
        steps: [
          { num: "01", name: "浏览器授权", state: "已完成", tone: "done" },
          { num: "02", name: "建立连接", state: "进行中", tone: "active" },
          { num: "03", name: "关闭页面", state: "待完成", tone: "pending" },
        ],
        showTrack: true,
        trackTone: "done",
        noteLabel: "AUTH CODE",
        noteValue: `received · ${formatClock(now)}`,
      };
    case "error":
      return {
        title: "授权失败",
        meta: "MCP · AUTHORIZATION",
        message: state.message,
        hint: "请回到扣瓦重新发起授权。",
        steps: [
          { num: "01", name: "浏览器授权", state: "未完成", tone: "failed" },
          { num: "02", name: "建立连接", state: "未开始", tone: "pending" },
          { num: "03", name: "关闭页面", state: "待完成", tone: "pending" },
        ],
        showTrack: true,
        trackTone: "failed",
        noteLabel: "RESULT",
        noteValue: "未建立连接",
      };
    case "not-found":
      return {
        title: "页面不存在",
        meta: "MCP · CALLBACK",
        message: "这里只是扣瓦接收 MCP 授权回调的临时服务，没有更多内容。请回到扣瓦继续操作。",
        steps: [{ num: "01", name: "回调地址", state: "无效", tone: "neutral" }],
        showTrack: false,
        trackTone: "done",
        noteLabel: "SERVICE",
        noteValue: "本地回调监听",
      };
  }
}

function renderSteps(steps: Step[]): string {
  return steps
    .map(
      (step) => `<li class="step ${step.tone}">
<div class="num">${step.num}</div>
<div class="name">${escapeHtml(step.name)}</div>
<div class="state">${escapeHtml(step.state)}</div>
</li>`,
    )
    .join("\n");
}

export function renderCallbackPage(state: CallbackPageState, now: Date = new Date()): string {
  const copy = pageCopy(state, now);
  const title = escapeHtml(copy.title);
  const message = escapeHtml(copy.message);
  const hint = copy.hint ? escapeHtml(copy.hint) : undefined;
  const serverUrl = escapeHtml(state.serverUrl);
  const noteValue = escapeHtml(copy.noteValue);
  const track = copy.showTrack
    ? `<div class="track"></div><div class="track ${copy.trackTone}"></div>`
    : "";

  return `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex,nofollow">
<title>扣瓦 · ${title}</title>
<link rel="icon" href="${LOGO_URI}">
<style>
:root{
  color-scheme:light dark;
  --paper:#f4f4f2;
  --ink:#141414;
  --muted:#5f5f59;
  --line:#d8d8d2;
  --accent:#176a34;
  --err:#a3261b;
  --step-h:9.375rem;
  --step-node:1.125rem;
  --font-sans:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Noto Sans SC","Microsoft YaHei",sans-serif;
  --font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
@media (prefers-color-scheme:dark){
  :root{
    --paper:#101112;
    --ink:#f2f2ed;
    --muted:#a6a6a0;
    --line:rgb(255 255 255 / .14);
    --accent:#7adb9b;
    --err:#ff8a80;
  }
}
*{box-sizing:border-box;margin:0}
html{scrollbar-width:thin;scrollbar-color:var(--line) transparent}
body{
  min-height:100vh;min-height:100dvh;background:var(--paper);color:var(--ink);
  font-family:var(--font-sans);font-size:.8125rem;line-height:1.6;
  -webkit-font-smoothing:antialiased;
}
::selection{background:var(--accent);color:var(--paper)}
.sheet{
  min-height:100vh;min-height:100dvh;
  display:grid;grid-template-columns:minmax(0,1fr) 22rem;grid-template-rows:auto 1fr auto;
  column-gap:4rem;padding:3.5rem 6rem;
}
.top{grid-column:1/-1;display:flex;align-items:center;justify-content:space-between;gap:1.5rem}
.brand{display:flex;align-items:center;gap:.625rem;font-size:.875rem;font-weight:600}
.brand img{width:1.75rem;height:1.75rem;display:block}
.meta{font-family:var(--font-mono);font-size:.6875rem;letter-spacing:.14em;color:var(--muted);white-space:nowrap}
.main{grid-column:1;grid-row:2;align-self:start;margin-top:8.5rem;min-width:0}
h1{font-size:clamp(2.75rem,6.4vw,6rem);line-height:.95;letter-spacing:-.04em;font-weight:600;text-wrap:balance}
.lede{margin-top:1.75rem;font-size:clamp(1rem,1.3vw,1.25rem);line-height:1.55;color:var(--muted);max-width:33rem}
.hint{margin-top:.75rem;font-size:clamp(1rem,1.3vw,1.25rem);line-height:1.55;color:var(--muted);max-width:33rem}
.rail{grid-column:2;grid-row:2;align-self:start;margin-top:8.5rem;position:relative;min-width:0}
.track{
  position:absolute;left:calc(var(--step-node) / 2 - .5px);top:calc(var(--step-node) / 2 - .5px);
  width:1px;height:calc(var(--step-h) * 2);background:var(--line);
}
.track.done,.track.failed{height:var(--step-h);transform-origin:top;animation:draw .28s cubic-bezier(.2,.8,.2,1) .08s both}
.track.done{background:var(--ink)}
.track.failed{background:var(--err)}
@keyframes draw{from{transform:scaleY(0)}}
.steps{list-style:none;padding:0}
.step{position:relative;height:var(--step-h);padding-left:2.5rem}
.step:before{
  content:"";position:absolute;left:0;top:0;width:var(--step-node);height:var(--step-node);
  border-radius:50%;background:var(--paper);border:1px solid var(--line);
}
.step.done:before{background:var(--ink);border-color:var(--ink)}
.step.active:before{background:var(--paper);border:2px solid var(--accent)}
.step.failed:before{background:var(--err);border-color:var(--err)}
.num{font-family:var(--font-mono);font-size:.6875rem;line-height:1;color:var(--muted);font-variant-numeric:tabular-nums}
.name{margin-top:.4375rem;font-size:1rem;font-weight:600;line-height:1.3}
.state{margin-top:.3125rem;font-family:var(--font-mono);font-size:.75rem;line-height:1.4;color:var(--muted)}
.step.done .state{color:var(--ink)}
.step.active .state{color:var(--accent)}
.step.failed .state{color:var(--err)}
.note{margin-top:1.625rem;padding-top:1.125rem;border-top:1px solid var(--line)}
.note-label{font-family:var(--font-mono);font-size:.6875rem;line-height:1.4;letter-spacing:.14em;color:var(--muted)}
.note-value{margin-top:.375rem;font-family:var(--font-mono);font-size:.75rem;line-height:1.5;color:var(--ink);font-variant-numeric:tabular-nums}
.footer{
  grid-column:1/-1;grid-row:3;margin-top:3rem;border-top:1px solid var(--line);padding-top:1.125rem;
  display:flex;align-items:baseline;justify-content:space-between;gap:2rem;flex-wrap:wrap;
  font-family:var(--font-mono);font-size:.75rem;letter-spacing:.08em;color:var(--muted);
}
.footer .label{flex:none}
.footer code{font-family:var(--font-mono);font-size:.75rem;letter-spacing:0;color:var(--ink);word-break:break-all;min-width:0}
.footer .tail{flex:none}
/* 桌面窗口矮于 850px 时收紧纵向节奏，避免落地页出现滚动条 */
@media (max-height:850px) and (min-width:1025px){
  :root{--step-h:7.5rem}
  .sheet{padding-top:2.5rem;padding-bottom:2.5rem}
  .main,.rail{margin-top:5rem}
}
@media (max-width:1024px){
  :root{--step-h:7rem}
  .sheet{display:flex;flex-direction:column;min-height:100dvh;padding:1.5rem}
  .top{width:100%}
  .main{margin-top:3.5rem}
  .rail{margin-top:3rem;max-width:28rem}
  .footer{margin-top:auto;padding-top:3rem}
}
@media (max-width:600px){
  :root{--step-h:6.875rem}
  .meta{display:none}
  h1{font-size:clamp(2.5rem,12vw,3.5rem)}
  .lede,.hint{font-size:1rem}
  .footer{display:block}
  .footer .label{display:block}
  .footer code{display:block;margin-top:.25rem}
  .footer .tail{display:block;margin-top:.75rem}
}
@media (prefers-reduced-motion:reduce){
  .track.done,.track.failed{animation:none}
}
</style></head>
<body><div class="sheet">
<header class="top">
<div class="brand"><img src="${LOGO_URI}" alt="" width="28" height="28" draggable="false"><span>扣瓦</span></div>
<div class="meta">${escapeHtml(copy.meta)}</div>
</header>
<main class="main">
<h1>${title}</h1>
<p class="lede">${message}</p>
${hint ? `<p class="hint">${hint}</p>` : ""}
</main>
<aside class="rail" aria-label="授权进度">
${track}
<ol class="steps">
${renderSteps(copy.steps)}
</ol>
<div class="note"><div class="note-label">${escapeHtml(copy.noteLabel)}</div><div class="note-value">${noteValue}</div></div>
</aside>
<footer class="footer">
<span class="label">MCP 服务器</span>
<code>${serverUrl}</code>
<span class="tail">扣瓦 · 本地回调页</span>
</footer>
</div></body></html>`;
}
