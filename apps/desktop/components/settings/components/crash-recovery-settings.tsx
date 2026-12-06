"use client";

import { useEffect, type FC } from "react";
import { SettingRow } from "@/components/custom-ui/setting-row";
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
import type { CrashRecoveryMode } from "pi-protocol";

/**
 * 崩溃恢复区块（设置 → 智能体 → 智能体配置）。
 *
 * 事实源在 sidecar kv `pi.crashRecovery`；每次写运行账本/做恢复决策时实时读，
 * 所以切换即刻生效，不用重启 sidecar。默认 auto：模型请求中断自动重试，
 * 副作用工具中断只提示、永不自动重跑。
 */

const MODE_OPTIONS: Array<{ value: CrashRecoveryMode; labelKey: string }> = [
  { value: "off", labelKey: "settings.crashRecovery.off" },
  { value: "manual", labelKey: "settings.crashRecovery.manual" },
  { value: "auto", labelKey: "settings.crashRecovery.auto" },
];

export const CrashRecoverySettings: FC = () => {
  const t = useT();
  const settings = useSubagentSettings();

  useEffect(() => {
    void refreshSubagentSettings();
  }, []);

  const save = (crashRecovery: CrashRecoveryMode) => {
    saveSubagentSettings({ ...settings, crashRecovery }).catch(() => {
      toast.error(t("settings.agentConfig.saveFailed"));
    });
  };

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">{t("settings.crashRecovery.title")}</h2>
      <p className="text-muted-foreground text-sm leading-relaxed">
        {t("settings.crashRecovery.desc")}
      </p>

      <div className="bg-muted/50 divide-none mt-1 flex flex-col rounded-2xl p-2">
        <SettingRow
          label={t("settings.crashRecovery.mode")}
          desc={t("settings.crashRecovery.modeDesc")}
        >
          <Select
            value={settings.crashRecovery}
            onValueChange={(v) => save(v as CrashRecoveryMode)}
            items={MODE_OPTIONS.map((o) => ({
              value: o.value,
              label: t(o.labelKey),
            }))}
          >
            <SelectTrigger size="sm" className="w-44 border bg-background">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MODE_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {t(o.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      </div>

      <p className="text-muted-foreground border-border/50 mt-1 px-1 pt-2 text-ui leading-relaxed">
        {t("settings.crashRecovery.footer")}
      </p>
    </section>
  );
};
