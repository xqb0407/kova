/**
 * 浏览器驱动工具（browser_navigate / browser_snapshot / browser_click /
 * browser_type / browser_scroll / browser_back）：schema 留本侧，执行经
 * hostdb（hostToolCall）转发到 Electron 主进程 `apps/electron/main/browser.ts`，
 * 由它驱动渲染端按会话保活挂载的 `<webview>` 面板页——不是 Rust 宿主，也不是
 * unstable 多 webview；控制回路全部走 hostdb，不经过前端中转。
 * 每个动作的结果都带渲染后的页面快照（可交互树 + ref），模型按 ref 决策下一步，
 * 无需单独再取快照。
 * 动作开始时顺带发 data-panelOpen chunk：渲染端把浏览器 tab 落进**属主会话**
 * 的标签桶并保活挂载（后台会话静默落桶，不抢用户当前视线；只有属主=当前显示
 * 会话时才展开面板）。
 * 快照 ref 由 `role|name|selector` 哈希派生，**跨快照稳定**：同一元素在两次快照
 * 里 ref 不变（增量 diff 依赖这一点），只有元素被替换/移除才 stale（宿主报错，
 * 让模型重新快照）。
 * 设置开关（browser-config.ts，get/set_browser 协议）：buildTools 按开关条件
 * 注册（总开关关→本组全部不注入；pixelShot 关→browser_shot 不注入），设置
 * 变更时重建活会话工具表；execute 内仍实时门控作第二道防线。
 */
import { arr, bool, num, obj as rawObj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { hostToolCall } from "../storage/hostdb";
import { sendEventChunk } from "../protocol/stream";
import { sessionForThread } from "../sessions/pending-interactions";
import { getBrowserConfig } from "./browser-config";

const LABELS: Record<string, string> = {
  browser_navigate: "Browser Navigate",
  browser_tabs: "Browser Tabs",
  browser_open_tab: "Browser Open Tab",
  browser_close_tab: "Browser Close Tab",
  browser_focus_tab: "Browser Focus Tab",
  browser_snapshot: "Browser Snapshot",
  browser_resize: "Browser Resize",
  browser_click: "Browser Click",
  browser_type: "Browser Type",
  browser_press: "Browser Press",
  browser_hover: "Browser Hover",
  browser_scroll: "Browser Scroll",
  browser_select: "Browser Select",
  browser_check: "Browser Check",
  browser_drag: "Browser Drag",
  browser_evaluate: "Browser Evaluate",
  browser_inject_css: "Browser Inject CSS",
  browser_wait_for: "Browser Wait For",
  browser_state: "Browser State",
  browser_console: "Browser Console",
  browser_network: "Browser Network",
  browser_fill_login: "Browser Fill Login",
  browser_dialog: "Browser Dialog",
  browser_back: "Browser Back",
  browser_forward: "Browser Forward",
  browser_reload: "Browser Reload",
  browser_shot: "Browser Screenshot",
};

/** 标签层工具：它们自己经主进程 browser:tab-op 驱动建/关/激活，不走
 *  data-panelOpen（否则 open_tab 会被前端按「同型复用」顶成同一个标签） */
const TAB_TOOLS = new Set([
  "browser_tabs",
  "browser_open_tab",
  "browser_close_tab",
  "browser_focus_tab",
]);

/** 与 tools.ts textResult 同形（AgentToolResult.details 必填） */
const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
});

/**
 * 动作类工具统一的「目标标签」可选参数：省略 = 该会话当前激活的浏览器标签。
 * ref 与标签绑定，但跨标签用同一个 ref **不一定报错**——ref 由 `role|name|selector`
 * 派生，两个结构相同的页面会命出同一个 ref，于是"点到了错误元素"却一切正常。
 * 描述里必须说清，否则模型会拿着 A 标签的 ref 去点 B 标签。
 */
