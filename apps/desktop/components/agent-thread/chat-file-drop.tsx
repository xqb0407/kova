"use client";

import { useCallback, useEffect, useRef, useState, type FC } from "react";
import { createPortal } from "react-dom";
import { FileUpIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useAddAttachments } from "./use-add-attachments";

/** 只接外部文件拖拽：会话拖拽（application/x-kova-*）、文本选区与页面内元素拖拽
 *  都放行。注意 Chromium 里拖动页面内 <img> 也可能在 types 里带 Files，不能只凭
 *  types 判断，需结合 dragstart 判定拖拽来源。 */
const hasFilePayload = (dataTransfer: DataTransfer | null): boolean =>
  Array.from(dataTransfer?.types ?? []).includes("Files");

/** 页面内自己的外部文件投放区（文件树导入等）：整窗附件拖拽必须让位，
 *  否则 capture 会先把文件收成聊天附件，树永远收不到 drop */
const isInsideFileDropzone = (target: EventTarget | null): boolean =>
  target instanceof Element && !!target.closest("[data-file-dropzone]");

/** 弹窗打开时不接管文件拖拽：遮罩 z-40 会被 z-50 的弹窗盖住，drop 却仍
 *  落在背景 composer 上，用户看不到反馈。data-closed 是退场动画期间的标记，
 *  仍按打开处理。 */
const hasOpenModal = (): boolean =>
  typeof document !== "undefined" &&
  !!document.querySelector(
    '[role="alertdialog"]:not([data-closed]), [data-slot="dialog-content"]:not([data-closed])',
  );

type DropState = {
  /** 文件拖拽进入窗口（显示遮罩） */
  active: boolean;
};

/**
 * 整窗文件拖拽（全屏遮罩）：拖文件进入应用窗口任意位置——对话列、侧边栏、
 * 右栏面板、欢迎页空白——都显示遮罩，松手把附件加进当前会话的输入框。
 *
 * 用 window 级 capture 监听而不是给某个 DOM 容器挂 handler：
 * - 全屏遮罩意味着触发区就是窗口本身，容器方案覆盖不到侧栏/面板；
 * - drop 必须抢在 CodeMirror 之前（composer 的 contentDOM 自带 drop 处理，
 *   会把文件文本读进草稿）；capture + stopPropagation 让文件拖拽不再落到
 *   编辑器上，普通文本/选区拖拽不受影响。
 *
 * 只在对话页 enabled（管理页/搜索页/设置页自己的拖入导入与拖拽语义不能被
 * 接管）；enabled=false 时只保留「阻止 Electron 默认 file:// 导航」的兜底。
 *
 * dragenter/dragleave 用计数而不是直接按元素进出：拖拽经过子元素时外层会
 * 收到成对的 leave/enter，只按最后一次 leave 收起会把遮罩闪没。真正离开
 * 窗口时 relatedTarget 为 null（Chromium 也不一定补 dragend），按它复位。
 */
