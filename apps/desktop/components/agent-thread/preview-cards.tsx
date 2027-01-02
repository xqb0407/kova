"use client";

import { useEffect, useMemo, useState, type FC } from "react";
import { useAuiState, type ThreadMessage } from "@assistant-ui/react";
import dynamic from "next/dynamic";
import {
  AppWindowIcon,
  ChevronRightIcon,
  CopyIcon,
  FileIcon,
  FolderSearchIcon,
  GlobeIcon,
  SquareArrowOutUpRightIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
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
  collectGeneratedImageCandidates,
  collectPreviewCandidates,
  finalizePreviewCards,
  mergePreviewCandidates,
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

/** 行内第二列：文件显示所在目录，网站显示地址 */
const locationOf = (candidate: PreviewCandidate): string => {
  if (candidate.kind === "website") return candidate.url ?? "";
  const path = (candidate.relPath ?? candidate.absPath ?? "").replace(/\\/g, "/");
  const slash = path.lastIndexOf("/");
  if (slash < 0) return "";
  return slash === 0 ? "/" : path.slice(0, slash);
};

/** 逐行操作：主按钮「打开」+「⋯」菜单（复制路径 / 默认应用 / Finder），
 *  与检查点卡（checkpoint-card）的文件行同款 ButtonGroup + outline 按钮。 */
const PreviewCardActions: FC<{ candidate: PreviewCandidate; cwd: string; onOpen: () => void }> = ({
  candidate,
  cwd,
  onOpen,
}) => {
  const isWebsite = candidate.kind === "website";
  const relPath = candidate.relPath ?? null;
  const absPath = candidate.absPath ?? "";
  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(isWebsite ? (candidate.url ?? "") : absPath);
      toast.add({ title: "已复制", type: "success" });
    } catch {
      toast.add({ title: "复制失败", type: "warning" });
    }
  };
  return (
    <ButtonGroup orientation="horizontal" className="h-7 shrink-0">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="border-border/60 bg-background hover:bg-muted/60 h-7 gap-1.5 border px-3 text-ui"
        onClick={onOpen}
        title="打开"
      >
        <SquareArrowOutUpRightIcon className="size-4" />
        打开
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              className="border-border/60 bg-background hover:bg-muted/60 h-7 w-7 px-0 text-ui"
              aria-label="更多操作"
              title="更多操作"
            />
          }
        >
          <ChevronRightIcon className="text-muted-foreground size-3.5 rotate-90" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={4} className="w-52">
          <DropdownMenuItem onClick={() => void copyPath()}>
            <CopyIcon className="size-4" />
            {isWebsite ? "复制链接" : "复制路径"}
          </DropdownMenuItem>
          {!isWebsite ? (
            <>
              <DropdownMenuItem onClick={() => void fsOpen(cwd, absPath)}>
                <AppWindowIcon className="size-4" />
                使用默认应用打开
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => void fsReveal(cwd, relPath ?? absPath)}
              >
                <FolderSearchIcon className="size-4" />
                在 Finder 中显示
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
};

/** 展开区的逐文件行：图标 + 文件名 + 目录 + 打开/更多操作（对齐检查点卡） */
const PreviewCardRow: FC<{ candidate: PreviewCandidate; cwd: string }> = ({
  candidate,
  cwd,
}) => {
  const label = leafOf(candidate);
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
  return (
    <div
      data-slot="aui_preview-card"
      className="group/row hover:bg-muted/60 flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors"
    >
      <span className="grid size-5 shrink-0 place-items-center">
        {isWebsite || isHtml ? (
          <GlobeIcon className="text-sky-400 size-4" />
        ) : (
          <FileTypeIcon path={label} />
        )}
      </span>
      <span
        className="text-foreground/90 min-w-0 shrink truncate text-sm font-medium"
        title={isWebsite ? candidate.url : absPath}
      >
        {label}
      </span>
      <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
        {locationOf(candidate)}
      </span>
      <span className="ml-1 flex shrink-0 items-center gap-1">
        <PreviewCardActions candidate={candidate} cwd={cwd} onOpen={openPreview} />
      </span>
    </div>
  );
};

/** 组头的产物摘要：全是图说「N 张图片」，否则说「N 个产物」+ 类型并集 */
function previewSummary(cards: readonly PreviewCandidate[]): {
  label: string;
  kinds: string;
} {
  const allImages = cards.every((c) => c.kind === "image");
  if (allImages) return { label: `${cards.length} 张图片`, kinds: "" };
  const kinds = [
    ...new Set(
      cards.map((c) => {
        switch (c.kind) {
          case "website":
            return "网站";
          case "html":
            return "HTML";
          case "markdown":
            return "文档";
          case "docx":
            return "DOCX";
          case "xlsx":
            return "XLSX";
          case "pptx":
            return "PPTX";
          case "pdf":
            return "PDF";
          case "video":
            return "视频";
          case "audio":
            return "音频";
          case "image":
            return "图片";
          default:
            return "";
        }
      }),
    ),
  ]
    .filter(Boolean)
    .join(" · ");
  return { label: `${cards.length} 个产物`, kinds };
}

/** 平铺列表（产物页签用）：无折叠头，直接一张卡里列出全部行 */
export const PreviewCardsList: FC<{
  cards: readonly PreviewCandidate[];
  cwd: string;
}> = ({ cards, cwd }) => {
  if (cards.length === 0) return null;
  return (
    <div className="bg-card border-border/60 text-ui rounded-xl border">
      <div className="flex flex-col gap-0.5 px-1.5 py-1.5">
        {cards.map((candidate) => (
          <PreviewCardRow
            key={candidate.absPath ?? `url:${candidate.url ?? candidate.title}`}
            candidate={candidate}
            cwd={cwd}
          />
        ))}
      </div>
    </div>
  );
};

