"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import { useAuiState } from "@assistant-ui/react";
import { FileTextIcon, ImageOffIcon, Loader2Icon, WrapTextIcon } from "lucide-react";
import { invoke } from "@/desktop-bridge/core";
import type { PanelTab } from "@/lib/panels/panel-tabs";
import {
  fsErrorText,
  fsReadFile,
  fsWriteFile,
  imageMimeFor,
  type FsFileContent,
} from "@/lib/workspace/fs";
import { blobUrlFor } from "@/lib/pi/image-blob-url";
import type { PiImagePartData } from "@/lib/pi/pi-bridge";
import { formatBytes } from "@/lib/panels/artifacts";
import { CodeMirrorCode, type CodeMirrorReplace } from "@/components/code/cm-code";
import { FindBar } from "@/components/files/find-bar";
import { cn } from "@/lib/utils";
import {
  clearDomFindHighlight,
  findInDom,
  scrollRangeIntoView,
  setDomFindHighlight,
} from "@/lib/markdown/dom-find";
import { ImageView, ZoomableImage } from "./image-viewer";
import { insertIntoComposer } from "@/components/agent-thread/cm-composer-input";
import { toWorkspaceRelative } from "@/lib/composer/code-reference";
import { buildCodeCommentChip } from "@/lib/composer/code-comment";
import {
  createCodeCommentEntry,
  putCodeComment,
  removeCodeComment,
} from "@/lib/composer/code-comment-store";
import { useT } from "@/lib/i18n";
import { useUiPrefsSelector } from "@/lib/settings/ui-prefs";
import { getWorkspace } from "@/lib/workspace/workspace-store";
import { useReviewFindings } from "./use-review-findings";
import { reviewFindingsToCodeComments } from "@/lib/composer/review-findings";
import { stripReadLineNumbers } from "@/lib/pi/read-result";
import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { splitPath } from "./git-files";
import { FileTypeIcon } from "./file-type-icon";
import { TabEmpty } from "./tab-empty";
import { FileRail } from "./file-rail";

/**
 * 「文件」标签：单文件内容回看，四种数据源：
 * - 磁盘实时（tab.path，文件树标签点击唤起）：fs_read_file 现读盘上内容，
 *   与消息无关；重开/刷新后仍是最新内容；文本文件可就地编辑（CodeMirror
 *   editable），顶栏「● 未保存 + 保存」或 Cmd/Ctrl+S 走 fs_write_file 写盘；
 *   超 2MB 截断与二进制文件保持只读（截断缓冲保存会毁文件）；
 * - 附件绝对路径（tab.absPath，消息气泡的文档/粘贴文本附件芯片唤起）：数据
 *   目录附件区里的文件不在 workspace 可信根内，走 attachment_read_base64
 *   只读查看（见 AttachmentFileView）；
 * - read 调用：tab.focus = read part 的 toolCallId（sidecar 带行号前缀，
 *   这里剥掉交给 CodeMirror 自己的行号栏），展示当次读取快照，非磁盘实时内容；
 * - plan_write（含历史 SubmitPlan/SubmitGoal）：tab.focus = 提交 part 的
 *   toolCallId，渲染 args 里的完整计划 Markdown（计划进右侧面板的入口）。
 * 快照类历史会话/刷新后同样可打开。
 * 源码态编辑器撑满剩余高度（点正文外的空白也能定位光标），长文件由
 * 编辑器内部滚动；预览态仍是内容自适应 + 外层滚动。
 * Markdown 文件（含计划）头部给「预览 | 源码」切换：
 * - 预览 = MarkdownText 只读渲染（与消息流同款 Streamdown 管线，跟会话里
 *   看到的排版一致）；要改内容走「源码」标签（可编辑 + 保存落盘）；
 * - 源码 = CodeMirror 原文（带行号、可改）。
 * SVG 同样是文本文件（fs_read_file 正常出内容），头部给同一组切换：
 * 预览走 <img> + data URL（图片上下文不执行脚本、不加载外链，文件内的
 * CSS/SMIL 动画仍会播放），源码走 CodeMirror 的 XML 高亮。
 * 磁盘模式下扩展名命中图片（lib/fs IMAGE_MIME）走 image-viewer 的 ImageView：
 * 原始字节 base64 → data URL 直显 + 缩放/平移（见 image-viewer.tsx），不再落
 * "二进制无法预览"占位。
 * Ctrl/Cmd+F 文件内查找：源码态走 CodeMirror 高亮，md 预览走 DOM 扫描
 * （components/files/find-bar + lib/markdown/dom-find，与资料库查看器同一套）；
 * capture 阶段抢在 thread-find 之前 claim 文件体内的按键，焦点在别处
 * （输入框等）时不拦，Cmd+F 仍搜会话。
 */

type FilePart = {
  /** attachment = 数据目录附件区里的绝对路径文件（粘贴文本/消息文档附件），只读 */
  kind: "read" | "plan" | "write" | "memory" | "attachment";
  /** read/write = 真实路径；plan/memory = 标题拼的虚拟路径（图标/语言用） */
  path: string;
  text: string;
};

