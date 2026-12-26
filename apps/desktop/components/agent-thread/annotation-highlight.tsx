"use client";

/**
 * 划词注释高亮同步器：把当前线程草稿注释在消息正文里染色，并在覆盖层上
 * 渲染 1、2… 数字角标 + 蓝色下划线（::highlight 画不了角标）。
 *
 * 消息可能因窗口化挂载/折叠展开/流式重渲而重建 DOM，CSS Custom Highlight
 * 的 Range 会绑到旧文本节点上失效——所以既在注释增删时重算，也用
 * MutationObserver 盯住本线程视口，DOM 一变就按 rAF 合并重算一次；角标与
 * 下划线是 fixed 覆盖层，滚动/尺寸变化也要跟着重算坐标，并用视口矩形裁剪
 * 覆盖层，避免消息滚到头部/输入框后面时角标浮在别的界面上。
 * 作用域限定在最近的 `.aui-thread-root`：消息 id（`pi-msg:<seq>`）主/副会话
 * 会撞号，不能全文档查。
 */
import { useEffect, useRef, useState, type FC } from "react";
import { createPortal } from "react-dom";
import { useAuiState } from "@assistant-ui/react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  chatAnnotationStoreKey,
  useChatAnnotations,
} from "@/lib/composer/use-chat-annotations";
import { openChatAnnotationEditPopover } from "@/lib/composer/chat-annotation-store";
import {
  chatAnnotationHighlightName,
  clearChatAnnotationHighlight,
  syncChatAnnotationHighlights,
  type ChatAnnotationMarker,
} from "@/lib/ui/chat-annotation-highlight";

type MarkerLayer = {
  markers: ChatAnnotationMarker[];
  clip: { left: number; top: number; width: number; height: number };
};

const EMPTY_LAYER: MarkerLayer = {
  markers: [],
  clip: { left: 0, top: 0, width: 0, height: 0 },
};

export const AnnotationHighlightSync: FC = () => {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const annotations = useChatAnnotations(threadId);
  const highlightName = chatAnnotationHighlightName(
    chatAnnotationStoreKey(threadId ?? ""),
  );
  const [layer, setLayer] = useState<MarkerLayer>(EMPTY_LAYER);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const signatureRef = useRef("");

  useEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const root = anchor.closest<HTMLElement>(".aui-thread-root");
    const scope =
      root?.querySelector<HTMLElement>('[data-slot="aui_thread-viewport"]') ??
      root;
    // 角标覆盖层挂在应用外壳（与设置页同一个 stacking context）里：
    // 挂到 body 会绕过外壳的 isolate，导致进入设置页后角标浮在设置页上方
    setPortalTarget(
      anchor.closest<HTMLElement>("[data-wallpaper-view]") ?? document.body,
    );
    let raf = 0;
    const apply = () => {
      raf = 0;
      if (!scope) return;
      const markers = syncChatAnnotationHighlights(
        annotations,
        scope,
        highlightName,
      );
      const rect = scope.getBoundingClientRect();
      const next: MarkerLayer = {
        markers,
        clip: {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
      };
      const signature = JSON.stringify(next);
      if (signature === signatureRef.current) return;
      signatureRef.current = signature;
      setLayer(next);
    };
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(apply);
    };

    apply();
    const observer = new MutationObserver(schedule);
    const resizeObserver = new ResizeObserver(schedule);
    if (scope && annotations.length > 0) {
      observer.observe(scope, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      resizeObserver.observe(scope);
      scope.addEventListener("scroll", schedule, { passive: true });
      window.addEventListener("resize", schedule);
    }
    return () => {
      observer.disconnect();
      resizeObserver.disconnect();
      if (scope) scope.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (raf) cancelAnimationFrame(raf);
      clearChatAnnotationHighlight(highlightName);
      signatureRef.current = "";
    };
  }, [annotations, highlightName]);

  const { markers, clip } = layer;
  return (
    <>
      <span ref={anchorRef} hidden data-slot="aui_chat-annotation-anchor" />
      {portalTarget &&
      markers.length > 0 &&
      clip.width > 0 &&
      clip.height > 0
        ? createPortal(
            <div
              data-slot="aui_chat-annotation-markers"
              className="pointer-events-none fixed z-40 overflow-hidden"
              style={{
                left: clip.left,
                top: clip.top,
                width: clip.width,
                height: clip.height,
              }}
            >
              {markers.map((marker) => {
                // 角标挂在选区最后一个字的右上方（多行时取最后一行行尾）
                const tail =
                  marker.lines[marker.lines.length - 1] ?? marker.rect;
                return (
                <div key={marker.id}>
                  {marker.lines.map((line, index) => (
                    <span
                      key={index}
                      aria-hidden
                      data-slot="aui_chat-annotation-underline"
                      className="pointer-events-none absolute rounded-full bg-primary"
                      style={{
                        left: line.left - clip.left,
                        top: line.top - clip.top + line.height - 2,
                        width: line.width,
                        height: 1,
                      }}
                    />
                  ))}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          data-slot="aui_chat-annotation-marker"
                          data-annotation-id={marker.id}
                          aria-label={`${marker.order}. ${marker.text}`}
                          className="bg-primary text-primary-foreground pointer-events-auto absolute flex size-4.5 -translate-x-1/2 -translate-y-full cursor-pointer items-center justify-center rounded-tl-full rounded-tr-full rounded-br-full rounded-bl-none text-[10px] leading-none font-semibold shadow-sm transition-transform hover:scale-110"
                          style={{
                            left: tail.left - clip.left + tail.width,
                            top: tail.top - clip.top - 2,
                          }}
                          onClick={(event) => {
                            const rect =
                              event.currentTarget.getBoundingClientRect();
                            openChatAnnotationEditPopover({
                              threadId,
                              annotationId: marker.id,
                              rect: {
                                left: rect.left,
                                top: rect.top,
                                width: rect.width,
                                height: rect.height,
                              },
                            });
                          }}
                        >
                          {marker.order}
                        </button>
                      }
                    />
                    <TooltipContent
                      side="top"
                      className="bg-popover text-popover-foreground **:data-[slot=tooltip-arrow]:hidden max-w-80 border px-3 py-2"
                    >
                      <div className="flex flex-col gap-1">
                        <p className="text-muted-foreground text-xs wrap-break-word italic">
                          {marker.text}
                        </p>
                        {marker.comment ? (
                          <p className="text-xs wrap-break-word whitespace-pre-wrap">
                            {marker.comment}
                          </p>
                        ) : null}
                      </div>
                    </TooltipContent>
                  </Tooltip>
                </div>
              );
              })}
            </div>,
            portalTarget,
          )
        : null}
    </>
  );
};
