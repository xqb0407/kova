"use client";

import {
  type ComponentProps,
  createContext,
  useCallback,
  useContext,
  useEffect,
  Fragment,
  type FC,
  isValidElement,
  memo,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import {
  parseLocalFileHref,
  projectMarkdownForCitations,
} from "@/lib/panels/preview-cards";
import { fsOpen } from "@/lib/workspace/fs";
import {
  splitFrontmatter,
  type FrontmatterValue,
} from "@/lib/markdown/markdown-frontmatter";
import { createHighlightQueue } from "@/lib/markdown/highlight-queue";
import { useAuiState } from "@assistant-ui/react";
import {
  DEFAULT_SHIKI_THEME,
  tailBoundedRemend,
} from "@assistant-ui/react-streamdown";
import {
  CodeBlock,
  defaultComponents,
  Streamdown,
  type CustomRenderer,
  type PluginConfig,
} from "streamdown";
import type { CodeHighlighterPlugin } from "@streamdown/code";
import { openExternal } from "@/lib/external-link";
import { SiteIcon } from "@/components/custom-ui/site-icon";
import {
  getCurrentPanelThreadId,
  openOrFocusFileTab,
  openPanelTabFor,
} from "@/lib/panels/panel-tabs";
import { isAgentPanelOpenable } from "@/lib/panels/panel-availability";
import {
  parseKnowledgeHref,
  requestOpenLibraryFile,
} from "@/lib/workspace/knowledge-link";
import { getWorkspace } from "@/lib/workspace/workspace-store";
import { FileTextIcon, LibraryIcon } from "lucide-react";
// animated 词级入场动画的 keyframes（streamdown 包根自带的纯 CSS，不走 Tailwind）
import "streamdown/styles.css";
import "@/app/styles/markdown.css";

/**
 * renderers 是 streamdown 原生的按围栏语言注册自定义渲染的机制。
 * 注意：@assistant-ui/react-streamdown 的 StreamdownTextPrimitive 在归一化
 * plugins 时只认 code/math/cjk/mermaid 四个键、会丢弃 renderers（0.3.13 为
 * 最新版仍如此），所以消息流分支改用下方 StreamdownPart 直连原生 Streamdown。
 */
type LazyPlugins = {
  shared: PluginConfig;
  streaming: PluginConfig;
};

let pluginsPromise: Promise<LazyPlugins> | null = null;

/** 单块代码超过该规模不再上色：Shiki 整块同步高亮在弱机上是秒级长任务，
 *  长会话里一次大文件输出（bash cat / 全文 write 回显）足以把界面冻住。
 *  按行数与字节数双阈——一行超长 base64 也要挡住。纯文本渲染更稳，
 *  复制/搜索能力不受影响 */
const MAX_HIGHLIGHT_LINES = 800;
const MAX_HIGHLIGHT_BYTES = 64 * 1024;

/** 主题名归一（与 @streamdown/code 的缓存键同构）：字符串直接用，对象取 name */
const themeKey = (theme: unknown): string => {
  if (typeof theme === "string") return theme;
  const name = (theme as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" ? name : "custom";
};

/** 已加载插件：历史会话切换时同步命中，避免"先纯文本、插件到达后二次全量渲染"
 *  ——100+ 轮会话每切一次都白渲染两遍，是切换卡顿与内存波动的放大器 */
let resolvedPlugins: LazyPlugins | null = null;

function tooLargeForHighlight(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_BYTES) return true;
  let lines = 1;
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10 && ++lines > MAX_HIGHLIGHT_LINES) return true;
  }
  return false;
}

/**
 * 重插件按需加载：Shiki/Mermaid/KaTeX/CJK 插件与 svg/mermaid 代码块 renderer
 * 只在第一条 Markdown 真正上屏后才拉取。首帧消息文字走 Streamdown 核心
 * （代码块先以纯文本呈现），插件 chunk 到达后原地升级为高亮/图表。
 *
 * 流式期间不高亮（原策略保留）：isIncomplete 时 highlight 返回 null，避免
 * 每个 token 整块重建 span；缓存键只由代码文本决定，流式中每 chunk 都是
 * cache miss。完成态仍一次性上色。
 */