/** 打包成单字符串选择器：值不变即引用相等，流式期间避免逐 token 重渲 */
function useFilePart(focus: string | undefined): FilePart | null {
  const packed = useAuiState((s) => {
    if (!focus) return null;
    for (const m of s.thread.messages) {
      for (const p of m.content) {
        if (p.type !== "tool-call" || p.toolCallId !== focus) continue;
        const args = p.args as Record<string, unknown> | undefined;
        const str = (k: string) =>
          typeof args?.[k] === "string" ? (args[k] as string) : "";
        if (p.toolName === "read") {
          const raw =
            typeof p.result === "string"
              ? p.result
              : p.result == null
                ? ""
                : JSON.stringify(p.result);
          return ["read", str("file_path"), raw].join("\0");
        }
        if (p.toolName === "write") {
          // 产物「代码」查看：write args 里就是完整内容快照（源码，无行号前缀）
          return ["write", str("file_path"), str("content")].join("\0");
        }
        if (
          p.toolName === "plan_write" ||
          p.toolName === "SubmitPlan" ||
          p.toolName === "SubmitGoal"
        ) {
          const title =
            str("title") || (p.toolName === "SubmitGoal" ? "目标" : "计划");
          return ["plan", `${title}.md`, str("markdown")].join("\0");
        }
        if (p.toolName === "memory_write") {
          // 记忆写入快照：args.content 就是写入的 Markdown（scope/file 拼虚拟路径）
          const scope = str("scope") || "global";
          const file = str("file") || "MEMORY.md";
          return ["memory", `${scope}/${file}`, str("content")].join("\0");
        }
        if (p.toolName === "memory_read") {
          const scope = str("scope") || "global";
          const file = str("file");
          const raw =
            typeof p.result === "string"
              ? p.result
              : p.result == null
                ? ""
                : JSON.stringify(p.result);
          if (!file) {
            // 无 file = 列出全部记忆文件：结果是逐行文件名，按纯文本看
            return ["memory", "memory/文件列表.txt", raw].join("\0");
          }
          // 有 file 的结果首行是 `scope/rel`，空一行后接正文——剥掉位置行只留内容
          const sep = raw.indexOf("\n\n");
          const body =
            sep > 0 && /^[^\n]+\/[^\n]+$/.test(raw.slice(0, sep))
              ? raw.slice(sep + 2)
              : raw;
          return ["memory", `${scope}/${file}`, body].join("\0");
        }
      }
    }
    return null;
  });
  if (packed === null) return null;
  const [kind, path, ...rest] = packed.split("\0");
  const parsed: FilePart["kind"] =
    kind === "plan"
      ? "plan"
      : kind === "write"
        ? "write"
        : kind === "memory"
          ? "memory"
          : "read";
  return { kind: parsed, path, text: rest.join("\0") };
}

/**
 * read 快照命中的配对成图：图片字节在转录里的事实源是 data part（name
 * "image"，按 toolCallId 与工具行认亲，与消息流图廊同一机制）；工具文本
 * 结果里只有宿主的占位行（"Image attached: …"）。selector 必须打包成
 * 字符串返回——getSnapshot 里新建数组会破坏引用稳定（useFilePart 同款约定）。
 */
function useImagePartsPacked(focus: string | undefined): string | null {
  return useAuiState((s) => {
    if (!focus) return null;
    let packed: string | null = null;
    for (const m of s.thread.messages) {
      for (const p of m.content) {
        if (p.type !== "data" || p.name !== "image") continue;
        const d = p.data as Partial<PiImagePartData> | undefined;
        if (d?.toolCallId !== focus) continue;
        const piece = [
          typeof d.src === "string" ? d.src : "",
          typeof d.mimeType === "string" ? d.mimeType : "",
          typeof d.bytes === "number" ? String(d.bytes) : "0",
        ].join("\u0000");
        packed = packed === null ? piece : `${packed}\u0001${piece}`;
      }
    }
    return packed;
  });
}

const ModeToggle: FC<{
  mode: "preview" | "source";
  onChange: (m: "preview" | "source") => void;
}> = ({ mode, onChange }) => (
  // 全局 Tabs 的 outline 变体（描边容器 + bg-muted 滑块），自带滑动动画。
  // 不带 ml-auto：右对齐由 FileHeader extra 的统一右组容器负责——两个元素
  // 各挂 ml-auto 会被 flexbox 平分剩余空间，把切换器顶到中间
  <Tabs
    value={mode}
    onValueChange={(v) => onChange(v as "preview" | "source")}
    className="shrink-0"
  >
    <TabsList
      variant="outline"
      className="group-data-horizontal/tabs:h-6 rounded-md p-0.5 text-xs"
    >
      <TabsTrigger value="preview" className="rounded px-2 py-0 text-xs">
        预览
      </TabsTrigger>
      <TabsTrigger value="source" className="rounded px-2 py-0 text-xs">
        源码
      </TabsTrigger>
    </TabsList>
  </Tabs>
);

/** 顶栏：文件图标 + 文件名 + 灰色目录（截断时 title 看全路径）；extra 挂右侧控件 */
const FileHeader: FC<{ path: string; extra?: ReactNode }> = ({
  path,
  extra,
}) => {
  const { dir, base } = splitPath(path);
  return (
    <div
      className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2"
      title={path}
    >
      <FileTypeIcon path={path} />
      <span className="truncate text-ui font-medium text-foreground/90">
        {base}
      </span>
      {dir ? (
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {dir}
        </span>
      ) : null}
      {extra}
    </div>
  );
};