/**
 * 本轮产物卡（形态对齐检查点卡 checkpoint-card）：
 * - 单张卡壳，头部整行是折叠开关（chevron + 摘要），默认收起；
 * - 展开后逐行列出文件（图标 + 名称 + 目录 + 类型 + 打开 + 更多操作）；
 * - 一次出三四张生图/交付物也只占一行头部，不再把正文区撑长。
 */
export const PreviewCardsFold: FC<{
  cards: readonly PreviewCandidate[];
  cwd: string;
  defaultOpen?: boolean;
}> = ({ cards, cwd, defaultOpen = false }) => {
  const [open, setOpen] = useState(defaultOpen);
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  if (cards.length === 0) return null;
  const summary = previewSummary(cards);
  return (
    <div className="text-ui">
      <div className="bg-card border-border/60 rounded-xl border">
        <div
          role="button"
          tabIndex={0}
          aria-expanded={open}
          aria-label={open ? "收起本轮产物" : "展开本轮产物"}
          className={cn(
            "flex h-10 cursor-pointer items-center gap-x-2 px-2 transition-colors",
            "hover:bg-muted/60 active:bg-muted/80 focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none",
            open ? "rounded-t-xl rounded-b-none" : "rounded-xl",
          )}
          onClick={() => {
            if (!allowToggle()) return;
            setOpen((v) => !v);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (allowToggle()) setOpen((v) => !v);
            }
          }}
        >
          <ChevronRightIcon
            className={cn(
              "text-muted-foreground size-3.5 shrink-0 transition-transform",
              FOLD_EASE,
              open && "rotate-90",
            )}
            style={{ transitionDuration: `${FOLD_ANIMATION_MS}ms` }}
          />
          <span className="text-foreground shrink-0 text-sm font-medium">
            {summary.label}
          </span>
          {summary.kinds ? (
            <span className="text-muted-foreground shrink-0 text-xs">
              {summary.kinds}
            </span>
          ) : null}
        </div>
        <Collapsible
          open={open}
          style={{
            ["--animation-duration" as string]: `${FOLD_ANIMATION_MS}ms`,
          }}
        >
          <CollapsibleContent
            className={cn(
              "group/pc-content overflow-hidden outline-none",
              FOLD_EASE,
              "motion-reduce:animate-none",
            )}
          >
            <div
              className={cn(
                FOLD_EASE,
                "motion-reduce:animate-none",
                "group-data-open/pc-content:animate-in",
                "group-data-closed/pc-content:animate-out",
                "group-data-open/pc-content:fade-in-0",
                "group-data-closed/pc-content:fade-out-0",
                "group-data-open/pc-content:animation-duration-(--animation-duration)",
                "group-data-closed/pc-content:animation-duration-(--animation-duration)",
              )}
            >
              <div className="border-border/60 flex flex-col gap-0.5 border-t px-1.5 py-1.5">
                {cards.map((candidate) => (
                  <PreviewCardRow
                    key={candidate.absPath ?? `url:${candidate.url ?? candidate.title}`}
                    candidate={candidate}
                    cwd={cwd}
                  />
                ))}
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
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
    if (!cwd) return [];
    // 生图工具落盘的成图：正文通常不点名路径，按工具产出直接补候选
    const imageCandidates = collectGeneratedImageCandidates(parts ?? [], cwd);
    if (!turnText) return mergePreviewCandidates(imageCandidates);
    // 已撤销轮：Markdown/HTML 由归属门禁自动拦下（集合为空），办公/PDF 这类
    // 按引用即可的卡片仍保留——与「撤销只回滚工作区文件」的语义一致。
    const changedPaths = new Set(
      entry?.rewound === true
        ? []
        : flattenTurnEdits(byTurn, turnIds)
            .filter((edit) => isPrimaryTurnEdit(edit, cwd))
            .map((edit) => edit.rel),
    );
    return mergePreviewCandidates(
      imageCandidates,
      collectPreviewCandidates(turnText, {
        cwd,
        homeDir: null,
        changedPaths,
      }),
    );
  }, [cwd, turnText, parts, byTurn, turnIds, entry?.rewound]);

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
    <div data-slot="aui_message-preview-cards" className="mt-2">
      {/* 多张默认收成一行（生图批量产出时不再把答案区撑出小半屏） */}
      <PreviewCardsFold cards={cards} cwd={cwd} />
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
  const turnParts = useMemo(
    () => (lastTurn ? getTurnParts(messages, lastTurn.key) : []),
    [messages, lastTurn],
  );
  const turnText = useMemo(() => {
    if (!lastTurn || !cwd) return "";
    return turnParts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n\n");
  }, [lastTurn, cwd, turnParts]);
  const candidates = useMemo(() => {
    if (!cwd) return [];
    // 生图工具落盘的成图：正文通常不点名路径，按工具产出直接补候选
    const imageCandidates = collectGeneratedImageCandidates(turnParts, cwd);
    if (!turnText) return mergePreviewCandidates(imageCandidates);
    const changedPaths = new Set(
      entry?.rewound === true
        ? []
        : flattenTurnEdits(byTurn, turnIds)
            .filter((edit) => isPrimaryTurnEdit(edit, cwd))
            .map((edit) => edit.rel),
    );
    return mergePreviewCandidates(
      imageCandidates,
      collectPreviewCandidates(turnText, { cwd, homeDir: null, changedPaths }),
    );
  }, [cwd, turnText, turnParts, byTurn, turnIds, entry?.rewound]);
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
