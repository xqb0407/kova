"use client";

import { useEffect, type FC } from "react";
import { Switch } from "@/components/ui/switch";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import { saveBrowserConfig, useBrowserConfig } from "@/lib/settings/browser-config";
import {
  refreshComputerConfig,
  saveComputerConfig,
  useComputerConfig,
  useComputerConfigHydrated,
} from "@/lib/settings/computer-use-config";
import { isDesktop } from "@/lib/desktop-env";

/**
 * 「本机桌面」区块（设置 → 智能体 → 电脑控制）——读/操作用户真实桌面的授权。
 *
 * 与浏览器控制同页（browser-settings）：上半屏管本机窗口，下半屏管应用内网页。
 * 越过应用边界的一共四条，逐级放开：
 * - 电脑控制：右侧「电脑」面板的投屏与 computer_* 工具（默认关）；
 * - 允许前台控制：真的点/输入需要移动光标并抢前台（默认关，独立授权）；
 * - 允许看图：窗口画面可以发给模型（默认关，面板里看得见 ≠ 进上下文）；
 * - 屏幕截图：模型可主动截整块屏幕（默认关）。
 *
 * 事实源：截图 / 浏览器开关在 sidecar（SQLite kv pi.browser），电脑控制三项在
 * sidecar kv `pi.computer`（主进程 cu_* 读同一行）；这里只做镜像，乐观更新
 * 失败回滚并提示。
 */
export const ComputerControlSettings: FC = () => {
  const t = useT();
  const browserTools = useBrowserConfig();
  const computerUse = useComputerConfig();
  const hydrated = useComputerConfigHydrated();

  // 进页面先重读一次：镜像是缓存，可能停在 sidecar 未就绪时的默认值
  useEffect(() => {
    void refreshComputerConfig();
  }, []);

  const save = (patch: Partial<typeof computerUse>) => {
    saveComputerConfig(patch).catch(() => {
      toast.error(t("settings.agentConfig.saveFailed"));
    });
  };

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2 pt-1">
        <h3 className="text-ui font-semibold">{t("settings.computerControl.title")}</h3>
        {/* Beta 标记：M2 只有 Windows 前台档，macOS 的操作通道还没接（与 PTC 同一样式） */}
        <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-[0.6875rem] font-medium">
          {t("settings.computerControl.beta")}
        </span>
      </div>
      <div className="bg-muted/50 divide-none flex flex-col rounded-2xl p-2">
        <SettingRow
          label={t("settings.computerControl.computerUse")}
          desc={t("settings.computerControl.computerUseDesc")}
        >
          <Switch
            checked={computerUse.enabled}
            disabled={!hydrated}
            onCheckedChange={(v) => save({ enabled: v })}
          />
        </SettingRow>
        <SettingRow
          label={t("settings.computerControl.foreground")}
          desc={t("settings.computerControl.foregroundDesc")}
        >
          <Switch
            checked={computerUse.foreground}
            disabled={!hydrated || !computerUse.enabled}
            onCheckedChange={(v) => save({ foreground: v })}
          />
        </SettingRow>
        <SettingRow
          label={t("settings.computerControl.observeImage")}
          desc={t("settings.computerControl.observeImageDesc")}
        >
          <Switch
            checked={computerUse.observeImage}
            disabled={!hydrated || !computerUse.enabled}
            onCheckedChange={(v) => save({ observeImage: v })}
          />
        </SettingRow>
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
