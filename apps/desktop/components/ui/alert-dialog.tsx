"use client";
import * as React from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { cn } from "@/lib/utils";
import { Button, buttonVariants } from "@/components/ui/button";
import type { VariantProps } from "class-variance-authority";
import { OcclusionSlot } from "@/components/custom-ui/occlusion-slot";
import { X } from "lucide-react";
import {
  DialogOpenStateProvider,
  useDialogContentSnapshot,
  useMirroredOpen,
} from "@/components/ui/dialog-open-state";

function AlertDialogRoot({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof AlertDialog.Root>) {
  const mirrored = useMirroredOpen(open, defaultOpen, onOpenChange);
  return (
    <DialogOpenStateProvider open={mirrored.open}>
      <AlertDialog.Root
        {...props}
        open={mirrored.open}
        onOpenChange={mirrored.handleOpenChange}
      />
    </DialogOpenStateProvider>
  );
}
const AlertDialogTrigger = AlertDialog.Trigger;
const AlertDialogPortal = ({
  children,
  ...props
}: React.ComponentProps<typeof AlertDialog.Portal>) => (
  <AlertDialog.Portal {...props}>
    <OcclusionSlot />
    {children}
  </AlertDialog.Portal>
);

const AlertDialogOverlay = React.forwardRef<
  React.ComponentRef<typeof AlertDialog.Backdrop>,
  React.ComponentPropsWithoutRef<typeof AlertDialog.Backdrop>
>(({ className, ...props }, ref) => (
  <AlertDialog.Backdrop
    ref={ref}
    className={cn(
      // 遮罩：bg-black/10 淡黑色，和你最早版本一致，不加重。
      // z-[100]：AlertDialog 常叠在 Dialog（详情/设置等）之上做二次确认，
      // 同为 z-50 时会被后挂载的 Dialog 内容盖住（实测确认框文字被详情穿透）
      "fixed inset-0 isolate z-[100] bg-black/10 duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
      className
    )}
    {...props}
  />
));
AlertDialogOverlay.displayName = AlertDialog.Backdrop.displayName;

type AlertDialogContentProps = React.ComponentPropsWithoutRef<typeof AlertDialog.Popup> & {
  size?: "sm" | "default" | "lg";
  /** 嵌套在 Dialog/AlertDialog 内时强制渲染遮罩（Base UI 默认跳过 nested Backdrop） */
  forceOverlay?: boolean;
  /** 进行中的不可关闭操作（清理/删除进度）隐藏右上角关闭按钮，避免看起来可点实际无效 */
  hideClose?: boolean;
};
const AlertDialogContent = React.forwardRef<
  React.ComponentRef<typeof AlertDialog.Popup>,
  AlertDialogContentProps
>(({ className, size = "default", forceOverlay = false, hideClose = false, children, ...props }, ref) => {
  const stableChildren = useDialogContentSnapshot(children);
  const sizeClass = {
    sm: "max-w-sm",
    default: "max-w-lg",
    lg: "max-w-2xl",
  }[size];
  return (
    <AlertDialogPortal>
      <AlertDialogOverlay forceRender={forceOverlay} />
      <AlertDialog.Popup
        ref={ref}
        className={cn(
          // min-w 给小弹窗一个体面下限；长内容（长路径/长名称）靠 max-w-[calc(100%-2rem)]
          // 收口，防止 grid + w-full 被 truncate 失效的子项撑破屏幕。
          // overflow-hidden 兜底：内容万一仍超宽（超长无空格串）裁掉而不是溢出。
          "fixed left-[50%] top-[50%] z-[100] grid w-full min-w-[420px] max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-5 overflow-hidden bg-background p-6 shadow-xl duration-200 data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 rounded-2xl",
          sizeClass,
          className
        )}
        {...props}
      >
        {/* 关闭按钮复用 Button 的 ghost 样式（与 DialogContent 一致）：焦点环只在
            focus-visible 出现，避免 Base UI 打开时自动聚焦就画出 ring。 */}
        {!hideClose && (
          <AlertDialog.Close
            render={<Button variant="ghost" size="icon-sm" className="absolute top-4 right-4" />}
          >
            <X />
            <span className="sr-only">关闭</span>
          </AlertDialog.Close>
        )}
        {stableChildren}
      </AlertDialog.Popup>
    </AlertDialogPortal>
  );
});
AlertDialogContent.displayName = AlertDialog.Popup.displayName;

const AlertDialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("flex flex-col space-y-2 text-left", className)}
    {...props}
  />
);
AlertDialogHeader.displayName = "AlertDialogHeader";

const AlertDialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("flex justify-end gap-3", className)}
    {...props}
  />
);
AlertDialogFooter.displayName = "AlertDialogFooter";

const AlertDialogTitle = React.forwardRef<
  React.ComponentRef<typeof AlertDialog.Title>,
  React.ComponentPropsWithoutRef<typeof AlertDialog.Title>
>(({ className, ...props }, ref) => (
  <AlertDialog.Title
    ref={ref}
    // break-words：超长无空格标题（长路径回显）换行而不是撑破弹窗
    className={cn("text-lg font-semibold [overflow-wrap:anywhere]", className)}
    {...props}
  />
));
AlertDialogTitle.displayName = AlertDialog.Title.displayName;

const AlertDialogDescription = React.forwardRef<
  React.ComponentRef<typeof AlertDialog.Description>,
  React.ComponentPropsWithoutRef<typeof AlertDialog.Description>
>(({ className, ...props }, ref) => (
  <AlertDialog.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground [overflow-wrap:anywhere]", className)}
    {...props}
  />
));
AlertDialogDescription.displayName = AlertDialog.Description.displayName;

type AlertDialogActionProps = React.ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof buttonVariants>;
const AlertDialogAction = React.forwardRef<
  HTMLButtonElement,
  AlertDialogActionProps
>(({ className, variant = "destructive", size = "default", ...props }, ref) => (
  <button
    ref={ref}
    className={cn(buttonVariants({ variant, size }), className)}
    {...props}
  />
));
AlertDialogAction.displayName = "AlertDialogAction";

type AlertDialogCancelProps = React.ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof buttonVariants>;
const AlertDialogCancel = React.forwardRef<
  HTMLButtonElement,
  AlertDialogCancelProps
>(({ className, variant = "outline", size = "default", ...props }, ref) => (
  <AlertDialog.Close
    ref={ref}
    className={cn(buttonVariants({ variant, size }), className)}
    {...props}
  />
));
AlertDialogCancel.displayName = "AlertDialogCancel";

export {
  AlertDialogRoot as AlertDialog,
  AlertDialogPortal,
  AlertDialogOverlay,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
};