export function useChatFileDrop(enabled: boolean): DropState {
  const { addDroppedFiles } = useAddAttachments();
  const [active, setActive] = useState(false);
  const reset = useCallback(() => setActive(false), []);
  // 页面内拖拽（dragstart 在页面内触发）与外部文件拖入区分开：前者即使
  // dataTransfer.types 带 Files（页面内图片/画布）也不能弹附件遮罩
  const internalDragRef = useRef(false);

  // 拖拽途中 enabled 翻假（开搜索/进管理页/设置）：立刻收遮罩
  useEffect(() => {
    if (!enabled) reset();
  }, [enabled, reset]);

  useEffect(() => {
    if (!enabled) return;
    let depth = 0;
    let fileDrag = false;
    const stopDrag = () => {
      depth = 0;
      fileDrag = false;
      setActive(false);
    };

    const onDragEnter = (event: globalThis.DragEvent) => {
      if (internalDragRef.current || !hasFilePayload(event.dataTransfer)) return;
      // 页面内自己的投放区（文件树导入）/ 弹窗打开：不接管这次拖拽
      if (isInsideFileDropzone(event.target) || hasOpenModal()) {
        stopDrag();
        return;
      }
      // 必须拦下：否则浏览器把文件当作 URL 打开（Electron 会导航到 file://）
      event.preventDefault();
      fileDrag = true;
      depth += 1;
      setActive(true);
    };
    const onDragOver = (event: globalThis.DragEvent) => {
      if (internalDragRef.current || !fileDrag || isInsideFileDropzone(event.target)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (event: globalThis.DragEvent) => {
      if (internalDragRef.current || !fileDrag || isInsideFileDropzone(event.target)) return;
      if (event.relatedTarget === null) {
        stopDrag();
        return;
      }
      depth = Math.max(0, depth - 1);
      if (depth === 0) stopDrag();
    };
    const onDrop = (event: globalThis.DragEvent) => {
      if (internalDragRef.current) {
        // 页面内拖拽在窗口内落下：dragend 有时会被 drop 目标吞掉，这里顺手复位
        internalDragRef.current = false;
        return;
      }
      if (!fileDrag || !hasFilePayload(event.dataTransfer)) return;
      if (isInsideFileDropzone(event.target)) {
        stopDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const files = Array.from(event.dataTransfer?.files ?? []);
      stopDrag();
      if (files.length > 0) void addDroppedFiles(files);
    };
    const onDragEnd = () => stopDrag();

    const capture = true;
    window.addEventListener("dragenter", onDragEnter, capture);
    window.addEventListener("dragover", onDragOver, capture);
    window.addEventListener("dragleave", onDragLeave, capture);
    window.addEventListener("drop", onDrop, capture);
    window.addEventListener("dragend", onDragEnd, capture);
    return () => {
      window.removeEventListener("dragenter", onDragEnter, capture);
      window.removeEventListener("dragover", onDragOver, capture);
      window.removeEventListener("dragleave", onDragLeave, capture);
      window.removeEventListener("drop", onDrop, capture);
      window.removeEventListener("dragend", onDragEnd, capture);
      stopDrag();
    };
  }, [addDroppedFiles, enabled]);

  // 整窗兜底：enabled=false（管理页/设置页）或拖到没有处理器的区域时，拦掉
  // Electron 默认的 file:// 导航。只 preventDefault 不 stopPropagation——
  // 资料库拖入导入等组件自己的 drop 处理器仍按原顺序先收到事件，照常工作。
  useEffect(() => {
    const onDragStart = (event: globalThis.DragEvent) => {
      // 在冒泡阶段（root 上的 React handler 之后）判断 defaultPrevented：
      // 头像等元素主动 preventDefault 取消拖拽时不会触发 dragend，不能把标记留下
      internalDragRef.current = !event.defaultPrevented;
      if (internalDragRef.current) reset();
    };
    const onDragEnd = () => {
      internalDragRef.current = false;
    };
    const guard = (event: globalThis.DragEvent) => {
      if (!internalDragRef.current && hasFilePayload(event.dataTransfer)) event.preventDefault();
    };
    // dragstart 用冒泡阶段：React 在 root 上的 onDragStart 先执行，能读到
    // defaultPrevented（头像等取消拖拽时事件不会产生 dragend）
    window.addEventListener("dragstart", onDragStart);
    window.addEventListener("dragend", onDragEnd, true);
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => {
      window.removeEventListener("dragstart", onDragStart);
      window.removeEventListener("dragend", onDragEnd, true);
      window.removeEventListener("dragover", guard);
      window.removeEventListener("drop", guard);
    };
  }, [reset]);

  return { active };
}

/**
 * 全屏拖拽遮罩：portal 到 body，不受对话列卡片的 overflow/transform 影响，
 * 盖住侧边栏、消息流与右栏面板。pointer-events-none 让 drag 事件继续落到
 * 下面的触发区（window 级监听本身不依赖命中元素）。
 */
export const ChatFileDropOverlay: FC<{ active: boolean }> = ({ active }) => {
  const t = useT();
  if (!active || typeof document === "undefined") return null;
  return createPortal(
    <div className="bg-background/70 animate-in fade-in-0 fixed inset-0 z-40 flex items-center justify-center p-6 backdrop-blur-sm duration-150 motion-reduce:animate-none pointer-events-none">
      <div className="bg-background border-primary/50 flex max-w-sm flex-col items-center gap-2 rounded-2xl border-2 border-dashed px-8 py-6 text-center shadow-lg">
        <FileUpIcon className="text-primary size-7" />
        <p className="text-sm font-medium">{t("chat.composer.dropFilesTitle")}</p>
        <p className="text-muted-foreground text-xs">
          {t("chat.composer.dropFilesHint")}
        </p>
      </div>
    </div>,
    document.body,
  );
};
