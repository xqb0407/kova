"use client";

/**
 * 资料库文件多选 Dialog（通用外壳）。
 *
 * 从「引用资料库文件…」选择器抽出来：搜索 + 表格列（名称/标签/位置/最近
 * 修改）+ 底部「已选择 N 项 / 取消 / 确定」。调用方只拿选中的条目与资料库
 * 根，怎么用（插引用芯片 / 变成知识源）由调用方决定。
 *
 * 与旧实现保持同一套排序与当前工作区偏好：业务闭环里当前空间的知识优先。
 */

import { useEffect, useMemo, useState, type FC } from "react";
import { CheckIcon, Loader2Icon, SearchIcon } from "lucide-react";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { FileTypeIcon } from "@/components/agent-thread/agent-panel/file-type-icon";
import { cn } from "@/lib/utils";
import { formatBackupTime } from "@/lib/settings/backup-config";
import {
  rankLibraryEntries,
  searchLibrary,
  type LibraryIndexEntry,
} from "@/lib/workspace/library-index";
import { useLibraryRoot } from "@/lib/workspace/library-root";
import { projectFolderFor } from "@/lib/workspace/library-save-note";
import { useProjectWorkspaceDir } from "@/lib/pi/pi-projects";
import { isDesktop } from "@/lib/desktop-env";
import { t, useT } from "@/lib/i18n";

const dirOf = (rel: string): string => {
  const slash = rel.lastIndexOf("/");
  return slash < 0 ? t("library.referencePicker.rootDir") : rel.slice(0, slash);
};

const ROW_GRID =
  "grid grid-cols-[20px_minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1.2fr)_110px] items-center gap-3";

