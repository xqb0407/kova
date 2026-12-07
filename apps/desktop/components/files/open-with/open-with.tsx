"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import { FileManagerIcon } from "@/components/files/file-manager-icon";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";
import { isDesktop, isMacPlatform, isWindowsPlatform } from "@/lib/desktop-env";
import { setPreferredEditorId, usePreferredEditorId } from "@/lib/settings/open-with-pref";
import { fsErrorText, fsReveal, openWithEditor, projectReveal } from "@/lib/workspace/fs";
import { useIsRemoteWorkspace } from "@/lib/workspace/remote-projects";
import { EditorIcon } from "./editor-icon";
import { useInstalledEditors } from "./use-installed-editors";

/** 打开目标：cwd + 相对 path，或省略 cwd 用绝对 path */
export interface OpenWithTarget {
  cwd?: string;
  path: string;
  pathKind: "file" | "directory";
}

/** 异步解析目标（会话目录等需要先算目录的入口） */
export type OpenWithTargetResolver = () => Promise<OpenWithTarget | null>;

type MenuVariant = "dropdown" | "context";

const subscribePlatform = () => () => {};

/**
 * 文件管理器文案按平台取；用 useSyncExternalStore 的服务端快照（恒为通用文案）
 * 保证静态导出首帧与客户端 hydration 一致（同 FileManagerIcon 的处理）。
 */
export function useFileManagerLabel(): string {
  const isMac = useSyncExternalStore(subscribePlatform, isMacPlatform, () => false);
  const isWin = useSyncExternalStore(subscribePlatform, isWindowsPlatform, () => false);
  if (isMac) return t("common.openWith.revealInFinder");
  if (isWin) return t("common.openWith.revealInExplorer");
  return t("common.openWith.revealInFileManager");
}

async function openTarget(editorId: string, target: OpenWithTarget): Promise<void> {
  // 先记住选择：即使本次打开失败，下次主按钮仍沿用用户意图
  setPreferredEditorId(editorId);
  if (editorId === "file-manager") {
    const error = target.cwd
      ? await fsReveal(target.cwd, target.path)
      : await projectReveal(target.path);
    if (error) toast.error(fsErrorText(error));
    return;
  }
  const error = await openWithEditor(editorId, target);
  if (error) toast.error(fsErrorText(error));
}