function loadPlugins(): Promise<LazyPlugins> {
  if (pluginsPromise) return pluginsPromise;
  pluginsPromise = Promise.all([
    import("@streamdown/code"),
    import("@streamdown/math"),
    import("@streamdown/mermaid"),
    import("@streamdown/cjk"),
    import("./svg-code-block"),
    import("./mermaid-code-block"),
  ]).then(
    ([codeMod, mathMod, mermaidMod, cjkMod, svgMod, mermaidBlockMod]) => {
      const code = codeMod.code;
      type CodeOptions = Parameters<typeof code.highlight>[0];
      type CodeTokens = NonNullable<ReturnType<typeof code.highlight>>;
      // 排队分摊：@streamdown/code 首次调用返回 null，highlighter 就绪后在
      // 微任务里跑 codeToTokens——同一轮挂载的代码块会在同一批微任务里连续
      // 分词。100+ 轮会话切换时这就是一次数秒级主线程阻塞；排队后每个调度片
      // 只处理一块，单次长任务退化为多段短任务
      const highlighter = createHighlightQueue<CodeOptions, CodeTokens>({
        run: (options, done) => code.highlight(options, done),
      });
      // 缓存键与 @streamdown/code 内部键同构（语言/主题/长度/首尾片段），
      // 同一块文本不会误配；键里不放全文，避免缓存键本身再占一份内存
      const codeKey = (options: CodeOptions): string =>
        `${options.language}\u0000${themeKey(options.themes[0])}\u0000${themeKey(
          options.themes[1],
        )}\u0000${options.code.length}\u0000${options.code.slice(
          0,
          120,
        )}\u0000${options.code.slice(-120)}`;
      const codeNotWhileStreaming: CodeHighlighterPlugin = {
        ...code,
        highlight: (options, callback) => {
          if ((options as { isIncomplete?: boolean }).isIncomplete) return null;
          // 超大块降级纯文本，避免单块高亮本身成为长任务
          if (tooLargeForHighlight(options.code)) return null;
          return highlighter.request(
            { key: codeKey(options), value: options },
            callback,
          );
        },
      };
      const codeNeverWhileStreaming: CodeHighlighterPlugin = {
        ...code,
        highlight: () => null,
      };
      const shared: PluginConfig = {
        code: codeNotWhileStreaming,
        math: mathMod.math,
        mermaid: mermaidMod.mermaid,
        cjk: cjkMod.cjk,
        renderers: [
          { language: "svg", component: svgMod.SvgCodeBlock },
          { language: "mermaid", component: mermaidBlockMod.MermaidCodeBlock },
        ] satisfies CustomRenderer[],
      };
      const plugins: LazyPlugins = {
        shared,
        streaming: { ...shared, code: codeNeverWhileStreaming },
      };
      // 模块级命中：之后挂载的 MarkdownText（切会话/切线程）首帧就带插件，
      // 不再"先纯文本渲染一遍、插件到达后再全量重渲染一遍"
      resolvedPlugins = plugins;
      return plugins;
    },
  );
  return pluginsPromise;
}

function useMarkdownPlugins(): LazyPlugins | null {
  // 初值读模块级缓存：整个应用生命周期内只加载一次，切换 100+ 轮的历史
  // 会话时不再每挂载一条消息都触发一次"null → 插件"的双渲染
  const [plugins, setPlugins] = useState<LazyPlugins | null>(resolvedPlugins);
  useEffect(() => {
    let alive = true;
    loadPlugins()
      .then((next) => {
        if (alive) setPlugins(next);
      })
      .catch(() => {
        /* 插件加载失败：保持纯文本代码块，不影响正文 */
      });
    return () => {
      alive = false;
    };
  }, []);
  return plugins;
}

