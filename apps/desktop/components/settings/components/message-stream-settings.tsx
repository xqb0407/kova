"use client";

import { useEffect, type FC } from "react";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import {
  getMessageStreamSettings,
  refreshMessageStreamSettings,
  saveMessageStreamSettings,
  useMessageStreamSettings,
  useMessageStreamSettingsHydrated,
} from "@/lib/pi/message-stream-settings";

/**
 * 消息流显示区块（设置 → 智能体 → 智能体配置）。
 *
 * 事实源在 sidecar kv pi.messageStream（读写见 tools/message-stream-settings.ts）；
 * 这里只做镜像与保存。开关仅控制思考块展示：关闭后每轮只留第一条思考，
 * 不改转录、上下文、工具行为与最终回答。
 */
export const MessageStreamSettings: FC = () => {
  const t = useT();
  const settings = useMessageStreamSettings();
  // 水合前 store 是默认值：这时保存会用默认值覆盖已存配置，控件必须禁用
  const hydrated = useMessageStreamSettingsHydrated();

  // 设置页挂载时补一次水合：启动早期 sidecar 未就绪时，模块级 init 可能停在默认值
  useEffect(() => {
    void refreshMessageStreamSettings();
  }, []);

  const updateShowReasoning = (checked: boolean) => {
    // 用 store 当前值而不是本次渲染快照，避免连续切换时旧快照覆盖新值
    const latest = getMessageStreamSettings();
    if (latest.showReasoning === checked) return;
    saveMessageStreamSettings({ ...latest, showReasoning: checked }).catch(() => {
      toast.error(t("settings.messageStream.saveFailed"));
    });
  };

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">
        {t("settings.messageStream.title")}
      </h2>
      <p className="text-muted-foreground text-sm leading-relaxed">
        {t("settings.messageStream.desc")}
      </p>

      <div className="bg-muted/50 divide-none mt-1 flex flex-col rounded-2xl p-2">
        <SettingRow
          label={t("settings.messageStream.showReasoning")}
          desc={t("settings.messageStream.showReasoningDesc")}
        >
          <Switch
            checked={settings.showReasoning}
            disabled={!hydrated}
            aria-label={t("settings.messageStream.showReasoning")}
            onCheckedChange={updateShowReasoning}
          />
        </SettingRow>
      </div>

      {!hydrated ? (
        <p
          className="text-muted-foreground px-1 text-ui leading-relaxed"
          role="status"
        >
          {t("settings.messageStream.loading")}
        </p>
      ) : null}
    </section>
  );
};