/** 顶栏下方的浅色提示条（截断说明 / 图片格式与体积） */
const NoteBar: FC<{ text: string }> = ({ text }) => (
  <p className="bg-muted/30 text-muted-foreground shrink-0 border-b border-border/60 px-3 py-1 text-xs">
    {text}
  </p>
);

/** 面板文件查找的 CSS Highlight 注册名：与资料库（file-viewer-find）、
 *  会话查找（thread-find）隔离，互不覆盖 */
const PANEL_FIND_NAME = "panel-file-find";
const PANEL_FIND_CURRENT_NAME = "panel-file-find-current";

/** 查找查询防抖（输入停顿再扫，长文不逐键全量扫；与资料库查看器同口径） */
const FIND_DEBOUNCE_MS = 150;

/**
 * SVG 预览：文本 → base64 data URL 交给 <img>。
 * 不用内联 dangerouslySetInnerHTML / object / iframe：<img> 的图片上下文
 * 不执行脚本、不加载外部资源，但 SVG 自带的 CSS/SMIL 动画仍会播放。
 * 预览内容跟随已保存文本（与 Markdown 一致，源码态的未保存草稿不进预览）。
 */
const SvgPreview: FC<{ text: string; path: string }> = ({ text, path }) => {
  const src = useMemo(() => {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return `data:image/svg+xml;base64,${btoa(binary)}`;
  }, [text]);
  // 记录失败的 src 而非布尔值：内容一变（重新加载/保存）自动恢复尝试
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (failedSrc === src) {
    return (
      <TabEmpty
        icon={ImageOffIcon}
        text="SVG 渲染失败（文件可能不是有效的 SVG）"
      />
    );
  }
  // 与磁盘图片共用看图器：矢量图「适应」允许放大（贴满容器才是原观感），
  // 拿不到固有尺寸（无 width/height 的 SVG）时它自动退回「撑满容器 + 无缩放条」
  return (
    <ZoomableImage
      src={src}
      alt={path}
      upscaleToFit
      onError={() => setFailedSrc(src)}
    />
  );
};

/**
 * 磁盘模式编辑上下文（快照模式不传 = 只读，行为不变）：
 * draft 是受控草稿，dirty 驱动顶栏保存按钮；源码态编辑改草稿，
 * 切走再切回草稿不丢（组件 state 持有）。
 */
type FileEdit = {
  draft: string;
  dirty: boolean;
  saving: boolean;
  onDraftChange: (v: string) => void;
  onSave: () => void;
};

