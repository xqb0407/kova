/**
 * 内置浏览器端到端冒烟（仅开发构建；CDP 直连）：
 *   node apps/electron/scripts/e2e-browser.mjs [cdpPort] [fixturePath]
 *
 * 覆盖：browser_open_panel → guest 绑定（属主）→ 结构化快照 → CDP 可信点击 →
 * evaluate → 权限默认拒绝 → alert/confirm 在 agent 动作期间由宿主**代答**
 * （不弹原生框，页面拿到 false，state 里留 auto-dismissed note）→
 * 同源 iframe 点击 + **跨域 iframe 点击**（file:// 父页 + http 子帧，走"在子帧里
 * 执行页面脚本"的回退路径）→ 多标签（open/focus/close + 定靶 + 环境隔离 +
 * 跨会话拒绝 + 切走切回状态保住 + **省略 tabId = 当前活动标签**）→
 * browser_fill_login（seeded 凭据真注入 + 没有 http origin 的负例）→
 * console / network 缓冲 → 活页面截图 → 工具栏（查找 / 缩放 / 截图入对话 /
 * 打印入口）。动作后的快照默认是增量，需要完整树的断言都显式传 full: true。
 *
 * 夹具：脚本自己写 `task-workspace/e2e-browser.html`（file://，含一个同源 srcdoc
 * iframe 和一个指向本地 http 服务器的**跨域** iframe），并在 Node 侧用
 * `node:http` 起一个 `port: 0` 的临时服务器（拿到实际端口）：
 *   /inner  跨域 iframe 页（按钮 Cross → 点击后文案变 cross-origin clicked）
 *   /login  登录表单（username / password / submit，给 fill-login 与 console 用）
 *   /ping   {"ok":true} 的 JSON（给 network 断言用）
 * 服务器在收尾（含抛错路径）关闭，否则进程会挂在监听句柄上。
 *
 * 前提：应用处于开发构建（browser_debug_* 命令在打包版会拒绝），且已打开一个
 * 会话（面板需要当前会话指针才能开标签）。fixture 必须位于受信根
 * （task-workspace / workspace / 资料库）内；默认写入 task-workspace。
 * 前置：Electron 以 --remote-debugging-port 且 KOVA_DATA_DIR 指向沙箱启动，
 * 并且**已经打开一个会话**（浏览器 pane 挂在 agent-panel 里；欢迎页/未配置模型时
 * agent-thread 不挂载，`browser_open_panel` 无处落桶，会报 "did not bind a guest"）。
 * 前置提醒：沙箱实例要同时设 KOVA_CREDENTIALS_FILE
 * （如 $KOVA_DATA_DIR/shared-credentials.json）——桌面实例启动即整文件重建
 * 用户级 ~/.kova/credentials.json，不隔离会把真实共享凭据镜像覆盖成测试数据。
 */
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const port = process.argv[2] ?? "9223";

function appDataDir() {
  if (process.env.KOVA_DATA_DIR) return process.env.KOVA_DATA_DIR;
  if (process.platform === "win32") {
    return join(process.env.APPDATA ?? homedir(), "com.kova.assistant.dev");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "com.kova.assistant.dev");
  }
  return join(
    process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
    "com.kova.assistant.dev",
  );
}

const fixturePath =
  process.argv[3] ?? join(appDataDir(), "task-workspace", "e2e-browser.html");

/* --------------------------- 本地 http 夹具（跨域侧） --------------------------- */

// 跨域子帧：父页是 file://、子帧是 http://127.0.0.1:<port>。点击按钮后**只改自己的
// 文案**——断言读的是全量快照里的文本，所以文案必须独一无二（cross-origin clicked）
// 以免和 srcdoc 那个同源 iframe 的 "inner clicked" 混淆。
const innerHtml = `<!doctype html>
<meta charset="utf-8">
<title>Kova cross-origin inner</title>
<button id="cross">Cross</button>
<script>
  document.getElementById("cross").addEventListener("click", () => {
    document.getElementById("cross").textContent = "cross-origin clicked";
  });
</script>
`;

// 登录表单：字段名与 autocomplete 按真实登录页形状写（buildLoginFillScript 靠
// "密码框之前最近的文本输入"配对账号框）。form 阻止提交，避免任何误点把页面带走。
const loginHtml = `<!doctype html>
<meta charset="utf-8">
<title>Kova login fixture</title>
<h1>Kova login fixture</h1>
<form action="/login" method="post" onsubmit="event.preventDefault()">
  <input name="username" autocomplete="username">
  <input type="password" name="password" autocomplete="current-password">
  <button type="submit">Sign in</button>
</form>
`;

const httpServer = createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (pathname === "/inner") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(innerHtml);
    return;
  }
  if (pathname === "/login") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(loginHtml);
    return;
  }
  if (pathname === "/ping") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("not found");
});

await new Promise((resolve, reject) => {
  httpServer.once("error", reject);
  httpServer.listen(0, "127.0.0.1", resolve);
});
const httpAddress = httpServer.address();
const httpPort = httpAddress && typeof httpAddress === "object" ? httpAddress.port : 0;
if (!httpPort) {
  console.error("FAIL: 本地 http 夹具没起来（listen(0) 没拿到端口）");
  process.exit(1);
}
const httpOrigin = `http://127.0.0.1:${httpPort}`;

/* --------------------------------- file:// 夹具 -------------------------------- */

