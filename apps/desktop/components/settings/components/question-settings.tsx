"use client";

import { useEffect, type FC } from "react";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { Segmented } from "@/components/custom-ui/segmented";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import {
  getQuestionSettings,
  refreshQuestionSettings,
  saveQuestionSettings,
  useQuestionSettings,
  useQuestionSettingsHydrated,
  type QuestionSettings as QuestionConfig,
  type QuestionWaitMode,
} from "@/lib/pi/question-settings";

/**
 * 提问设置区块（设置 → 智能体 → 智能体配置）。
 *
 * Question 工具是否等待回答按会话模式分三档：全局默认 / 目标模式 / 计划模式。
 * 事实源在 sidecar kv pi.question（判定见 tools/question-settings.ts 与
 * question-tools.ts）；这里只做镜像与保存，提问发生在 sidecar 工具调用路径上，
 * 不需要重开会话。
 *
 * 说明文案随选中档位变化：同一个「跳过」在目标模式是「最多等 60 秒后按推荐项
 * 继续」，在其他模式是「不弹卡直接继续」——只写一行静态说明会误导。
 */
const MODES: QuestionWaitMode[] = ["block", "skip", "auto"];

const ROWS = [
  { key: "defaultMode", labelKey: "settings.question.defaultMode" },
  { key: "goalMode", labelKey: "settings.question.goalMode" },
  { key: "planMode", labelKey: "settings.question.planMode" },
] as const;

const DESC_KEYS: Record<
  (typeof ROWS)[number]["key"],
  Record<QuestionWaitMode, string>
> = {
  defaultMode: {
    block: "settings.question.defaultModeBlock",
    skip: "settings.question.defaultModeSkip",
    auto: "settings.question.defaultModeAuto",
  },
  goalMode: {
    block: "settings.question.goalModeBlock",
    skip: "settings.question.goalModeSkip",
    auto: "settings.question.goalModeAuto",
  },
  planMode: {
    block: "settings.question.planModeBlock",
    skip: "settings.question.planModeSkip",
    auto: "settings.question.planModeAuto",
  },
};

export const QuestionSettings: FC = () => {
  const t = useT();
  const settings = useQuestionSettings();
  // 水合前 store 里是默认档：这时保存会用默认值覆盖已存配置，控件必须禁用
  const hydrated = useQuestionSettingsHydrated();

  // 设置页挂载时补一次水合：启动早期 sidecar 未就绪时，模块级 init 可能停在默认值
  useEffect(() => {
    void refreshQuestionSettings();
  }, []);

  const modeOptions = MODES.map((mode) => ({
    value: mode,
    label: t(`settings.question.${mode}`),
  }));

  const update = (key: keyof QuestionConfig, mode: QuestionWaitMode) => {
    // 用 store 当前值而不是本次渲染的快照：连续快速点击两行时，第二次保存
    // 不能把第一行刚写进去的值覆盖回旧快照
    const latest = getQuestionSettings();
    if (latest[key] === mode) return;
    saveQuestionSettings({ ...latest, [key]: mode }).catch(() => {
      toast.error(t("settings.question.saveFailed"));
    });
  };

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">{t("settings.question.title")}</h2>
      <p className="text-muted-foreground text-sm leading-relaxed">
        {t("settings.question.desc")}
      </p>

      {/* 与同页 AI 审查/电脑控制一致：多行卡不画分隔线，靠行内边距分组 */}
      <div className="bg-muted/50 divide-none mt-1 flex flex-col rounded-2xl p-2">
        {ROWS.map((row) => {
          const mode = settings[row.key];
          const descId = `question-setting-${row.key}-desc`;
          return (
            <SettingRow
              key={row.key}
              label={t(row.labelKey)}
              desc={t(DESC_KEYS[row.key][mode])}
              descId={descId}
            >
              <Segmented
                value={mode}
                options={modeOptions}
                onChange={(next) => update(row.key, next)}
                ariaLabel={t(row.labelKey)}
                describedBy={descId}
                disabled={!hydrated}
              />
            </SettingRow>
          );
        })}
      </div>

      {!hydrated ? (
        <p className="text-muted-foreground px-1 text-ui leading-relaxed" role="status">
          {t("settings.question.loading")}
        </p>
      ) : null}
      <p className="text-muted-foreground border-border/50 mt-1 px-1 pt-2 text-ui leading-relaxed">
        {t("settings.question.footer")}
      </p>
    </section>
  );
};