/** part 到位后才挂载：预览/源码初值要按扩展名定，key 保证换文件重置 */
const FileBody: FC<{
  part: FilePart;
  note?: string;
  edit?: FileEdit;
  /** 打开后滚动定位到的行（知识引用「跳到行」用） */
  focusLine?: number;
  /** 行定位非ce：同一行重复点击也重新滚动 */
  focusNonce?: number;
  /** 评论路径归属根：文件所在标签的 cwd（项目附加根/任务目录都可能与
   *  当前 workspace 不同；不传回落 getWorkspace()） */
  commentCwd?: string;
}> = ({ part, note, edit, focusLine, focusNonce, commentCwd }) => {
  const t = useT();
  // 自动换行开关：默认跟随「外观 → 代码设置」，在本标签里点过就只覆盖当前
  // 视图（不悄悄改用户的全局偏好；切标签重挂载后回到全局口径）
  const globalWrap = useUiPrefsSelector((p) => p.codeWrap);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrap = wrapOverride ?? globalWrap;
  const isMd = /\.mdx?$/i.test(part.path);
  const isSvg = /\.svg$/i.test(part.path);
  const previewable = isMd || isSvg;
  // 行号前缀只在 read 快照里有；计划/写入的正文是原文，别碰
  const text = part.kind === "read" ? stripReadLineNumbers(part.text) : part.text;
  // 源码看草稿；预览也跟草稿（改完切预览能看到最新改动）
  const source = edit ? edit.draft : text;
  const [mode, setMode] = useState<"preview" | "source">(
    previewable
      ? // 带行号引用落源码态（行号随引用点击变化，见下）；空文件可编辑时
        // 直接落源码态——新建的空 md 点开即写，预览对空内容没有可看的
        (focusLine && isMd) || (!source && edit)
        ? "source"
        : "preview"
      : "source",
  );
  // 行号随引用点击变化：markdown 渲染视图没有行概念，带行号时落到源码态
  useEffect(() => {
    if (focusLine && isMd) setMode("source");
  }, [focusLine, focusNonce, isMd]);
  // 代码评论只对真实文件开放：read/write 两种 kind 的 path 是真实路径
  // （文件树标签给的是 cwd 相对路径——正是 agent cwd 里的形态，最理想；快照可能
  // 是绝对路径，插入前经 toWorkspaceRelative 折算）；plan/memory 是拼出来的
  // 虚拟名，评论它等于给 agent 一个不存在的文件
  const referencePath =
    part.kind === "read" || part.kind === "write" ? part.path : null;
  /** 评论 store 的归属键：与插入芯片时用的路径保持同一形态 */
  const commentPath = referencePath
    ? toWorkspaceRelative(referencePath, commentCwd ?? getWorkspace())
    : undefined;
  // 已发送的用户评论 + Agent 评论：回到文件原始行号内联展示
  const reviewFindings = useReviewFindings();
  const reviewComments = useMemo(
    () =>
      reviewFindingsToCodeComments(
        reviewFindings,
        commentPath,
        commentCwd ?? getWorkspace(),
      ),
    [reviewFindings, commentPath, commentCwd],
  );

  /* --------------------------- Ctrl/Cmd+F 查找 --------------------------- */

  /** 查找目标：源码态走 CodeMirror；md 预览走 DOM 扫描；svg 预览（图片）
   *  不启用。
   *  快照/磁盘两种数据源都启用——快照是只读文本，查找同样有用。
   *  「没有记录到内容」分支（无内容可扫、也不渲染查找条）不启用，否则
   *  Cmd+F 会打开一个看不见的查找条（死状态） */
  const findTarget: "cm" | "dom" | null =
    !source && !edit ? null : mode === "source" ? "cm" : isMd ? "dom" : null;

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  /** 当前命中（0-based，-1 = 无）；命中数由各后端上报 */
  const [findIndex, setFindIndex] = useState(-1);
  const [findCount, setFindCount] = useState(0);
  /** CodeMirror 查找的跳转信号（同方向重复点击也要生效；nonce 只增不减） */
  const [cmFindNav, setCmFindNav] = useState<{ dir: 1 | -1; nonce: number }>({
    dir: 1,
    nonce: 0,
  });
  const cmNavNonceRef = useRef(0);
  /** 替换值与替换信号（nonce 变化执行一次；cm 端执行后经 onHits 回报新命中） */
  const [replaceValue, setReplaceValue] = useState("");
  const [replaceOp, setReplaceOp] = useState<CodeMirrorReplace | null>(null);
  const replaceNonceRef = useRef(0);
  /** 替换只在可编辑的源码态开放：只读快照与只读预览不替换 */
  const canReplace = Boolean(edit) && findTarget === "cm";
  /** FindBar 聚焦信号：已开时再按 Cmd+F 重聚焦并全选（与浏览器行为一致） */
  const [findFocusSignal, setFindFocusSignal] = useState(0);
  /** findIndex 镜像（MutationObserver 重扫回调里读最新值用） */
  const findIndexRef = useRef(-1);
  findIndexRef.current = findIndex;
  /** 查询防抖（输入停顿 150ms 再扫；长文/流式渲染不逐键全量扫） */
  const [deferredFindQuery, setDeferredFindQuery] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  /** md 预览的滚动容器（DOM 查找的扫描根 + 滚动定位） */
  const markdownScrollRef = useRef<HTMLDivElement>(null);
  /** 最近一次指针按下是否落在文件体内：预览态正文不可聚焦，点击后焦点落
   *  在 body 上，Cmd+F 的 target 是 body——用「上次点击位置」判断用户正在
   *  看文件，避免焦点空置时把会话查找（thread-find）的入口抢走 */
  const lastPointerInBodyRef = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setDeferredFindQuery(findQuery), FIND_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [findQuery]);

  /** 查找关闭/查询清空的统一收尾 */
  const resetFind = useCallback(() => {
    setFindIndex(-1);
    setFindCount(0);
    clearDomFindHighlight(PANEL_FIND_NAME);
    clearDomFindHighlight(PANEL_FIND_CURRENT_NAME);
  }, []);

  /** 打开查找：保留上次的查询（浏览器行为——重开还是原词，直接 Enter 续翻） */
  const openFind = useCallback(() => {
    setFindOpen(true);
    resetFind();
  }, [resetFind]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    resetFind();
  }, [resetFind]);

  // 指针落点跟踪（capture）：预览态的 Cmd+F scope 判定用
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      lastPointerInBodyRef.current = Boolean(
        target && bodyRef.current?.contains(target),
      );
    };
    document.addEventListener("mousedown", onPointerDown, true);
    return () => document.removeEventListener("mousedown", onPointerDown, true);
  }, []);

  // Cmd/Ctrl+F 开查找 / Esc 关查找（capture 阶段）：thread-find 的 document 级
  // 监听没有范围守卫且先注册，bubble 阶段永远先跑——只有落点属于文件体时才
  // claim（preventDefault + stopPropagation）；焦点在输入框等别处时不拦，
  // Cmd+F 仍打开会话查找，保持「焦点在哪就搜哪」的语义。
  useEffect(() => {
    if (!findTarget) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // 落点是否属于文件体：编辑器/查找条/预览正文（可聚焦）都在 bodyRef 内；
      // 预览态点击正文后焦点落回 body（target=body），用「上次点击位置」兜底
      const inBody = (target: Node | null) =>
        Boolean(target && bodyRef.current?.contains(target)) ||
        (target === document.body && lastPointerInBodyRef.current);
      if (event.key === "Escape") {
        if (!findOpen || event.defaultPrevented) return;
        if (!inBody(event.target as Node | null)) return;
        event.preventDefault();
        closeFind();
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
        return;
      }
      if (event.key.toLowerCase() !== "f") return;
      if (event.defaultPrevented) return;
      // 对话框/浮层开着时不抢：查找条压在其他浮层下面没有意义
      if (document.querySelector('[aria-modal="true"]')) return;
      if (!inBody(event.target as Node | null)) return;
      event.preventDefault();
      // capture 里截断传播：thread-find 的 bubble 监听不再收到这次按键
      event.stopPropagation();
      if (findOpen) setFindFocusSignal((s) => s + 1);
      else openFind();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [findTarget, findOpen, openFind, closeFind]);

  // 切模式（预览↔源码）/关闭查找：dom 高亮挂在旧 DOM 上，统一清掉
  // （cm 高亮由 cm-code 的 find=undefined 清理路径处理）
  useEffect(() => {
    if (!findOpen) return;
    return () => {
      clearDomFindHighlight(PANEL_FIND_NAME);
      clearDomFindHighlight(PANEL_FIND_CURRENT_NAME);
    };
  }, [findOpen, mode]);

  /* --- md 预览（DOM 后端） --- */

  /** scroll=false 供 MutationObserver 重扫：只更新计数/高亮，不拽动阅读位置 */
  const domFindRun = useCallback(
    (query: string, jumpIndex: number | null, scroll = true) => {
      const root = markdownScrollRef.current;
      if (!root || !query) {
        resetFind();
        return;
      }
      const { count, ranges } = findInDom(root, PANEL_FIND_NAME, query);
      setFindCount(count);
      if (count === 0) {
        clearDomFindHighlight(PANEL_FIND_CURRENT_NAME);
        setFindIndex(-1);
        return;
      }
      // jumpIndex null = 查询变化落第一条；数字 = 上一个/下一个（已取模）
      const idx = Math.min(Math.max(jumpIndex ?? 0, 0), count - 1);
      setFindIndex(idx);
      const current = ranges[Math.min(idx, ranges.length - 1)];
      if (current) {
        setDomFindHighlight(PANEL_FIND_CURRENT_NAME, [current]);
        if (scroll && root.contains(current.startContainer)) {
          scrollRangeIntoView(root, current);
        }
      }
    },
    [resetFind],
  );

  // 查询变化（md 预览）：扫全文并落第一条
  useEffect(() => {
    if (!findOpen || findTarget !== "dom") return;
    if (!deferredFindQuery) {
      resetFind();
      return;
    }
    // 首帧 DOM 可能还没渲染完（Streamdown 异步）：rAF 后扫，扫不到交给
    // MutationObserver 补扫
    const frame = requestAnimationFrame(() => domFindRun(deferredFindQuery, null));
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deferredFindQuery, findOpen, findTarget, mode]);

  // md 预览渲染是异步的（Streamdown chunk）：查找开着时挂 MutationObserver
  // 重扫当前查询，保证新渲染出的段落也能命中
  useEffect(() => {
    if (!findOpen || findTarget !== "dom" || !deferredFindQuery) return;
    const root = markdownScrollRef.current;
    if (!root) return;
    let raf = 0;
    const observer = new MutationObserver(() => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        // 重扫但不跳不滚：保持当前 index（越界时夹取），别把正在阅读的人拽回去
        domFindRun(deferredFindQuery, findIndexRef.current, false);
      });
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [findOpen, findTarget, deferredFindQuery, mode, domFindRun]);

  // 查询变化：下标归零再由各后端落位（否则 cm 的「落第一条」会带上旧查询
  // 的 active，落在错误的命中上）
  useEffect(() => {
    setFindIndex(-1);
  }, [deferredFindQuery]);

  /** 上一个/下一个：md 预览重扫+跳；cm 走 nav nonce（下标由 cm 回报） */
  const stepFind = useCallback(
    (dir: 1 | -1) => {
      if (findCount === 0) return;
      if (findTarget === "cm") {
        cmNavNonceRef.current += 1;
        setCmFindNav({ dir, nonce: cmNavNonceRef.current });
        return;
      }
      const next =
        ((findIndex < 0 ? (dir === 1 ? -1 : 0) : findIndex) + dir + findCount) %
        findCount;
      setFindIndex(next);
      domFindRun(deferredFindQuery, next);
    },
    [findCount, findTarget, findIndex, deferredFindQuery, domFindRun],
  );

  /** 替换入口（FindBar）：源码态走 CodeMirror 信号，经 onChange 进草稿，
   *  走「● 未保存 → 保存」链路，不直接落盘 */
  const doReplace = useCallback(
    (mode: "one" | "all") => {
      if (!canReplace || findCount === 0) return;
      replaceNonceRef.current += 1;
      setReplaceOp({
        mode,
        value: replaceValue,
        nonce: replaceNonceRef.current,
      });
    },
    [canReplace, findCount, replaceValue],
  );

  // 离开源码态即清掉已消费的替换信号：CodeMirrorCode 随分支卸载，重挂后
  // cm 端的 nonce 基线归零，旧信号不清会被当成新信号再执行一次（重复替换）
  useEffect(() => {
    if (findTarget !== "cm") setReplaceOp(null);
  }, [findTarget]);

  return (
    <div ref={bodyRef} className="relative flex h-full min-h-0 flex-col">
      <FileHeader
        path={part.path}
        extra={
          /* 右组容器：切换器 + 未保存状态共享一份 ml-auto——若两者各自
             ml-auto，剩余空间会被平分，切换器会飘到中间 */
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {/* 换行开关：源码态才有意义（预览是 Markdown/看图渲染，没有长行概念） */}
            {mode === "source" ? (
              <Button
                size="xs"
                variant="ghost"
                aria-pressed={wrap}
                aria-label={wrap ? "关闭自动换行" : "开启自动换行"}
                title={wrap ? "关闭自动换行" : "开启自动换行"}
                onClick={() => setWrapOverride(!wrap)}
                className={cn(
                  "shrink-0 text-muted-foreground hover:text-foreground",
                  wrap && "text-foreground",
                )}
              >
                <WrapTextIcon className="size-3.5" />
              </Button>
            ) : null}
            {previewable ? (
              <ModeToggle mode={mode} onChange={setMode} />
            ) : null}
            {edit?.dirty ? (
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-muted-foreground text-xs">● 未保存</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={edit.saving}
                  onClick={edit.onSave}
                >
                  {edit.saving ? "保存中…" : "保存"}
                </Button>
              </div>
            ) : null}
          </div>
        }
      />
      {note ? <NoteBar text={note} /> : null}
      {/* 快照没记录到内容（无编辑上下文）才提示；磁盘模式的空文件落到下面
          的编辑器——空 md 点开即写，不再卡在「没有记录到内容」上 */}
      {!source && !edit ? (
        <p className="text-muted-foreground px-3 py-2 text-xs">
          （没有记录到内容）
        </p>
      ) : (
        /* 内容区包一层 relative：查找条悬浮在右上（贴编辑器/正文），不挤顶栏 */
        <div className="relative flex min-h-0 flex-1 flex-col">
          {mode === "preview" ? (
            /* 预览：md 用 MarkdownText 只读渲染（与消息流同款 Streamdown，
               排版和会话里一致），外层滚动；SVG 交给看图器自己滚（两套滚动
               会打架）。要改内容走「源码」标签（可编辑 + 保存落盘） */
            <div
              ref={markdownScrollRef}
              className={cn(
                "min-h-0 flex-1",
                isSvg ? "overflow-hidden" : "overflow-auto",
              )}
            >
              {isSvg ? (
                <SvgPreview text={source} path={part.path} />
              ) : (
                <div className="px-4 py-3">
                  <MarkdownText text={source} linkTarget="system" />
                </div>
              )}
            </div>
          ) : (
            /* 源码：编辑器撑满剩余高度（height="100%" 需容器链逐层定高，
               否则百分比落回 auto）——正文之外的空白也属于编辑器，点哪都能
               定位光标/起选；长文件由编辑器内部滚动（行号跟随），外层不再
               滚动，避免两套滚动容器打架 */
            <div className="min-h-0 flex-1 overflow-hidden">
              <CodeMirrorCode
                className="h-full"
                height="100%"
                value={source}
                path={part.path}
                editable={!!edit}
                onChange={edit?.onDraftChange}
                scrollToLine={focusLine}
                scrollNonce={focusNonce}
                transparentBg
                wrap={wrap}
            find={
              findOpen && findTarget === "cm"
                ? {
                    query: deferredFindQuery,
                    active: findIndex,
                    nav: cmFindNav,
                    replace: replaceOp ?? undefined,
                    onHits: (n, active) => {
                      setFindCount(n ?? 0);
                      // cm 端是跳转权威：active 直接采用，宿主不乐观推进
                      if (typeof active === "number") setFindIndex(active);
                      else if (!n) setFindIndex(-1);
                    },
                  }
                : undefined
            }
                commentPath={commentPath}
                reviewComments={reviewComments}
                commentAction={
                  referencePath
                    ? {
                        onSubmit: (
                          { startLine, endLine },
                          comment,
                          selectedText,
                        ) => {
                          // 输入框只放评论芯片：完整正文在 store，点击芯片看
                          // Dialog；发送时 expandCodeCommentDirectives 展开。
                          const entry = createCodeCommentEntry(
                            {
                              path: commentPath ?? referencePath,
                              startLine,
                              endLine,
                            },
                            comment,
                            selectedText,
                          );
                          putCodeComment(entry);
                          const inserted = insertIntoComposer(
                            buildCodeCommentChip(entry),
                          );
                          if (!inserted) {
                            removeCodeComment(entry.id);
                            toast.error(
                              t("chat.codeComment.composerUnavailable"),
                            );
                          }
                          return inserted;
                        },
                      }
                    : undefined
                }
              />
            </div>
          )}
          {/* 查找条：悬浮在内容区右上，不挤顶栏——临时工具不该占常驻布局。
              替换行仅在可编辑源码态出现（canReplace 门控） */}
          {findOpen && findTarget ? (
            <FindBar
              className="absolute right-3 top-2 z-30 w-full max-w-120"
              query={findQuery}
              onQueryChange={setFindQuery}
              count={findCount}
              index={findIndex}
              onNext={() => stepFind(1)}
              onPrev={() => stepFind(-1)}
              onClose={closeFind}
              focusSignal={findFocusSignal}
              replaceValue={canReplace ? replaceValue : undefined}
              onReplaceChange={canReplace ? setReplaceValue : undefined}
              onReplace={canReplace ? () => doReplace("one") : undefined}
              onReplaceAll={canReplace ? () => doReplace("all") : undefined}
            />
          ) : null}
        </div>
      )}
    </div>
  );
};