function MenuRow({
  variant,
  onClick,
  disabled,
  className,
  children,
}: {
  variant: MenuVariant;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const props = { onClick, disabled, className, children };
  return variant === "context" ? (
    <ContextMenuItem {...props} />
  ) : (
    <DropdownMenuItem {...props} />
  );
}

function MenuSeparator({ variant }: { variant: MenuVariant }) {
  return variant === "context" ? (
    <ContextMenuSeparator className="bg-border" />
  ) : (
    <DropdownMenuSeparator />
  );
}

function CheckedIcon() {
  return <CheckIcon className="text-muted-foreground size-3.5 shrink-0" />;
}

/**
 * 「打开方式」菜单项：文件管理器 + 已安装编辑器，当前选择打勾。
 * 远程 workspace 不提供本机应用入口，只显示不可用提示。
 */
export function OpenWithMenuItems({
  target,
  variant = "dropdown",
  disabled = false,
}: {
  target: OpenWithTarget;
  variant?: MenuVariant;
  disabled?: boolean;
}) {
  const preferred = usePreferredEditorId();
  const remote = useIsRemoteWorkspace(target.cwd || target.path);
  const { editors, loading } = useInstalledEditors(isDesktop() && !remote);
  const managerLabel = useFileManagerLabel();

  if (remote) {
    return (
      <MenuRow variant={variant} disabled>
        {t("common.fsErrors.notSupported")}
      </MenuRow>
    );
  }

  return (
    <>
      <MenuRow
        variant={variant}
        disabled={disabled}
        onClick={() => void openTarget("file-manager", target)}
      >
        <FileManagerIcon className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{managerLabel}</span>
        {preferred === "file-manager" ? (
          <>
            <CheckedIcon />
            <span className="sr-only">{t("common.openWith.current")}</span>
          </>
        ) : null}
      </MenuRow>

      {loading ? (
        <MenuRow variant={variant} disabled>
          {t("common.openWith.loading")}
        </MenuRow>
      ) : null}

      {!loading && editors.length > 0 ? <MenuSeparator variant={variant} /> : null}

      {editors.map((editor) => (
        <MenuRow
          key={editor.id}
          variant={variant}
          disabled={disabled}
          onClick={() => void openTarget(editor.id, target)}
        >
          <EditorIcon
            iconDataUrl={editor.iconDataUrl}
            className="size-4 shrink-0"
          />
          <span className="min-w-0 flex-1 truncate">{editor.name}</span>
          {preferred === editor.id ? (
            <>
              <CheckedIcon />
              <span className="sr-only">{t("common.openWith.current")}</span>
            </>
          ) : null}
        </MenuRow>
      ))}

      {!loading && editors.length === 0 ? (
        <MenuRow variant={variant} disabled>
          {t("common.openWith.empty")}
        </MenuRow>
      ) : null}
    </>
  );
}

/** 菜单挂载时解析目标（子菜单展开 / picker 打开后才会 mount） */
export function OpenWithMenuLoader({
  target,
  resolveTarget,
  variant = "dropdown",
  disabled = false,
}: {
  target?: OpenWithTarget;
  resolveTarget?: OpenWithTargetResolver;
  variant?: MenuVariant;
  disabled?: boolean;
}) {
  const [resolved, setResolved] = useState<OpenWithTarget | undefined>(target);
  const [loading, setLoading] = useState(!target && Boolean(resolveTarget));
  const [failed, setFailed] = useState(false);
  const resolverRef = useRef(resolveTarget);
  resolverRef.current = resolveTarget;
  const hasResolver = Boolean(resolveTarget);

  useEffect(() => {
    if (target) {
      setResolved(target);
      setLoading(false);
      setFailed(false);
      return;
    }
    if (!hasResolver) {
      setResolved(undefined);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setFailed(false);
    void resolverRef
      .current?.()
      .then((next) => {
        if (!alive) return;
        setResolved(next ?? undefined);
        setFailed(!next);
        setLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setResolved(undefined);
        setFailed(true);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [target, hasResolver]);

  if (loading) {
    return (
      <MenuRow variant={variant} disabled>
        {t("common.openWith.loading")}
      </MenuRow>
    );
  }
  if (!resolved || failed) {
    return (
      <MenuRow variant={variant} disabled>
        {failed ? t("common.openWith.resolveFailed") : t("common.openWith.empty")}
      </MenuRow>
    );
  }
  return <OpenWithMenuItems target={resolved} variant={variant} disabled={disabled} />;
}

/** 文件树 / 会话右键用的「打开方式」子菜单 */
export function OpenWithContextSubmenu({
  target,
  resolveTarget,
  label,
  disabled = false,
}: {
  target?: OpenWithTarget;
  resolveTarget?: OpenWithTargetResolver;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger
        disabled={disabled}
        className="gap-6 rounded-md px-3 py-2 focus:bg-accent"
      >
        <span className="min-w-0 flex-1 truncate">
          {label ?? t("common.openWith.title")}
        </span>
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="w-64 min-w-56">
        <OpenWithMenuLoader
          target={target}
          resolveTarget={resolveTarget}
          variant="context"
          disabled={disabled}
        />
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

/**
 * 工具栏 / 设置页的「打开方式」按钮：主按钮按上次选择打开，
 * 右侧 chevron 打开完整列表。远程 workspace 退化为单按钮定位。
 */
export function OpenWithButton({
  target,
  className,
  disabled = false,
  labelText,
}: {
  target: OpenWithTarget;
  className?: string;
  disabled?: boolean;
  /** 传值时主按钮显示「图标 + 文案」（设置页现有按钮的形态） */
  labelText?: string;
}) {
  const preferred = usePreferredEditorId();
  const remote = useIsRemoteWorkspace(target.cwd || target.path);
  const { editors, loading } = useInstalledEditors(isDesktop() && !remote);
  const managerLabel = useFileManagerLabel();
  const preferredEditor =
    preferred === "file-manager"
      ? null
      : (editors.find((editor) => editor.id === preferred) ?? null);

  // 卸载后偏好悬空：列表加载完仍找不到就回写文件管理器，避免主按钮长期假回退
  useEffect(() => {
    if (!remote && !loading && preferred !== "file-manager" && !preferredEditor) {
      setPreferredEditorId("file-manager");
    }
  }, [remote, loading, preferred, preferredEditor]);

  if (remote) return null;

  const editorId = preferredEditor?.id ?? "file-manager";
  const label = preferredEditor?.name ?? managerLabel;
  // 偏好编辑器尚未探测完时不能静默回退 Finder：先禁用，等列表回来再决定
  const primaryDisabled = disabled || (loading && preferred !== "file-manager");

  const primary = (
    <Button
      variant="outline"
      size={labelText ? "sm" : "icon"}
      className={cn(labelText ? "h-8 shrink-0 gap-1.5" : "size-8 shrink-0")}
      title={label}
      aria-label={label}
      disabled={primaryDisabled}
      onClick={() => void openTarget(editorId, target)}
    >
      {preferredEditor ? (
        <EditorIcon
          iconDataUrl={preferredEditor.iconDataUrl}
          className="size-4.5"
        />
      ) : (
        <FileManagerIcon className="size-4.5" />
      )}
      {labelText ? <span>{labelText}</span> : null}
    </Button>
  );

  return (
    <div className={cn("inline-flex items-center", className)}>
      <ButtonGroup orientation="horizontal" className="h-8 shrink-0">
        {primary}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="outline"
                size="icon"
                className="h-8 w-6 px-0"
                aria-label={t("common.openWith.title")}
                title={t("common.openWith.title")}
                disabled={disabled}
              >
                <ChevronDownIcon className="text-muted-foreground size-3.5" />
              </Button>
            }
          />
          <DropdownMenuContent align="end" sideOffset={4} className="min-w-56">
            <OpenWithMenuLoader target={target} disabled={disabled} />
          </DropdownMenuContent>
        </DropdownMenu>
      </ButtonGroup>
    </div>
  );
}
