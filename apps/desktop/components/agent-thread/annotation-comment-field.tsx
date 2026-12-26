"use client";

import {
  useLayoutEffect,
  useRef,
  useState,
  type FC,
  type KeyboardEvent,
} from "react";
import { ArrowUpIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const ACTION_BUTTON_SIZE = 28; // size-7
const ACTION_GAP = 6; // gap-1.5

let measureCtx: CanvasRenderingContext2D | null = null;

function measureTextWidth(text: string, font: string): number {
  if (!text) return 0;
  if (!measureCtx) {
    measureCtx = document.createElement("canvas").getContext("2d");
  }
  if (!measureCtx) return 0;
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

/**
 * 注释评论输入框：单行时发送按钮与输入框同一行；文字超出单行宽度或含换行后
 * 输入框占满整行、按钮落到右下角（对齐设计图）。
 */
export const AnnotationCommentField: FC<{
  value: string;
  onChange: (value: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  placeholder: string;
  actionLabel: string;
  onAction: () => void;
}> = ({ value, onChange, onKeyDown, placeholder, actionLabel, onAction }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [multiline, setMultiline] = useState(false);

  // 用「单行状态下的输入框可用宽度」判断是否换行：展开后输入框变宽也不会来回抖动
  useLayoutEffect(() => {
    const container = containerRef.current;
    const textarea = textareaRef.current;
    if (!container || !textarea) return;

    const measure = () => {
      const containerStyle = getComputedStyle(container);
      const paddingX =
        parseFloat(containerStyle.paddingLeft) +
        parseFloat(containerStyle.paddingRight);
      const available =
        container.clientWidth - paddingX - ACTION_BUTTON_SIZE - ACTION_GAP;
      const textareaStyle = getComputedStyle(textarea);
      const font = `${textareaStyle.fontSize} ${textareaStyle.fontFamily}`;
      const lines = value.split("\n");
      const tooWide = lines.some(
        (line) => measureTextWidth(line, font) > available,
      );
      setMultiline(value.includes("\n") || tooWide);
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [value]);

  return (
    <div
      ref={containerRef}
      className={cn(
        "border-border/70 bg-background focus-within:border-ring focus-within:ring-ring/50 rounded-[10px] border px-3 py-1.5 transition-colors focus-within:ring-1",
        multiline ? "flex flex-col gap-1" : "flex items-center gap-1.5",
      )}
    >
      <Textarea
        ref={textareaRef}
        autoFocus
        rows={1}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        style={{ maxHeight: 160 }}
        className={cn(
          "min-h-0 max-h-40 resize-none overflow-y-auto overscroll-contain rounded-none border-0 bg-transparent p-0 text-sm shadow-none focus-visible:border-0 focus-visible:bg-transparent focus-visible:ring-0 dark:bg-transparent",
          multiline ? "w-full" : "flex-1",
        )}
      />
      <div className={cn(multiline && "flex justify-end")}>
        <Button
          type="button"
          size="icon"
          aria-label={actionLabel}
          onClick={onAction}
          className="size-7 shrink-0 rounded-full"
        >
          <ArrowUpIcon className="size-4" />
        </Button>
      </div>
    </div>
  );
};
