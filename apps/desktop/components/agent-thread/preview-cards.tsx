"use client";

import { useEffect, useMemo, useState, type FC } from "react";
import { useAuiState, type ThreadMessage } from "@assistant-ui/react";
import dynamic from "next/dynamic";
import {
  AppWindowIcon,
  CopyIcon,
  FileIcon,
  FolderSearchIcon,
  GlobeIcon,
} from "lucide-react";
import { focusPanelTab, openOrFocusFileTab } from "@/lib/panels/panel-tabs";
import {
  getTurnIndex,
  getTurnParts,
  packTurnSlot,
  parseTurnSlot,
  turnAnchorUserId,
} from "@/lib/panels/message-turns";
import {
  checkpointEntryKey,
  useRunCheckpoints,
  type CheckpointEntry,
} from "@/lib/pi/pi-checkpoints";
import {
  checkpointOwnershipTurnIds,
  flattenTurnEdits,
  isPrimaryTurnEdit,
  useTurnEdits,
} from "@/lib/pi/pi-edits";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import { usePanelCwd } from "@/lib/workspace/use-panel-cwd";
import { fsOpen, fsReveal } from "@/lib/workspace/fs";
import { statArtifactPaths } from "@/lib/panels/artifact-stats";
import {
  collectPreviewCandidates,
  finalizePreviewCards,
  PREVIEW_KIND_LABEL,
  type PreviewCandidate,
} from "@/lib/panels/preview-cards";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

/** 彩色文件图标（material-file-icons ~1.5MB）按需加载，别拉进消息列表主 chunk */
const FileTypeIcon = dynamic(
  () => import("@/components/agent-thread/agent-panel/file-type-icon").then((m) => m.FileTypeIcon),
  { ssr: false, loading: () => <FileIcon className="size-5 shrink-0" /> },
);

/**
 * 交付物预览卡：只在本轮终态、且模型在正文里点名了交付文件（Markdown 链接 /
 * 裸路径 / `::file-citation` 指令）或给出本机网页地址时出现。
 * 位置在正文之后、文件变更摘要卡之前；与摘要卡分工——这里只放「能直接打开查看的
 * 交付物」，源码与配置改动由摘要卡承载，同一文件不会两边重复出卡。
 */

const leafOf = (candidate: PreviewCandidate): string =>
  candidate.relPath?.split("/").filter(Boolean).at(-1) ??
  candidate.absPath?.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ??
  candidate.title;

const fileUrl = (cwd: string, path: string): string => {
  const abs = path.replace(/\\/g, "/");
  return /^[A-Za-z]:\//.test(abs) || abs.startsWith("/")
    ? `file://${abs}`
    : `file://${cwd.replace(/\\/g, "/").replace(/\/$/, "")}/${abs.replace(/^\/+/, "")}`;
};

