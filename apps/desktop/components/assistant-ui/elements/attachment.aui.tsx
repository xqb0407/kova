"use client";

import { type FC } from "react";
import dynamic from "next/dynamic";
import {
  XIcon,
  PlusIcon,
  FileText,
  Loader2Icon,
  AlertCircleIcon,
} from "lucide-react";
import {
  AttachmentPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  useAuiState,
  useAui,
} from "@assistant-ui/react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Avatar, AvatarImage, AvatarFallback } from "@/components/ui/avatar";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { useAttachmentSrc } from "@/hooks/use-attachment-src";
import { fileUrlToLocalPath } from "@/lib/attachments/prompt-attachments";
import {
  focusPanelTab,
  openAttachmentFileTab,
} from "@/lib/panels/panel-tabs";
import { formatBytes } from "@/lib/panels/artifacts";
import { cn } from "@/lib/utils";

/** 彩色文件图标（material-file-icons ~1.5MB）按需加载，别拉进主 chunk；
 *  path 只用扩展名查表，传附件文件名即可 */
const FileTypeIcon = dynamic(
  () =>
    import("@/components/agent-thread/agent-panel/file-type-icon").then(
      (m) => m.FileTypeIcon,
    ),
  {
    ssr: false,
    loading: () => <FileText className="text-muted-foreground size-8 shrink-0" />,
  },
);

/** 消息图片点击：在右侧面板的「图片」标签里预览（同类型复用，不堆标签） */
function openImageInPanel(src: string, title: string): void {
  focusPanelTab("image", { url: src, title: title || "图片" });
  window.dispatchEvent(new Event("agent-panel:open"));
}

const AttachmentThumb: FC = () => {
  const src = useAttachmentSrc();

  return (
    <Avatar className="aui-attachment-tile-avatar h-full w-full rounded-none after:hidden">
      <AvatarImage
        src={src}
        alt="Attachment preview"
        className="aui-attachment-tile-image rounded-none object-cover"
      />
      <AvatarFallback>
        <FileText className="aui-attachment-tile-fallback-icon text-muted-foreground size-6 stroke-[1.5]" />
      </AvatarFallback>
    </Avatar>
  );
};