const withTab = <const P extends Parameters<typeof rawObj>[0]>(properties: P) =>
  rawObj({
    ...properties,
    tabId: opt(
      str({
        description:
          "Target browser tab id (from browser_tabs). Omit to use this conversation's active tab. " +
          "Refs are per tab: a ref is a hash of role|name|selector, so two structurally identical " +
          "pages can produce the same ref — a ref from another tab will not be rejected, it may " +
          "silently hit a different element. Pass tabId whenever you act.",
      }),
    ),
  });

/** 本文件所有动作工具的 schema 都自动带 tabId；标签工具本身仍用 rawObj 精确表达 */
const obj = withTab;

function browserTool(
  name: string,
  threadId: string,
  description: string,
  parameters: AgentTool["parameters"],
  /** 该工具受哪个子开关管；不传则跟 enabled 总开关 */
  subSwitch?: "pixelShot",
): AgentTool {
  return {
    name,
    label: LABELS[name] ?? name,
    description,
    parameters,
    execute: async (_id, params, signal) => {
      // 设置门控（execute 实时读，第二道防线）：即使工具表重建前被调，
      // 关闭的开关也婉拒并给替代路径（下一轮工具表即不再包含本工具）
      const cfg = getBrowserConfig();
      if (subSwitch && !cfg[subSwitch]) {
        return textResult(
          subSwitch === "pixelShot"
            ? "Page screenshots are disabled in Settings (设置 → 浏览器 → 像素截图). " +
                "Do not retry; the DOM tools still work, but you cannot see canvas/WebGL " +
                "pixels. Report what the snapshot says instead of guessing at the picture."
            : "This capability is disabled in Settings.",
        );
      }
      if (!cfg.enabled && subSwitch !== "pixelShot") {
        return textResult(
          "Browser tools are disabled in Settings (设置 → 浏览器 → 浏览器驱动). " +
            "Do not retry; use WebFetch for read-only page content instead.",
        );
      }
      if (!TAB_TOOLS.has(name)) {
        // 面板唤起：按属主会话落桶并保活挂载（无 tab 则新开）；navigate 带 url 直达，
        // 指定 tabId 时让前端激活那个标签（而不是复写当前活动标签）。
        // url 只认 browser_navigate：前端拿到 url 就会导航当前标签，而其余工具带的
        // url 另有含义、不该碰面板——browser_shot { url } 是在临时窗口拍照（面板页面
        // 原样不动），browser_fill_login 之类即使被塞了 url 也不该把用户正看的页面顶走。
        const p = params as { url?: unknown; tabId?: unknown };
        const url =
          name === "browser_navigate" && typeof p?.url === "string" ? p.url : undefined;
        const targetTab = typeof p?.tabId === "string" && p.tabId ? p.tabId : undefined;
        // 第三参带上属主 sessionId：缺它时前端按「当前显示会话」兜底落桶——
        // 后台会话的浏览器会错开在用户正看的会话里
        sendEventChunk(threadId, {
          type: "data-panelOpen",
          data: {
            type: "browser",
            ...(url ? { url } : {}),
            ...(targetTab ? { tabId: targetTab } : {}),
          },
        }, sessionForThread(threadId));
      }
      const data = await hostToolCall(
        name,
        "",
        params as Record<string, unknown>,
        signal ?? undefined,
        threadId,
      );
      // browser_shot 的成功信封是 {base64, mimeType, bytes, width, height, url}
      // ——**没有 output 字段**（Rust browser_shot.rs 只回图片载荷）。早先这里
      // 无条件 textResult(data.output)，于是 data.output 为 undefined，写进转录
      // 的是 {type:"text", text:undefined}，JSON 序列化后变成没有 text 字段的
      // 裸块：下一轮请求前 pi-ai 的上下文估算（estimate.js 的 block.text.length）
      // 直接抛 TypeError，整条会话从此每轮都起不来。像素照必须走 image 块，
      // 与 screenshot-tool.ts 同形。
      if (typeof data.base64 === "string" && typeof data.mimeType === "string") {
        const sizeNote =
          typeof data.width === "number" &&
          typeof data.height === "number" &&
          data.width > 0 &&
          data.height > 0
            ? `${data.width}×${data.height}, `
            : "";
        const kb =
          typeof data.bytes === "number"
            ? `${Math.max(1, Math.round(data.bytes / 1024))} KB`
            : "未知大小";
        // 空白帧（隐藏标签/页面未渲染）：宿主重拍后仍是纯色才标记。不把白图当
        // 页面交给模型——否则它会据"白屏"下结论，或反复重截。
        const blankNote =
          data.blank === true
            ? "（疑似空白帧：该标签可能不可见或页面尚未渲染。先 browser_state 确认 URL，" +
              "必要时 focus 到该标签再重截，别据此判断页面内容）"
            : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `页面像素照（${sizeNote}JPEG ${kb}）${blankNote}`,
            },
            {
              type: "image" as const,
              data: data.base64,
              mimeType: data.mimeType,
            },
          ],
          details: { bytes: data.bytes, ...(data.blank === true ? { blank: true } : {}) },
        };
      }
      // 非图片工具的正常文本回程；宿主信封异常（缺 output）时兜底为可读文本，
      // 绝不让 undefined 进 text 块——畸形块会毒死后续每一轮请求。
      if (typeof data.output === "string") return textResult(data.output);
      return textResult(
        `host tool "${name}" returned no readable output ` +
          `(fields: ${Object.keys(data).join(", ") || "none"}). ` +
          `The call may have succeeded but its result was not delivered. ` +
          `Do not retry blindly — verify the current state first.`,
      );
    },
  };
}