/**
 * 磁盘实时模式（文件树点击唤起）：fs_read_file 现读 + 就地编辑保存。
 * 组件按 (cwd, path) key 重挂载，换文件即重置加载态、草稿与预览/源码选择。
 * 保存语义：fs_write_file 覆盖写；成功后把盘上内容基线回写为草稿内容
 * （dirty 归零），失败 toast 错误码文案、草稿保留可重试。
 * 已知限制（v1）：切走标签丢未保存草稿（靠「● 未保存」提示）；
 * agent 并发写不做冲突检测，用户保存即覆盖。
 */
const DiskFileView: FC<{
  cwd: string;
  path: string;
  line?: number;
  lineNonce?: number;
}> = ({ cwd, path, line, lineNonce }) => {
  const [state, setState] = useState<
    { status: "loading" } | { status: "ready"; data: FsFileContent } | { status: "error" }
  >({ status: "loading" });
  /** 编辑草稿：null = 未动过笔，显示盘上内容 */
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    void fsReadFile(cwd, path).then((data) => {
      if (!alive) return;
      setState(data ? { status: "ready", data } : { status: "error" });
    });
    return () => {
      alive = false;
    };
  }, [cwd, path]);

  const baseline = state.status === "ready" ? state.data.content : "";
  const dirty = draft !== null && draft !== baseline;
  // 截断/二进制不可编辑（与 FileBody 的 edit 传入口径一致）
  const editable =
    state.status === "ready" && !state.data.binary && !state.data.truncated;
  const save = useCallback(() => {
    if (draft === null || draft === baseline || saving) return;
    const text = draft;
    setSaving(true);
    void fsWriteFile(cwd, path, text).then((err) => {
      setSaving(false);
      if (err) {
        toast.error(fsErrorText(err));
        return;
      }
      // 盘上内容即草稿：基线回写，否则 setDraft(null) 会把视图"退回"旧内容
      setState((s) =>
        s.status === "ready" ? { ...s, data: { ...s.data, content: text } } : s,
      );
      setDraft(null);
      toast.success("已保存");
    });
  }, [draft, baseline, saving, cwd, path]);

  // Cmd/Ctrl+S 保存：面板只挂载活动标签（index.tsx 以 tab.id 重挂载），
  // 不会串到别的文件标签误存；只读态不劫持系统快捷键
  useEffect(() => {
    if (!editable) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save, editable]);

  if (state.status === "loading")
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-xs">
        <Loader2Icon className="size-3.5 animate-spin" />
        读取文件…
      </div>
    );
  if (state.status === "error")
    return (
      <TabEmpty
        icon={FileTextIcon}
        text="读取失败（文件可能已被删除，或无权限访问）"
      />
    );
  const { data } = state;
  if (data.binary)
    return <TabEmpty icon={FileTextIcon} text="二进制文件，无法预览内容" />;
  return (
    <FileBody
      // kind=write：正文是盘上原文，无行号前缀可剥；md/源码切换按扩展名走
      part={{ kind: "write", path, text: data.content }}
      focusLine={line}
      focusNonce={lineNonce}
      commentCwd={cwd}
      note={
        data.truncated ? "文件超过 2MB，仅显示开头部分（不可编辑）" : undefined
      }
      // 截断文件禁编辑：拿半份缓冲保存会把文件写坏
      edit={
        editable
          ? {
              draft: draft ?? data.content,
              dirty,
              saving,
              onDraftChange: setDraft,
              onSave: save,
            }
          : undefined
      }
    />
  );
};

