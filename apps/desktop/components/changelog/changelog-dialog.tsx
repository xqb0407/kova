"use client";

/**
 * 帮助菜单 → 更新日志：完整版本历史弹窗。
 *
 * 与「设置 → 更新日志」同一份数据（随包 CHANGELOG），也复用
 * ChangelogTimeline；区别是这里从菜单直接弹出，不把用户带离当前视图。
 */
import { useEffect, useState, type FC } from "react";
import { getVersion } from "@/desktop-bridge/app";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { isDesktop } from "@/lib/desktop-env";
import { changelogForLocale } from "@/lib/changelog";
import { useLocale, useT } from "@/lib/i18n";
import { ChangelogTimeline } from "./changelog-timeline";

export const ChangelogDialog: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
}> = ({ open, onOpenChange }) => {
  const t = useT();
  const locale = useLocale();
  const entries = changelogForLocale(locale);
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);

  // 当前版本徽标：打开时取一次（拿不到不影响日志展示）
  useEffect(() => {
    if (!open || !isDesktop()) return;
    let cancelled = false;
    void getVersion()
      .then((version) => {
        if (!cancelled) setCurrentVersion(version);
      })
      .catch(() => {
        // 版本读取失败只影响徽标
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader className="border-border/60 border-b pb-4">
          <DialogTitle>{t("settings.changelog.title")}</DialogTitle>
          <DialogDescription>
            {t("settings.changelog.subtitle")}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[65vh] overflow-y-auto overscroll-contain pr-1">
          {entries.length > 0 ? (
            <ChangelogTimeline
              entries={entries}
              currentVersion={currentVersion}
            />
          ) : (
            <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl px-5 py-8 text-center">
              <div className="text-sm font-medium">
                {t("settings.changelog.empty")}
              </div>
              <div className="text-muted-foreground text-ui leading-5">
                {t("settings.changelog.emptyDesc")}
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="border-border/60 border-t pt-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.action.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