/** 应用壳落定后由 MarkdownWarmup 调用的空闲预热：只拉插件 chunk，不阻塞渲染 */
export function prewarmMarkdownPlugins(): void {
  void loadPlugins().catch(() => {});
}

/* --------------------------- 代码块近视口升级高亮 --------------------------- */

/**
 * 屏外代码块只渲染纯文本（同款 CodeBlock 外壳、同样的行与行号），接近视口
 * 才交给默认 code 渲染上高亮。动机：@streamdown/code 的 token span 与内部
 * token 缓存都随代码总量无上限增长——100+ 轮会话切进来时既是一次性分词
 * 长任务，也是渲染进程内存的大头（token DOM 约为纯文本 DOM 的 5~10 倍）。
 *
 * 不改变布局：占位与正式渲染共用 CodeBlock（占位走 isIncomplete 的纯文本
 * 分支），滚动时没有高度跳变，只是颜色晚一拍。内联代码不受影响；
 * mermaid/svg 有自定义 renderer 且自带视口闸，直接交给默认实现；
 * 代码文本取不到（异常形状）时同样退回默认，绝不让代码消失。
 */
const LAZY_CODE_ROOT_MARGIN = "1000px 0px";

/** 共享 observer：每条代码块各建一个会白占几百个观察句柄 */
const lazyCodeCallbacks = new WeakMap<Element, () => void>();
let lazyCodeObserver: IntersectionObserver | null = null;

function ensureLazyCodeObserver(): IntersectionObserver | null {
  if (lazyCodeObserver) return lazyCodeObserver;
  if (typeof IntersectionObserver === "undefined") return null;
  lazyCodeObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const callback = lazyCodeCallbacks.get(entry.target);
        if (!callback) continue;
        lazyCodeCallbacks.delete(entry.target);
        lazyCodeObserver?.unobserve(entry.target);
        callback();
      }
    },
    { rootMargin: LAZY_CODE_ROOT_MARGIN },
  );
  return lazyCodeObserver;
}

/** 零高度哨兵 + 观察：进入视口前一屏才翻 true（只翻一次，之后不再观察） */
function useNearViewport() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near) return;
    const el = ref.current;
    if (!el) return;
    const observer = ensureLazyCodeObserver();
    if (!observer) {
      setNear(true);
      return;
    }
    lazyCodeCallbacks.set(el, () => setNear(true));
    observer.observe(el);
    return () => {
      lazyCodeCallbacks.delete(el);
      observer.unobserve(el);
    };
  }, [near]);
  return [ref, near] as const;
}

/** 围栏代码文本：hast 直出时是字符串；元素包裹时取元素 children（同上游口径） */
function extractCodeText(children: unknown): string | null {
  if (typeof children === "string") return children;
  if (isValidElement(children)) {
    const inner = (children.props as { children?: unknown } | undefined)?.children;
    if (typeof inner === "string") return inner;
  }
  return null;
}

const LazyCodeBlock: FC<ComponentProps<typeof defaultComponents.code>> = (
  props,
) => {
  const [sentinelRef, near] = useNearViewport();
  const elementProps = props as Record<string, unknown> & {
    children?: unknown;
    className?: unknown;
    node?: { properties?: { metastring?: unknown } };
  };
  const isBlock = "data-block" in elementProps;
  const className =
    typeof elementProps.className === "string" ? elementProps.className : "";
  const language = (
    /language-([^\s]+)/.exec(className)?.[1] ?? ""
  ).toLowerCase();
  const codeText = extractCodeText(elementProps.children);
  // 自定义 renderer（mermaid/svg）自带视口闸与占位，交给默认实现
  const customRenderer = language === "mermaid" || language === "svg";
  if (!isBlock || near || customRenderer || codeText === null) {
    return <defaultComponents.code {...props} />;
  }
  const {
    node: _node,
    className: _className,
    children: _children,
    "data-block": _block,
    ...rest
  } = elementProps;
  const metastring = elementProps.node?.properties?.metastring;
  const meta = typeof metastring === "string" ? metastring : "";
  const startMatch = /startLine=(\d+)/.exec(meta);
  return (
    <>
      <div ref={sentinelRef} aria-hidden style={{ height: 0 }} />
      <CodeBlock
        {...(rest as unknown as ComponentProps<"div">)}
        className={className}
        code={codeText}
        language={language}
        lineNumbers={!/\bnoLineNumbers\b/.test(meta)}
        {...(startMatch ? { startLine: Number(startMatch[1]) } : {})}
        isIncomplete
      />
    </>
  );
};

