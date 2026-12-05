"use client";

import { useEffect, type FC } from "react";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import {
  refreshSubagentSettings,
  saveSubagentSettings,
  useSubagentSettings,
} from "@/lib/pi/subagent-settings";
import type { BackgroundTaskReportMode } from "pi-protocol";

/**
 * 后台任务区块（设置 → 智能体 → 智能体配置）。
 *
 * 事实源在 sidecar kv（pi.backgroundTasksEnabled / pi.backgroundTaskReport）；
 * 总开关翻转由 sidecar 整表重建工具（runInBackground 参数是否下发在工具
 * schema 组装时决定），已开会话也能拿到新参数表。
 */

const REPORT_MODE_OPTIONS: Array<{
  value: BackgroundTaskReportMode;
  labelKey: string;
}> = [
  { value: "auto", labelKey: "settings.backgroundTasks.report_auto" },
  { value: "inbox", labelKey: "settings.backgroundTasks.report_inbox" },
];

export const BackgroundTasksSettings: FC = () => {
  const t = useT();
  const settings = useSubagentSettings();

  useEffect(() => {
    void refreshSubagentSettings();
  }, []);

  /** 两项共用一次保存：单项变化全量带上（sidecar 缺省项保留现值） */
  const save = (patch: {
    backgroundTasksEnabled?: boolean;
    backgroundTaskReport?: BackgroundTaskReportMode;
  }) => {
    saveSubagentSettings({ ...settings, ...patch }).catch(() => {
      toast.error(t("settings.agentConfig.saveFailed"));
    });
  };

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">{t("settings.backgroundTasks.title")}</h2>
      <p className="text-muted-foreground text-sm leading-relaxed">
        {t("settings.backgroundTasks.desc")}
      </p>

      <div className="bg-muted/50 divide-none mt-1 flex flex-col rounded-2xl p-2">
        <SettingRow
          label={t("settings.backgroundTasks.enabled")}
          desc={t("settings.backgroundTasks.enabledDesc")}
        >
          <Switch
            checked={settings.backgroundTasksEnabled}
            onCheckedChange={(checked) => save({ backgroundTasksEnabled: checked })}
          />
        </SettingRow>

        {/* 完成回投方式：只在开关打开时有意义 */}
        <SettingRow
          label={t("settings.backgroundTasks.report")}
          desc={t("settings.backgroundTasks.reportDesc")}
        >
          <Select
            value={settings.backgroundTaskReport}
            onValueChange={(v) =>
              save({ backgroundTaskReport: v as BackgroundTaskReportMode })
            }
            disabled={!settings.backgroundTasksEnabled}
            items={REPORT_MODE_OPTIONS.map((o) => ({
              value: o.value,
              label: t(o.labelKey),
            }))}
          >
            <SelectTrigger size="sm" className="w-44 border bg-background">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {REPORT_MODE_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {t(o.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      </div>

      <p className="text-muted-foreground border-border/50 mt-1  px-1 pt-2 text-ui leading-relaxed">
        {t("settings.backgroundTasks.footer")}
      </p>
    </section>
  );
};
