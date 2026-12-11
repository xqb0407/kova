"use client";

/**
 * 「完全访问」确认弹窗：凡是把会话切到 auto 审批档的入口都先过这一张。
 *
 * 完全访问把确认环节整个拿掉——agent 可以直接改工作区外的文件、执行任意命令、
 * 访问网络。而它在权限下拉里只是其中一个选项，单击即生效，试探菜单时很容易顺手选中；
 * 所以这里把范围与风险摊开，二次确认后才真正下发 set_mode。取消则什么都不发，
 * 当前档位保持不变。
 *
 * 用应用自己的确认弹窗语言：AlertDialog + destructive 确认按钮 + 红色警示图标，
 * 文案按本项目「问不问/干什么」的档位口径写，不照搬外部产品的授权页。
 * 入口（mode-picker、goal-strip）只负责打开；确认后要发什么请求由调用方决定，
 * 本组件不持有业务状态。
 */
import type { FC } from "react";
import { useEffect, useState } from "react";
import { TriangleAlertIcon } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useT } from "@/lib/i18n";

/** 这一档实际放开的三类能力（与 sidecar auto 档的工具面一致）。
 *  只存 key：模块常量不能在建表时翻译，否则语言被烧死在求值时刻。 */
const SCOPE_ITEMS = [
  {
    labelKey: "chat.fullAccess.scopeFilesLabel",
    detailKey: "chat.fullAccess.scopeFilesDetail",
  },
  {
    labelKey: "chat.fullAccess.scopeCommandsLabel",
    detailKey: "chat.fullAccess.scopeCommandsDetail",
  },
  {
    labelKey: "chat.fullAccess.scopeNetworkLabel",
    detailKey: "chat.fullAccess.scopeNetworkDetail",
  },
] as const;

export const FullAccessConfirmDialog: FC<{
  open: boolean;
  /** 确认请求在途：禁用两个按钮，避免连点重复下发 */
  busy?: boolean;
  onCancel: () => void;
  /** sandboxLift 为 true = 用户勾了「同时解除工作区沙箱」（仅沙箱开启时出现勾选框） */
  onConfirm: (sandboxLift: boolean) => void;
  /** 工作区沙箱档是否开启：开启时弹窗额外提供「解除写限制」勾选框 */
  sandboxEnabled?: boolean;
  /** 沙箱被 KOVA_SANDBOX=workspace 强开：应用内无法解除，只显示说明 */
  sandboxForced?: boolean;
}> = ({
  open,
  busy = false,
  onCancel,
  onConfirm,
  sandboxEnabled = false,
  sandboxForced = false,
}) => {
  const t = useT();
  // 每次打开重置为默认勾选（主流程 = 放开写限制，与文案承诺一致）；
  // 关闭态不重置，避免收起动画期间勾选状态闪变。
  const [liftSandbox, setLiftSandbox] = useState(true);
  useEffect(() => {
    if (open) setLiftSandbox(true);
  }, [open]);
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader className="gap-2">
          <AlertDialogTitle className="flex items-center gap-2">
            <TriangleAlertIcon className="text-red-600 dark:text-red-400 size-4 shrink-0" />
            {t("chat.fullAccess.title")}
          </AlertDialogTitle>
          <AlertDialogDescription className="leading-relaxed">
            {t("chat.fullAccess.description")}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <ul className="bg-muted/40 flex flex-col gap-2 rounded-xl p-3.5 text-xs leading-relaxed">
          {SCOPE_ITEMS.map(({ labelKey, detailKey }) => (
            <li key={labelKey} className="flex gap-2">
              <span className="bg-foreground/40 mt-1.5 size-1 shrink-0 rounded-full" />
              <span className="text-muted-foreground">
                <span className="text-foreground font-medium">{t(labelKey)}</span>
                {" —— "}
                {t(detailKey)}
              </span>
            </li>
          ))}
        </ul>

        <p className="text-muted-foreground text-xs leading-relaxed">
          {t("chat.fullAccess.warning")}
        </p>

        {sandboxEnabled && sandboxForced ? (
          <p className="text-amber-600 dark:text-amber-400 text-xs leading-relaxed">
            {t("chat.fullAccess.sandboxForced")}
          </p>
        ) : null}
        {sandboxEnabled && !sandboxForced ? (
          // 沙箱与审批正交：这一档只免审批，越界写仍被工作区沙箱物理拦截。
          // 主流做法是完全访问连带解除沙箱；默认勾选（承诺与行为一致），
          // 取消勾选则保留沙箱——弹窗文案如实说明"仍会被拦"。
          <label
            className="hover:bg-muted/50 flex cursor-pointer items-start gap-2 rounded-lg p-2.5 text-xs leading-relaxed transition-colors"
          >
            <Checkbox
              checked={liftSandbox}
              onCheckedChange={(v) => setLiftSandbox(v === true)}
              className="mt-0.5"
              aria-label={t("chat.fullAccess.liftSandboxLabel")}
            />
            <span className="text-muted-foreground">
              <span className="text-foreground font-medium">
                {t("chat.fullAccess.liftSandboxLabel")}
              </span>
              <br />
              {t("chat.fullAccess.liftSandboxDetail")}
            </span>
          </label>
        ) : null}
        {sandboxEnabled && !sandboxForced && !liftSandbox ? (
          <p className="text-amber-600 dark:text-amber-400 text-xs leading-relaxed">
            {t("chat.fullAccess.sandboxKept")}
          </p>
        ) : null}

        <AlertDialogFooter>
          <AlertDialogCancel size="default" disabled={busy} onClick={onCancel}>
            {t("common.action.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            size="default"
            disabled={busy}
            onClick={() =>
              onConfirm(sandboxEnabled && !sandboxForced && liftSandbox)
            }
          >
            {t("chat.fullAccess.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
