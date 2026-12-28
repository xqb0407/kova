"use client";

/**
 * 全局搜索弹窗（⌘K / 侧边栏搜索按钮打开）——ChatGPT / Codex 风格的居中浮层。
 *
 * 结构：
 * - 顶部输入行（占位「搜索 Kova…」，加载指示/清空按钮）
 * - 中部结果区：默认页 =「快捷操作」（新聊天 ⌘N / 打开文件夹 ⌘O）+「聊天」（最近会话）；
 *   输入查询后按底部页签过滤
 * - 底部页签：全部 / 聊天 / 操作
 *
 * 弹窗直接盖在当前页面之上（Dialog modal），不替换主区内容、不收起右侧
 * 面板、不改 Header。状态与副作用全在 `useSearchController`。
 */
import {
  useCallback,
  useEffect,
  useRef,
  type FC,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Loader2Icon, SearchIcon, XIcon } from "lucide-react";
import { open as openDialog } from "@/desktop-bridge/plugin-dialog";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { AnimatePresence, motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { SPRING_LAYOUT } from "@/lib/motion/ease";
import { isDesktop } from "@/lib/desktop-env";
import { useShortcuts, formatShortcutParts } from "@/lib/shortcuts";
import { isMacPlatform } from "@/lib/desktop-env";
import { setWorkspace } from "@/lib/workspace/workspace-store";
import { useSearchController } from "@/lib/search/use-search-controller";
import { SEARCH_SCOPES } from "@/lib/search/search-models";
import { SearchResultList } from "./search-result-list";

function platformShortcutLabel(combo: string): string {
  const isMac = isMacPlatform();
  if (isMac) return combo.replace("Ctrl", "⌘");
  return combo.replace("⌘", "Ctrl+");
}

function emitBackToChat() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("kova:back-to-chat"));
  }
}

