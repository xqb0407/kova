"use client";

import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import { cn } from "@/lib/utils";

function Collapsible({ ...props }: CollapsiblePrimitive.Root.Props) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />;
}

function CollapsibleTrigger({ ...props }: CollapsiblePrimitive.Trigger.Props) {
  return (
    <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />
  );
}

type CollapsibleContentProps = CollapsiblePrimitive.Panel.Props & {
  /** 关闭统一的内容淡入：自带完整折叠动效的面板（如侧边栏会话树）传入。 */
  fade?: boolean;
};

function CollapsibleContent({
  className,
  fade = true,
  ...props
}: CollapsibleContentProps) {
  return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-content"
      // 显式禁用 CSS transition：只有 duration/ease 而没有 transition-property 时
      // 浏览器会退化成 transition-property: all，把 scrollbar-color 也纳入过渡，
      // 拖窗口时触发非合成动画（external 在同位置踩过）。折叠动画只走 keyframes。
      //
      // 展开反馈统一由「当前面板的直接子层」淡入承担：聊天视口里面板高度动画已
      // 归零（逐帧高度在软件合成 + 分数 DPR 下会抖），淡入没有位移、不改变布局。
      // 只作用直接子层，避免嵌套折叠被祖先的 open 误触发。
      className={cn(
        "transition-none",
        // 统一高度关键帧（external 口径）：展开 0 → 面板实测高度、收起反向，
        // 关闭态靠 fill-mode-forwards 钉在高度 0。原先视口内被归零，导致
        // 展开没有动画、收起瞬间消失；分层做齐后恢复。
        "data-open:animate-collapsible-down",
        "data-closed:animate-collapsible-up",
        "data-closed:fill-mode-forwards",
        "data-closed:pointer-events-none",
        // 展开反馈叠加直接子层淡入：无位移、不改变布局，只作用当前面板的子层，
        // 避免嵌套折叠被祖先的 open 误触发。
        fade && [
          "data-open:[&>div]:animate-in",
          "data-open:[&>div]:fade-in-0",
          "data-open:[&>div]:[animation-duration:200ms]",
        ],
        className,
      )}
      {...props}
    />
  );
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
