"use client";

/**
 * 技能设置页（设置 → 智能体 → 技能）。
 *
 * 事实源在 sidecar：托管层 .md 文档（<app_data>/skills / <cwd>/.kova/skills）
 * + 生态兼容层（.agents/skills，agentskills.io 标准，只读发现）+ kv 里的启用开关；
 * 本页只渲染 useSkills 镜像并发起变更命令。
 * 注入模型的是生效技能的目录元数据（name/description/location 三行），正文由
 * 模型按需 read；同名遮蔽 工作区 > 生态·工作区 > 系统 > 生态·用户。
 *
 * 版式（对齐插件市场的卡片网格）：整页滚动 + 居中定宽内容区 + 搜索/批量/新建
 * 工具行 + 按来源分区的卡片网格（生态兼容 / 工作区级 / 系统级）。三个来源同屏
 * 呈现，不再用页签把其中两类藏起来；每张卡 = 首字母色块 + 名称/来源徽标/描述 +
 * 底部路径与行内操作 + Switch。技能常几十个，搜索仍是第一交互；批量作用于
 * 当前页签搜索后的全部可见条目。
 * 嵌入管理页（插件/专家/技能 → 管理）时页面身份在管理页页头，这里不再重复大标题。
 */
import { useEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import dynamic from "next/dynamic";
import {
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
  FolderGit2Icon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  ToggleLeftIcon,
  ToggleRightIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Segmented } from "@/components/custom-ui/segmented";
import { ProjectScopeMenu } from "@/components/settings/components/project-scope-menu";
import { LetterAvatar } from "@/components/custom-ui/letter-avatar";
import { DiagnosticsBanner } from "./diagnostics-banner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/ui/empty-state";
import { SkillsEmptyArt } from "@/components/ui/empty-illustrations";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  pathBasename,
  useWorkspaceProjectId,
} from "@/lib/workspace/workspace-store";
import { useProjectWorkspaceDir } from "@/lib/pi/pi-projects";
import {
  deleteSkill,
  refreshSkills,
  saveSkill,
  setSkillEnabled,
  setSkillsEnabled,
  skillDisplayName,
  skillTemplate,
  useSkills,
  SKILL_SCOPE_LABEL_KEY,
  type SkillDraft,
  type SkillEntry,
} from "@/lib/skills/skills";
import { t, useT } from "@/lib/i18n";
import { reorderSkillKeys } from "@/lib/skills/skill-order";

/** 与 sidecar MAX_SKILL_BYTES 对齐（128 KB） */
const MAX_SKILL_BYTES = 128 * 1024;

/**
 * 手动排序偏好（本机 UI 偏好，不写技能文件）：数组是"排过序"的 key 序列，
 * 前面的排前面；不在数组里的技能按名称跟在后面。只影响设置页显示——模型
 * 读的技能目录顺序由 sidecar 决定，与这里无关。
 */
const SKILL_ORDER_KEY = "kova.skills.order";

