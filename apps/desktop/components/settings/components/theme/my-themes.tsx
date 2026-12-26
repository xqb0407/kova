"use client";

/**
 * 外观页「我的主题」：展示 Agent/手动保存的命名主题。
 *
 * 只做展示与应用/删除；主题的创建与校验在 Agent 工具链和 user-themes 里，
 * 这里不重复实现。点击卡片走 applyThemeFileToPrefs，与「导入主题」完全同一条
 * 路径（含壁纸图安装），避免两套行为分叉。
 */
import { useState, type FC } from "react";
import { ImageIcon, SparklesIcon, Trash2Icon, WandSparklesIcon } from "lucide-react";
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
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { useUiPrefs, type UiPrefs } from "@/lib/settings/ui-prefs";
import { useSkills, setSkillEnabled } from "@/lib/skills/skills";
import { Switch } from "@/components/ui/switch";
import { applyThemeFileToPrefs } from "@/lib/theme/apply-theme";
import { THEME_PRESETS } from "@/lib/theme/presets";
import { summarizeThemeFile } from "@/lib/theme/theme-summary";
import { themeFileToPatch, type ThemeFile } from "@/lib/theme/serialize";
import type { ThemePresetName } from "@/lib/theme/types";
import {
  deleteUserTheme,
  useUserThemes,
  type UserTheme,
} from "@/lib/theme/user-themes";

/**
 * 当前外观是否由这份主题文件产生：只看 themeFileToPatch 实际会写回的字段。
 * 文件里省略的字段（例如没有 typography）应用时不会改动，因此也不参与比较，
 * 否则“没定义字体的主题”永远无法显示为当前。
 */
function themeMatchesPrefs(file: ThemeFile, prefs: UiPrefs): boolean {
  const { patch } = themeFileToPatch(file);
  return Object.entries(patch).every(([key, value]) => {
    const current = (prefs as unknown as Record<string, unknown>)[key];
    return JSON.stringify(current) === JSON.stringify(value);
  });
}

const Swatch: FC<{ theme: UserTheme }> = ({ theme }) => {
  const summary = summarizeThemeFile(theme.file);
  const preset = THEME_PRESETS[summary.preset as ThemePresetName];
  const accent =
    summary.accentCustom ??
    preset?.["light"].accent ??
    preset?.accent ??
    summary.light.foreground;
  return (
    <span
      aria-hidden
      className="h-5 w-8 shrink-0 rounded-[4px] shadow-[inset_0_0_0_1px_rgb(0_0_0/0.08)]"
      style={{
        background: `linear-gradient(135deg, ${summary.light.background} 0%, ${accent} 52%, ${summary.dark.background} 100%)`,
      }}
    />
  );
};

export const MyThemes: FC = () => {
  const t = useT();
  const prefs = useUiPrefs();
  const themes = useUserThemes();
  const [deleteTarget, setDeleteTarget] = useState<UserTheme | null>(null);
  const skills = useSkills(null);
  const themeSkill = skills.skills.find(
    (skill) => skill.scope === "system" && skill.name === "app-theme",
  );
  const [toggling, setToggling] = useState(false);

  const toggleAgent = async (enabled: boolean) => {
    if (!themeSkill || toggling) return;
    setToggling(true);
    try {
      await setSkillEnabled("system", "app-theme", enabled);
    } catch {
      toast.error(t("settings.appearance.myThemesAgentError"));
    } finally {
      setToggling(false);
    }
  };

  /** 让 Agent 设计主题：跳到新对话并把示例提示词写进输入框（壳层监听
   *  kova:new-chat-prompt，见 base.tsx）。 */
  const askAgent = () => {
    window.dispatchEvent(
      new CustomEvent("kova:new-chat-prompt", {
        detail: t("settings.appearance.myThemesAskPrompt"),
      }),
    );
  };

  const apply = (theme: UserTheme) => {
    const result = applyThemeFileToPrefs(theme.file);
    if (!result.ok) {
      toast.error(
        result.code === "wallpaper-save"
          ? t("settings.appearance.myThemesQuota")
          : result.error,
      );
      return;
    }
    toast.success(
      t("settings.appearance.myThemesApplied", { name: theme.name }),
    );
  };

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const result = deleteUserTheme(target.id);
    setDeleteTarget(null);
    if (!result.ok) {
      toast.error(
        result.code === "quota"
          ? t("settings.appearance.myThemesQuota")
          : result.error,
      );
      return;
    }
    toast.success(
      t("settings.appearance.myThemesDeleted", { name: target.name }),
    );
  };

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="text-base font-semibold">
          {t("settings.appearance.myThemesTitle")}
        </h2>
        <p className="text-muted-foreground mt-1 text-sm">
          {t("settings.appearance.myThemesDesc")}
        </p>
      </div>
      <div className="bg-muted/50 rounded-2xl p-2">
        <div className="border-border/60 flex items-center justify-between gap-4 border-b px-3 py-3">
          <div className="text-sm font-medium">
            {t("settings.appearance.myThemesAgentTitle")}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-1.5"
              disabled={themeSkill?.enabled !== true}
              onClick={askAgent}
            >
              <WandSparklesIcon className="size-3.5" aria-hidden />
              {t("settings.appearance.myThemesAskAgent")}
            </Button>
            <Switch
              checked={themeSkill?.enabled === true}
              disabled={!themeSkill || toggling}
              onCheckedChange={(next) => void toggleAgent(next)}
              aria-label={t("settings.appearance.myThemesAgentTitle")}
            />
          </div>
        </div>
        {themes.length === 0 ? (
          <div className="text-muted-foreground flex items-center gap-2.5 px-3 py-4 text-sm">
            <SparklesIcon className="size-4 shrink-0" aria-hidden />
            <span>{t("settings.appearance.myThemesEmpty")}</span>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2 p-2">
            {themes.map((theme) => {
              const active = themeMatchesPrefs(theme.file, prefs);
              const hasImage = Boolean(theme.file.wallpaper?.image);
              return (
                <div
                  key={theme.id}
                  className={cn(
                    "bg-background flex items-center gap-1 rounded-xl border pr-1 shadow-xs",
                    active
                      ? "border-primary/50 ring-primary/15 ring-2"
                      : "hover:border-border",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => apply(theme)}
                    aria-pressed={active}
                    title={t("settings.appearance.myThemesApply")}
                    className="flex min-w-0 items-center gap-2 rounded-l-xl py-1.5 pl-2 pr-1 text-left transition-colors enabled:hover:bg-muted/60"
                  >
                    <Swatch theme={theme} />
                    <span className="max-w-40 truncate text-sm font-medium">
                      {theme.name}
                    </span>
                    {hasImage && (
                      <ImageIcon
                        className="text-muted-foreground size-3.5 shrink-0"
                        aria-label={t("settings.appearance.myThemesImageBadge")}
                      />
                    )}
                    {active && (
                      <span className="text-primary text-ui leading-5">
                        {t("settings.appearance.myThemesActive")}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteTarget(theme)}
                    aria-label={t("settings.appearance.myThemesDelete")}
                    title={t("settings.appearance.myThemesDelete")}
                    className="text-muted-foreground hover:text-destructive flex size-6 items-center justify-center rounded-lg transition-colors hover:bg-muted"
                  >
                    <Trash2Icon className="size-3.5" aria-hidden />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings.appearance.myThemesDeleteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.appearance.myThemesDeleteDesc", {
                name: deleteTarget?.name ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("settings.appearance.myThemesDeleteCancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete}>
              {t("settings.appearance.myThemesDelete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
};
