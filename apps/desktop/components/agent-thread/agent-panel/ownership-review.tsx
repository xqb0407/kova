"use client";

import { useEffect, useMemo, useRef, useState, type FC } from "react";
import { FileCodeIcon, Loader2Icon } from "lucide-react";
import type { PanelTab } from "@/lib/panels/panel-tabs";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import {
  fetchTurnEditDiff,
  fetchTurnEdits,
  type TurnEdit,
  type TurnEditDiff,
} from "@/lib/pi/pi-edits";
import { PanelDiffPool, PanelFileDiff } from "@/components/code/panel-diff";
import { TabEmpty } from "./tab-empty";

/**
 * 非 git 工作目录的「审查」视图：工作目录不是仓库、拿不到 git diff 时，
 * 直接用条目所有权层的 before/after 字节快照渲染逐文件 diff——数据来自
 * sidecar 的 checkpoint_diff，与 git 无关。
 *
 * 入参来自检查点卡的逐文件「审查」：tab.turnId（+ 多段续跑 turnIds）定位本轮记录，
 * tab.focus 定位到具体文件。
 */

type LoadedFile = {
  edit: TurnEdit;
  diff: TurnEditDiff | null;
};

const fileKey = (edit: TurnEdit): string =>
  `${edit.primary === false ? edit.root : ""}\u0000${edit.rel}`;

export const OwnershipTurnReview: FC<{ tab: PanelTab }> = ({ tab }) => {
  const threadId = useMainSessionId();
  const [files, setFiles] = useState<LoadedFile[] | null>(null);
  const [failed, setFailed] = useState(false);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const focusRef = useRef<HTMLDivElement>(null);

  const scope = useMemo(() => {
    const paths = tab.checkpointPaths ?? [];
    return paths.length > 0 ? new Set(paths) : null;
  }, [tab.checkpointPaths]);

  useEffect(() => {
    if (!threadId || !tab.cwd || !tab.turnId) {
      setFiles([]);
      return;
    }
    let alive = true;
    setFailed(false);
    void (async () => {
      const cwd = tab.cwd;
      const turnId = tab.turnId;
      if (!cwd || !turnId) {
        setFiles([]);
        return;
      }
      try {
        const edits = await fetchTurnEdits(
          threadId,
          cwd,
          turnId,
          tab.turnIds,
        );
        let list = [...edits.values()];
        // 主根记录才按 rel 作用域过滤；附加根记录一律保留（面板按 root 展示）
        if (scope) {
          list = list.filter(
            (edit) => edit.primary === false || scope.has(edit.rel),
          );
        }
        list.sort(
          (left, right) =>
            (left.primary === right.primary ? 0 : left.primary ? -1 : 1) ||
            left.rel.localeCompare(right.rel),
        );
        // 单文件定位时只取目标文件，避免为一个文件拉整轮 diff
        const focusRel = tab.focus;
        if (focusRel) {
          const hit = list.filter((edit) => edit.rel === focusRel);
          if (hit.length > 0) list = hit;
        }
        const loaded = await Promise.all(
          list.slice(0, 50).map(async (edit) => ({
            edit,
            diff: await fetchTurnEditDiff(
              threadId,
              edit.primary === false ? edit.root : cwd,
              turnId,
              edit.rel,
              edit.primary === false ? edit.root : undefined,
              tab.turnIds,
            ),
          })),
        );
        if (alive) setFiles(loaded);
      } catch {
        if (alive) {
          setFiles([]);
          setFailed(true);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [threadId, tab.cwd, tab.turnId, tab.turnIds, tab.focus, scope]);

  useEffect(() => {
    if (!files || !tab.focus) return;
    const node = focusRef.current;
    if (node) node.scrollIntoView({ block: "start" });
  }, [files, tab.focus]);

  if (files === null) {
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center gap-2 text-sm">
        <Loader2Icon className="size-4 animate-spin" />
        加载中…
      </div>
    );
  }
  if (files.length === 0) {
    return (
      <TabEmpty
        icon={FileCodeIcon}
        text={failed ? "暂时无法预览这份 Diff。" : "本轮没有可审查的文件改动。"}
      />
    );
  }

  return (
    <div data-slot="ownership-turn-review" ref={scrollerRef} className="h-full overflow-y-auto">
      <div className="p-3">
        <PanelDiffPool>
          <div className="flex flex-col gap-4">
            {files.map(({ edit, diff }) => {
              const focused = tab.focus === edit.rel;
              const label =
                edit.primary === false ? `${edit.root}/${edit.rel}` : edit.rel;
              return (
                <section
                  key={fileKey(edit)}
                  ref={focused ? focusRef : undefined}
                  className="border-border/60 bg-card overflow-hidden rounded-xl border"
                >
                  <header className="border-border/60 flex items-center gap-2 border-b px-3 py-2">
                    <span className="text-foreground min-w-0 truncate font-mono text-xs" title={label}>
                      {label}
                    </span>
                    <span className="ml-auto shrink-0 text-xs tabular-nums">
                      {edit.additions > 0 ? (
                        <span className="text-emerald-600 dark:text-emerald-400">
                          +{edit.additions}
                        </span>
                      ) : null}
                      {edit.additions > 0 && edit.deletions > 0 ? " " : null}
                      {edit.deletions > 0 ? (
                        <span className="text-rose-600 dark:text-rose-400">
                          -{edit.deletions}
                        </span>
                      ) : null}
                    </span>
                  </header>
                  {diff && !diff.binary && !diff.tooLarge ? (
                    <PanelFileDiff
                      name={edit.rel}
                      oldText={diff.original}
                      newText={diff.current}
                    />
                  ) : (
                    <div className="text-muted-foreground px-3 py-2 text-sm">
                      暂时无法预览这份 Diff。
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </PanelDiffPool>
      </div>
    </div>
  );
};