export const PreviewCard: FC<{ candidate: PreviewCandidate; cwd: string }> = ({
  candidate,
  cwd,
}) => {
  const label = leafOf(candidate);
  const kindLabel = PREVIEW_KIND_LABEL[candidate.kind];
  const isWebsite = candidate.kind === "website";
  const isHtml = candidate.kind === "html";
  const isMarkdown = candidate.kind === "markdown";
  // 图片走文件标签的图片查看器（缩放/平移），与文件树双击同一条路
  const isImage = candidate.kind === "image";
  const relPath = candidate.relPath ?? null;
  const absPath = candidate.absPath ?? "";

  const openPreview = () => {
    if (isWebsite && candidate.url) {
      focusPanelTab("browser", { url: candidate.url, title: label });
    } else if (isHtml) {
      focusPanelTab("browser", { url: fileUrl(cwd, absPath), title: label });
    } else if ((isMarkdown || isImage) && relPath !== null) {
      openOrFocusFileTab(cwd, relPath, label);
    } else {
      void fsOpen(cwd, absPath);
    }
    window.dispatchEvent(new Event("agent-panel:open"));
  };

  const openSystem = () => {
    if (isWebsite) return;
    void fsOpen(cwd, absPath);
  };

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(isWebsite ? (candidate.url ?? "") : absPath);
      toast.add({ title: "已复制", type: "success" });
    } catch {
      toast.add({ title: "复制失败", type: "warning" });
    }
  };

  return (
    <div data-slot="aui_preview-card" className="group/card relative">
      <button
        type="button"
        onClick={openPreview}
        className={cn(
          "border-border/60 bg-card group-hover/card:bg-muted/60 flex h-14 w-full items-center gap-3 rounded-xl border px-3 text-left transition-colors",
        )}
        title={isWebsite ? candidate.url : absPath}
      >
        <span className="bg-muted/70 grid size-8 shrink-0 place-items-center rounded-lg">
          {isWebsite || isHtml ? (
            <GlobeIcon className="text-muted-foreground size-5" />
          ) : (
            <FileTypeIcon path={label} />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-foreground min-w-0 truncate text-sm font-medium">
            {label}
          </span>
          <span className="text-muted-foreground min-w-0 truncate text-xs">
            {kindLabel}
          </span>
        </span>
        {/* 「打开」是主操作：悬停时**不隐藏**，保持可点；操作条从它左侧淡入，
            两者不重叠（操作条 right 偏移 = 卡片内边距 + 胶囊宽 + 间距） */}
        <span
          data-slot="aui_preview-card-open"
          className="border-border/60 w-14 shrink-0 rounded-lg border py-1 text-center text-xs"
        >
          打开
        </span>
      </button>
      <span
        data-slot="aui_preview-card-actions"
        className="bg-card/95 shadow-sm absolute right-[4.5rem] top-1/2 flex -translate-y-1/2 items-center gap-1 rounded-md p-0.5 opacity-0 ring-1 ring-border/50 transition-opacity pointer-events-none group-hover/card:pointer-events-auto group-hover/card:opacity-100 group-focus-within/card:pointer-events-auto group-focus-within/card:opacity-100"
      >
        <button
          type="button"
          className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-6 place-items-center rounded-md"
          aria-label={isWebsite ? "复制链接" : "复制路径"}
          title={isWebsite ? "复制链接" : "复制路径"}
          onClick={() => void copyPath()}
        >
          <CopyIcon className="size-3.5" />
        </button>
        {!isWebsite ? (
          <>
            <button
              type="button"
              className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-6 place-items-center rounded-md"
              aria-label="使用默认应用打开"
              title="使用默认应用打开"
              onClick={openSystem}
            >
              <AppWindowIcon className="size-3.5" />
            </button>
            <button
              type="button"
              className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-6 place-items-center rounded-md"
              aria-label="在 Finder 中显示"
              title="在 Finder 中显示"
              onClick={() => void fsReveal(cwd, relPath ?? absPath)}
            >
              <FolderSearchIcon className="size-3.5" />
            </button>
          </>
        ) : null}
      </span>
    </div>
  );
};

export const MessagePreviewCards: FC = () => {
  const threadId = useMainSessionId();
  const cwd = usePanelCwd();
  const entries = useRunCheckpoints(threadId ?? undefined);
  const gate = useAuiState((s) => {
    if (s.message.role !== "assistant") return "";
    const packed = packTurnSlot(s.thread.messages, String(s.message.id));
    const slot = parseTurnSlot(packed);
    if (!slot || !slot.isTurnEnd) return "";
    return `${packed}\u0000${turnAnchorUserId(s.thread.messages, slot)}`;
  });
  const { slot, anchorUserId } = useMemo(() => {
    if (!gate) return { slot: null, anchorUserId: "" };
    const sep = gate.lastIndexOf("\u0000");
    return { slot: parseTurnSlot(gate.slice(0, sep)), anchorUserId: gate.slice(sep + 1) };
  }, [gate]);
  const parts = useAuiState((s) =>
    slot ? getTurnParts(s.thread.messages, slot.turnKey) : null,
  );

  const entry = useMemo<CheckpointEntry | null>(() => {
    const anchor = slot?.anchorUserIndex ?? -1;
    if (anchor < 0) return null;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const candidate = entries[index]!;
      if (anchorUserId && candidate.anchorMessageId) {
        if (candidate.anchorMessageId === anchorUserId) return candidate;
        continue;
      }
      if (candidate.anchorIndex === anchor) return candidate;
    }
    return null;
  }, [entries, slot?.anchorUserIndex, anchorUserId]);

  const turnIds = useMemo(() => checkpointOwnershipTurnIds(entry), [entry]);
  const refreshKey = entry ? checkpointEntryKey(entry) : "none";
  const { byTurn, settled } = useTurnEdits(threadId, cwd, turnIds, refreshKey);
  const turnText = useMemo(
    () =>
      (parts ?? [])
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join("\n\n"),
    [parts],
  );
  const candidates = useMemo(() => {
    if (!cwd || !turnText) return [];
    // 已撤销轮：Markdown/HTML 由归属门禁自动拦下（集合为空），办公/PDF 这类
    // 按引用即可的卡片仍保留——与「撤销只回滚工作区文件」的语义一致。
    const changedPaths = new Set(
      entry?.rewound === true
        ? []
        : flattenTurnEdits(byTurn, turnIds)
            .filter((edit) => isPrimaryTurnEdit(edit, cwd))
            .map((edit) => edit.rel),
    );
    return collectPreviewCandidates(turnText, {
      cwd,
      homeDir: null,
      changedPaths,
    });
  }, [cwd, turnText, byTurn, turnIds, entry?.rewound]);

  const [exists, setExists] = useState<ReadonlySet<string> | null>(null);
  const candidatesKey = useMemo(
    () =>
      candidates
        .map((candidate) => candidate.absPath ?? `url:${candidate.url ?? ""}`)
        .join("\u0001"),
    [candidates],
  );
  useEffect(() => {
    if (!cwd || candidatesKey === "") {
      setExists(null);
      return;
    }
    let alive = true;
    const absPaths = candidates
      .map((candidate) => candidate.absPath)
      .filter((path): path is string => typeof path === "string" && path.length > 0);
    void statArtifactPaths(cwd, absPaths).then(
      (stats) => {
        if (alive) setExists(stats ? new Set(stats.keys()) : null);
      },
      () => {
        if (alive) setExists(null);
      },
    );
    return () => {
      alive = false;
    };
    // candidates 的内容由 candidatesKey 编码；引用身份每次渲染都换
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, candidatesKey]);

  if (!slot || slot.turnRunning) return null;
  // 有归属查询时才等它 settle；没有检查点条目（如纯脚本产出的办公文档）也能出卡，
  // Markdown/HTML 会因为归属集合为空被门禁自然拦下。
  if (turnIds.length > 0 && !settled) return null;
  const cards = finalizePreviewCards(candidates, exists);
  if (cards.length === 0 || !cwd) return null;

  return (
    <div data-slot="aui_message-preview-cards" className="mt-2 flex flex-col gap-2">
      {cards.map((candidate) => (
        <PreviewCard
          key={candidate.absPath ?? `url:${candidate.url ?? candidate.title}`}
          candidate={candidate}
          cwd={cwd}
        />
      ))}
    </div>
  );
};


