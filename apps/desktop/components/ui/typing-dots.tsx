"use client";

import { cn } from "@/lib/utils";

const DOTS = [0, 1, 2];

/**
 * 三点等待动画：三颗 4px 圆点依次起伏（只动 transform / opacity）。
 *
 * 用在 16px 左右的窄槽里替代 5×5 点阵——点阵缩到这个尺寸，未点亮的 dot 仍以
 * 0.15 透明度铺在底下，看上去是一块发灰的网格而不是「在等」。
 * 透明度与位移对 `prefers-reduced-motion` 直接降级为静止三点。
 */
function TypingDots({
  className,
  dotClassName,
}: {
  className?: string;
  dotClassName?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn("inline-flex items-center gap-[2px]", className)}
    >
      {/* 与 DotMatrix 同款：keyframes 提到 HTML 作用域注册一次，多实例复用 */}
      <style href="aui-typing-dots" precedence="low">
        {
          "@keyframes aui-typing-dots{0%,100%{opacity:.35;transform:translateY(0)}50%{opacity:1;transform:translateY(-2px)}}"
        }
      </style>
      {DOTS.map((i) => (
        <span
          key={i}
          className={cn(
            "size-1 rounded-full bg-current",
            "motion-reduce:animate-none motion-safe:animate-[aui-typing-dots_1.05s_ease-in-out_infinite]",
            dotClassName,
          )}
          style={{ animationDelay: `${i * 0.14}s` }}
        />
      ))}
    </span>
  );
}

export { TypingDots };