function readSkillOrder(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SKILL_ORDER_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

function writeSkillOrder(order: string[]): void {
  try {
    window.localStorage.setItem(SKILL_ORDER_KEY, JSON.stringify(order));
  } catch {
    // 隐私模式/配额满：排序不可用就不记忆
  }
}

/** 诊断原文形如 `<layer>: <message> (<file>)`：拆成主句与文件路径，列表更好读 */
function splitDiagnostic(text: string): { message: string; path: string | null } {
  const match = text.match(/^(.*?)\s+\((.*)\)$/);
  return match ? { message: match[1]!, path: match[2]! } : { message: text, path: null };
}

/** 预览弹窗的 Markdown 渲染是重依赖（Streamdown），点开预览时才拉取 */
const MarkdownText = dynamic(
  () =>
    import("@/components/assistant-ui/elements/markdown-text").then((m) => ({
      default: m.MarkdownText,
    })),
  {
    ssr: false,
    loading: () => <p className="text-muted-foreground text-sm leading-relaxed">{t("settings.skills.markdownLoading")}</p>,
  },
);

const SCOPE_LABEL = SKILL_SCOPE_LABEL_KEY;

/** 应用外观主题的内置技能：允许启用/禁用作为 AI 主题设计总开关；
 *  编辑/删除仍按内置托管锁死（文件升级会覆盖/补回）。 */
const AGENT_THEME_SKILL = "app-theme";

/** 作用域页签 → 标题/说明的词典键（字面量，键位守卫测试要求） */
const TAB_LABEL: Record<"compat" | "workspace" | "system", string> = {
  compat: "settings.skills.sectionCompat",
  workspace: "settings.skills.sectionWorkspace",
  system: "settings.skills.sectionSystem",
};
const TAB_HINT: Record<"compat" | "workspace" | "system", string> = {
  compat: "settings.skills.sectionCompatHint",
  workspace: "settings.skills.sectionWorkspaceHint",
  system: "settings.skills.sectionSystemHint",
};

/** 生态兼容区的来源徽标（同一区里混排用户层与工作区层） */
const COMPAT_TAG: Partial<Record<SkillEntry["scope"], string>> = {
  compat: "settings.skills.tagCompatUser",
  "compat-workspace": "settings.skills.tagCompatWorkspace",
};

/** 条目稳定 key：插件技能可能跨插件同名，必须带 pluginId/qualifiedName。 */
const skillEntryKey = (entry: SkillEntry): string =>
  `${entry.scope}:${entry.pluginId ?? ""}:${skillDisplayName(entry)}`;

/** 表单草稿（正文承载用户编辑的 Markdown；字节数实时提示上限） */
type FormDraft = {
  name: string;
  description: string;
  content: string;
  disableModelInvocation: boolean;
};

function entryToForm(entry: SkillEntry): FormDraft {
  return {
    name: entry.name,
    description: entry.description,
    content: entry.content,
    disableModelInvocation: entry.disableModelInvocation === true,
  };
}

function formToDraft(form: FormDraft): SkillDraft {
  return {
    name: form.name.trim(),
    description: form.description.trim(),
    content: form.content,
    ...(form.disableModelInvocation ? { disableModelInvocation: true } : {}),
  };
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** 弹窗的目标：新建 / 编辑既有 / 导入 Markdown 文档 */
type EditorTarget =
  | { mode: "create"; scope: "system" | "workspace" }
  | { mode: "edit"; entry: SkillEntry }
  | { mode: "import"; scope: "system" | "workspace" };

function editorScope(target: EditorTarget): "system" | "workspace" {
  if (target.mode === "edit") return target.entry.scope === "workspace" ? "workspace" : "system";
  return target.scope;
}

// ---------------------------------------------------------------------------
// 编辑 / 导入弹窗
// ---------------------------------------------------------------------------

/** Markdown 内容区：编辑/预览共用同一块画布高度，切页签不跳版 */
const SkillMarkdownField: FC<{
  value: string;
  onChange: (value: string) => void;
  tab: "edit" | "preview";
  placeholder?: string;
}> = ({ value, onChange, tab, placeholder }) => {
  const t = useT();
  return (
  <div className="bg-background h-72 overflow-hidden rounded-xl border">
    {tab === "edit" ? (
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        className="h-full w-full resize-none bg-transparent p-4 font-mono text-ui leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      />
    ) : (
      <div className="h-full overflow-y-auto p-4">
        {value.trim() ? (
          <MarkdownText text={value} />
        ) : (
          <p className="text-muted-foreground text-sm leading-relaxed">
            {t("settings.skills.noContentPreview")}
          </p>
        )}
      </div>
    )}
  </div>
  );
};

const SkillEditorDialog: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: EditorTarget | null;
  /** 工作区层保存所需的 cwd（当前选中工作区） */
  workspaceCwd: string | null;
}> = ({ open, onOpenChange, target, workspaceCwd }) => {
  const t = useT();
  const isEdit = target?.mode === "edit";
  const isImport = target?.mode === "import";
  const [form, setForm] = useState<FormDraft>({
    name: "",
    description: "",
    content: skillTemplate(""),
    disableModelInvocation: false,
  });
  const [raw, setRaw] = useState("");
  const [fallbackName, setFallbackName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 正文/原文的编辑-预览页签：打开弹窗时回到编辑 */
  const [contentTab, setContentTab] = useState<"edit" | "preview">("edit");

  // 打开时回填（编辑途中不随外部清单刷新重置）
  useEffect(() => {
    if (!open || !target) return;
    setForm(
      target.mode === "edit"
        ? entryToForm(target.entry)
        : {
            name: "",
            description: "",
            content: skillTemplate(""),
            disableModelInvocation: false,
          },
    );
    setRaw("");
    setFallbackName("");
    setError(null);
    setBusy(false);
    setContentTab("edit");
  }, [open, target]);

  if (!target) return null;
  const scope = editorScope(target);
  const scopeNeedsCwd = scope === "workspace" && !workspaceCwd;
  const docBytes = byteLength(
    `---\nname: ${form.name}\ndescription: ${form.description}\n---\n\n${form.content}`,
  );
  const rawBytes = byteLength(raw);
  const byteCount = isImport ? rawBytes : docBytes;

  const setField = <K extends keyof FormDraft>(key: K, value: FormDraft[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await saveSkill({
        scope,
        cwd: scope === "workspace" ? workspaceCwd ?? undefined : undefined,
        // 系统层保存后补拉正在浏览的工作区视图（按 cwd 分桶，否则列表不刷新）
        viewCwd: workspaceCwd ?? undefined,
        ...(isEdit ? { name: target.entry.name } : {}),
        ...(isImport
          ? { raw, ...(fallbackName.trim() ? { fallbackName: fallbackName.trim() } : {}) }
          : { draft: formToDraft(form) }),
      });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[calc(100dvh-6rem)] max-h-[860px] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        {/* 页头：标题 + 保存位置，无图标（对齐 MCP 编辑弹窗），正文滚动时保持可见 */}
        <div className="flex shrink-0 items-start px-6 py-5 pr-14">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-md font-semibold tracking-tight">
              {target.mode === "create"
                ? t("settings.skills.createTitle")
                : target.mode === "import"
                  ? t("settings.skills.importTitle")
                  : t("settings.skills.editTitle", { name: target.entry.name })}
            </DialogTitle>
            <DialogDescription className="mt-1 truncate text-sm">
              {scope === "workspace"
                ? t("settings.skills.saveWorkspaceDesc", { cwd: workspaceCwd ?? "" })
                : t("settings.skills.saveSystemDesc")}
            </DialogDescription>
          </div>
        </div>

        {/* 表单主体：可滚动；页脚固定，避免长正文把保存键推出视口 */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
          <div className="flex flex-col gap-5">
            {isImport ? (
              <>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Label className="text-sm font-medium">{t("settings.skills.rawLabel")}</Label>
                      <Segmented
                        value={contentTab}
                        onChange={setContentTab}
                        options={[
                          { value: "edit", label: t("settings.skills.editTab") },
                          { value: "preview", label: t("settings.skills.previewTab") },
                        ]}
                      />
                    </div>
                    <span
                      className={cn(
                        "font-mono text-ui leading-5",
                        byteCount > MAX_SKILL_BYTES
                          ? "text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      {t("settings.skills.sizeLimit", { size: formatBytes(byteCount) })}
                    </span>
                  </div>
                  <p className="text-muted-foreground text-ui leading-5">
                    {t("settings.skills.importHint")}
                  </p>
                  <SkillMarkdownField
                    value={raw}
                    onChange={setRaw}
                    tab={contentTab}
                    placeholder={t("settings.skills.importPlaceholder")}
                  />
                </div>
                <div className="flex w-64 max-w-full flex-col gap-1.5">
                  <Label className="text-sm font-medium">{t("settings.skills.fallbackName")}</Label>
                  <Input
                    value={fallbackName}
                    onChange={(e) => setFallbackName(e.target.value)}
                    placeholder={t("settings.skills.fallbackPlaceholder")}
                  />
                  <span className="text-muted-foreground text-ui leading-5">
                    {t("settings.skills.fallbackHint")}
                  </span>
                </div>
              </>
            ) : (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label className="text-sm font-medium">{t("settings.skills.nameLabel")}</Label>
                  <Input
                    value={form.name}
                    onChange={(e) => setField("name", e.target.value)}
                    placeholder={t("settings.skills.namePlaceholder")}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label className="text-sm font-medium">{t("settings.skills.descriptionLabel")}</Label>
                  <Textarea
                    value={form.description}
                    onChange={(e) => setField("description", e.target.value)}
                    rows={3}
                    placeholder={t("settings.skills.descriptionPlaceholder")}
                  />
                  <span className="text-muted-foreground text-ui leading-5">
                    {t("settings.skills.descriptionHint")}
                  </span>
                </div>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Label className="text-sm font-medium">{t("settings.skills.contentLabel")}</Label>
                      <Segmented
                        value={contentTab}
                        onChange={setContentTab}
                        options={[
                          { value: "edit", label: t("settings.skills.editTab") },
                          { value: "preview", label: t("settings.skills.previewTab") },
                        ]}
                      />
                    </div>
                    <span
                      className={cn(
                        "font-mono text-ui leading-5",
                        byteCount > MAX_SKILL_BYTES
                          ? "text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      {t("settings.skills.sizeLimit", { size: formatBytes(byteCount) })}
                    </span>
                  </div>
                  <p className="text-muted-foreground text-ui leading-5">
                    {t("settings.skills.contentHint")}
                  </p>
                  <SkillMarkdownField
                    value={form.content}
                    onChange={(value) => setField("content", value)}
                    tab={contentTab}
                  />
                </div>
                <Label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={form.disableModelInvocation}
                    onCheckedChange={(checked) =>
                      setField("disableModelInvocation", checked === true)
                    }
                    className="mt-0.5"
                  />
                  <span className="text-muted-foreground">
                    {t("settings.skills.disableInvocation")}
                  </span>
                </Label>
              </>
            )}
          </div>
        </div>

        {/* 页脚：保存位置提示 + 取消/保存；错误就近显示在页脚上方 */}
        <div className="shrink-0  px-6 py-4">
          {error && (
            <p className="text-destructive mb-2 text-ui leading-5" role="alert">
              {error}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span
              className={cn(
                "text-ui leading-5",
                scopeNeedsCwd
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-muted-foreground",
              )}
            >
              {scopeNeedsCwd
                ? t("settings.skills.scopeNeedsCwd")
                : scope === "workspace"
                  ? t("settings.skills.layerWorkspace")
                  : t("settings.skills.layerSystem")}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                {t("settings.skills.cancel")}
              </Button>
              <Button
                onClick={save}
                disabled={busy || scopeNeedsCwd || (isImport && !raw.trim())}
              >
                {busy ? t("settings.skills.saving") : t("settings.skills.save")}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

/** 技能预览弹窗（参考插件详情的版式）：描述信息条 + Markdown 正文 + 页脚操作。
 *  所有来源共用：生态层只读，页脚只剩启用/禁用与关闭；托管层多出编辑/删除。 */
const SkillViewDialog: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entry: SkillEntry | null;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}> = ({ open, onOpenChange, entry, onToggle, onEdit, onDelete }) => {
  const t = useT();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // 换条目/重新打开时重置删除二次确认
  useEffect(() => {
    setConfirmingDelete(false);
  }, [entry?.scope, entry?.name, open]);
  if (!entry) return null;
  // 与卡片同口径：内置托管整卡只读；app-theme 例外，允许启用/禁用作为
  // AI 主题设计总开关（编辑/删除仍锁死）。
  const locked = entry.builtinManaged === true;
  const toggleLocked = locked && entry.name !== AGENT_THEME_SKILL;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[calc(100dvh-6rem)] max-h-[860px] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl">
        <div className="flex min-h-0 flex-1 flex-col gap-4 p-6">
          {/* 头部：名称 + 来源/路径，无图标（关闭键由 DialogContent 提供） */}
          <div className="flex items-start pr-8">
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate text-xl font-semibold tracking-tight">
                {skillDisplayName(entry)}
              </DialogTitle>
              <DialogDescription className="mt-1 flex min-w-0 items-center gap-2">
                <span className="shrink-0">
                  {t(SCOPE_LABEL[entry.scope])}
                  {entry.editable
                    ? ""
                    : entry.managed
                      ? ` · ${t("settings.skills.managed")}`
                      : ` · ${t("settings.skills.readonly")}`}
                </span>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span className="text-muted-foreground min-w-0 truncate font-mono text-ui leading-5" />
                    }
                  >
                    {entry.path}
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    <p className="break-all">{entry.path}</p>
                  </TooltipContent>
                </Tooltip>
              </DialogDescription>
            </div>
          </div>

          {/* 描述：灰底信息条（过长时内部滚动，不挤正文） */}
          <div className="bg-muted/50 max-h-28 shrink-0 overflow-y-auto overscroll-contain rounded-xl px-4 py-3 text-sm leading-relaxed">
            {entry.description || t("settings.skills.noDescription")}
          </div>

          {entry.builtinManaged && (
            <div className="flex shrink-0 items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm leading-relaxed text-amber-900 dark:text-amber-200">
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
              <span>{t("settings.skills.builtinManagedHint")}</span>
            </div>
          )}

          {/* 正文：Markdown 预览，超长在卡片内滚动 */}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-2xl border p-5">
            {entry.content.trim() ? (
              <MarkdownText text={entry.content} />
            ) : (
              <p className="text-muted-foreground text-sm leading-relaxed">
                {t("settings.skills.noContent")}
              </p>
            )}
          </div>
        </div>

        {/* 页脚：左侧启用/禁用与删除，右侧关闭与编辑（与参考图同层级） */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-4">
          <div className="flex items-center gap-2">
            <Tooltip disabled={!toggleLocked}>
              <TooltipTrigger
                render={
                  <span tabIndex={toggleLocked ? 0 : -1} className="inline-flex">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={toggleLocked}
                      onClick={() => onToggle(!entry.enabled)}
                    >
                      {entry.enabled ? t("settings.skills.disable") : t("settings.skills.enable")}
                    </Button>
                  </span>
                }
              />
              <TooltipContent>
                <p>{t("settings.skills.builtinManagedLocked")}</p>
              </TooltipContent>
            </Tooltip>
            {!locked &&
              (entry.editable || entry.managed) &&
              (confirmingDelete ? (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    onDelete();
                    onOpenChange(false);
                  }}
                >
                  <CheckIcon className="size-3.5" />
                  {t("settings.skills.confirmDelete")}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  onClick={() => setConfirmingDelete(true)}
                >
                  <Trash2Icon className="size-3.5" />
                  {t("settings.skills.delete")}
                </Button>
              ))}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t("settings.skills.close")}
            </Button>
            {entry.editable && !locked && (
              <Button size="sm" onClick={onEdit}>
                <PencilIcon className="size-3.5" />
                {t("settings.skills.edit")}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

// ---------------------------------------------------------------------------
// 技能卡片（对齐插件市场：首字母色块 + 名称/徽标/描述 + Switch）
// ---------------------------------------------------------------------------

/** 名称行里的小徽标：来源/状态各有固定色，扫一眼即可区分 */
const TAG_CLASS = {
  compatUser: "bg-violet-500/10 text-violet-700 dark:text-violet-300",
  compatWorkspace: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
  builtin: "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
  shadowed: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  hidden: "bg-muted text-muted-foreground",
} as const;

const SkillCard: FC<{
  entry: SkillEntry;
  confirmingDelete: boolean;
  onToggle: (enabled: boolean) => void;
  onView: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onConfirmDelete: () => void;
}> = ({
  entry,
  confirmingDelete,
  onToggle,
  onView,
  onEdit,
  onDelete,
  onConfirmDelete,
}) => {
  const t = useT();
  const compatTag = COMPAT_TAG[entry.scope];
  // 内置托管：文件随应用分发，启动时按 manifest 写回（builtin-sync）——删除会
  // 被下次同步补回、编辑升级时被覆盖。整卡按只读处理，只留预览入口；
  // app-theme 例外：允许启用/禁用，作为 AI 主题设计总开关。
  const locked = entry.builtinManaged === true;
  const toggleLocked = locked && entry.name !== AGENT_THEME_SKILL;
  return (
    <article
      className={cn(
        "group border-border/50 hover:bg-muted/40 relative flex min-w-0 items-center gap-3.5 rounded-xl border p-3 transition-colors",
        entry.shadowed && "opacity-60",
      )}
    >
      {/* 图标 + 名称/描述整体可点：点卡片任意空白处即进预览 */}
      <div
        role="button"
        tabIndex={0}
        onClick={onView}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onView();
          }
        }}
        title={t("settings.skills.preview", { name: entry.name })}
        aria-label={t("settings.skills.preview", { name: entry.name })}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3.5 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <div className="size-10 shrink-0 overflow-hidden rounded-lg">
          <LetterAvatar name={entry.name} className="text-lg" />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium">
              {skillDisplayName(entry)}
            </span>
            {entry.enabled && !entry.shadowed && (
              <span
                className="size-1.5 shrink-0 rounded-full bg-emerald-500"
                title={t("settings.skills.active")}
                aria-label={t("settings.skills.active")}
              />
            )}
            <span className="flex shrink-0 items-center gap-1">
              {compatTag && (
                <Badge
                  variant="secondary"
                  className={cn(
                    "px-1.5 py-0 text-2xs font-medium",
                    entry.scope === "compat" ? TAG_CLASS.compatUser : TAG_CLASS.compatWorkspace,
                  )}
                >
                  {compatTag ? t(compatTag) : null}
                </Badge>
              )}
              {entry.builtinManaged && (
                <Badge
                  variant="secondary"
                  className={cn("px-1.5 py-0 text-2xs font-medium", TAG_CLASS.builtin)}
                  title={t("settings.skills.builtinManagedHint")}
                >
                  {t("settings.skills.builtinManaged")}
                </Badge>
              )}
              {entry.shadowed && (
                <Badge
                  variant="secondary"
                  className={cn("px-1.5 py-0 text-2xs font-medium", TAG_CLASS.shadowed)}
                  title={t("settings.skills.shadowedTip")}
                >
                  {t("settings.skills.shadowed")}
                </Badge>
              )}
              {entry.disableModelInvocation && (
                <Badge
                  variant="secondary"
                  className={cn("px-1.5 py-0 text-2xs font-medium", TAG_CLASS.hidden)}
                >
                  {t("settings.skills.notInCatalog")}
                </Badge>
              )}
            </span>
          </div>
          <p
            className="text-muted-foreground mt-0.5 truncate text-xs leading-5"
            title={entry.description || undefined}
          >
            {entry.description || t("settings.skills.noDescription")}
          </p>
        </div>
      </div>

      {/* 右侧：开关常驻，行内操作 hover/聚焦时提亮（不打断两行描述的节奏） */}
      <div className="flex shrink-0 items-center gap-1.5 self-center">
        <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
          {(!entry.editable || locked) && (
            <Button variant="ghost" size="icon" className="size-7" onClick={onView} aria-label={t("settings.skills.viewContent")} title={t("settings.skills.viewContent")}>
              <EyeIcon className="size-3.5" />
            </Button>
          )}
          {entry.editable &&
            !locked &&
            (confirmingDelete ? (
              <Button
                variant="destructive"
                size="sm"
                className="h-7 px-2 text-ui leading-5"
                onClick={onConfirmDelete}
              >
                <CheckIcon className="size-3.5" />
                {t("settings.skills.confirmDelete")}
              </Button>
            ) : (
              <>
                <Button variant="ghost" size="icon" className="size-7" onClick={onEdit} aria-label={t("settings.skills.edit")} title={t("settings.skills.edit")}>
                  <PencilIcon className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-muted-foreground hover:text-destructive size-7"
                  onClick={onDelete}
                  title={t("settings.skills.delete")}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </>
            ))}
        </div>
        <Switch
          checked={entry.enabled}
          onCheckedChange={onToggle}
          disabled={toggleLocked}
          title={
            toggleLocked ? t("settings.skills.builtinManagedLocked") : undefined
          }
          aria-label={t("settings.skills.enableAria", { name: entry.name })}
        />
      </div>
    </article>
  );
};

// ---------------------------------------------------------------------------
// 分区容器
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------

/** 工作区范围选择器（与 MCP/记忆/子智能体页同款）：只列项目/工作区。 */
export const SkillsSettings: FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const t = useT();
  const workspace = useProjectWorkspaceDir();
  const workspaceProjectId = useWorkspaceProjectId();
  // 工作区级区块只选项目：overrideCwd 为 null 时跟随主界面当前工作区。
  // projectId 仅用于选择器回显（配置写入以主目录为准，共享主目录即同一份配置）。
  const [overrideCwd, setOverrideCwd] = useState<string | null>(null);
  const [overrideProjectId, setOverrideProjectId] = useState<string | null>(null);
  const viewingCwd = overrideCwd ?? workspace;
  const viewingProjectId =
    overrideCwd === null ? workspaceProjectId : overrideProjectId;
  const snap = useSkills(viewingCwd);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  // 手动排序（拖拽）：localStorage 里的 key 序列，排过序的排前面
  const [skillOrder, setSkillOrder] = useState<string[]>(() => readSkillOrder());
  // 键盘排序后的读屏播报（id 递增保证同一张卡连续上移也能重新播报）
  const [reorderAnnouncement, setReorderAnnouncement] = useState({ text: "", id: 0 });
  useEffect(() => {
    // 多窗口/多实例时另一处改了排序，storage 事件同步过来
    const onStorage = (event: StorageEvent) => {
      if (event.key === SKILL_ORDER_KEY) setSkillOrder(readSkillOrder());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const [editor, setEditor] = useState<{ open: boolean; target: EditorTarget | null }>({
    open: false,
    target: null,
  });
  // 预览目标只存 key，条目从最新快照推导：弹窗里切开关/删除后状态即时跟随
  const [viewingKey, setViewingKey] = useState<string | null>(null);
  const viewing = useMemo(
    () =>
      viewingKey
        ? snap.skills.find((e) => skillEntryKey(e) === viewingKey) ?? null
        : null,
    [snap.skills, viewingKey],
  );
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  /** 按来源分区 + 搜索过滤（一次遍历）；组内先按手动排序（排过的在前、
   *  按存下的先后），没排过的按名称稳定排序 */
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (e: SkillEntry) =>
      !q ||
      [e.name, e.description, e.path]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    const byName = (a: SkillEntry, b: SkillEntry) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    const orderIndex = new Map(skillOrder.map((key, i) => [key, i]));
    const pick = (...scopes: SkillEntry["scope"][]) =>
      snap.skills
        .filter((e) => scopes.includes(e.scope) && matches(e))
        .sort((a, b) => {
          const ia = orderIndex.get(skillEntryKey(a)) ?? Number.MAX_SAFE_INTEGER;
          const ib = orderIndex.get(skillEntryKey(b)) ?? Number.MAX_SAFE_INTEGER;
          if (ia !== ib) return ia - ib;
          return byName(a, b);
        });
    return {
      system: pick("system"),
      workspace: pick("workspace"),
      compat: pick("compat", "compat-workspace"),
    };
  }, [snap.skills, query, skillOrder]);

  const hasQuery = query.trim().length > 0;
  // 作用域页签（对齐 MCP/子智能体页）：生态兼容 / 工作区 / 系统级，一次只看一组。
  // 未手动选择时落到第一个非空页签——元数据就绪前先按 compat 渲染，加载完自动
  // 切到有内容的组，避免打开技能页先看到一片空态。
  const [scopeTabChoice, setScopeTabChoice] = useState<
    "compat" | "workspace" | "system" | null
  >(null);
  const defaultScopeTab =
    groups.compat.length > 0
      ? "compat"
      : groups.system.length > 0
        ? "system"
        : "workspace";
  const scopeTab = scopeTabChoice ?? defaultScopeTab;
  const visible = groups[scopeTab];
  // 搜索无结果时提示其他页签的命中数（点一下直接切过去），避免「搜不到」
  // 其实只是搜错了页签
  const otherMatches = useMemo(() => {
    if (!hasQuery) return [];
    return (["compat", "workspace", "system"] as const)
      .filter((tab) => tab !== scopeTab)
      .map((tab) => ({ tab, count: groups[tab].length }))
      .filter(({ count }) => count > 0);
  }, [hasQuery, groups, scopeTab]);
  const enabledCount = snap.skills.filter((e) => e.enabled).length;
  // 批量快捷的计数口径 = 当前页签搜索筛选后的可见列表（所见即所得）
  const enabledVisible = visible.filter((e) => e.enabled).length;
  const disabledVisible = visible.length - enabledVisible;

  const toggle = (entry: SkillEntry, enabled: boolean) => {
    // cwd 带上当前浏览的工作区：应答即是该视图的完整清单（按 cwd 分桶后，
    // 系统层开关也要写回正在看的这个桶，否则列表不刷新）
    void setSkillEnabled(
      entry.scope,
      entry.name,
      enabled,
      viewingCwd,
    ).catch(() => {});
  };

  /** 批量开关：一次请求把当前筛选结果全部置为目标状态。
   *  内置托管技能卡上开关是锁的（见 SkillCard），批量路径也必须跳过，
   *  否则「批量禁用」会把它们一起关掉、绕开只读约束 */
  const batchToggle = (enabled: boolean) => {
    const targets = visible
      .filter((e) => !e.builtinManaged)
      .map((e) => ({ scope: e.scope, name: e.name }));
    if (targets.length === 0 || batchBusy) return;
    setBatchBusy(true);
    void setSkillsEnabled(targets, enabled, viewingCwd)
      .catch(() => {})
      .finally(() => setBatchBusy(false));
  };

  const remove = (entry: SkillEntry) => {
    void deleteSkill(
      entry.scope === "workspace"
        ? "workspace"
        : entry.scope === "compat"
          ? "compat"
          : "system",
      entry.name,
      viewingCwd,
    ).catch(() => {});
    setConfirmDelete(null);
  };

  const refresh = () => {
    setRefreshing(true);
    void refreshSkills(viewingCwd).finally(() => setRefreshing(false));
  };

  const openCreate = (scope: "system" | "workspace") =>
    setEditor({ open: true, target: { mode: "create", scope } });

  const openImport = (scope: "system" | "workspace") =>
    setEditor({ open: true, target: { mode: "import", scope } });

  // 拖拽排序：拖动卡片放到另一张卡上，按落点在前半/后半插到目标前/后。
  // HTML5 DnD 原生实现：click 与 drag 天然区分（未过阈值不触发 drag），
  // 卡内的开关/按钮/预览点击不受影响。
  const dragKey = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const applyReorder = (
    draggedKey: string,
    targetKey: string,
    before: boolean,
    tabEntries: SkillEntry[],
  ) => {
    const next = reorderSkillKeys({
      order: skillOrder,
      tabKeys: tabEntries.map(skillEntryKey),
      draggedKey,
      targetKey,
      before,
      liveKeys: new Set(snap.skills.map(skillEntryKey)),
    });
    if (!next) return;
    writeSkillOrder(next);
    setSkillOrder(next);
  };

  /** 键盘排序：Alt+↑/↓ 在当前可见列表里移动一位（搜索时也是所见即所得） */
  const moveByKeyboard = (entry: SkillEntry, delta: -1 | 1) => {
    const key = skillEntryKey(entry);
    const at = visible.findIndex((item) => skillEntryKey(item) === key);
    const target = visible[at + delta];
    if (at < 0 || !target) return;
    // 排序底仍用完整页签清单，避免把搜索隐藏的条目挤乱
    applyReorder(key, skillEntryKey(target), delta < 0, groups[scopeTab]);
    setReorderAnnouncement((prev) => ({
      text: t(
        delta < 0 ? "settings.skills.reorderMovedUp" : "settings.skills.reorderMovedDown",
        { name: skillDisplayName(entry) },
      ),
      id: prev.id + 1,
    }));
  };

  /** 每张卡片同一套开关/查看/编辑/删除回调 */
  const renderCards = (entries: SkillEntry[]) => (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(340px,1fr))] gap-x-6 gap-y-2">
      {entries.map((entry) => {
        const key = skillEntryKey(entry);
        return (
          <div
            key={key}
            draggable
            onKeyDown={(e) => {
              // Alt+↑/↓：键盘替代拖拽（焦点在卡内任意按钮/开关上都能触发）
              if (!e.altKey) return;
              if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
              e.preventDefault();
              e.stopPropagation();
              moveByKeyboard(entry, e.key === "ArrowUp" ? -1 : 1);
            }}
            onDragStart={(e) => {
              dragKey.current = key;
              e.dataTransfer.effectAllowed = "move";
              // 必须写入数据：否则部分 Chromium 场景会退化成"拖文本选择"，
              // 把整页内容快照成拖拽残影（实报：卡片/工具栏整套重影）
              e.dataTransfer.setData("text/plain", key);
              // 显式限定残影为当前卡片：滚动容器里默认快照可能取到整层内容
              e.dataTransfer.setDragImage(e.currentTarget, 24, 24);
            }}
            onDragOver={(e) => {
              if (dragKey.current === null) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              setDropTarget(key);
            }}
            onDragLeave={() => setDropTarget((t) => (t === key ? null : t))}
            onDrop={(e) => {
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              applyReorder(
                dragKey.current ?? "",
                key,
                e.clientX < rect.left + rect.width / 2,
                // 用页签的完整清单（不受搜索过滤影响）做排序底，避免搜索状态下
                // 拖动把隐藏条目挤到预期之外的位置
                groups[scopeTab],
              );
              dragKey.current = null;
              setDropTarget(null);
            }}
            onDragEnd={() => {
              dragKey.current = null;
              setDropTarget(null);
            }}
            className={cn(
              // select-none：卡内文字不可选中，避免按下拖拽变成"拖选文本"，
              // 把整页文字都卷进拖拽残影
              "rounded-xl transition-shadow select-none",
              // 落点指示：悬停目标卡亮一圈（内描边，避免被滚动容器裁切）
              dropTarget === key && dragKey.current !== key && "ring-2 ring-ring/40 ring-inset",
            )}
          >
            <SkillCard
              entry={entry}
              confirmingDelete={confirmDelete === key}
              onToggle={(enabled) => toggle(entry, enabled)}
              onView={() => setViewingKey(key)}
              onEdit={() => setEditor({ open: true, target: { mode: "edit", entry } })}
              onDelete={() => setConfirmDelete(key)}
              onConfirmDelete={() => remove(entry)}
            />
          </div>
        );
      })}
    </div>
  );

  const emptyCard = (text: string) => (
    <EmptyState
      illustration={<SkillsEmptyArt className="w-32" />}
      title={text}
      className="rounded-2xl py-8"
    />
  );

  return (
    <div className="flex h-full flex-col overflow-x-hidden overflow-y-auto">
      <div
        className={cn(
          "flex w-full flex-col gap-6",
          embedded ? "px-0 py-0" : "max-w-5xl self-center px-8 py-8",
        )}
      >
        {/* 标题行：嵌入管理页时身份在应用顶栏，这里不再重复大标题（资料库同款） */}
        {!embedded && (
          <div className="flex items-baseline justify-between gap-4">
            <h1 className="text-2xl font-bold tracking-tight">{t("settings.skills.title")}</h1>
            <span
              className={cn("text-ui leading-5", snap.error ? "text-destructive" : "text-muted-foreground")}
            >
              {snap.error
                ? t("settings.skills.loadFailedShort")
                : snap.loading && snap.skills.length === 0
                  ? t("settings.skills.loading")
                  : t("settings.skills.countEnabled", {
                      count: snap.skills.length,
                      enabled: enabledCount,
                    })}
            </span>
          </div>
        )}

        <section className="flex flex-col gap-5">
          {/* 工具行：作用域页签（对齐 MCP/子智能体页）+ 计数 + 诊断，右侧搜索/批量/刷新/新建 */}
          <div className="flex flex-wrap items-center gap-3">
            <Segmented
              value={scopeTab}
              onChange={setScopeTabChoice}
              options={[
                { value: "compat", label: t("settings.skills.sectionCompat") },
                { value: "workspace", label: t("settings.skills.sectionWorkspace") },
                { value: "system", label: t("settings.skills.sectionSystem") },
              ]}
            />
            {scopeTab === "workspace" && (
              <ProjectScopeMenu
                value={viewingCwd}
                selectedProjectId={viewingProjectId}
                following={!overrideCwd}
                onChange={(dir, projectId) => {
                  const following =
                    dir === workspace && projectId === workspaceProjectId;
                  setOverrideCwd(following ? null : dir);
                  setOverrideProjectId(following ? null : projectId);
                }}
                onFollowCurrent={() => {
                  setOverrideCwd(null);
                  setOverrideProjectId(null);
                }}
              />
            )}
            <span className="text-muted-foreground text-ui leading-relaxed">
              {visible.length > 0
                ? t("settings.skills.visibleEnabled", {
                    count: visible.length,
                    enabled: enabledVisible,
                  })
                : t("settings.skills.visibleCount", { count: visible.length })}
            </span>
            {/* 加载诊断：工具行里的一枚小胶囊，点开 Popover 看明细（非致命，不与清单争版面） */}
            <DiagnosticsBanner
              label={t("settings.skills.diagnostics")}
              hint={t("settings.skills.diagnosticsHint")}
              items={snap.diagnostics.map((d, i) => {
                const { message, path } = splitDiagnostic(d);
                return { key: `${i}:${d}`, message, path };
              })}
            />
            <div className="ml-auto flex items-center gap-2">
              {/* ring-inset：这一行是滚动容器的第一个子项（嵌入模式 px-0 py-0，
                  见上面容器），Input 默认的焦点环画在盒子外侧 1px，上边那条正好
                  落在 overflow 的裁切线上被切掉——改用内描边，四边一样宽 */}
              <Input
                className="h-8 w-64 bg-muted/50 focus-visible:ring-inset"
                placeholder={t("settings.skills.searchPlaceholder")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {/* 批量开关：免去几十个技能一个个点（作用于搜索后的全部可见条目） */}
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 shrink-0 gap-1 text-sm"
                      disabled={visible.length === 0 || batchBusy}
                      title={t("settings.skills.batchAllTitle")}
                    />
                  }
                >
                  {batchBusy ? t("settings.skills.processing") : t("settings.skills.batchAll")}
                  <ChevronDownIcon className="size-3.5 opacity-60" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-40">
                  <DropdownMenuItem onClick={() => batchToggle(false)} disabled={enabledVisible === 0}>
                    <ToggleLeftIcon className="size-4" />
                    {t("settings.skills.disableAll", { count: enabledVisible })}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => batchToggle(true)} disabled={disabledVisible === 0}>
                    <ToggleRightIcon className="size-4" />
                    {t("settings.skills.enableAll", { count: disabledVisible })}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0"
                onClick={refresh}
                disabled={refreshing}
                aria-label={t("settings.skills.refresh")}
              >
                <RefreshCwIcon className={cn("size-4", refreshing && "animate-spin")} />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button className="h-8 shrink-0 gap-1.5" />}>
                  <PlusIcon className="size-4" />
                  {t("settings.skills.new")}
                  <ChevronDownIcon className="size-3.5 opacity-60" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuItem onClick={() => openCreate("system")}>
                    {t("settings.skills.newSystem")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!viewingCwd}
                    onClick={() => openCreate("workspace")}
                  >
                    {t("settings.skills.newWorkspace")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => openImport("system")}>
                    {t("settings.skills.importSystem")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!viewingCwd}
                    onClick={() => openImport("workspace")}
                  >
                    {t("settings.skills.importWorkspace")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          {/* 页签说明：原分区标题下的 hint，页签化后放到工具行下方 */}
          <p className="text-muted-foreground px-1 text-xs leading-5">
            {t(TAB_HINT[scopeTab])}
          </p>

          {/* 键盘排序的读屏播报：同一张卡连续移动也能重新播报 */}
          <span className="sr-only" aria-live="polite" key={reorderAnnouncement.id}>
            {reorderAnnouncement.text}
          </span>

          {snap.error ? (
            <div className="text-muted-foreground rounded-2xl border border-dashed px-4 py-6 text-sm">
              {t("settings.skills.loadFailed", { error: snap.error })}
            </div>
          ) : visible.length > 0 ? (
            renderCards(visible)
          ) : (
            <div className="flex flex-col gap-2">
              {emptyCard(
                hasQuery
                  ? t("settings.skills.noMatch", { query: query.trim() })
                  : scopeTab === "compat"
                    ? viewingCwd
                      ? t("settings.skills.compatEmptyWithCwd")
                      : t("settings.skills.compatEmptyNoCwd")
                    : scopeTab === "workspace"
                      ? viewingCwd
                        ? t("settings.skills.workspaceEmpty")
                        : t("settings.skills.workspaceEmptyNoCwd")
                      : t("settings.skills.systemEmpty"),
              )}
              {/* 搜不到时提示其他页签的命中，点一下直接切过去 */}
              {otherMatches.length > 0 && (
                <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs leading-5">
                  {t("settings.skills.otherTabMatches")}
                  {otherMatches.map(({ tab, count }) => (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setScopeTabChoice(tab)}
                      className="text-foreground underline-offset-2 hover:underline"
                    >
                      {t(TAB_LABEL[tab])} {count}
                    </button>
                  ))}
                </p>
              )}
            </div>
          )}

          {/* 规则脚注：遮蔽顺序与只读语义 + 排序提示（有内容时才占位置） */}
          {snap.skills.length > 0 && (
            <p className="text-muted-foreground px-1 text-xs leading-5">
              {t("settings.skills.shadowHint")}
              {" · "}
              {t("settings.skills.reorderHint")}
            </p>
          )}
        </section>
      </div>

      <SkillEditorDialog
        open={editor.open}
        onOpenChange={(open) => setEditor((e) => ({ ...e, open }))}
        target={editor.target}
        workspaceCwd={viewingCwd}
      />
      <SkillViewDialog
        open={viewing !== null}
        onOpenChange={(open) => {
          if (!open) setViewingKey(null);
        }}
        entry={viewing}
        onToggle={(enabled) => {
          if (viewing) toggle(viewing, enabled);
        }}
        onEdit={() => {
          if (!viewing || !viewing.editable) return;
          setViewingKey(null);
          setEditor({ open: true, target: { mode: "edit", entry: viewing } });
        }}
        onDelete={() => {
          if (!viewing || !(viewing.editable || viewing.managed)) return;
          remove(viewing);
          setViewingKey(null);
        }}
      />
    </div>
  );
};
