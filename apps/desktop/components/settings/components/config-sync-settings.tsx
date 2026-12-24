"use client";

/**
 * 设置 → 备份与存储 → 配置同步：
 * 导出/导入跨机配置包（技能/命令/子智能体/MCP/钩子/插件引用）。
 * 导出默认脱敏；包含凭据时强制口令加密。导入先预览 diff，应用前备份覆盖项。
 */
import { useMemo, useState, type FC } from "react";
import {
  DownloadIcon,
  FileTextIcon,
  Loader2Icon,
  UploadIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { toast } from "@/components/ui/toast";
import { open as openDialog, save as saveDialog } from "@/desktop-bridge/plugin-dialog";
import { readTextFile, writeTextFile } from "@/desktop-bridge/plugin-fs";
import { piRequest } from "@/lib/pi/pi-bridge";
import { useT } from "@/lib/i18n";
import { getWorkspace } from "@/lib/workspace/workspace-store";
import type {
  PiConfigAppliedResponse,
  PiConfigCategory,
  PiConfigPackResponse,
  PiConfigPreviewItem,
  PiConfigPreviewResponse,
} from "@/lib/pi/pi-bridge";

const CATEGORIES: PiConfigCategory[] = [
  "skills",
  "commands",
  "subagents",
  "mcpServers",
  "hooks",
  "pluginRefs",
];

const CATEGORY_LABEL_KEYS: Record<PiConfigCategory, string> = {
  skills: "settings.configSync.category.skills",
  commands: "settings.configSync.category.commands",
  subagents: "settings.configSync.category.subagents",
  mcpServers: "settings.configSync.category.mcpServers",
  hooks: "settings.configSync.category.hooks",
  pluginRefs: "settings.configSync.category.pluginRefs",
};

const STATUS_LABEL_KEYS: Record<PiConfigPreviewItem["status"], string> = {
  new: "settings.configSync.status.new",
  update: "settings.configSync.status.update",
  conflict: "settings.configSync.status.conflict",
  same: "settings.configSync.status.same",
};

const APPLY_STATUS_LABEL_KEYS: Record<string, string> = {
  applied: "settings.configSync.status.applied",
  skipped: "settings.configSync.status.skipped",
  failed: "settings.configSync.status.failed",
};

const STATUS_CLASS: Record<string, string> = {
  new: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  update: "bg-blue-500/10 text-blue-700 dark:text-blue-400",
  conflict: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  same: "bg-muted text-muted-foreground",
  applied: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  skipped: "bg-muted text-muted-foreground",
  failed: "bg-destructive/10 text-destructive",
};

function selectionKey(category: string, id: string): string {
  return `${category}\u0000${id}`;
}

function dateStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const ConfigSyncSettings: FC = () => {
  const t = useT();
  const [categories, setCategories] = useState<Record<PiConfigCategory, boolean>>(
    () => ({
      skills: true,
      commands: true,
      subagents: true,
      mcpServers: true,
      hooks: true,
      pluginRefs: true,
    }),
  );
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exportPass, setExportPass] = useState("");
  const [exporting, setExporting] = useState(false);

  const [fileData, setFileData] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [importPass, setImportPass] = useState("");
  const [preview, setPreview] = useState<PiConfigPreviewResponse | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<PiConfigAppliedResponse | null>(null);

  const chosenCategories = useMemo(
    () => CATEGORIES.filter((id) => categories[id]),
    [categories],
  );

  const toggleCategory = (id: PiConfigCategory) => {
    setCategories((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleExport = async () => {
    if (chosenCategories.length === 0) {
      toast.error(t("settings.configSync.chooseCategory"));
      return;
    }
    if (includeSecrets && !exportPass) {
      toast.error(t("settings.configSync.passphraseRequired"));
      return;
    }
    setExporting(true);
    try {
      const res = await piRequest<PiConfigPackResponse>(
        {
          type: "config_export_pack",
          categories: chosenCategories,
          includeSecrets,
          ...(includeSecrets ? { passphrase: exportPass } : {}),
        },
        60_000,
      );
      const path = await saveDialog({
        title: t("settings.configSync.saveDialogTitle"),
        defaultPath: `kova-config-${dateStamp()}.json`,
        filters: [{ name: t("settings.configSync.fileFilter"), extensions: ["json"] }],
      });
      if (!path) return;
      await writeTextFile(path, res.data);
      setExportPass("");
      toast.success(
        t("settings.configSync.exported", { count: res.summary.totalItems }),
      );
    } catch (error) {
      toast.error(
        t("settings.configSync.exportFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setExporting(false);
    }
  };

  const chooseFile = async () => {
    try {
      const picked = await openDialog({
        title: t("settings.configSync.importTitle"),
        multiple: false,
        directory: false,
        filters: [{ name: t("settings.configSync.fileFilter"), extensions: ["json"] }],
      });
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (!path) return;
      const data = await readTextFile(path);
      setFileData(data);
      setFileName(path.split(/[\\/]/u).pop() ?? path);
      setPreview(null);
      setSelected(new Set());
      setApplyResult(null);
      setImportPass("");
    } catch (error) {
      toast.error(
        t("settings.configSync.previewFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  };

  const runPreview = async (data: string, passphrase: string) => {
    const res = await piRequest<PiConfigPreviewResponse>(
      {
        type: "config_preview_pack",
        data,
        ...(passphrase ? { passphrase } : {}),
      },
      60_000,
    );
    setPreview(res);
    const nextSelected = new Set<string>();
    for (const category of res.categories) {
      for (const item of category.items) {
        if (item.selectedByDefault) {
          nextSelected.add(selectionKey(category.id, item.id));
        }
      }
    }
    setSelected(nextSelected);
    return res;
  };

  const handlePreview = async () => {
    if (!fileData) return;
    setPreviewing(true);
    try {
      await runPreview(fileData, importPass);
    } catch (error) {
      setPreview(null);
      toast.error(
        t("settings.configSync.previewFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setPreviewing(false);
    }
  };

  const toggleItem = (category: PiConfigCategory, item: PiConfigPreviewItem) => {
    if (item.status === "same" || item.status === "conflict") return;
    const key = selectionKey(category, item.id);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleApply = async () => {
    if (!fileData || !preview) return;
    const selections = preview.categories.flatMap((category) =>
      category.items
        .filter(
          (item) =>
            selected.has(selectionKey(category.id, item.id)) &&
            item.status !== "same" &&
            item.status !== "conflict",
        )
        .map((item) => ({ category: category.id, id: item.id })),
    );
    if (selections.length === 0) {
      toast.error(t("settings.configSync.chooseItems"));
      return;
    }
    setApplying(true);
    try {
      const workspace = getWorkspace();
      const res = await piRequest<PiConfigAppliedResponse>(
        {
          type: "config_apply_pack",
          data: fileData,
          selections,
          ...(importPass ? { passphrase: importPass } : {}),
          ...(workspace ? { cwd: workspace } : {}),
        },
        60_000,
      );
      setApplyResult(res);
      const applied = res.items.filter((item) => item.status === "applied").length;
      const skipped = res.items.filter((item) => item.status === "skipped").length;
      const failed = res.items.filter((item) => item.status === "failed").length;
      const summary = t("settings.configSync.appliedSummary", { applied, skipped, failed });
      if (failed > 0) toast.warning(summary);
      else toast.success(summary);
      if (res.reloadErrors?.length) {
        toast.warning(
          t("settings.configSync.reloadErrors", { errors: res.reloadErrors.join("; ") }),
        );
      }
      // 应用后重新计算预览，已应用项变 same，UI 不残留可再次点击的旧状态。
      // 刷新失败不影响已成功的应用结果（不把应用误报成失败）
      try {
        await runPreview(fileData, importPass);
      } catch {
        /* 保留当前预览，用户可手动再点预览 */
      }
    } catch (error) {
      toast.error(
        t("settings.configSync.applyFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="flex w-full max-w-5xl flex-col gap-8 self-center px-8 py-8">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-bold tracking-tight">
            {t("settings.configSync.title")}
          </h1>
          <p className="text-muted-foreground text-sm">
            {t("settings.configSync.subtitle")}
          </p>
        </div>

        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">
            {t("settings.configSync.exportTitle")}
          </h2>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            <div className="px-3 py-2">
              <div className="text-sm font-medium">
                {t("settings.configSync.categoriesLabel")}
              </div>
              <div className="text-muted-foreground text-ui leading-5">
                {t("settings.configSync.exportDesc")}
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
                {CATEGORIES.map((id) => (
                  <label
                    key={id}
                    className="hover:bg-muted/70 flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm"
                  >
                    <Checkbox
                      checked={categories[id]}
                      onCheckedChange={() => toggleCategory(id)}
                      aria-label={t(CATEGORY_LABEL_KEYS[id])}
                    />
                    <span>{t(CATEGORY_LABEL_KEYS[id])}</span>
                  </label>
                ))}
              </div>
            </div>
            <SettingRow
              label={t("settings.configSync.includeSecrets")}
              desc={t("settings.configSync.includeSecretsDesc")}
            >
              <Switch
                checked={includeSecrets}
                onCheckedChange={(checked) => setIncludeSecrets(checked === true)}
              />
            </SettingRow>
            {includeSecrets ? (
              <SettingRow
                label={t("settings.configSync.passphrase")}
                desc={t("settings.configSync.passphraseDesc")}
              >
                <Input
                  type="password"
                  value={exportPass}
                  onChange={(event) => setExportPass(event.target.value)}
                  placeholder={t("settings.configSync.passphrasePlaceholder")}
                  className="w-56"
                  autoComplete="new-password"
                />
              </SettingRow>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              onClick={() => void handleExport()}
              disabled={exporting}
              className="gap-1.5"
            >
              {exporting ? (
                <Loader2Icon className="size-4 animate-spin" />
              ) : (
                <DownloadIcon className="size-4" />
              )}
              {exporting
                ? t("settings.configSync.exporting")
                : t("settings.configSync.exportButton")}
            </Button>
            <p className="text-muted-foreground text-ui leading-5">
              {t("settings.configSync.secretsNote")}
            </p>
          </div>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">
            {t("settings.configSync.importTitle")}
          </h2>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            <SettingRow
              label={t("settings.configSync.chooseFile")}
              desc={
                fileName
                  ? t("settings.configSync.fileSelected", { name: fileName })
                  : t("settings.configSync.importDesc")
              }
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5"
                onClick={() => void chooseFile()}
              >
                <UploadIcon className="size-3.5" />
                {t("settings.configSync.chooseFile")}
              </Button>
            </SettingRow>
            <SettingRow
              label={t("settings.configSync.importPassphrase")}
              desc={t("settings.configSync.importPassphraseDesc")}
            >
              <Input
                type="password"
                value={importPass}
                onChange={(event) => setImportPass(event.target.value)}
                placeholder={t("settings.configSync.importPassphrasePlaceholder")}
                className="w-56"
                autoComplete="off"
              />
            </SettingRow>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void handlePreview()}
              disabled={!fileData || previewing}
              className="gap-1.5"
            >
              {previewing ? (
                <Loader2Icon className="size-4 animate-spin" />
              ) : (
                <FileTextIcon className="size-4" />
              )}
              {previewing
                ? t("settings.configSync.previewing")
                : t("settings.configSync.previewButton")}
            </Button>
          </div>

          {preview ? (
            <div className="flex flex-col gap-3">
              <p className="text-muted-foreground text-ui leading-5">
                {t("settings.configSync.packMeta", {
                  platform: preview.pack.source.platform,
                  createdAt: preview.pack.createdAt,
                  encrypted: preview.pack.encrypted
                    ? t("settings.configSync.encryptedTag")
                    : "",
                })}
              </p>
              {preview.categories.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {t("settings.configSync.previewEmpty")}
                </p>
              ) : (
                <div className="bg-muted/50 flex flex-col gap-3 rounded-2xl p-3">
                  <div className="text-sm font-medium">
                    {t("settings.configSync.previewTitle")}
                  </div>
                  {preview.categories.map((category) => (
                    <div key={category.id} className="flex flex-col gap-1">
                      <div className="text-muted-foreground px-1 text-xs font-medium">
                        {t(CATEGORY_LABEL_KEYS[category.id])}
                      </div>
                      <div className="flex flex-col gap-0.5 rounded-xl bg-background/60 p-1">
                        {category.items.map((item) => {
                          const key = selectionKey(category.id, item.id);
                          const disabled =
                            item.status === "same" || item.status === "conflict";
                          return (
                            <div
                              key={item.id}
                              className="hover:bg-muted/50 flex items-start gap-2 rounded-lg px-2 py-1.5"
                            >
                              <Checkbox
                                checked={selected.has(key)}
                                disabled={disabled}
                                onCheckedChange={() => toggleItem(category.id, item)}
                                aria-label={t("settings.configSync.selectItemAria", {
                                  id: item.id,
                                })}
                                className="mt-0.5"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate text-sm">{item.id}</span>
                                  <span
                                    className={`shrink-0 rounded px-1 text-2xs ${STATUS_CLASS[item.status]}`}
                                  >
                                    {t(STATUS_LABEL_KEYS[item.status])}
                                  </span>
                                </div>
                                {item.note ? (
                                  <div className="text-muted-foreground text-xs leading-4">
                                    {item.note}
                                  </div>
                                ) : null}
                              </div>
                              <span className="text-muted-foreground shrink-0 font-mono text-2xs">
                                {item.sha256.slice(0, 8)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      onClick={() => void handleApply()}
                      disabled={applying || selected.size === 0}
                      className="gap-1.5"
                    >
                      {applying ? (
                        <Loader2Icon className="size-4 animate-spin" />
                      ) : (
                        <DownloadIcon className="size-4 rotate-180" />
                      )}
                      {applying
                        ? t("settings.configSync.applying")
                        : t("settings.configSync.applyButton")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {applyResult ? (
            <div className="bg-muted/50 flex flex-col gap-2 rounded-2xl p-3">
              <div className="text-sm font-medium">
                {t("settings.configSync.resultTitle")}
              </div>
              <div className="flex flex-col gap-0.5 rounded-xl bg-background/60 p-1">
                {applyResult.items.map((item) => (
                  <div
                    key={selectionKey(item.category, item.id)}
                    className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm"
                  >
                    <span
                      className={`shrink-0 rounded px-1 text-2xs ${
                        STATUS_CLASS[item.status] ?? ""
                      }`}
                    >
                      {t(
                        APPLY_STATUS_LABEL_KEYS[item.status] ??
                          "settings.configSync.status.skipped",
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{item.id}</span>
                    {item.message ? (
                      <span className="text-muted-foreground max-w-[55%] shrink-0 truncate text-xs">
                        {item.message}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
              {applyResult.backupDir ? (
                <div className="text-muted-foreground break-all font-mono text-xs">
                  {t("settings.configSync.backupDir", { path: applyResult.backupDir })}
                </div>
              ) : null}
              {applyResult.reloadErrors?.length ? (
                <div className="text-destructive text-xs">
                  {t("settings.configSync.reloadErrors", {
                    errors: applyResult.reloadErrors.join("; "),
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
};
