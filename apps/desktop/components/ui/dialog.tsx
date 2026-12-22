"use client";

import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { OcclusionSlot } from "@/components/custom-ui/occlusion-slot";
import {
  DialogOpenStateProvider,
  useDialogContentSnapshot,
  useMirroredOpen,
} from "@/components/ui/dialog-open-state";

function Dialog({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: DialogPrimitive.Root.Props) {
  const mirrored = useMirroredOpen(open, defaultOpen, onOpenChange);
  return (
    <DialogOpenStateProvider open={mirrored.open}>
      <DialogPrimitive.Root
        data-slot="dialog"
        {...props}
        open={mirrored.open}
        onOpenChange={mirrored.handleOpenChange}
      />
    </DialogOpenStateProvider>
  );
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ children, ...props }: DialogPrimitive.Portal.Props) {
  // 遮挡注册挂在 Portal 上、不是 DialogContent：直接用 Portal 自组浮层的调用方
  // （截图预览 image-data.tsx 就是）也必须注册，否则面板 webview 盖上来。
  //
  // children 必须解构出来显式渲染：JSX 的显式子节点会覆盖 `{...props}` 里的
  // children，直接写 `<Portal {...props}><OcclusionSlot/></Portal>` 会把调用方
  // 传进来的整棵子树悄悄丢掉（弹窗变空壳、点什么都没反应）。
  return (
    <DialogPrimitive.Portal data-slot="dialog-portal" {...props}>
      <OcclusionSlot />
      {children}
    </DialogPrimitive.Portal>
  );
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn(
        // 苹果风遮罩：轻压暗 + 毛玻璃（模糊 + 提饱和），200ms 缓出淡入。
        // 历史问题：WKWebView 上 backdrop-blur 偶发闪黑帧；若复现就把
        // backdrop-blur-* / backdrop-saturate-* 两个类去掉即可回退。
        "data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 fixed inset-0 isolate z-50 bg-black/15 duration-200 ease-out backdrop-blur-md backdrop-saturate-150 dark:bg-black/35",
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  forceOverlay = false,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean;
  /** 嵌套在另一个 Dialog 里时强制渲染自身遮罩：Base UI 默认把嵌套弹窗的
   *  Backdrop 判为 nested 并跳过，导致子弹窗浮在父弹窗上却没有遮罩。 */
  forceOverlay?: boolean;
}) {
  const stableChildren = useDialogContentSnapshot(children);
  return (
    <DialogPortal>
      <DialogOverlay forceRender={forceOverlay} />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          "bg-popover text-popover-foreground data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-2xl p-6 text-sm shadow-xl duration-100 outline-none sm:max-w-sm",
          className,
        )}
        {...props}
      >
        {stableChildren}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={
              <Button
                variant="ghost"
                className="absolute top-4 right-4"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2", className)}
      {...props}
    />
  );
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean;
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className,
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          Close
        </DialogPrimitive.Close>
      )}
    </div>
  );
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "cn-font-heading text-base leading-none font-medium",
        className,
      )}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "text-muted-foreground *:[a]:hover:text-foreground text-sm *:[a]:underline *:[a]:underline-offset-3",
        className,
      )}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