/**
 * 外链打开方式。默认 "panel"：应用内阅读（聊天消息/收件箱/市场文档等）的链接
 * 开内置浏览器的**新标签**。文件预览用 "system"——用户已经在面板里看文件，
 * 再在同一个面板里叠浏览器标签没有意义，文档里的引用链接就该去系统浏览器。
 */
const LinkTargetContext = createContext<"panel" | "system">("panel");

const sharedComponents = {
  // 代码块：近视口才升级高亮（见上方 LazyCodeBlock 注释）
  code: LazyCodeBlock,
  // 正文外链：短站点图标 + 链接文字，悬浮 title 显示完整 href。
  // 点击默认开**内置浏览器的标签**（新标签，绝不顶掉 agent 正在操作的页面）：
  // 消息里的链接多半是模型刚打开/引用的页面，留在应用里才能继续跟 agent 一起看。
  // ⌘/Ctrl/Shift/Alt 或中键 = 用户明确要用系统浏览器，走 openExternal。
  // 非 http(s)（页内锚点/mailto/相对路径）维持原样。
  a: ({ children, href, ...props }) => {
    const linkTarget = useContext(LinkTargetContext);
    // 本地文件链接（正文引用/引用指令投影出来的相对或绝对路径）：点击在右侧面板
    // 打开（文本进文件标签、图片走图片预览），办公二进制交系统应用——不能交给
    // Electron 默认导航，否则 file:// 会把整个窗口替换成源文本。
    const localTarget = href ? parseLocalFileHref(href, getWorkspace()) : null;
    if (localTarget) {
      const openLocal = () => {
        const cwd = getWorkspace();
        if (!cwd) return;
        if (localTarget.open === "system") {
          void fsOpen(cwd, localTarget.path);
          return;
        }
        const name = localTarget.path.replace(/\\/g, "/").split("/").pop() || localTarget.path;
        openOrFocusFileTab(cwd, localTarget.path, name);
        window.dispatchEvent(new Event("agent-panel:open"));
      };
      return (
        <a
          href={href}
          {...props}
          title={localTarget.path}
          onClick={(event) => {
            event.preventDefault();
            openLocal();
          }}
          className="text-primary decoration-primary/40 underline decoration-1 underline-offset-2 hover:decoration-primary"
        >
          {children}
        </a>
      );
    }
    // 知识引用（kb_read 返回的 cite）：资料库笔记 / 项目文件，渲染成来源芯片
    const knowledge = href ? parseKnowledgeHref(href) : null;
    if (knowledge) {
      const open = () => {
        if (knowledge.kind === "library") {
          requestOpenLibraryFile(knowledge.rel, knowledge.line);
          return;
        }
        const cwd = knowledge.cwd ?? getWorkspace();
        if (!cwd) return;
        // 用 openOrFocusFileTab 而不是 focusPanelTab：后者按类型复用第一个 file
        // 标签，会把用户正开着的文件顶掉；这里应按 (cwd, path) 精确开/聚焦。
        const name = knowledge.path.split("/").pop() || knowledge.path;
        openOrFocusFileTab(cwd, knowledge.path, name, knowledge.line);
        window.dispatchEvent(new Event("agent-panel:open"));
      };
      return (
        <a
          href={href}
          {...props}
          title={
            knowledge.kind === "library" ? knowledge.rel : knowledge.path
          }
          onClick={(event) => {
            event.preventDefault();
            open();
          }}
          className="mx-0.5 inline-flex max-w-full items-baseline gap-1 rounded-xs bg-blue-100 px-1.5 py-0.5 text-ui leading-none font-medium text-blue-700 no-underline dark:bg-blue-900/50 dark:text-blue-300"
        >
          {knowledge.kind === "library" ? (
            <LibraryIcon className="size-3.5 self-center" />
          ) : (
            <FileTextIcon className="size-3.5 self-center" />
          )}
          {children}
        </a>
      );
    }
    // data: 链接绝不交由顶层导航：超大 data URL 会把整个窗口替换成
    // Chromium 的「Data payload too large」错误页，只能重载恢复
    if (href && /^\s*data:/i.test(href)) {
      return (
        <span title="内联数据链接（已阻止导航）" {...props}>
          {children}
        </span>
      );
    }
    if (!href || !/^https?:\/\//i.test(href))
      return (
        <a href={href} {...props}>
          {children}
        </a>
      );
    return (
      <a
        href={href}
        title={href}
        onClick={(e) => {
          // 文件预览等「已在面板里」的场景，或修饰点击/中键（需要登录态的站点
          // 也用这个逃生口）→ 交给系统浏览器
          if (
            linkTarget === "system" ||
            e.button !== 0 ||
            e.metaKey ||
            e.ctrlKey ||
            e.shiftKey ||
            e.altKey
          ) {
            e.preventDefault();
            openExternal(href);
            return;
          }
          e.preventDefault();
          const owner = getCurrentPanelThreadId();
          // 没有当前会话，或当前不在对话页（收件箱/市场/设置等面板挂不出来）：
          // 退回系统浏览器。会话指针离开对话页不会清空，只判断 owner 会把标签塞进
          // 用户看不见的桶里，点击看起来毫无反应。
          if (!owner || !isAgentPanelOpenable()) {
            openExternal(href);
            return;
          }
          // 必须**新开**标签：focusPanelTab 会复用同型标签，等于把 agent 正在
          // 驱动的页面导航走，用户会突然丢失现场。
          openPanelTabFor(owner, "browser", { url: href });
          window.dispatchEvent(new Event("agent-panel:open"));
        }}
        className="text-primary decoration-primary/40 underline decoration-1 underline-offset-2 hover:decoration-primary"
        {...props}
      >
        <SiteIcon url={href} className="mr-1 inline-block align-[-0.2em]" />
        {children}
      </a>
    );
  },
  table: ({ children, ...props }) => (
    <div className="overflow-x-auto my-3 border border-muted rounded-md">
      <table
        className="w-full text-[length:var(--chat-font-size)] [&>thead]:bg-muted [&>thead>tr>th]:bg-muted"
        {...props}
      >
        {children}
      </table>
    </div>
  ),
  th: ({ children, ...props }) => (
    <th
      className="text-left font-medium px-3 py-2 bg-muted"
      {...props}
    >
      {children}
    </th>
  ),
  tr: ({ children, ...props }) => (
    <tr
      className="border-border/30"
      {...props}
    >
      {children}
    </tr>
  ),
  td: ({ children, ...props }) => (
    <td
      className="px-3 py-2  text-an-foreground"
      {...props}
    >
      {children}
    </td>
  ),
  blockquote: ({ children, ...props }) => (
    <blockquote
      className="  pl-3 italic mb-2 text-sm border-l-2 border-an-border-color text-foreground"
      {...props}
    >
      {children}
    </blockquote>
  ),
} satisfies ComponentProps<typeof Streamdown>["components"];

/**
 * 文档开头的 YAML frontmatter 卡片：直接把整篇交给 markdown 渲染时，
 * 元数据块会被 CommonMark 当成 setext 标题撑成巨型字号，这里拆出来
 * 以键值对展示（数组渲染成小徽章），正文再走下方 Streamdown。
 */
const FrontmatterCard: FC<{ entries: [string, FrontmatterValue][] }> = ({ entries }) => (
 <div className="mb-4 overflow-hidden rounded-lg border border-border/70 text-xs bg-muted/60">
      <div className="px-3 py-2 font-medium text-muted-foreground ">
        元信息
      </div>
      <div className="flex flex-wrap gap-2 px-3 py-3 border border-border/60 rounded-md border-l-0 border-r-0 border-b-0 bg-background">
        {entries.map(([_key, value]) => (
          <Fragment key={_key}>
            {Array.isArray(value)
              ? value.map((item, i) => (
                  <span
                    key={i}
                    className="bg-muted font-medium inline-block rounded px-1.5 py-0.5 "
                  >
                    {item}
                  </span>
                ))
              : value && (
                  <span className="inline-block rounded px-1.5 py-0.5">
                    {value}
                  </span>
                )}
          </Fragment>
        ))}
      </div>
    </div>
);

// useMessagePartText 已废弃（v0.12 迁移）：改用 useAuiState 选择并 narrow `s.part`。
// selector 跑在 useSyncExternalStore 的 getSnapshot 里，绝不能 throw（线程切换时的
// 瞬时 part 不匹配会掀掉整个 React 根）；类型不匹配时回退到这个冻结的空 text part
// 哨兵，保证快照稳定 —— 与废弃 hook 内部实现一致。
const EMPTY_TEXT_PART = Object.freeze({
  type: "text",
  text: "",
  status: Object.freeze({ type: "complete" }),
});

/**
 * 消息流分支：等价于 StreamdownTextPrimitive 的默认路径
 * （消息 part 上下文 → 帧节流快照 → 尾部 remend；Streamdown 内置
 *  `parseIncompleteMarkdown` 显式关闭，避免同段文本每 token 修复两遍），
 * 只是把 plugins 原样透传，让 renderers 生效（见上方注释）。上游用
 * `useDeferredValue` 做降级，这里换成 rAF 快照（见 useRafText）。
 *
 * 流式分支刻意不开 `useSmooth`（逐字打字机）：它的渲染快照永远是
 * `slice(0, n)` 的字符级前缀，揭示位置必然切进语法构造内部——`## ` 切在
 * `#` 和 `# ` 之间、表格切在分隔行到达前、块边界切在两个 `\n` 中间（新块
 * 和上一段黏成一个段落块，标记原样显出）。尾部修补救不了这种切断：
 * `tailBoundedRemend` 与 Streamdown 内置 `parseIncompleteMarkdown` 底层同
 * 为 remend，只闭合行内语法（粗体/行内码/链接/公式），不补块级结构；
 * 且 smooth 的揭示滞后于源文本，半成品前缀会在屏上驻留，流式全程裸
 * markdown。官方形态即默认 smooth=false + `animated` 入场动画（caret 本项目不挂，见下）；
 * 要逐字打字机又不裸显，需自建结构边界回退揭示，勿改回原状。
 */
/**
 * 逐字动画的长度闸门：动画节点数随正文线性涨（char 分词时每个字符一个
 * span，word 分词中文也会切出巨型 token），且每帧都要重新过 rehype 管线。
 * 短回答开着提升观感；正文一长就整段关掉（fadeIn 是纯装饰，关掉不改变
 * 内容，只回到普通 markdown 渲染）。20k 大约是「一屏读不完」的量级；
 * 阈值不宜再下调——那是用户能直接看到的观感变化，性能收益远小于体验损失。 */
const ANIMATION_MAX_CHARS = 20_000;

/** 流式动画配置：必须是模块级常量。Streamdown 的外层 memo 用引用比较
 *  `animated`，每次渲染新建对象会让整棵 Streamdown 重新执行，分块 memo
 *  的收益全部落空。 */
const STREAM_ANIMATION: Exclude<
  ComponentProps<typeof Streamdown>["animated"],
  boolean | undefined
> = {
  animation: "fadeIn",
  duration: 150,
  stagger: 20,
  sep: "word",
  maxBacklogMs: 450,
};

/**
 * 流式正文的显示快照：每个动画帧最多提交一次文本，Markdown 每帧至多解析一遍。
 *
 * 不用 `useDeferredValue`：它会让同一个 chunk 走两趟——先紧急渲染（文本还是
 * 旧的，Streamdown 外层 memo 只比 plugins/animated 的引用，挡不住这次整树
 * diff），再在低优先级渲染里换成新文本。正文越长这趟白解析越贵，帧内两次
 * 提交还会让已完成块的 DOM 各走一遍 diff。
 *
 * 流式期间 token 只写 ref，帧回调里才 setState（同一帧多个 chunk 合并成一次
 * 解析）；不再流式时立即对齐真实文本——rAF 在窗口最小化/后台会被暂停，不能
 * 指望它兜底最后一截文本。
 */
function useRafText(text: string, streaming: boolean): string {
  const [snapshot, setSnapshot] = useState(text);
  const latestRef = useRef(text);
  const frameRef = useRef<number | null>(null);
  latestRef.current = text;

  const cancel = useCallback(() => {
    if (frameRef.current === null) return;
    cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }, []);

  useEffect(() => {
    if (!streaming) {
      // 历史消息/已收尾：不节流，保持与源文本逐字同步
      cancel();
      setSnapshot((prev) =>
        prev === latestRef.current ? prev : latestRef.current,
      );
      return;
    }
    // 本帧已排队：token 只更新 ref，等这一帧统一提交
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      setSnapshot((prev) =>
        prev === latestRef.current ? prev : latestRef.current,
      );
    });
  }, [text, streaming, cancel]);

  useEffect(() => cancel, [cancel]);

  return streaming ? snapshot : text;
}