export const GlobalSearchView: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 开新对话；restoreWorkspace=false 用于「打开文件夹」已自选目录，不覆盖 */
  onNewThread: (restoreWorkspace?: boolean) => void;
}> = ({ open, onOpenChange, onNewThread }) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const shortcuts = useShortcuts();
  const newThreadKbd = formatShortcutParts(shortcuts.newThread, isMacPlatform()).join("");
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  const handleNewThread = useCallback(() => {
    emitBackToChat();
    onNewThread(true);
  }, [onNewThread]);

  /** 打开文件夹：先关弹窗再弹系统目录选择器（避免系统对话框压在模态弹窗上），
   *  选好后设工作区并切回聊天视图开新对话（不重新 restoreLastUsedWorkspace 覆盖目录） */
  const onOpenFolder = useCallback(() => {
    if (!isDesktop()) return;
    close();
    void openDialog({
      title: "选择工作文件夹",
      directory: true,
      multiple: false,
      canCreateDirectories: true,
    }).then((picked) => {
      const dir = Array.isArray(picked) ? picked[0] : picked;
      if (typeof dir !== "string" || !dir) return;
      emitBackToChat();
      setWorkspace(dir, "user");
      onNewThread(false);
    });
  }, [close, onNewThread]);

  const controller = useSearchController({
    open,
    onClose: close,
    onNewThread: handleNewThread,
    onOpenFolder,
    newThreadKbd,
  });

  // 打开即聚焦输入框（Dialog initialFocus 已处理初始焦点，这里兜底内容异步变化）
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  // Esc 在捕获阶段关闭并拦停：避免同一次按键冒泡到 document 上的下层监听
  // （如对话内 Ctrl+F 查找条、全屏面板退出）被一起关掉。
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  const { openHit, selectable } = controller;
  const openIndex = useCallback(
    (index: number) => openHit(selectable[index]),
    [openHit, selectable],
  );

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // Tab 保持浏览器/Dialog 原生焦点遍历（a11y：键盘用户能移焦点到底部页签），
    // 上下左右方向键与 Enter 交给 controller 导航结果。
    controller.onInputKeyDown(event);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-label="全局搜索"
        // 固定高度 + 固定上边距：切换页签/增删结果时卡片本身绝不跳动，只有内部列表滚动
        className="top-[18%] flex h-[min(540px,68vh)] w-[min(780px,calc(100vw-2rem))] max-w-none translate-y-0 flex-col gap-0 overflow-hidden rounded-xl border border-border/60 p-0 shadow-2xl duration-200 ease-out data-open:zoom-in-[0.97] data-closed:zoom-out-[0.98] sm:max-w-[780px]"
        initialFocus={inputRef}
      >
        <DialogTitle className="sr-only">全局搜索</DialogTitle>

        {/* 顶部搜索输入（直角输入行，与弹窗上边缘融为一体，压掉全局 :focus-visible 描边） */}
        <div className="flex h-13 shrink-0 items-center gap-3 border-b border-border/60 px-4">
          <input
            ref={inputRef}
            type="text"
            value={controller.query}
            onChange={(event) => controller.setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="搜索 Kova"
            aria-label="全局搜索"
            role="combobox"
            aria-expanded={open}
            aria-controls="global-search-listbox"
            spellCheck={false}
            autoComplete="off"
            enterKeyHint="go"
            className="min-w-0 flex-1 rounded-none bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground/80 focus:rounded-none focus:outline-none focus-visible:rounded-none focus-visible:outline-none focus-visible:ring-0"
          />
          {controller.query ? (
            <button
              type="button"
              aria-label="清空搜索词"
              onClick={() => {
                controller.setQuery("");
                inputRef.current?.focus();
              }}
              className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-4" />
            </button>
          ) : controller.loading ? (
            <Loader2Icon className="size-4 shrink-0 animate-spin text-muted-foreground" />
          ) : (
            <SearchIcon className="size-4 shrink-0 text-muted-foreground/50" />
          )}
        </div>

        {/* 中部结果列表：外层固定高度填满卡片中段，切换页签只做内部淡入，高度恒定 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={`${controller.scope}:${controller.query.trim() ? "q" : "empty"}`}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.1, ease: "easeOut" }}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <SearchResultList
                rows={controller.rows}
                active={controller.active}
                query={controller.query.trim()}
                isEmpty={controller.isEmpty}
                isAction={controller.scope === "actions" || controller.query.trim().startsWith(">")}
                hasResults={controller.selectable.length > 0}
                loading={controller.loading}
                error={controller.error}
                truncated={controller.truncated}
                onActivate={controller.setActive}
                onOpenIndex={openIndex}
                onClearHistory={controller.clearHistory}
              />
            </motion.div>
          </AnimatePresence>
        </div>

        {/* 底部分段切换：全部 / 会话 / 内容 / 产物 / 资料库 / 项目 / 操作
            共享滑动胶囊高亮（layoutId）+ 颜色过渡 */}
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-t border-border/60 px-3">
          <div
            role="tablist"
            aria-label="搜索范围"
            className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
          >
            {SEARCH_SCOPES.map((item) => {
              const selected = controller.scope === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => {
                    controller.setScope(item.id);
                    inputRef.current?.focus();
                  }}
                  className={cn(
                    "relative shrink-0 rounded-lg px-2.5 py-1 text-xs whitespace-nowrap transition-colors duration-150",
                    selected
                      ? "text-foreground font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {selected && (
                    <motion.span
                      layoutId="search-scope-pill"
                      transition={SPRING_LAYOUT}
                      className="bg-muted absolute inset-0 rounded-lg"
                    />
                  )}
                  <span className="relative z-10">{item.label}</span>
                </button>
              );
            })}
          </div>
          <span className="shrink-0 text-2xs text-muted-foreground/70 select-none max-[480px]:hidden">
            ↑↓ 选择 · ↵ 打开 · Esc 关闭
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
};