mkdirSync(join(fixturePath, ".."), { recursive: true });
writeFileSync(
  fixturePath,
  `<!doctype html>
<meta charset="utf-8">
<title>Kova Browser E2E</title>
<h1>Kova browser e2e</h1>
<button id="change">Change text</button>
<p id="status">idle</p>
<button id="confirm">Confirm</button>
<iframe
  id="inner"
  width="320"
  height="80"
  srcdoc="&lt;button id='inner-btn' onclick=&quot;this.textContent='inner clicked'&quot;&gt;Inner&lt;/button&gt;"
></iframe>
<!-- 跨域子帧：父页 file://、子帧 ${httpOrigin}/inner。frameViewportOffset 读不到
     这一级在父文档里的位置（CrossOriginFrameError），点击必须回退成页面脚本 -->
<iframe id="cross" src="${httpOrigin}/inner" width="320" height="80"></iframe>
<script>
  document.getElementById("change").addEventListener("click", () => {
    document.getElementById("status").textContent = "changed";
  });
  document.getElementById("confirm").addEventListener("click", () => {
    document.getElementById("status").textContent = confirm("Proceed?") ? "accepted" : "dismissed";
  });
</script>
`,
  "utf8",
);

const fileUrl = pathToFileURL(fixturePath).href;

/* ---------------------------------- 连 CDP ---------------------------------- */

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const devUrl = process.env.KOVA_DEV_URL ?? "http://localhost:3000";
const isAppPage = (url) =>
  url.startsWith("kova://") ||
  url.startsWith(devUrl) ||
  /^https?:\/\/(localhost|127\.0\.0\.1):3000\//.test(url);
let page = null;
for (const context of browser.contexts()) {
  for (const candidate of context.pages()) {
    // CDP 晚附着时 playwright 拿不到初始导航：page.url() 可能是空串，
    // 要以渲染进程自己的 location.href 为准（否则"找不到应用页"是假阴性）。
    let url = candidate.url();
    if (!url) {
      try {
        url = await candidate.evaluate(() => location.href);
      } catch {
        url = "";
      }
    }
    if (isAppPage(url)) page = candidate;
  }
}
if (!page) {
  console.error("FAIL: no kova:// or dev renderer page found over CDP");
  await closeHttpServer();
  process.exit(1);
}

/** 关掉临时 http 服务器：`close()` 只停监听，Chromium 的 keep-alive 连接会让
 *  进程继续挂着，所以连存量连接一起断（含抛错路径都要走到）。 */
async function closeHttpServer() {
  await new Promise((resolve) => {
    httpServer.close(resolve);
    httpServer.closeAllConnections?.();
  });
}

/* ------------------------------- 阶段一：页面内断言 ------------------------------- */