const AttachmentUI: FC = () => {
  const aui = useAui();
  const src = useAttachmentSrc();
  const isComposer = aui.attachment.source !== "message";

  const isImage = useAuiState((s) => s.attachment.type === "image");
  const typeLabel = useAuiState((s) => {
    const type = s.attachment.type;
    switch (type) {
      case "image":
        return "Image";
      case "document":
        return "Document";
      case "file":
        return "File";
      default:
        return type;
    }
  });

  const uploadState = useAuiState((s) =>
    s.attachment.status.type === "running"
      ? "uploading"
      : s.attachment.status.type === "incomplete" &&
          s.attachment.status.reason === "error"
        ? "error"
        : undefined,
  );
  const isUploading = uploadState === "uploading";
  const isError = uploadState === "error";

  const errorMessage = useAuiState((s) =>
    s.attachment.status.type === "incomplete" &&
    s.attachment.status.reason === "error"
      ? (s.attachment.status.message ?? "Upload failed")
      : undefined,
  );
  // 矩形卡数据：文件名 + 类型/大小小字。size 只在草稿态有（PendingAttachment.file），
  // 已发送消息的附件只剩 content parts，没有体积
  const attName = useAuiState((s) => s.attachment.name);
  const fileSize = useAuiState((s) => {
    const a = s.attachment;
    return "file" in a && a.file ? a.file.size : undefined;
  });
  const metaLabel = (() => {
    const dot = attName.lastIndexOf(".");
    const ext = dot > 0 ? attName.slice(dot + 1).toUpperCase() : "";
    const base = ext || (isImage ? "图片" : typeLabel === "Image" ? "文件" : typeLabel);
    return fileSize != null ? `${base} · ${formatBytes(fileSize)}` : base;
  })();

  /** 文档附件：content 的 file part 带本地路径（file:// URL 或绝对路径）。
   *  草稿态（路径载荷的「+」选中/粘贴文本）与已发送消息都带这个 part，
   *  只有网页端内联 data: 载荷的文档没有路径——那种点开也没得看。 */
  const localPath = useAuiState((s) => {
    if (s.attachment.type === "image") return null;
    const part = s.attachment.content?.find((c) => c.type === "file");
    if (!part || part.type !== "file" || !part.data) return null;
    return fileUrlToLocalPath(part.data);
  });

  /** 文档芯片点击：右侧面板看全文（复用 file 标签的附件模式，不新增常驻入口）。
   *  草稿态也开——附件已经在磁盘上，发送前先读一遍是正常诉求。 */
  const openAttachment = () => {
    if (!localPath) return;
    openAttachmentFileTab(localPath, attName || "附件");
    window.dispatchEvent(new Event("agent-panel:open"));
  };

  /** 缩略图点击：右侧面板预览（不再弹全屏 QuickLook） */
  const openPreview = () => {
    if (src) openImageInPanel(src, attName);
  };

  // 图片保留方形缩略图（预览即内容）；文档/其他文件改参考稿的矩形卡：
  // 彩色图标 + 名称（超宽省略号）+ 下方「类型 · 大小」小字
  if (!isImage) {
    return (
      <TooltipProvider>
        <Tooltip>
          <AttachmentPrimitive.Root
            data-testid={isComposer ? "composer-attachment" : undefined}
            className={cn(
              "aui-attachment-root flex items-center gap-1",
              isComposer &&
                "animate-in fade-in-0 zoom-in-95 duration-200 motion-reduce:animate-none",
            )}
          >
            <TooltipTrigger
              render={
                <div
                  className={cn(
                    "aui-attachment-card bg-muted/40 border-border/60 hover:bg-muted focus-visible:ring-ring/50 relative flex cursor-pointer items-center overflow-hidden border text-left transition-colors outline-none focus-visible:ring-1 active:scale-[0.96] motion-reduce:transition-none",
                    // 输入框里与图片缩略图同高（图片 size-14）：固定 w-44、
                    // 删除按钮收进卡片内，换行后列对齐；消息气泡外保留
                    // 带类型/大小副行的矩形卡（w-56）。
                    isComposer
                      ? "h-14 w-44 gap-2 rounded-lg pl-2 pr-1"
                      : "w-56 gap-2.5 rounded-xl px-3 py-2",
                    isError && "border-destructive/60",
                  )}
                  role="button"
                  tabIndex={0}
                  onClick={(event) => {
                    // 卡片内的「删除」是真实 <button>：点它只移除附件，不打开面板
                    if ((event.target as HTMLElement | null)?.closest("button"))
                      return;
                    openAttachment();
                  }}
                  onKeyDown={(event) => {
                    if (!localPath) return;
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    openAttachment();
                  }}
                  aria-label={`${typeLabel} attachment${
                    isError ? ", upload failed" : isUploading ? ", uploading" : ""
                  }`}
                >
                  <FileTypeIcon path={attName} className="size-8 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div
                      className={cn(
                        "truncate font-medium text-foreground/90",
                        isComposer ? "text-xs" : "text-sm",
                      )}
                    >
                      {attName}
                    </div>
                    <div
                      className={cn(
                        "text-muted-foreground truncate",
                        isComposer ? "text-[11px]" : "text-xs",
                      )}
                    >
                      {metaLabel}
                    </div>
                  </div>
                  {/* 删除按钮收进卡片内：不再挂在卡片外把布局撑出一截，
                      固定宽度下整行 chip 对齐 */}
                  {isComposer && <AttachmentRemoveInline />}
                  {isUploading && (
                    <div
                      aria-hidden="true"
                      className="aui-attachment-tile-uploading bg-background/60 animate-in fade-in-0 absolute inset-0 flex items-center justify-center backdrop-blur-[2px] motion-reduce:animate-none"
                    >
                      <Loader2Icon className="text-muted-foreground size-4 animate-spin" />
                    </div>
                  )}
                  {isError && (
                    <div
                      aria-hidden="true"
                      className="aui-attachment-tile-error bg-background/70 animate-in fade-in-0 absolute inset-0 flex items-center justify-center backdrop-blur-[2px] motion-reduce:animate-none"
                    >
                      <AlertCircleIcon className="text-destructive size-4" />
                    </div>
                  )}
                </div>
              }
            />
          </AttachmentPrimitive.Root>
          <TooltipContent side="top">
            <AttachmentPrimitive.Name />
            {errorMessage && (
              <p className="aui-attachment-error-message">{errorMessage}</p>
            )}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider>
      <Tooltip>
        <AttachmentPrimitive.Root
          data-testid={isComposer ? "composer-attachment" : undefined}
          className={cn(
            "aui-attachment-root relative",
            isComposer &&
              "animate-in fade-in-0 zoom-in-95 duration-200 motion-reduce:animate-none",
            isImage &&
              !isComposer &&
              "aui-attachment-root-message only:*:first:size-24",
          )}
        >
          <TooltipTrigger
            render={
              <div
                className={cn(
                  "aui-attachment-tile bg-muted hover:after:bg-foreground/10 focus-visible:ring-ring/50 relative size-14 cursor-pointer overflow-hidden rounded-[calc(var(--composer-radius,1.5rem)-var(--composer-padding,8px))] transition-transform outline-none after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-black/10 after:transition-colors after:ring-inset focus-visible:ring-1 active:scale-[0.96] motion-reduce:transition-none dark:after:ring-white/10",
                  isError &&
                    "after:ring-destructive/60 dark:after:ring-destructive/60",
                )}
                role="button"
                tabIndex={0}
                onClick={src ? openPreview : undefined}
                onKeyDown={(event) => {
                  if (!src) return;
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  openPreview();
                }}
                aria-label={`${typeLabel} attachment${
                  isError
                    ? ", upload failed"
                    : isUploading
                      ? ", uploading"
                      : ""
                }`}
              />
            }
          >
            <AttachmentThumb />
            {isUploading && (
              <div
                aria-hidden="true"
                className="aui-attachment-tile-uploading bg-background/60 animate-in fade-in-0 absolute inset-0 flex items-center justify-center backdrop-blur-[2px] motion-reduce:animate-none"
              >
                <Loader2Icon className="text-muted-foreground size-4 animate-spin" />
              </div>
            )}
            {isError && (
              <div
                aria-hidden="true"
                className="aui-attachment-tile-error bg-background/70 animate-in fade-in-0 absolute inset-0 flex items-center justify-center backdrop-blur-[2px] motion-reduce:animate-none"
              >
                <AlertCircleIcon className="text-destructive size-4" />
              </div>
            )}
          </TooltipTrigger>
          {isComposer && <AttachmentRemove />}
        </AttachmentPrimitive.Root>
        <TooltipContent side="top">
          <AttachmentPrimitive.Name />
          {errorMessage && (
            <p className="aui-attachment-error-message">{errorMessage}</p>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

const AttachmentRemove: FC = () => {
  return (
    <AttachmentPrimitive.Remove
      render={
        <TooltipIconButton
          tooltip="删除文件"
          className="aui-attachment-tile-remove absolute end-1 top-1 size-5 rounded-full bg-black/50! text-white after:absolute after:-inset-1.5 hover:bg-black/70! hover:text-white! active:scale-[0.96] motion-reduce:transition-none"
          side="top"
        />
      }
    >
      <XIcon className="aui-attachment-remove-icon size-3 stroke-[2.5]" />
    </AttachmentPrimitive.Remove>
  );
};

/** 矩形附件卡的移除按钮：随行内布局排布（不走方块卡的角标绝对定位） */
const AttachmentRemoveInline: FC = () => {
  return (
    <AttachmentPrimitive.Remove
      render={
        <TooltipIconButton
          tooltip="删除文件"
          className="text-muted-foreground hover:text-foreground hover:bg-muted size-5 shrink-0 rounded-full active:scale-[0.96] motion-reduce:transition-none"
          side="top"
        />
      }
    >
      <XIcon className="size-3.5 stroke-[2.5]" />
    </AttachmentPrimitive.Remove>
  );
};

export const UserMessageAttachments: FC = () => {
  return (
    <div className="aui-user-message-attachments-end col-span-full col-start-1 row-start-1 flex w-full flex-row flex-wrap justify-end gap-2">
      <MessagePrimitive.Attachments>
        {() => <AttachmentUI />}
      </MessagePrimitive.Attachments>
    </div>
  );
};

export const ComposerAttachments: FC = () => {
  return (
    <div className="aui-composer-attachments flex w-full flex-row flex-wrap items-center gap-1.5 empty:hidden">
      <ComposerPrimitive.Attachments>
        {() => <AttachmentUI />}
      </ComposerPrimitive.Attachments>
    </div>
  );
};

export const ComposerAddAttachment: FC = () => {
  return (
    <ComposerPrimitive.AddAttachment
      render={
        <TooltipIconButton
          tooltip="Add Attachment"
          side="bottom"
          variant="ghost"
          size="icon"
          className="aui-composer-add-attachment text-muted-foreground hover:text-foreground hover:bg-muted size-7 rounded-full active:scale-[0.96] motion-reduce:transition-none"
          aria-label="添加附件"
        />
      }
    >
      <PlusIcon className="aui-attachment-add-icon size-4" />
    </ComposerPrimitive.AddAttachment>
  );
};