const StreamdownPart = ({ plugins }: { plugins: LazyPlugins | null }) => {
  const part = useAuiState((s) =>
    s.part.type === "text" || s.part.type === "reasoning"
      ? s.part
      : EMPTY_TEXT_PART,
  );
  const { text, status } = part;
  const running = status.type === "running";
  // 每帧最多解析一次（见 useRafText 注释）
  const displayedText = useRafText(text, running);
  // 与 primitive 默认管线一致：tail remend 补行内尾部语法。这里已经把
  // 修复做完了，所以下面必须把 Streamdown 的 parseIncompleteMarkdown 关掉
  // ——上游 StreamdownText 在启用 tailBoundedRemend 时同样把该项解析为
  // false（`resolvedParseIncomplete`）。否则同一段文本每 token 会被 remend
  // 全量扫描两遍，流式正文越长重复开销越大。
  const isReasoningPart = part.type === "reasoning";
  const repairedText = useMemo(
    // 正文里的引用指令先投影成标准 Markdown 链接（原始指令不外露；流式时暂隐
    // 未闭合前缀），再做尾部语法修复——顺序不能反，否则半截指令会被 remend
    // 当成正文修复。思考过程不投影：推理里提到的指令示例应保持原文。
    () =>
      tailBoundedRemend(
        isReasoningPart
          ? displayedText
          : projectMarkdownForCitations(displayedText, running),
      ),
    [displayedText, running, isReasoningPart],
  );
  // 完成态一律 static：Streamdown 的 streaming 模式带 remend/block state
  // 更新循环，历史消息挂在上面只会白付成本（对齐 react-pi 上游的
  // resolveMessageStreamdownMode 语义）。动画同理：只在「还在跑、文本
  // 足够短、且没有代码围栏」时开，word 分词（char 的动画节点数 = 新增
  // 字符数，实测最坏帧是 word 的 4 倍，见 git 历史 d9f24e1 的回退记录）。
  // 围栏代码块在流式里逐行闭合，块边界一变就会让相邻块的节点重新入场——
  // 表现为整段正文"闪一下"，代码块本身又不需要入场动画，直接关掉更稳。
  const animate =
    running &&
    displayedText.length <= ANIMATION_MAX_CHARS &&
    !displayedText.includes("```") &&
    !displayedText.includes("~~~");
  return (
    <div data-status={status.type}>
      <Streamdown
        mode={running ? "streaming" : "static"}
        // 修复已由上方 tailBoundedRemend 完成，别再让 streamdown 全量跑一遍
        parseIncompleteMarkdown={false}
        isAnimating={animate}
        // 逐词入场动画（仅短文本流式时，见上方 animate 的闸门）。sep 用
        // word 不用 char：char 的动画节点数 = 新增字符数，中文长句每帧都
        // 在重建几百个 span，实测最坏帧是 word 的 4 倍（git 历史 d9f24e1
        // 的回退记录）；word 分支按 \s 切词，中文长句会切成巨型 token——
        // 观感差异远小于性能差。maxBacklogMs 的语义（dist `take`）：
        // step = max(4, (now+maxBacklogMs-cursor)/(n-1))，n = 本批新增词数
        // —— 大批量落地时它把 stagger 压到形同失效。
        animated={animate ? STREAM_ANIMATION : false}
        // 光标（caret）刻意不传：streamdown 的实现是「caret 为真 且 isAnimating 时」
        // 才写 `--streamdown-caret` 变量、并在末块上加 `after:content-[var(--streamdown-caret)]`；
        // 只要这个 prop 缺省，变量与类名都不会挂上，光标自然不存在 —— 不需要额外 CSS 兜。
        plugins={running ? plugins?.streaming : plugins?.shared}
        shikiTheme={DEFAULT_SHIKI_THEME}
        components={sharedComponents}
        className="aui-md text-[length:var(--chat-font-size)] leading-[length:var(--chat-line-height)]"
      >
        {repairedText}
      </Streamdown>
    </div>
  );
};

