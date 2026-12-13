"use client";

/**
 * 终端配色按钮：月亮/太阳图标 + Popover。
 * 四档模式（跟随主题 / 浅色 / 深色 / 自定义）；自定义档复用设置页的
 * ColorField（背景/文字/光标/选区）。底部终端坞与右侧面板终端共用。
 */
import { useMemo, type FC } from "react";
import { MoonIcon, SunIcon } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/custom-ui/segmented";
import { ColorField } from "@/components/settings/components/theme/color-field";
import {
  DEFAULT_TERMINAL_CUSTOM,
  resetTerminalTheme,
  setTerminalCustomColor,
  setTerminalThemeMode,
  terminalThemeIsDark,
  useTerminalThemePrefs,
  type TerminalColorField,
  type TerminalThemeMode,
} from "@/lib/terminal/theme";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";

const FIELDS: { key: TerminalColorField; labelKey: string }[] = [
  { key: "background", labelKey: "chat.terminalTheme.background" },
  { key: "foreground", labelKey: "chat.terminalTheme.foreground" },
  { key: "cursor", labelKey: "chat.terminalTheme.cursor" },
  { key: "selectionBackground", labelKey: "chat.terminalTheme.selection" },
];

export const TerminalThemeButton: FC<{ className?: string }> = ({
  className,
}) => {
  const t = useT();
  const prefs = useTerminalThemePrefs();
  const dark = terminalThemeIsDark();
  const Icon = dark ? MoonIcon : SunIcon;

  const options = useMemo(
    () => [
      { value: "follow" as const, label: t("chat.terminalTheme.follow") },
      { value: "light" as const, label: t("chat.terminalTheme.light") },
      { value: "dark" as const, label: t("chat.terminalTheme.dark") },
      { value: "custom" as const, label: t("chat.terminalTheme.custom") },
    ],
    [t],
  );

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={t("chat.terminalTheme.label")}
            title={t("chat.terminalTheme.label")}
            className={cn(
              "text-muted-foreground hover:bg-muted hover:text-foreground flex size-6 shrink-0 items-center justify-center rounded-md transition-colors",
              className,
            )}
          />
        }
      >
        <Icon className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-80 gap-3 p-3"
      >
        <div className="text-sm font-medium">{t("chat.terminalTheme.label")}</div>
        <Segmented<TerminalThemeMode>
          value={prefs.mode}
          options={options}
          onChange={(mode) => setTerminalThemeMode(mode)}
          stretch
          ariaLabel={t("chat.terminalTheme.label")}
        />
        {prefs.mode === "custom" ? (
          <div className="flex flex-col gap-2.5">
            <p className="text-muted-foreground text-xs leading-5">
              {t("chat.terminalTheme.customHint")}
            </p>
            {FIELDS.map((field) => (
              <div
                key={field.key}
                className="flex items-center justify-between gap-2"
              >
                <span className="text-sm">{t(field.labelKey)}</span>
                <ColorField
                  value={prefs.custom[field.key]}
                  overridden={
                    prefs.custom[field.key] !==
                    DEFAULT_TERMINAL_CUSTOM[field.key]
                  }
                  onChange={(hex) => setTerminalCustomColor(field.key, hex)}
                  onReset={() => setTerminalCustomColor(field.key, null)}
                />
              </div>
            ))}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground mt-1 self-end"
              onClick={() => resetTerminalTheme()}
            >
              {t("chat.terminalTheme.reset")}
            </Button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
};