/** 快照模式：数据来自消息里的工具 part（read/write/plan/memory 回放） */
const SnapshotFileTab: FC<{ tab: PanelTab }> = ({ tab }) => {
  const part = useFilePart(tab.focus);
  const imgPacked = useImagePartsPacked(tab.focus);
  const images = useMemo(
    () =>
      imgPacked === null
        ? []
        : imgPacked
            .split("\u0001")
            .map((piece) => {
              const [src = "", mimeType = "", bytes = "0"] = piece.split("\0");
              return { src, mimeType, bytes: Number(bytes) || 0 };
            })
            .filter((im) => im.src.startsWith("data:")),
    [imgPacked],
  );
  if (!part)
    return (
      <TabEmpty
        icon={FileTextIcon}
        text="找不到对应的记录（会话已更新或已切换）"
      />
    );
  // read 快照命中图片：正文文本只是宿主占位行，真图在配对的 data-image
  // part。拿不到配对（早于投影链路的旧会话 / 图被 2MiB 闸门拦下）时：
  // 闸门拦截的结果文本自带「图片未展示：…」说明行，继续走文本渲染最诚实；
  // 其余退磁盘实时读（ImageView 自带加载/超限/失败态，绝对路径读不到就
  // 落它的错误空态）。
  if (part.kind === "read" && imageMimeFor(part.path)) {
    if (images.length > 0) {
      const first = images[0]!;
      return (
        <SnapshotImageView
          key={tab.focus ?? part.path}
          path={part.path}
          src={first.src}
          bytes={first.bytes}
          extra={images.length > 1 ? `共 ${images.length} 张` : undefined}
        />
      );
    }
    if (part.text.includes("图片未展示"))
      return (
        <FileBody
          key={tab.focus ?? part.path}
          part={part}
          commentCwd={tab.cwd}
        />
      );
    const mime = imageMimeFor(part.path);
    if (mime)
      return (
        <ImageView
          key={part.path}
          cwd={getWorkspace() ?? ""}
          path={part.path}
          mime={mime}
        />
      );
  }
  return (
    <FileBody key={tab.focus ?? part.path} part={part} commentCwd={tab.cwd} />
  );
};