export const LibraryPickerDialog: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  /** 确认回调：调用方负责在成功后关闭弹窗（失败可保持打开） */
  onConfirm: (entries: LibraryIndexEntry[], root: string) => void;
  /** 确认按钮文案（缺省「确定」） */
  confirmLabel?: string;
  /** 条目在当前用途下不可选（如知识源不收图片/二进制），置灰并说明原因 */
  isEntryDisabled?: (entry: LibraryIndexEntry) => boolean;
  /** 置灰条目的悬浮提示 */
  disabledHint?: string;
  /** 置灰条目行尾的短标签（悬浮提示在禁用按钮上可能不出现） */
  disabledLabel?: string;
  /** 只列笔记（.md/.markdown/.knote）：聊天引用选择器用；默认列出全部文件 */
  notesOnly?: boolean;
}> = ({
  open,
  onOpenChange,
  title,
  description,
  onConfirm,
  confirmLabel,
  isEntryDisabled,
  disabledHint,
  disabledLabel,
  notesOnly,
}) => {
  const tt = useT();
  const info = useLibraryRoot();
  const root = info?.root ?? null;
  const exists = info?.exists ?? false;
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query, 200);
  const [selected, setSelected] = useState<Map<string, LibraryIndexEntry>>(
    new Map(),
  );
  const [state, setState] = useState<{
    entries: LibraryIndexEntry[];
    loading: boolean;
    truncated: boolean;
    rootMissing: boolean;
  }>({ entries: [], loading: false, truncated: false, rootMissing: false });

  // 当前工作空间的知识优先，其次才是全局——前缀来自 projectFolderFor
  const currentDir = useProjectWorkspaceDir();
  const preferPrefix = useMemo(() => {
    if (!currentDir) return undefined;
    return `${projectFolderFor(currentDir)}/`;
  }, [currentDir]);

  // 关闭时清空搜索与已选，下次打开回到「最近文件」视图
  useEffect(() => {
    if (!open) {
      setQuery("");
      setSelected(new Map());
    }
  }, [open]);

  // 资料库根切换：已选项的 rel 是相对旧根的，必须清空，否则确认时会拼错路径
  useEffect(() => {
    setSelected(new Map());
  }, [root]);

  useEffect(() => {
    if (!open || !isDesktop() || !root || !exists) {
      setState({
        entries: [],
        loading: false,
        truncated: false,
        rootMissing: Boolean(root) && !exists,
      });
      return;
    }
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    searchLibrary(debounced, {
      fresh: debounced === "",
      ...(notesOnly ? { notesOnly } : {}),
    })
      .then((r) => {
        if (alive) {
          setState({
            entries: rankLibraryEntries(r.entries, debounced, { preferPrefix }),
            loading: false,
            truncated: r.truncated,
            rootMissing: r.rootMissing,
          });
        }
      })
      .catch(() => {
        if (alive) setState((s) => ({ ...s, loading: false }));
      });
    return () => {
      alive = false;
    };
  }, [open, debounced, root, exists, preferPrefix, notesOnly]);

  const toggle = (entry: LibraryIndexEntry) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(entry.rel)) next.delete(entry.rel);
      else next.set(entry.rel, entry);
      return next;
    });
  };

  const confirm = () => {
    if (!root) return;
    // 禁选判定在打开期间可能变化（例如用途切换）：确认时再过滤一次
    const picked = [...selected.values()].filter(
      (entry) => !(isEntryDisabled?.(entry) ?? false),
    );
    if (picked.length === 0) return;
    onConfirm(picked, root);
  };

  const emptyText = query.trim()
    ? tt(
        notesOnly
          ? "library.referencePicker.noMatchNotes"
          : "library.referencePicker.noMatch",
        { query: query.trim() },
      )
    : tt(
        notesOnly
          ? "library.referencePicker.emptyNotes"
          : "library.referencePicker.empty",
      );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-[min(92vw,64rem)] gap-4 overflow-y-auto overscroll-contain p-6 sm:max-w-[min(92vw,64rem)]">
        <DialogHeader>
          <DialogTitle className="text-lg">{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="relative">
          <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tt("library.referencePicker.searchPlaceholder")}
            autoFocus
            spellCheck={false}
            className="h-10 rounded-lg pl-10 text-sm"
          />
        </div>

        <div className="border-border/60 overflow-hidden rounded-xl border">
          <div
            className={cn(
              ROW_GRID,
              "bg-muted/40 text-muted-foreground border-b px-4 py-2.5 text-xs font-medium",
            )}
          >
            <span />
            <span>{tt("library.referencePicker.colName")}</span>
            <span>{tt("library.referencePicker.colTags")}</span>
            <span>{tt("library.referencePicker.colLocation")}</span>
            <span className="text-right">{tt("library.referencePicker.colModified")}</span>
          </div>

          {/* 固定高度：空态/加载/搜索结果多少都不让弹窗跳高度 */}
          <div className="h-[min(56vh,520px)] overflow-y-auto overscroll-contain">
            {state.loading ? (
              <div className="text-muted-foreground flex items-center justify-center gap-2 py-16 text-sm">
                <Loader2Icon className="size-4 animate-spin" />
                {tt("library.common.searching")}
              </div>
            ) : state.rootMissing ? (
              <p className="text-muted-foreground px-4 py-16 text-center text-sm">
                {tt("library.referencePicker.rootMissing")}
              </p>
            ) : state.entries.length === 0 ? (
              <p className="text-muted-foreground px-4 py-16 text-center text-sm">
                {emptyText}
              </p>
            ) : (
              state.entries.map((entry) => {
                const checked = selected.has(entry.rel);
                const disabled = isEntryDisabled?.(entry) ?? false;
                const tooltipText = disabled
                  ? disabledHint
                  : entry.title && entry.title !== entry.name
                    ? entry.title
                    : undefined;
                return (
                  <Tooltip key={entry.rel} disabled={!tooltipText}>
                    <TooltipTrigger render={<span className="block" />}>
                      <button
                        type="button"
                        onClick={() => {
                          if (!disabled) toggle(entry);
                        }}
                        aria-pressed={checked}
                        aria-disabled={disabled || undefined}
                        disabled={disabled}
                        className={cn(
                          ROW_GRID,
                          "hover:bg-muted/50 w-full border-b border-border/40 px-4 py-2.5 text-left transition-colors last:border-b-0 [contain-intrinsic-size:42px] [content-visibility:auto]",
                          checked && "bg-muted/60",
                          disabled && "cursor-not-allowed opacity-45 hover:bg-transparent",
                        )}
                      >
                    <span
                      className={cn(
                        "grid size-4 place-items-center rounded border transition-colors",
                        checked
                          ? "bg-primary border-primary text-primary-foreground"
                          : "border-border/80",
                      )}
                      aria-hidden
                    >
                      {checked && <CheckIcon className="size-3" strokeWidth={3} />}
                    </span>
                    <span className="flex min-w-0 items-center gap-2">
                      <FileTypeIcon path={entry.name} className="size-4 shrink-0" />
                      <span className="truncate text-sm">{entry.name}</span>
                    </span>
                    <span className="text-muted-foreground min-w-0 truncate text-xs">
                      {entry.tags.length > 0
                        ? entry.tags.map((tag) => `#${tag}`).join(" ")
                        : "—"}
                    </span>
                    <span className="text-muted-foreground min-w-0 truncate font-mono text-xs">
                      {dirOf(entry.rel)}
                    </span>
                        <span className="text-muted-foreground truncate text-right text-xs whitespace-nowrap tabular-nums">
                          {disabled
                            ? (disabledLabel ?? "")
                            : entry.modified
                              ? formatBackupTime(entry.modified)
                              : ""}
                        </span>
                      </button>
                    </TooltipTrigger>
                    {tooltipText ? (
                      <TooltipContent side="top">
                        <p>{tooltipText}</p>
                      </TooltipContent>
                    ) : null}
                  </Tooltip>
                );
              })
            )}
          </div>
        </div>

        <DialogFooter className="items-center sm:justify-between">
          <span className="text-muted-foreground text-xs">
            {tt("library.referencePicker.selectedCount", { count: selected.size })}
            {state.truncated ? tt("library.referencePicker.truncatedSuffix") : ""}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {tt("common.action.cancel")}
            </Button>
            <Button disabled={selected.size === 0} onClick={confirm}>
              {confirmLabel ?? tt("common.action.confirm")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
