"use client";

/**
 * 外观页「氛围点缀」（v2）：开关 + 场景 + 密度。
 * 配置落在 ui.prefs.decorations；主题文件也可以携带（AI 创建），
 * 这里手动设置会覆盖主题带来的值。
 */

import { useState, type FC } from "react";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SliderField } from "./slider-field";
import { useT } from "@/lib/i18n";
import { patchUiPrefs, useUiPrefs } from "@/lib/settings/ui-prefs";
import type {
  DecorationsConfig,
  DecorationScene,
} from "@/lib/theme/types";

const SCENE_OPTIONS: { value: DecorationScene; labelKey: string }[] = [
  { value: "snow", labelKey: "settings.appearance.decorations.sceneSnow" },
  { value: "petals", labelKey: "settings.appearance.decorations.scenePetals" },
  { value: "lantern", labelKey: "settings.appearance.decorations.sceneLantern" },
  { value: "fireflies", labelKey: "settings.appearance.decorations.sceneFireflies" },
];

const DEFAULT_CONFIG: DecorationsConfig = {
  enabled: true,
  scene: "snow",
  intensity: 50,
  motion: "subtle",
  targets: ["chat"],
};

export const DecorationsSection: FC = () => {
  const t = useT();
  const prefs = useUiPrefs();
  const config = prefs.decorations;
  const [sceneOpen, setSceneOpen] = useState(false);

  const update = (patch: Partial<DecorationsConfig>) => {
    patchUiPrefs({
      decorations: { ...(config ?? DEFAULT_CONFIG), ...patch },
    });
  };

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="text-base font-semibold">
          {t("settings.appearance.decorations.title")}
        </h2>
        <p className="text-muted-foreground mt-1 text-sm">
          {t("settings.appearance.decorations.desc")}
        </p>
      </div>
      <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl px-3 py-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">
              {t("settings.appearance.decorations.enable")}
            </div>
            <div className="text-muted-foreground text-ui leading-5">
              {t("settings.appearance.decorations.enableDesc")}
            </div>
          </div>
          <Switch
            checked={config?.enabled === true}
            onCheckedChange={(enabled) => {
              if (enabled) update({ enabled });
              else patchUiPrefs({ decorations: { ...(config ?? DEFAULT_CONFIG), enabled } });
            }}
            aria-label={t("settings.appearance.decorations.enable")}
          />
        </div>
        {config?.enabled && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl px-3 py-3">
              <div className="min-w-0">
                <div className="text-sm font-medium">
                  {t("settings.appearance.decorations.scene")}
                </div>
              </div>
              <Select
                value={config.scene}
                open={sceneOpen}
                onOpenChange={setSceneOpen}
                onValueChange={(next) => {
                  if (next) update({ scene: next as DecorationScene });
                }}
              >
                <SelectTrigger size="sm" className="bg-background border w-36">
                  <SelectValue>
                    {t(
                      SCENE_OPTIONS.find((o) => o.value === config.scene)
                        ?.labelKey ??
                        SCENE_OPTIONS[0]!.labelKey,
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent align="end">
                  {SCENE_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl px-3 py-3">
              <div className="min-w-0">
                <div className="text-sm font-medium">
                  {t("settings.appearance.decorations.intensity")}
                </div>
              </div>
              <div className="w-56">
                <SliderField
                  min={0}
                  max={100}
                  value={config.intensity}
                  onChange={(value) => update({ intensity: value })}
                  minLabel={t("settings.appearance.decorations.intensitySparse")}
                  maxLabel={t("settings.appearance.decorations.intensityDense")}
                  formatValue={(value) => `${value}`}
                />
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  );
};