/** read 快照的成图渲染：data URL 先转 Blob URL（DOM 不驻留大段 base64，
 *  同消息流 ImagePartCard 的性能口径），交给看图器缩放/平移 */
const SnapshotImageView: FC<{
  path: string;
  src: string;
  bytes: number;
  extra?: string;
}> = ({ path, src, bytes, extra }) => {
  const blobSrc = useMemo(() => blobUrlFor(src), [src]);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  // 回调必须引用稳定 + 值不变即返回 cur：ZoomableImage 的 syncNatural →
  // effect 链依赖本回调的引用，内联箭头 + 每次新对象会把它带进无限重渲染
  const handleNatural = useCallback(
    (s: { w: number; h: number }) => {
      setNatural((cur) =>
        cur?.w === s.w && cur?.h === s.h ? cur : { w: s.w, h: s.h },
      );
    },
    [],
  );
  if (!blobSrc)
    return (
      <div className="flex h-full min-h-0 flex-col">
        <FileHeader path={path} />
        <TabEmpty icon={ImageOffIcon} text="图片数据缺失（该记录未带有效快照）" />
      </div>
    );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <FileHeader path={path} />
      <NoteBar
        text={
          [
            path.slice(path.lastIndexOf(".") + 1).toUpperCase(),
            formatBytes(bytes),
            natural ? `${natural.w} × ${natural.h}` : null,
            extra,
            "读取时快照",
          ]
            .filter(Boolean)
            .join(" · ")
        }
      />
      <div className="min-h-0 flex-1 overflow-hidden">
        <ZoomableImage
          src={blobSrc}
          alt={path}
          onNatural={handleNatural}
        />
      </div>
    </div>
  );
};