let result;
try {
  result = await page.evaluate(async ({ fileUrl, httpOrigin, httpPort }) => {
    const out = { steps: [] };
    const invoke = async (cmd, args = {}) => {
      const res = await window.kovaHost.invoke(cmd, args);
      if (!res?.ok) throw new Error(`${cmd}: ${res?.error}`);
      return res.value;
    };
    const raw = (cmd, args = {}) => window.kovaHost.invoke(cmd, args);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // 沙箱实例没有真实会话：用显式属主落桶（正式 UI 调用不带 threadId，行为不变）
    const E2E_THREAD = "e2e-browser-conversation";
    await invoke("browser_open_panel", { url: fileUrl, threadId: E2E_THREAD });
    // file:// 测试页没有 http origin，evaluate 会走"首次询问"；E2E 里替用户显式放行
    // （等价于在设置里对该站点点"始终允许"，不改任何安全策略）
    await invoke("browser_debug_consent_set", {
      origin: "file://",
      capability: "evaluate",
      decision: "allow",
    });
    out.steps.push("open-panel");

    // 判定"面板是否真的挂好了"以能否驱动快照为准：browser_debug_state 是按
    // "发起调用的渲染端所属会话"反查的，显式属主落桶时它经常给 null（不代表没绑定）。
    const owner = E2E_THREAD;
    let probeError = "";
    let bound = false;
    for (let i = 0; i < 40; i += 1) {
      const probe = await raw("browser_debug_tool", {
        name: "browser_state",
        params: {},
        threadId: owner,
      });
      if (probe?.ok) {
        bound = true;
        break;
      }
      probeError = probe?.error || probeError;
      await sleep(500);
    }
    out.state = await raw("browser_debug_state");
    if (!bound) {
      throw new Error(
        "浏览器 pane 没有挂载：agent-panel 只在会话视图里渲染，欢迎页没有面板也就没有 <webview>。" +
          `先打开任意会话再跑（最后一次错误：${probeError || "unknown"}）`,
      );
    }
    out.steps.push("guest-bound");

    /** 标签层工具不吃 tabId（它们自己就是标签操作） */
    const TAB_TOOL = new Set([
      "browser_tabs",
      "browser_open_tab",
      "browser_close_tab",
      "browser_focus_tab",
    ]);
    /** 本轮的定靶标签：同一属主桶可能残留上次运行的标签，targetPage 的
     *  "selected/唯一页"回落会在多标签之间抖动（evaluate 偶发打到空白页）。
     *  统一显式带 tabId；需要验证"省略 tabId = 当前活动标签"的步骤传
     *  `{ noTabId: true }` 绕过注入。 */
    let e2eTabId = "";
    const tool = async (name, params = {}, opts = {}) => {
      const withTarget =
        !TAB_TOOL.has(name) && e2eTabId && !opts.noTabId && !params.tabId
          ? { ...params, tabId: e2eTabId }
          : params;
      const value = await invoke("browser_debug_tool", {
        name,
        params: withTarget,
        threadId: owner,
      });
      if (typeof value?.output !== "string") {
        throw new Error(`${name}: missing output (${JSON.stringify(value)})`);
      }
      return value.output;
    };
    const refFor = (snapshot, label) => {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // ref 已改为稳定哈希（e + FNV-1a 十六进制，冲突追加 -2 后缀），不再是顺序 eN
      const match = snapshot.match(
        new RegExp(`- (?:button|link) "${escaped}" \\[ref=(e[0-9a-f]+(?:-\\d+)?)\\]`),
      );
      return match ? match[1] : null;
    };
    /** 从快照的 iframe 清单里取"url 命中 matchRe"的那个帧键（f<n>） */
    const frameKeyFor = (snapshot, matchRe) => {
      for (const line of snapshot.split("\n")) {
        const m = line.match(/^- (f\d+) (.+)$/);
        if (!m) continue;
        if (matchRe.test(m[2])) return m[1];
      }
      return null;
    };
    /** 取带帧前缀的按钮/链接 ref（只在指定帧里找，不会误取顶层或别的帧的同名元素） */
    const frameRefFor = (snapshot, frameKey, label) => {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = snapshot.match(
        new RegExp(
          `- (?:button|link) "${escaped}" \\[ref=(${frameKey}:e[0-9a-f]+(?:-\\d+)?)\\]`,
        ),
      );
      return match ? match[1] : null;
    };
    const tabIds = (text) => [...text.matchAll(/^- (tab-[0-9a-zA-Z-]+)/gm)].map((m) => m[1]);

    // 同一属主桶会跨运行残留标签（标签桶落 localStorage）：只留一个工作标签、
    // 关掉其余，并把它固定成本轮所有动作的定靶标签。
    // 必须挑 `[active]` 那个：非活动标签的 pane 会被保活预算卸载/重挂，主进程
    // 手里的 guest 可能已经不是屏幕上的那份（evaluate 会报 "no authorizable site"）。
    {
      const rows = (await tool("browser_tabs"))
        .split("\n")
        .filter((line) => line.startsWith("- tab-"))
        .map((line) => ({
          id: line.match(/^- (tab-[0-9a-zA-Z-]+)/)?.[1] ?? "",
          active: line.includes("[active"),
        }))
        .filter((row) => row.id);
      e2eTabId = (rows.find((row) => row.active) ?? rows[0])?.id ?? "";
      for (const row of rows) {
        if (row.id !== e2eTabId) await tool("browser_close_tab", { tabId: row.id });
      }
    }

    // 复用已有面板时可能残留上一次运行的 dialog：先收掉再刷新到干净态。
    try {
      await raw("browser_debug_tool", {
        name: "browser_dialog",
        params: { accept: true },
        threadId: owner,
      });
    } catch {
      /* 没有 dialog：忽略 */
    }
    await tool("browser_reload");

    // 首次快照显式要全量：同一 tab 复用时 url 不变，默认会回增量（上一次运行的残留）
    const snap = await tool("browser_snapshot", { full: true });
    if (!snap.includes("Kova browser e2e")) {
      throw new Error(`snapshot missing fixture heading:\n${snap.slice(0, 800)}`);
    }
    out.steps.push("snapshot");

    const changeRef = refFor(snap, "Change text");
    if (!changeRef) throw new Error(`change button ref not found:\n${snap.slice(0, 800)}`);
    const afterClick = await tool("browser_click", { ref: changeRef });
    // 动作后的快照默认是增量（只含变化元素）：页面文本变化必须用全量快照确认
    const afterClickFull = await tool("browser_snapshot", { full: true });
    if (!afterClickFull.includes("changed")) {
      throw new Error(`click did not change status:\n${afterClickFull.slice(0, 800)}`);
    }
    if (!afterClick.includes("增量快照")) {
      throw new Error(`action snapshot should be a delta:\n${afterClick.slice(0, 800)}`);
    }
    out.steps.push("cdp-click");

    // iframe（同源）：子框架里的按钮 ref 带 `f<n>:` 前缀，动作按前缀路由回对应 frame。
    // srcdoc 继承父文档 origin，所以这一条走的是"同源 iframe + 可信坐标"路径。
    // 夹具里现在有两个 iframe（同源 srcdoc + 跨域 http）：这一条按"哪个帧里有 Inner
    // 按钮"定位，不依赖帧清单顺序，也不会把跨域那个误当成本帧。
    const iframeSnap = await tool("browser_snapshot", { full: true });
    const innerMatch = iframeSnap.match(
      /- button "Inner" \[ref=(f\d+:(?:e[0-9a-f]+(?:-\d+)?))\]/,
    );
    if (!innerMatch) {
      throw new Error(
        `同源 iframe 里的 Inner 按钮 ref 没找到（夹具的 srcdoc iframe 没加载？）：\n${iframeSnap.slice(0, 800)}`,
      );
    }
    const innerRef = innerMatch[1];
    await tool("browser_click", { ref: innerRef });
    const afterFrameClick = await tool("browser_snapshot", { full: true });
    if (!afterFrameClick.includes("inner clicked")) {
      throw new Error(`iframe click did not run:\n${afterFrameClick.slice(0, 800)}`);
    }
    out.steps.push("iframe-click");

    // ---- 跨域 iframe 点击（必跑项，不许跳过）----
    // 断言意图：父页 file:// + 子帧 http://127.0.0.1:<port> ⇒ frameViewportOffset 抛
    // CrossOriginFrameError，clickTarget 必须退到"在子帧里执行页面脚本"（且 ref 的
    // `f<n>:` 前缀不能剥掉，否则脚本会落到顶层、点错元素或报 stale）。退化时最常见的
    // 现象就是"点击返回成功但页面没变"，所以判据取子帧里的文案变化。
    const crossSnap = await tool("browser_snapshot", { full: true });
    const crossKey = frameKeyFor(crossSnap, new RegExp(`127\\.0\\.0\\.1:${httpPort}\\b`));
    if (!crossKey) {
      throw new Error(
        `snapshot 里没有指向 ${httpOrigin} 的跨域 iframe 帧行（夹具的 <iframe src> 没加载？）：\n` +
          `${crossSnap.slice(0, 800)}`,
      );
    }
    const crossRef = frameRefFor(crossSnap, crossKey, "Cross");
    if (!crossRef) {
      throw new Error(
        `跨域子帧里的 Cross 按钮 ref 没找到（帧键 ${crossKey}）：\n${crossSnap.slice(0, 800)}`,
      );
    }
    await tool("browser_click", { ref: crossRef });
    const afterCrossClick = await tool("browser_snapshot", { full: true });
    if (!afterCrossClick.includes("cross-origin clicked")) {
      throw new Error(
        `跨域 iframe 点击没有生效（应回退成在子帧里执行页面脚本）：\n${afterCrossClick.slice(0, 800)}`,
      );
    }
    out.steps.push("cross-origin-iframe-click");

    // 标题走 browser_state（不依赖 browser_evaluate），先确认页面就是夹具页。
    const titleState = await tool("browser_state");
    if (!titleState.includes("Kova Browser E2E")) {
      throw new Error(`page title unexpected: ${titleState.slice(0, 400)}`);
    }
    out.steps.push("title");

    // evaluate 是必跑项：失败直接抛错终止，不允许降级成"跳过"继续跑（跳过会把
    // 授权链路的真问题藏起来）。前置条件：脚本开头已用 `browser_debug_consent_set`
    // 给 file:// 写入 evaluate 授权，且站点权限存储初始化完成后才读得到——下面的
    // 读取都发生在写入之后，仍然失败就说明这条链路真的坏了，必须查。
    const evaluate = async (expression, tabId = e2eTabId) => {
      // 保活/重挂会让 guest 短暂变成 about:blank（旧 wc 已卸、新 wc 还没提交）：
      // "no authorizable site yet" 是这种情况的专用话术，重试几次再判失败。
      // 授权真被拒时报的是 denied，不会命中这里，不会被重试掩盖。
      let res = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        res = await raw("browser_debug_tool", {
          name: "browser_evaluate",
          params: tabId ? { expression, tabId } : { expression },
          threadId: owner,
        });
        if (res?.ok || !String(res?.error ?? "").includes("no authorizable site yet")) break;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      if (!res?.ok) {
        // 把定靶页的当前状态一起打出来：blank / about:blank / 授权记录缺失
        // 在这条错误上长得一模一样，只有 state 能区分。
        let state = "";
        try {
          const probe = await raw("browser_debug_tool", {
            name: "browser_state",
            params: tabId ? { tabId } : {},
            threadId: owner,
          });
          state = String(probe?.value?.output ?? "");
        } catch {
          /* state 取不到就只报原错 */
        }
        throw new Error(
          `browser_evaluate failed（该 origin 的 evaluate 授权读回失效？）: ${res?.error ?? "unknown"}` +
            `\n--- tab=${tabId || "(default)"}\n${state.slice(0, 400)}`,
        );
      }
      return String(res.value?.output ?? "");
    };

    const pageTitle = await evaluate("document.title");
    if (!pageTitle.includes("Kova Browser E2E")) {
      throw new Error(`evaluate returned unexpected title: ${pageTitle}`);
    }
    out.steps.push("evaluate");

    const permission = await evaluate(
      'navigator.permissions.query({ name: "geolocation" }).then((p) => p.state)',
    );
    if (!permission.includes("denied")) {
      throw new Error(`geolocation should be denied by default, got: ${permission}`);
    }
    out.steps.push("permission-default-deny");

    // 自动化期间 alert/confirm **不弹任何原生框**：guest preload 同步问主进程，
    // 主进程直接代答（confirm → false），并把这件事记成 note 并进 state / 快照头部。
    // 这里用 CDP 可信点击（真 user activation）命中 Confirm，断言：
    //   1) 页面拿到 false（status 变 dismissed），而不是卡在模态上；
    //   2) 没有 pending dialog；
    //   3) state 里能看到 auto-dismissed 记录（模型不会误以为页面没弹窗）。
    const confirmRef = refFor(afterClickFull, "Confirm");
    if (!confirmRef) {
      throw new Error(`confirm button ref not found:\n${afterClickFull.slice(0, 800)}`);
    }
    const clickDialog = await raw("browser_debug_tool", {
      name: "browser_click",
      params: { ref: confirmRef, tabId: e2eTabId },
      threadId: owner,
    });
    if (!clickDialog?.ok) {
      throw new Error(`clicking Confirm failed: ${clickDialog?.error ?? "unknown"}`);
    }
    const peek = await tool("browser_state");
    if (peek.includes("dialog: confirm")) {
      throw new Error(`agent actions must not leave a native dialog open; state=${peek.slice(0, 400)}`);
    }
    // note 是"读取即清空"：动作自己的结果（快照头部）通常先把它消费掉，
    // 所以两个出口都要看——只要模型看不见就算失败。
    const clickOut = String(clickDialog?.value?.output ?? "");
    if (!clickOut.includes("auto-dismissed confirm") && !peek.includes("auto-dismissed confirm")) {
      throw new Error(
        `neither the click output nor browser_state notes the auto-dismissed confirm;\n` +
          `click=${clickOut.slice(0, 300)}\nstate=${peek.slice(0, 400)}`,
      );
    }
    const dismissed = await evaluate('document.getElementById("status").textContent');
    if (!dismissed.includes("dismissed")) {
      throw new Error(`confirm should return false during automation, page says: ${dismissed}`);
    }
    // 手动/模型显式处理路径仍在（prompt/beforeunload 会留在 CDP 上）：这里只断言
    // "没有 pending dialog 时给的是可读指引"，不再去 accept 一个不存在的弹窗。
    const noDialog = await raw("browser_debug_tool", {
      name: "browser_dialog",
      // 必须带 tabId：不带会落到默认页（可能是别的残留标签）的 CDP 状态上，
      // 报出来的就是 UnknownVizError 这种无关错误。
      params: { accept: true, tabId: e2eTabId },
      threadId: owner,
    });
    if (noDialog?.ok || !/(no JavaScript dialog|already gone|auto-dismissed)/i.test(String(noDialog?.error ?? ""))) {
      throw new Error(`browser_dialog should explain there is nothing to handle, got: ${JSON.stringify(noDialog)}`);
    }
    out.steps.push("dialog-auto-dismissed");

    // ---- 多标签 / 保活（P0 按会话保活 + P1 tab 定靶）----
    const tabsBefore = await tool("browser_tabs");
    const firstTabId = tabIds(tabsBefore)[0];
    if (!firstTabId) throw new Error(`browser_tabs did not list a tab:\n${tabsBefore}`);
    await tool("browser_open_tab", { url: fileUrl });
    const tabsAfter = await tool("browser_tabs");
    const secondTabId = tabIds(tabsAfter).find((id) => !tabIds(tabsBefore).includes(id));
    if (!secondTabId) throw new Error(`open_tab did not add a tab:\n${tabsAfter}`);
    if (tabIds(tabsAfter).length !== tabIds(tabsBefore).length + 1) {
      throw new Error(`tab count wrong after open:\n${tabsAfter}`);
    }

    // 两个 tab 是独立渲染环境：在 B 里写标记，A 里读不到
    const markerWrite = await evaluate('window.__kovaE2eMarker = "second-tab"; "written"', secondTabId);
    const markerRead = await evaluate('String(window.__kovaE2eMarker ?? "none")', firstTabId);
    if (!markerWrite.includes("written")) {
      throw new Error(`marker write failed: ${markerWrite}`);
    }
    if (!markerRead.includes("none")) {
      throw new Error(`tabs should be isolated, first tab saw: ${markerRead}`);
    }

    // 在非活动标签上直接定靶：不要求该 tab 正在显示
    await tool("browser_focus_tab", { tabId: firstTabId });
    const inactiveSnap = await tool("browser_snapshot", { tabId: secondTabId, full: true });
    if (!inactiveSnap.includes("Kova browser e2e")) {
      throw new Error(`inactive tab snapshot failed:\n${inactiveSnap.slice(0, 800)}`);
    }

    // 切走再切回：页面状态必须还在，说明 webview 没被卸载重载（用 evaluate 写的
    // 标记验证；evaluate 已是必跑项，这里不再留"没 evaluate 就降级"的分支）。
    await evaluate(
      'document.getElementById("status").textContent = "multi-tab"; "set"',
      firstTabId,
    );
    await tool("browser_focus_tab", { tabId: secondTabId });
    await tool("browser_focus_tab", { tabId: firstTabId });
    const backSnap = await tool("browser_snapshot", { tabId: firstTabId, full: true });
    if (!backSnap.includes("multi-tab")) {
      throw new Error(`tab state lost after switching away and back:\n${backSnap.slice(0, 800)}`);
    }

    // ---- 省略 tabId = 当前活动标签（回归：focusTabIn 优先复用 activeId）----
    // 断言意图：不传 tabId 的 browser_snapshot 必须落到"渲染端已激活的那个标签"，
    // 而不是随便挑一个已挂载的页。先在 B 里写一个独一无二的标记文本，聚焦 B 后
    // 不带 tabId 取快照必须看得见它；再聚焦回 A，同一次调用必须看不到它（看得到
    // A 的 multi-tab）。修复退化时（例如又按"第一个已挂载页"取），第一条就会失败。
    const ACTIVE_MARKER = "focused-tab-marker";
    const markerSet = await evaluate(
      `document.getElementById("status").textContent = ${JSON.stringify(ACTIVE_MARKER)}; "set"`,
      secondTabId,
    );
    if (!markerSet.includes("set")) {
      throw new Error(`active-tab marker write failed: ${markerSet}`);
    }
    await tool("browser_focus_tab", { tabId: secondTabId });
    const noTabSnapSecond = await tool("browser_snapshot", { full: true }, { noTabId: true });
    if (!noTabSnapSecond.includes(ACTIVE_MARKER)) {
      throw new Error(
        `browser_snapshot 不带 tabId 时没有落到活动标签（聚焦 ${secondTabId} 后应看到 ${ACTIVE_MARKER}）：\n` +
          `${noTabSnapSecond.slice(0, 800)}`,
      );
    }
    await tool("browser_focus_tab", { tabId: firstTabId });
    const noTabSnapFirst = await tool("browser_snapshot", { full: true }, { noTabId: true });
    if (noTabSnapFirst.includes(ACTIVE_MARKER)) {
      throw new Error(
        `browser_snapshot 不带 tabId 时仍取到了 ${secondTabId} 的内容（活动标签是 ${firstTabId}）：\n` +
          `${noTabSnapFirst.slice(0, 800)}`,
      );
    }
    if (!noTabSnapFirst.includes("multi-tab")) {
      throw new Error(
        `browser_snapshot 不带 tabId 时没有落到活动标签 ${firstTabId} 的内容：\n${noTabSnapFirst.slice(0, 800)}`,
      );
    }
    out.steps.push("default-target-active-tab");

    // 跨会话拿着别人的 tabId 定靶：必须被拒（不能串控）
    const foreign = await raw("browser_debug_tool", {
      name: "browser_snapshot",
      params: { tabId: secondTabId },
      threadId: "__e2e_foreign_conversation__",
    });
    if (foreign?.ok) {
      throw new Error("cross-conversation tabId must be rejected");
    }

    await tool("browser_close_tab", { tabId: secondTabId });
    const tabsClosed = await tool("browser_tabs");
    if (tabIds(tabsClosed).length !== tabIds(tabsBefore).length) {
      throw new Error(`close_tab did not remove the tab:\n${tabsClosed}`);
    }
    out.steps.push("multi-tab");

    // ---- 登录填表（P3b, fill-only）----
    // 断言意图：① 凭据按**当前页 origin** 取用，返回值只含 username 与 origin
    // （密码永不回传）；② 值真的进了页面（读回输入框 value）；③ 页面没有 http(s)
    // origin 时（file:// 夹具）必须**失败**并说清原因，不能悄悄塞进别的站点。
    const loginUrl = `${httpOrigin}/login`;
    await tool("browser_navigate", { url: loginUrl });
    await invoke("browser_debug_consent_set", {
      origin: httpOrigin,
      capability: "evaluate",
      decision: "allow",
    });
    // 只灌这一条测试凭据（走 safeStorage 加密 + 原子写，返回值只有 { ok: true }）
    await invoke("browser_debug_seed_login", {
      origin: httpOrigin,
      username: "e2e-user",
      password: "e2e-pass",
    });
    await tool("browser_wait_for", { selector: 'input[name="password"]' });
    const fillOutput = await tool("browser_fill_login");
    if (!fillOutput.includes("e2e-user")) {
      throw new Error(`browser_fill_login 输出里没有账号（应回报填了哪个账号）：\n${fillOutput}`);
    }
    if (!fillOutput.includes(httpOrigin)) {
      throw new Error(`browser_fill_login 输出里没有 origin（应回报在哪个站点填的）：\n${fillOutput}`);
    }
    if (fillOutput.includes("e2e-pass")) {
      throw new Error(`browser_fill_login 的输出里出现了密码明文（绝对不该回传）：\n${fillOutput}`);
    }
    const filledUser = (
      await evaluate(`document.querySelector('input[name="username"]').value`)
    ).trim();
    const filledPass = (
      await evaluate(`document.querySelector('input[name="password"]').value`)
    ).trim();
    if (filledUser !== "e2e-user") {
      throw new Error(`账号框的值不是 e2e-user，而是 "${filledUser}"（脚本没真注入？）`);
    }
    if (filledPass !== "e2e-pass") {
      throw new Error(`密码框的值不是 e2e-pass，而是 "${filledPass}"（脚本没真注入？）`);
    }
    // 负例：回到 file:// 夹具（没有 http(s) origin）再调 fill_login，必须失败。
    // 用 raw 断言而不是 tool：这条本来就期望 ok:false，抛错会把脚本带崩。
    await tool("browser_navigate", { url: fileUrl });
    const negative = await raw("browser_debug_tool", {
      name: "browser_fill_login",
      params: {},
      threadId: owner,
    });
    if (negative?.ok) {
      throw new Error(
        "browser_fill_login 在没有 http(s) origin 的页面上居然成功了（应拒绝并说明原因）",
      );
    }
    const negativeError = String(negative?.error ?? "");
    if (!/no http\(s\) origin/i.test(negativeError)) {
      throw new Error(
        `负例错误信息里看不到"没有 http(s) origin"：${negativeError || "（空）"}`,
      );
    }
    out.steps.push("fill-login");

    // ---- console / network ----
    // 断言意图：console 缓冲读取链路（页面 log → 主进程缓冲 → 工具输出）与 CDP
    // Network 采集（请求完成事件 → 条目）都要真的通。两者都断言独一无二的标记。
    await tool("browser_navigate", { url: loginUrl });
    await tool("browser_wait_for", { selector: 'input[name="password"]' });
    await evaluate(
      'console.log("e2e-console-marker");' +
        ' fetch("/ping").then((r) => r.json()).then(() => console.log("e2e-fetch-done"));' +
        ' "ok"',
    );
    // 抓取是异步的：给日志与网络事件约 1s 落地时间
    await sleep(1000);
    const consoleText = await tool("browser_console");
    if (!consoleText.includes("e2e-console-marker")) {
      throw new Error(`browser_console 输出里没有 e2e-console-marker：\n${consoleText.slice(0, 800)}`);
    }
    const networkText = await tool("browser_network");
    if (!networkText.includes(`127.0.0.1:${httpPort}/ping`)) {
      throw new Error(
        `browser_network 输出里没有 ${httpOrigin}/ping（CDP Network 采集没通？）：\n${networkText.slice(0, 800)}`,
      );
    }
    if (!networkText.includes("200")) {
      throw new Error(`browser_network 输出里看不到 200 状态码：\n${networkText.slice(0, 800)}`);
    }
    // 回到夹具页：后面的活页面截图与"页内查找 Kova"都按夹具页设计
    await tool("browser_navigate", { url: fileUrl });
    await tool("browser_wait_for", { text: "Kova browser e2e" });
    out.steps.push("console-network");

    const shot = await invoke("browser_debug_tool", {
      name: "browser_shot",
      params: { maxDim: 1200, format: "jpeg", quality: 80 },
      threadId: owner,
    });
    if (typeof shot?.base64 !== "string" || shot.base64.length < 1000) {
      throw new Error(`live screenshot missing payload: ${JSON.stringify(shot).slice(0, 200)}`);
    }
    // 空白守卫回归：夹具页有标题与按钮，缩到 32×32 后必然有明显色差。判据与主进程
    // looksBlankImage 同口径（与中心像素差 >36 的点占比），这里独立实现一遍，避免
    // 一个 bug 同时骗过两边。
    if (shot.blank === true) {
      throw new Error("live screenshot flagged blank by the host (page not rendered / tab hidden)");
    }
    const inkRatio = await (async () => {
      const img = new Image();
      img.src = `data:image/jpeg;base64,${shot.base64}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = 32;
      canvas.height = 32;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, 32, 32);
      const { data } = ctx.getImageData(0, 0, 32, 32);
      const mid = (16 * 32 + 16) * 4;
      let differing = 0;
      for (let i = 0; i < 32 * 32; i += 1) {
        const o = i * 4;
        const d =
          Math.abs(data[o] - data[mid]) +
          Math.abs(data[o + 1] - data[mid + 1]) +
          Math.abs(data[o + 2] - data[mid + 2]);
        if (d > 36) differing += 1;
      }
      return differing / (32 * 32);
    })();
    if (!(inkRatio > 0.005)) {
      throw new Error(`live screenshot looks like a solid frame (ink ratio ${inkRatio})`);
    }
    out.shot = { bytes: shot.bytes, width: shot.width, height: shot.height, inkRatio };
    out.steps.push("live-screenshot");

    out.ok = true;
    return out;
  }, { fileUrl, httpOrigin, httpPort });

  const toolbar = await runToolbarStage(page, { fileUrl });
  result.toolbar = toolbar;
  result.steps.push(...toolbar.steps);
} finally {
  // 收尾（含抛错路径）：只删自己灌的那条凭据——browser_clear_logins 会连用户已
  // 导入的真实密码一起清掉，绝不能在 E2E 里用。
  try {
    await page.evaluate(
      (origin) =>
        window.kovaHost.invoke("browser_debug_seed_login", {
          origin,
          username: "e2e-user",
          clear: true,
        }),
      httpOrigin,
    );
  } catch {
    /* 渲染进程已不可用：清理是尽力而为 */
  }
  await closeHttpServer();
  try {
    await browser.close();
  } catch {
    /* 断开失败不掩盖原始错误 */
  }
}

/* ------------------------------ 阶段二：工具栏 ------------------------------ */
/**
 * 工具栏（⋯ 菜单 / 查找条 / 缩放 / 截图入对话 / 打印入口）。
 *
 * 这一段必须用 playwright 的**真实点击**：菜单是 Base UI 的 popup，依赖 pointer
 * 事件；在 page.evaluate 里对 DOM 直接 dispatchEvent 打不开，也测不到真实行为。
 *
 * 断言意图：
 * - 查找：面板内 ⌘F 能开条、输入能驱动 webview.findInPage、命中计数回显 n/m；
 * - 缩放：菜单里的 +/− 真的把 getZoomFactor 改了（不是只改 React state）；
 * - 截图：capturePage 的产物进了对话输入框的附件（管线没断）；
 * - 打印：**只锁入口存在**——真打印会弹原生打印对话框并阻塞脚本，CDP 冒烟里
 *   无法自动化，所以这里只断言菜单项存在且未禁用。
 */
async function runToolbarStage(page, { fileUrl }) {
  const steps = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** 轮询到 fn 返回真值；超时抛错（失败信息带上 what，便于定位是谁没就绪） */
  const pollUntil = async (fn, what, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
      last = await fn();
      if (last) return last;
      await sleep(150);
    }
    throw new Error(`${what}（等待 ${timeout}ms 仍未就绪，最后一次读到的值：${JSON.stringify(last)}）`);
  };

  // 面板可见性：调试工具是按显式属主驱动的，UI 这边可能根本没给当前会话开面板。
  // 这里**显式带夹具 url**给当前会话开面板：无参只开一个空白标签，下面按"显示夹具页
  // 的可见 webview"定位会扑空（拿不到会话指针时是无害的 no-op，不会误导航别人的页）。
  await page
    .evaluate(
      (url) => window.kovaHost.invoke("browser_open_panel", { url }).catch(() => {}),
      fileUrl,
    )
    .catch(() => {});
  // 等面板真正挂出可见的 <webview>：这条命令是事件驱动 + 一帧渲染，立刻查会扑空
  await pollUntil(
    async () => (await page.locator("webview:visible").count()) > 0,
    "toolbar: browser pane is not visible（等不到可见的 <webview>：面板没展开或不属于当前会话）",
    10000,
  );

  // 定位"正在显示夹具页的那个 pane"并打标记：页面上可能同时挂着多个 pane（别的
  // 会话/别的标签），只按 testid 取会点错。标记落在 webview 的最近祖先上——
  // 那个祖先同时也是工具栏的容器（rootRef）。
  const paneInfo = await page.evaluate((fixtureUrl) => {
    const all = [...document.querySelectorAll("webview")];
    const seen = all.map((el) => {
      let url = "";
      try {
        url = el.getURL?.() ?? "";
      } catch {
        /* 未 attach */
      }
      const rect = el.getBoundingClientRect();
      const visible =
        rect.width > 0 &&
        rect.height > 0 &&
        getComputedStyle(el).visibility !== "hidden" &&
        getComputedStyle(el).display !== "none";
      return { url, visible };
    });
    document.querySelectorAll('[data-e2e-browser-pane="1"]').forEach((node) => {
      node.removeAttribute("data-e2e-browser-pane");
    });
    const target = all.find((el, i) => seen[i].visible && seen[i].url.startsWith(fixtureUrl));
    if (!target) return { marked: false, webviews: seen };
    let node = target.parentElement;
    let depth = 0;
    while (node && depth < 12 && !node.querySelector('[data-testid="browser-more"]')) {
      node = node.parentElement;
      depth += 1;
    }
    if (!node) return { marked: false, webviews: seen };
    node.setAttribute("data-e2e-browser-pane", "1");
    return { marked: true, webviews: seen };
  }, fileUrl);

  if (!paneInfo?.marked) {
    const detail = JSON.stringify(paneInfo?.webviews ?? []);
    throw new Error(
      `toolbar: browser pane is not visible（没有正在显示夹具页并可交互的 <webview>；` +
        `已挂载的 webview：${detail}。面板必须属于当前会话且处于展开状态）`,
    );
  }
  const PANE = '[data-e2e-browser-pane="1"]';
  /** 面板内部（工具栏触发按钮、查找条）——不在 portal 里，可按 pane 收窄 */
  const inPane = (testid) => `${PANE} [data-testid="${testid}"]`;
  /** 菜单项——Base UI 的 popup 走 Portal 挂到 body 之外，不在 pane 子树里，
   *  只能全局取；同一时刻只会有一个菜单打开，所以 `:visible` 就够唯一 */
  const menuItem = (testid) => page.locator(`[data-testid="${testid}"]:visible`).first();
  const paneVisibleCount = (testid) =>
    page.locator(`${inPane(testid)}:visible`).count();

  /** 菜单是 Base UI 的 popup：点条目会关掉它，点普通按钮不会。每次操作前确保开着 */
  const openMenu = async () => {
    if ((await page.locator('[data-testid="browser-zoom-in"]:visible').count()) > 0) return;
    await page.locator(`${inPane("browser-more")}:visible`).first().click();
    await pollUntil(
      async () => (await page.locator('[data-testid="browser-zoom-in"]:visible').count()) > 0,
      "toolbar: ⋯ 菜单没打开（browser-zoom-in 不可见）",
    );
  };
  /** webview 的真实缩放因子（Chromium 侧值，不是 React state） */
  const readZoom = () =>
    page.evaluate((selector) => {
      const el = document.querySelector(`${selector} webview`);
      if (!el) return null;
      try {
        return el.getZoomFactor();
      } catch {
        return null;
      }
    }, PANE);
  /** 对话输入框里的附件数量：优先数 chip（composer 附件），另留 blob 图片退路 */
  const countAttachments = () =>
    page.evaluate(() => ({
      chips: document.querySelectorAll('[data-testid="composer-attachment"]').length,
      blobs: document.querySelectorAll('img[src^="blob:"]').length,
    }));

  // ---- 查找：面板内 ⌘F 开条 → 输入 Kova → 计数 n/m 且总数 ≥ 1 ----
  // ⌘F 的处理把作用域收在"面板可见 + 焦点在面板内"（target 必须被 rootRef 包住），
  // 所以对面板内的 ⋯ 按钮派发合成 keydown。
  await page.evaluate((selector) => {
    const target = document.querySelector(`${selector} [data-testid="browser-more"]`);
    if (!target) throw new Error("browser-more 不存在：面板结构变了？");
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true, cancelable: true }),
    );
  }, PANE);
  await pollUntil(
    async () => (await paneVisibleCount("browser-find-input")) > 0,
    "toolbar: ⌘F 没打开查找条（keydown 没在面板作用域里被接住）",
  );
  // 原生 setter + input 事件：React 受控输入必须走这条，直接 fill 有时不触发 onChange
  await page.locator(`${inPane("browser-find-input")}:visible`).first().evaluate((el) => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    if (setter) setter.call(el, "Kova");
    else el.value = "Kova";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const findCount = await pollUntil(async () => {
    const text = (
      (await page.evaluate(
        (selector) => document.querySelector(selector)?.textContent ?? "",
        inPane("browser-find-count"),
      )) ?? ""
    ).trim();
    const m = text.match(/(\d+)\s*\/\s*(\d+)/);
    if (!m) return null;
    return Number(m[2]) >= 1 ? text : null;
  }, "toolbar: 查找计数没有变成 n/m 或命中数为 0（webview.findInPage 没生效？）");
  steps.push("toolbar-find");

  // ---- 缩放：菜单 + 号 → 真实 zoom > 1；重置 → 回到 1 ----
  await openMenu();
  await menuItem("browser-zoom-in").click();
  const zoomedIn = await pollUntil(async () => {
    const value = await readZoom();
    return typeof value === "number" && value > 1 ? value : null;
  }, "toolbar: 点 + 后 webview 的 getZoomFactor 没有大于 1（缩放没落到页面上）");
  // 菜单可能因上一次点击关闭：点重置前再确保打开
  await openMenu();
  await menuItem("browser-zoom-reset").click();
  await pollUntil(async () => {
    const value = await readZoom();
    return typeof value === "number" && Math.abs(value - 1) < 0.001 ? value : null;
  }, "toolbar: 点重置后 webview 的 getZoomFactor 没有回到 1");
  steps.push("toolbar-zoom");

  // ---- 截图入对话：capturePage 的产物必须变成输入框里的附件 ----
  const beforeAttachments = await countAttachments();
  await openMenu();
  await menuItem("browser-capture").click();
  const afterAttachments = await pollUntil(async () => {
    const now = await countAttachments();
    return now.chips > beforeAttachments.chips || now.blobs > beforeAttachments.blobs
      ? now
      : null;
  }, `toolbar: 截图没有进对话输入框的附件（前后 chip ${beforeAttachments.chips}/${beforeAttachments.blobs} 没变）`);
  steps.push("toolbar-capture");

  // ---- 打印：只锁入口存在（真实打印对话框无法在 CDP 冒烟里自动化）----
  await openMenu();
  const printCount = await page.locator('[data-testid="browser-print"]:visible').count();
  if (printCount !== 1) {
    throw new Error(`toolbar: 打印入口不可见或不唯一（菜单里应只有一项 browser-print，实际 ${printCount}）`);
  }
  const printDisabled = await menuItem("browser-print").getAttribute("aria-disabled");
  if (printDisabled === "true") {
    throw new Error("toolbar: 打印入口被禁用（aria-disabled=true），入口应始终可点");
  }
  // 收尾：把菜单关掉，别把浮层留在后续操作里
  await page.keyboard.press("Escape").catch(() => {});
  steps.push("toolbar-print-entry");

  return { steps, zoomedIn, attachments: afterAttachments, findCount };
}

console.log(JSON.stringify(result, null, 2));
if (!result?.ok) process.exit(1);
