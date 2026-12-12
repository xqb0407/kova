"use client";

import type { FC } from "react";
import { Switch } from "@/components/ui/switch";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import { saveBrowserConfig, useBrowserConfig } from "@/lib/settings/browser-config";
import { isDesktop } from "@/lib/desktop-env";

/**
 * 电脑控制区块（设置 → 智能体 → 智能体配置）——读用户真实桌面的授权。
 *
 * 浏览器相关的能力开关、登录态导入、数据清理与站点授权已独立成「浏览器」分区
 * （browser-settings），这里只剩真正越过应用边界的那一条：屏幕截图。它读的是
 * 用户本人的桌面，而不是某个网页，所以单独一个开关、默认关。
 *
 * 事实源在 sidecar（SQLite kv），execute 实时门控；这里只做镜像
 * （lib/browser-config），乐观更新失败回滚并提示。
 */
export const ComputerControlSettings: FC = () => {
  const t = useT();
  const browserTools = useBrowserConfig();

  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-base font-semibold">
        {t("settings.computerControl.title")}
      </h2>
      <p className="text-muted-foreground text-sm leading-relaxed">
        {t("settings.computerControl.desc")}
      </p>
      <div className="bg-muted/50 divide-none flex flex-col rounded-2xl p-2">
        <SettingRow
          label={t("settings.computerControl.screenShot")}
          desc={t("settings.computerControl.screenShotDesc")}
        >
          <Switch
            checked={browserTools.screenShot}
            onCheckedChange={(v) => {
              saveBrowserConfig({ ...browserTools, screenShot: v }).catch(() => {
                toast.error(t("settings.agentConfig.saveFailed"));
              });
            }}
          />
        </SettingRow>
      </div>

      {!isDesktop() ? (
        <p className="text-muted-foreground text-ui leading-5">
          {t("settings.computerControl.webOnlyHint")}
        </p>
      ) : null}
    </section>
  );
};