/** base64 → UTF-8 文本；二进制（含 NUL 字节 / 非法 UTF-8 序列）返回 null */
function decodeUtf8Text(base64: string): string | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    if (bytes.includes(0)) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 附件绝对路径模式（tab.absPath）：消息气泡上的文档/粘贴文本附件芯片点进来
 * 看全文。这些文件在数据目录的附件区（app_data/attachments/…），不在
 * workspace 可信根内，fs_read_file 的根校验会直接拒，故走只读的
 * attachment_read_base64（仅绝对路径、24MiB 上限）；文本严格按 UTF-8 解码，
 * 二进制（PDF/Word/Excel…）落「无法预览」空态——它们本就该用系统应用打开。
 * 只读：不提供编辑/保存与代码评论（路径不属于当前工作区）。
 */
const AttachmentFileView: FC<{ path: string }> = ({ path }) => {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; text: string; size: number }
    | { status: "error"; reason: string }
  >({ status: "loading" });
  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    void invoke<{ base64: string; size: number }>("attachment_read_base64", {
      path,
    }).then(
      (res) => {
        if (!alive) return;
        const text = decodeUtf8Text(res.base64);
        setState(
          text === null
            ? { status: "error", reason: "binary" }
            : { status: "ready", text, size: res.size },
        );
      },
      (err: unknown) => {
        if (!alive) return;
        setState({
          status: "error",
          reason: typeof err === "string" ? err : "read-failed",
        });
      },
    );
    return () => {
      alive = false;
    };
  }, [path]);

  if (state.status === "loading")
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-xs">
        <Loader2Icon className="size-3.5 animate-spin" />
        读取附件…
      </div>
    );
  if (state.status === "error")
    return (
      <TabEmpty
        icon={FileTextIcon}
        text={
          state.reason === "too-large"
            ? "附件超过 24MiB，无法在面板内查看"
            : state.reason === "binary"
              ? "二进制文件，无法预览内容"
              : "读取失败（附件可能已被清理，或路径不可访问）"
        }
      />
    );
  return (
    <FileBody
      key={path}
      part={{ kind: "attachment", path, text: state.text }}
      note={`附件内容 · ${formatBytes(state.size)}`}
    />
  );
};

/**
 * 数据源路由：tab.absPath = 附件绝对路径模式（消息附件芯片 / 粘贴文本唤起）；
 * tab.path 存在 = 文件树磁盘模式（两字段互斥，唤起方各自清对面
 * 残留：tool-panel 带 path:undefined，文件树带 focus:undefined）。
 * 分流成多个子组件而非同一组件内早退——useFilePart 是 hook，条件调用会破坏
 * hooks 规则。
 */
export const FileTab: FC<{ tab: PanelTab }> = ({ tab }) => {
  if (tab.absPath) return <AttachmentFileView path={tab.absPath} />;
  if (tab.path) {
    const cwd = tab.cwd ?? "";
    if (!cwd)
      return <TabEmpty icon={FileTextIcon} text="缺少工作目录上下文" />;
    const key = `${cwd}\u0000${tab.path}`;
    const mime = imageMimeFor(tab.path);
    // 磁盘模式统一右缘挂文件树栏（源码/图片同语境）：看代码时不再切
    // 「文件树」标签；开合态与树的展开态都跨标签保持（见 FileRail 注释）
    return (
      <div className="flex h-full min-h-0">
        <div className="min-w-0 flex-1">
          {mime ? (
            <ImageView key={key} cwd={cwd} path={tab.path} mime={mime} />
          ) : (
            <DiskFileView
              key={key}
              cwd={cwd}
              path={tab.path}
              line={tab.line}
              lineNonce={tab.lineNonce}
            />
          )}
        </div>
        <FileRail cwd={cwd} activePath={tab.path} />
      </div>
    );
  }
  return <SnapshotFileTab tab={tab} />;
};