export function buildBrowserTools(threadId: string): AgentTool[] {
  // pixelShot 关闭时 browser_shot 不进工具表，描述里也不能再教模型去调它
  const pixelShot = getBrowserConfig().pixelShot;
  return [
    browserTool(
      "browser_navigate",
      threadId,
      "Drive the built-in browser panel (the one the user can see) to a URL and return a " +
        "structured DOM snapshot of the rendered page. Workflow: browser_navigate → read the " +
        "snapshot → act on elements by ref (browser_click / browser_type); every action returns " +
        "a fresh snapshot (usually just the delta against the previous one). Refs are stable " +
        "across snapshots: the same element keeps its ref from one snapshot to the next, so a " +
        "ref you already have still works; it only becomes stale when that element is replaced " +
        "or removed from the page — then the call reports a stale ref and you take a new " +
        "snapshot. Redirects (http→https, login pages) are normal results; the output notes the " +
        "final URL. If the snapshot comes " +
        "back empty, the page draws with canvas/WebGL and has no accessible elements — that is " +
        "a real answer, not a failure. " +
        (pixelShot
          ? "Call browser_shot to see the picture instead of re-running the snapshot."
          : "Report that it has no accessible elements instead of claiming the page is blank.") +
        " Console/network/evaluate/fill_login and the other extended tools are not in your " +
        "tool list until use_skill loads the control-browser skill; load it when the task needs them.",
      obj({
        url: str({
          description:
            "Absolute URL to navigate to: http(s)://… or file:///absolute/path.html for a " +
            "local file inside the workspace",
        }),
      }),
    ),
    browserTool(
      "browser_tabs",
      threadId,
      "List the browser tabs of this conversation: tabId, url, title, which one is active, and " +
        "whether it is currently mounted. Use it when a conversation drives more than one page, " +
        "then pass tabId to any action tool to target a specific tab (omit tabId to use the " +
        "active tab). Tabs of other conversations are invisible and unusable here.",
      rawObj({}),
    ),
    browserTool(
      "browser_open_tab",
      threadId,
      "Open a new browser tab in this conversation (optionally at a URL) and return the updated " +
        "tab list. Use it to work on two pages in parallel (e.g. read docs in one tab, fill a form " +
        "in another) — tabs run independently, so a page that keeps polling does not block the " +
        "other. Opening a tab does not steal the user's attention when this conversation is not " +
        "the one on screen.",
      rawObj({
        url: opt(
          str({
            description:
              "Absolute URL to open in the new tab (http(s)://… or a workspace file:/// path). " +
              "Omit for a blank tab.",
          }),
        ),
      }),
    ),
    browserTool(
      "browser_close_tab",
      threadId,
      "Close one browser tab of this conversation by tabId and return the remaining tabs. " +
        "Closing releases the page (and its login state in memory); use browser_tabs to get ids.",
      rawObj({
        tabId: str({ description: "Tab id from browser_tabs" }),
      }),
    ),
    browserTool(
      "browser_focus_tab",
      threadId,
      "Make one browser tab of this conversation the active one (the tab the user sees when " +
        "they look at this conversation, and the default target of action tools without tabId). " +
        "Use it before a sequence of actions on a tab so the user can follow along.",
      rawObj({
        tabId: str({ description: "Tab id from browser_tabs" }),
      }),
    ),
    browserTool(
      "browser_snapshot",
      threadId,
      "Capture the built-in browser's current page as a structured DOM snapshot. Interactive " +
        "elements carry [ref=eHASH], their accessible name, current value/checked/disabled state " +
        "and a CSS selector; use refs with browser_click / browser_type. Refs are stable across " +
        "snapshots of the same element, so a ref taken earlier still works while the element " +
        "exists. Every action already returns a snapshot: after the first one you get a **delta** " +
        "(added / removed / changed only) to keep the context small — pass full: true to force the " +
        "complete tree. Open shadow DOM is included, and so are iframes — cross-origin ones too: " +
        "their elements carry refs like [ref=f12:eHASH] whose prefix names the iframe (and its " +
        "URL) listed in the header. Ref-based actions work inside those frames as well; " +
        "coordinate-based actions (x/y click, hover, drag) degrade inside a cross-origin frame, " +
        "so prefer refs there. " +
        "An empty snapshot " +
        "means the page is drawn with canvas" +
        (pixelShot
          ? " — use browser_shot to see it."
          : " and has no accessible elements."),
      obj({
        full: opt(
          bool({
            description:
              "Return the complete interactive tree instead of the delta against the previous snapshot",
          }),
        ),
      }),
    ),
    browserTool(
      "browser_resize",
      threadId,
      "Switch the built-in browser's viewport size (responsive checking). Pass width+height in CSS px " +
        "(e.g. 1280x800 desktop, 768x1024 tablet, 375x812 mobile) to pin a fixed viewport, or no args " +
        "to fill the panel again. Returns a fresh snapshot of the reflowed page.",
      obj({
        width: opt(num({ description: "Viewport width in CSS px" })),
        height: opt(num({ description: "Viewport height in CSS px" })),
        fill: opt(
          bool({ description: "Reset to fill the panel (default when width/height omitted)" }),
        ),
      }),
    ),
    browserTool(
      "browser_click",
      threadId,
      "Click an element in the built-in browser by ref (from the latest snapshot) or by viewport " +
        "coordinates, then return a fresh snapshot after the page settles. Ref clicks use the " +
        "page's own click semantics with user activation (dialogs, React/Vue handlers and link " +
        "navigation all work); coordinate clicks use trusted CDP input. Refs are invalidated by " +
        "page changes — if it reports a stale ref, take a new browser_snapshot.",
      obj({
        ref: opt(
          str({ description: "Element ref from the latest snapshot, e.g. \"e12\"" }),
        ),
        x: opt(num({ description: "Viewport x (CSS px) when ref is omitted" })),
        y: opt(num({ description: "Viewport y (CSS px) when ref is omitted" })),
        button: opt(
          str({ description: "left | right | middle (default left)" }),
        ),
        doubleClick: opt(bool({ description: "Double click (default false)" })),
        modifiers: opt(
          arr(
            str({
              description: "Alt | Control | ControlOrMeta | Meta | Shift",
            }),
          ),
        ),
      }),
    ),
    browserTool(
      "browser_type",
      threadId,
      "Type text into an input/textarea/contenteditable element in the built-in browser by ref " +
        "(replaces existing text) and return a fresh snapshot. Writes through the page's editing " +
        "pipeline (input events fire, so React/Vue controlled inputs update) and works with CJK. " +
        "Set submit to press Enter afterwards (submits the surrounding form).",
      obj({
        ref: str({ description: "Element ref from the latest snapshot, e.g. \"e3\"" }),
        text: str({ description: "Text to type (replaces current value)" }),
        submit: opt(
          bool({ description: "Press Enter after typing (default false)" }),
        ),
      }),
    ),
    browserTool(
      "browser_press",
      threadId,
      "Press a key or key combination in the built-in browser (Enter, Tab, Escape, arrows, single " +
        "characters, or combinations with modifiers). Keyboard focus is moved into the page first, " +
        "so the key lands in the page rather than in the app's own inputs. Optionally focus an " +
        "element by ref first. Returns a fresh snapshot.",
      obj({
        key: str({ description: "Key name, e.g. Enter, Tab, Escape, a, ArrowDown" }),
        ref: opt(
          str({ description: "Optional element ref to click/focus before pressing" }),
        ),
        modifiers: opt(
          arr(
            str({ description: "Alt | Control | ControlOrMeta | Meta | Shift" }),
          ),
        ),
      }),
    ),
    browserTool(
      "browser_hover",
      threadId,
      "Move the mouse over an element (ref) or viewport coordinates to trigger hover states " +
        "(menus, tooltips). Returns a fresh snapshot.",
      obj({
        ref: opt(str({ description: "Element ref from the latest snapshot" })),
        x: opt(num({ description: "Viewport x when ref is omitted" })),
        y: opt(num({ description: "Viewport y when ref is omitted" })),
        modifiers: opt(
          arr(str({ description: "Alt | Control | ControlOrMeta | Meta | Shift" })),
        ),
      }),
    ),
    browserTool(
      "browser_scroll",
      threadId,
      "Scroll the page or a scrollable element and return a fresh snapshot. With a ref, scrolls from " +
        "that element's center (works for inner scroll containers). Without a ref, scrolls the page " +
        "at the viewport center. Use direction+amount or explicit deltaX/deltaY.",
      obj({
        direction: opt(
          str({ description: "up | down | top | bottom (default down)" }),
        ),
        amount: opt(
          num({ description: "Pixels for up/down (default 600)" }),
        ),
        ref: opt(
          str({ description: "Optional element ref whose center receives the wheel" }),
        ),
        x: opt(num({ description: "Wheel x (CSS px) when ref is omitted" })),
        y: opt(num({ description: "Wheel y (CSS px) when ref is omitted" })),
        deltaX: opt(num({ description: "Raw horizontal wheel delta" })),
        deltaY: opt(num({ description: "Raw vertical wheel delta" })),
      }),
    ),
    browserTool(
      "browser_select",
      threadId,
      "Select one or more options in a <select> element by ref. Values match option value or visible " +
        "text. Returns a fresh snapshot.",
      obj({
        ref: str({ description: "Ref of the <select> element" }),
        values: arr(str({ description: "Option value or visible text" })),
      }),
    ),
    browserTool(
      "browser_check",
      threadId,
      "Set a checkbox or radio button to checked/unchecked by ref (default checked=true). Returns a " +
        "fresh snapshot.",
      obj({
        ref: str({ description: "Ref of the checkbox/radio" }),
        checked: opt(
          bool({ description: "Desired state (default true)" }),
        ),
      }),
    ),
    browserTool(
      "browser_drag",
      threadId,
      "Drag from one element/point to another using trusted mouse events (sliders, kanban boards, " +
        "map widgets). Use fromRef/toRef or from/to {x,y} viewport coordinates; both endpoints " +
        "must be visible in the current viewport (scroll first if needed). Returns a fresh " +
        "snapshot.",
      obj({
        fromRef: opt(str({ description: "Source element ref" })),
        toRef: opt(str({ description: "Target element ref" })),
        from: opt(
          obj({
            x: num({ description: "Start x (CSS px)" }),
            y: num({ description: "Start y (CSS px)" }),
          }),
        ),
        to: opt(
          obj({
            x: num({ description: "End x (CSS px)" }),
            y: num({ description: "End y (CSS px)" }),
          }),
        ),
        modifiers: opt(
          arr(str({ description: "Alt | Control | ControlOrMeta | Meta | Shift" })),
        ),
      }),
    ),
    browserTool(
      "browser_evaluate",
      threadId,
      "Evaluate a JavaScript expression in the page's main world and return its JSON-serializable " +
        "value. Runs in the web page only (no Node, no app APIs). Use it to read runtime state that " +
        "the snapshot does not expose (localStorage, JS variables, computed values), or to drive " +
        "flows that need user activation — e.g. `el.click()` on a button that opens a confirm/alert. " +
        "NOTE: alert()/confirm() do not open a window while you drive the page — the host answers " +
        "them itself (confirm gets false) and records a `note:` in browser_state, so a dismissed " +
        "dialog is a real answer, not a failure. " +
        "Never use it to read passwords, cookies or tokens out of a page — logins are filled by " +
        "browser_fill_login and secrets must stay out of the conversation.",
      obj({
        expression: str({
          description: "JavaScript expression; promises are awaited, result must be JSON-serializable",
        }),
      }),
    ),
    browserTool(
      "browser_inject_css",
      threadId,
      "Apply CSS to the page you are driving (styling only: no JavaScript runs, and it is " +
        "not the same as browser_evaluate — this one needs no site authorization). Use it to " +
        "restyle a page the user asked you to change: dark mode, bigger text, hide ads or " +
        "chrome, widen a container. The sheet is injected with user origin so it beats the " +
        "page's own rules, and it survives navigation in this tab until you clear it. Reusing " +
        "the same id replaces that sheet instead of stacking another one. " +
        "Accepted CSS is deliberately narrow: `@import`, backslash escapes, image-set(), and any " +
        "url() other than data: urls / #fragment references are rejected, so injected styles " +
        "cannot make the page fetch or exfiltrate anything. " +
        "Never use it to mask, move or fake real controls so the user clicks something else — " +
        "that is deception, not styling. Check the result with browser_shot.",
      obj({
        css: opt(
          str({
            description:
              "CSS text to inject (e.g. `body{background:#111;color:#eee}`). Omit only with clear:true",
          }),
        ),
        id: opt(
          str({
            description:
              "Name of this sheet (default \"default\"). Reusing an id replaces that sheet; " +
              "with clear:true an id clears just that one, omitting it clears all",
          }),
        ),
        clear: opt(
          bool({
            description: "Remove injected CSS instead of adding it (default false)",
          }),
        ),
      }),
    ),
    browserTool(
      "browser_wait_for",
      threadId,
      "Wait until a selector appears, visible text appears, or text disappears (first condition " +
        "wins), then return a fresh snapshot. Default timeout 10s, max 30s.",
      obj({
        selector: opt(str({ description: "CSS selector to wait for" })),
        text: opt(str({ description: "Visible page text to wait for" })),
        textGone: opt(
          str({ description: "Visible page text that should disappear" }),
        ),
        timeoutMs: opt(
          num({ description: "Timeout in ms (500-30000, default 10000)" }),
        ),
      }),
    ),
    browserTool(
      "browser_state",
      threadId,
      "Read lightweight page state without a full snapshot: url, title, canGoBack/canGoForward, " +
        "scroll position, viewport size, and whether a JavaScript dialog is currently open.",
      obj({}),
    ),
    browserTool(
      "browser_console",
      threadId,
      "Read console messages captured from the page: JS errors, warnings and logs the DOM " +
        "snapshot cannot show. Newest last; filter by level. The buffer keeps the recent ~300 " +
        "messages of the current page and is cleared on navigation, so read it after the action " +
        "that misbehaved rather than at the end of a long flow. Pass clear:true to reset it.",
      obj({
        level: opt(str({ description: "error | warning | info | debug | all (default all)" })),
        limit: opt(num({ description: "How many newest messages to return (1-200, default 40)" })),
        clear: opt(bool({ description: "Clear the buffer after reading (default false)" })),
      }),
    ),
    browserTool(
      "browser_network",
      threadId,
      "Read a summary of the page's network requests: method, URL, status, duration and failure " +
        "reason (bodies and headers are deliberately not captured). Use filter failed to see " +
        "broken API calls, xhr for Fetch/XHR only, all for everything. Recording covers requests " +
        "made while the page is being driven; browser_reload then read it to capture a full page " +
        "load. Pass clear:true to reset the buffer.",
      obj({
        filter: opt(str({ description: "failed | xhr | all (default all)" })),
        limit: opt(num({ description: "How many newest requests to return (1-100, default 30)" })),
        clear: opt(bool({ description: "Clear the buffer after reading (default false)" })),
      }),
    ),
    browserTool(
      "browser_fill_login",
      threadId,
      "Fill the login form on the current page with a credential the user imported from their " +
        "browser (fill-only). It does run a fill script inside the page, but only with credentials " +
        "saved for that page's exact current origin — nothing you pass can point it at another " +
        "site. The password is never returned to you: it is injected into the page only, and you " +
        "get back which account was filled plus what to do next. Submit with " +
        "browser_click / browser_press afterwards; never read the password field back with " +
        "browser_evaluate. If nothing is saved for this site, ask the user to import or sign in " +
        "manually — do not guess credentials.",
      obj({
        username: opt(
          str({
            description: "Pick this saved account when the site has several (default: most recent)",
          }),
        ),
      }),
    ),
    browserTool(
      "browser_dialog",
      threadId,
      "Accept or dismiss a JavaScript dialog that is still blocking the page (prompt / " +
        "beforeunload / HTTP auth). alert() and confirm() are NOT left open during agent " +
        "actions — the host answers them itself (confirm gets false) and reports a note in " +
        "browser_state, so there is nothing to handle for those. For prompt, pass the text " +
        "pass promptText. Returns a fresh snapshot when possible.",
      obj({
        accept: bool({ description: "true = accept/OK, false = dismiss/cancel" }),
        promptText: opt(
          str({ description: "Text to enter for prompt() dialogs" }),
        ),
      }),
    ),
    browserTool(
      "browser_back",
      threadId,
      "Go back one page in the built-in browser's history and return a fresh snapshot.",
      obj({}),
    ),
    browserTool(
      "browser_forward",
      threadId,
      "Go forward one page in the built-in browser's history and return a fresh snapshot.",
      obj({}),
    ),
    browserTool(
      "browser_reload",
      threadId,
      "Reload the built-in browser's current page and return a fresh snapshot.",
      obj({}),
    ),
    // 相机：不是第二个浏览器。webview 才是工作面，这里只按它当前的 URL 拍一张。
    browserTool(
      "browser_shot",
      threadId,
      "Screenshot the built-in browser's current page as an image you can see in the result. " +
        "By default it captures the live panel page (same login state, same scroll position) " +
        "without navigating. Use it when the snapshot is empty or too thin to answer the " +
        "question: canvas/WebGL scenes, charts, maps, video frames, or 'what does this actually " +
        "look like'. Takes about a second, so don't call it in a loop. Pass url to photograph a " +
        "specific page in a throwaway window instead (does not touch the panel) — required if " +
        "the panel has not navigated yet.",
      obj({
        url: opt(
          str({
            description:
              "Absolute URL to photograph. Omit to use the panel's current page. Accepts " +
              "file:///absolute/path.html only for files inside the workspace.",
          }),
        ),
        maxDim: opt(
          num({ description: "Longest edge in pixels (320-7680, default 1920)" }),
        ),
        quality: opt(
          num({ description: "JPEG quality 30-100 (default 80; lower = smaller)" }),
        ),
        format: opt(
          str({
            description: "jpeg (default) or png. Live panel capture only (ignored with url)",
          }),
        ),
        fullPage: opt(
          bool({
            description: "Capture the whole scrollable page (default false; live panel capture only)",
          }),
        ),
        ref: opt(
          str({
            description: "Capture only this element (ref from the latest snapshot; live panel capture only)",
          }),
        ),
        clip: opt(
          obj({
            x: num({ description: "Document x (CSS px)" }),
            y: num({ description: "Document y (CSS px)" }),
            width: num({ description: "Width (CSS px)" }),
            height: num({ description: "Height (CSS px)" }),
          }),
        ),
      }),
      "pixelShot",
    ),
  ];
}
