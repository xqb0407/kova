/**
 * 内置浏览器的地址栏 scheme 规范化（纯函数，不碰 DOM/Electron）。
 *
 * 两个入口必须同一套规则：面板空态的「输入网址或搜索」框（agent-panel/index.tsx，
 * 回车即开浏览器标签）与浏览器标签自己的地址栏（agent-panel/browser-view.tsx）。
 * 历史上两处各写了一份——空态补 http、地址栏补 https，同一个 `localhost:3000`
 * 从空态开出来能打开、在地址栏里回车却打不开。
 */

/** 本地地址：localhost / 环回 / 任意 IP 字面量（含可选端口） */
const isLocalHost = (host: string): boolean =>
  host === "localhost" ||
  host === "127.0.0.1" ||
  host === "::1" ||
  host === "[::1]" ||
  /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

/**
 * 补 scheme：本地地址补 http（dev server 基本没有证书，补 https 会直接打不开），
 * 其余补 https。已经带 scheme 的原样返回。
 */
export const withScheme = (raw: string): string => {
  const q = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(q)) return q;
  // 取 authority（到第一个 /?# 为止），去掉 userinfo 与端口后判 host
  const authority = q.split(/[/?#]/, 1)[0] ?? "";
  const hostPort = authority.includes("@")
    ? authority.slice(authority.lastIndexOf("@") + 1)
    : authority;
  const host = hostPort.replace(/:\d+$/, "").toLowerCase();
  return `${isLocalHost(host) ? "http" : "https"}://${q}`;
};