/**
 * 子代理报告常带两类「非 Markdown」写法，直接交给渲染器会退化成一整段纯文本：
 * 1) 用单个换行罗列路径/结论 —— Markdown 折叠成空格；
 * 2) 外层包 `<files>` / `<answer>` 这类伪 XML 标签 —— 开标签会开启 HTML block，
 *    直到空行才结束，里面的列表和行内代码全被当成原文。
 * 这里给普通行补行尾双空格（CommonMark 硬换行），给独立标签行补一个空行
 * 结束 HTML block；代码围栏内保持原样。
 */
export function preserveReportLineBreaks(text: string): string {
  let inFence = false;
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence || line.trim() === "") {
      out.push(line);
      continue;
    }
    // 独立标签行（<files>、</answer> 等）：标签本身会被 sanitize 掉，
    // 补空行让后续内容重新按 Markdown 解析
    if (/^<\/?[a-zA-Z][^>]*>$/.test(line.trim())) {
      out.push(line, "");
      continue;
    }
    out.push(`${line}  `);
  }
  return out.join("\n");
}

const MarkdownTextImpl = ({
  text,
  className,
  linkTarget = "panel",
}: {
  text?: string;
  className?: string;
  /** 外链打开方式：默认 "panel"（内置浏览器新标签）；文件预览传 "system" */
  linkTarget?: "panel" | "system";
}) => {
  const plugins = useMarkdownPlugins();
  // frontmatter 只在整篇现成文本里拆（流式分支取的是消息 part 上下文，没有整篇 text）
  const fm = useMemo(() => (text ? splitFrontmatter(text) : null), [text]);
  return (
    <LinkTargetContext.Provider value={linkTarget}>
      <div
        className={cn(
          "aui-markdown",
          "overflow-hidden wrap-break-word",
          "[&_li>p]:inline [&_li>p]:mb-0",
          className,
        )}
      >
        {text === undefined ? (
          <StreamdownPart plugins={plugins} />
        ) : (
          // 现成的完整文本（非消息流，如压缩摘要）：不走 part 上下文，直接渲染
          <>
            {fm ? <FrontmatterCard entries={fm.entries} /> : null}
            <Streamdown
              plugins={plugins?.shared}
              className="aui-md text-[length:var(--chat-font-size)] leading-[length:var(--chat-line-height)]"
              components={sharedComponents}
              parseIncompleteMarkdown={false}
            >
              {fm ? fm.body : text}
            </Streamdown>
          </>
        )}
      </div>
    </LinkTargetContext.Provider>
  );
};

export const MarkdownText = memo(MarkdownTextImpl);