/** 最近一轮的预览卡片（右侧「产物」标签页的数据源，与消息底部预览卡同口径）。 */
export function useThreadPreviewCards(
  messages: readonly ThreadMessage[],
  cwd: string | null,
): { cards: PreviewCandidate[]; settled: boolean } {
  const threadId = useMainSessionId();
  const checkpoints = useRunCheckpoints(threadId ?? undefined);
  const lastTurn = useMemo(() => {
    const index = getTurnIndex(messages);
    const turn = index.turns[index.turns.length - 1];
    if (!turn) return null;
    const anchorIndex = messages[turn.start]?.role === "user" ? turn.start : -1;
    return {
      key: turn.key,
      anchorIndex,
      anchorId: anchorIndex >= 0 ? String(messages[anchorIndex]?.id ?? "") : "",
    };
  }, [messages]);
  const entry = useMemo<CheckpointEntry | null>(() => {
    if (!lastTurn) return null;
    for (let index = checkpoints.length - 1; index >= 0; index -= 1) {
      const candidate = checkpoints[index]!;
      if (lastTurn.anchorId && candidate.anchorMessageId) {
        if (candidate.anchorMessageId === lastTurn.anchorId) return candidate;
        continue;
      }
      if (candidate.anchorIndex === lastTurn.anchorIndex) return candidate;
    }
    return null;
  }, [checkpoints, lastTurn]);
  const turnIds = useMemo(() => checkpointOwnershipTurnIds(entry), [entry]);
  const refreshKey = entry ? checkpointEntryKey(entry) : "none";
  const { byTurn, settled } = useTurnEdits(threadId, cwd, turnIds, refreshKey);
  const turnText = useMemo(() => {
    if (!lastTurn || !cwd) return "";
    return getTurnParts(messages, lastTurn.key)
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n\n");
  }, [messages, lastTurn, cwd]);
  const candidates = useMemo(() => {
    if (!cwd || !turnText) return [];
    const changedPaths = new Set(
      entry?.rewound === true
        ? []
        : flattenTurnEdits(byTurn, turnIds)
            .filter((edit) => isPrimaryTurnEdit(edit, cwd))
            .map((edit) => edit.rel),
    );
    return collectPreviewCandidates(turnText, { cwd, homeDir: null, changedPaths });
  }, [cwd, turnText, byTurn, turnIds, entry?.rewound]);
  const [exists, setExists] = useState<ReadonlySet<string> | null>(null);
  const candidatesKey = useMemo(
    () =>
      candidates
        .map((candidate) => candidate.absPath ?? `url:${candidate.url ?? ""}`)
        .join("\u0001"),
    [candidates],
  );
  useEffect(() => {
    if (!cwd || candidatesKey === "") {
      setExists(null);
      return;
    }
    let alive = true;
    const absPaths = candidates
      .map((candidate) => candidate.absPath)
      .filter((path): path is string => typeof path === "string" && path.length > 0);
    void statArtifactPaths(cwd, absPaths).then(
      (stats) => {
        if (alive) setExists(stats ? new Set(stats.keys()) : null);
      },
      () => {
        if (alive) setExists(null);
      },
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, candidatesKey]);
  const cards = useMemo(
    () => finalizePreviewCards(candidates, exists),
    [candidates, exists],
  );
  return { cards, settled };
}
