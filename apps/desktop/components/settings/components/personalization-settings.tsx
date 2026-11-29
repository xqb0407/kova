"use client";

import { useEffect, useRef, useState, type FC } from "react";
import dynamic from "next/dynamic";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/custom-ui/setting-row";
import {
  useDebouncedCallback,
} from "@/hooks/use-debounced-callback";
import {
  useThrottledValue,
} from "@/hooks/use-throttled-callback";
import {
  BUILTIN_STYLE_PROMPTS,
  CUSTOM_STYLES_MAX,
  CUSTOM_STYLE_ID_PREFIX,
  CUSTOM_STYLE_NAME_MAX_CHARS,
  CUSTOM_STYLE_PROMPT_MAX_CHARS,
  PERSONALIZATION_STYLE_OPTIONS,
  customStyleValue,
  effectiveBuiltinName,
  effectiveBuiltinPrompt,
  findStyleOverride,
  getPersonalization,
  isBuiltinModified,
  makeCustomStyleId,
  refreshPersonalization,
  savePersonalization,
  usePersonalization,
  usePersonalizationPaths,
  type Personalization,
  type PersonalizationBuiltinStyle,
  type PersonalizationCustomStyle,
} from "@/lib/settings/personalization";
import { useT } from "@/lib/i18n";

/* 重依赖（CodeMirror / Streamdown）全部走异步分块：编辑弹窗首次点开才拉取，
 * 预览渲染仅在字段有内容时挂载，设置页首屏不背这些包 */
const MarkdownEditDialog = dynamic(() => import("./markdown-edit-dialog"), {
  ssr: false,
  loading: () => null,
});
const MarkdownView = dynamic(
  () =>
    import("@/components/assistant-ui/elements/markdown-text").then(
      (m) => m.MarkdownText,
    ),
  { ssr: false, loading: () => null },
);

/** Markdown 长文本字段的弹窗配置（file = 全局目录身份文件名，事实源在 sidecar 端） */
const MARKDOWN_FIELDS = {
  persona: {
    titleKey: "settings.personalization.personaDialogTitle",
    file: "soul.md",
    placeholderKey: "settings.personalization.personaPlaceholder",
  },
  customInstructions: {
    titleKey: "settings.personalization.customInstructionsDialogTitle",
    file: "rules.md",
    placeholderKey: "settings.personalization.customInstructionsPlaceholder",
  },
} as const;

type MarkdownFieldKey = keyof typeof MARKDOWN_FIELDS;

/** 自定义风格弹窗里风格描述的输入提示（其文本原样作为语气指令注入系统提示词） */
const STYLE_PROMPT_PLACEHOLDER_KEY = "settings.personalization.stylePromptPlaceholder";

/** 自定义风格卡片的一行摘要：首个非空行（去行首 Markdown 标记）截断 */
function customStyleDesc(
  style: PersonalizationCustomStyle,
  emptyText: string,
): string {
  const line = style.prompt
    .split("\n")
    .map((l) => l.replace(/^[-*#>\s]+/, "").trim())
    .find(Boolean);
  return line ? `${line.slice(0, 30)}${line.length > 30 ? "…" : ""}` : emptyText;
}

/** 编辑弹窗的目标：自定义（id null = 新建）或内置档位（编辑 = 写覆盖记录） */
type StyleEditingTarget =
  | { kind: "custom"; id: string | null }
  | { kind: "builtin"; id: PersonalizationBuiltinStyle };

/** 折叠态默认可见的自定义风格卡片数（超出走「显示更多」，避免风格多时区块过长） */
const CUSTOM_STYLES_COLLAPSED_VISIBLE = 2;

/** 折叠取可见列表：正选中的风格顶进可见位保底，其余按列表顺序取前几 */
function visibleCustomStyles(
  styles: PersonalizationCustomStyle[],
  activeId: string | null,
  expanded: boolean,
): { list: PersonalizationCustomStyle[]; hiddenCount: number } {
  if (expanded || styles.length <= CUSTOM_STYLES_COLLAPSED_VISIBLE) {
    return { list: styles, hiddenCount: 0 };
  }
  const list = styles.slice(0, CUSTOM_STYLES_COLLAPSED_VISIBLE);
  const active = activeId ? styles.find((s) => s.id === activeId) : undefined;
  if (active && !list.some((s) => s.id === active.id)) {
    list[CUSTOM_STYLES_COLLAPSED_VISIBLE - 1] = active;
  }
  return { list, hiddenCount: styles.length - list.length };
}

/** Markdown 长文本字段小节：标题 + 编辑按钮 + 文件路径 + 预览卡片（点击卡片同样进入编辑） */
const MarkdownFieldSection: FC<{
  title: string;
  desc: string;
  emptyHint: string;
  /** 全局身份文件绝对路径（外部编辑入口；null 时回退默认位置展示） */
  filePath: string;
  value: string;
  onEdit: () => void;
}> = ({ title, desc, emptyHint, filePath, value, onEdit }) => {
  const t = useT();
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">{title}</h2>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={onEdit}
        >
          <PencilIcon className="size-3.5 shrink-0" />
          {t("settings.personalization.edit")}
        </Button>
      </div>
      <div
        onClick={onEdit}
        // 预览里的 markdown 标题默认比页面 h1 还大：压到界面层级以内，
        // 只保留标题与正文的层级差，不让「身份/思维方式」抢页面标题
        className="bg-muted/50 hover:bg-muted/70 max-h-64 w-full cursor-text overflow-y-auto rounded-2xl p-4 text-left transition-colors [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-semibold [&_h4]:text-sm [&_h4]:font-semibold"
      >
        {value.trim() ? (
          <MarkdownView text={value} />
        ) : (
          <span className="text-muted-foreground text-sm leading-relaxed">{emptyHint}</span>
        )}
      </div>
    </section>
  );
};

type SaveState = "saved" | "pending" | "error";

/** 个性化配置页：回复风格 / 称呼与身份 / 人设 / 自定义指令。
 *  事实源在 sidecar——结构化字段存 SQLite kv；人设与自定义指令存全局身份文件
 *  (~/.kova/soul.md、rules.md)，可外部编辑，页面上展示文件绝对路径。这里只镜像；
 *  文本改动防抖 600ms 自动保存，卸载时冲刷未保存的草稿。版式对齐外观页。 */
export const PersonalizationSettings: FC = () => {
  const t = useT();
  const prefs = usePersonalization();
  const paths = usePersonalizationPaths();
  const [draft, setDraft] = useState<Personalization>(prefs);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const latest = useRef(draft);
  // 脏标记：保存往返期间用户继续输入时，不被 store 回发的旧值覆盖草稿
  const dirty = useRef(false);
  // 本次草稿真正改过的字段：保存时只提交这些，未改动的身份文件（soul.md/rules.md）
  // 不会被页面的整包快照重写——身份文件允许 AI/外部编辑器实时修改
  const changedKeys = useRef<Set<keyof Personalization>>(new Set());
  // 编辑序号：保存期间继续输入时，旧保存完成不能把新输入误标为已保存
  const editSeq = useRef(0);
  // Markdown 编辑弹窗：关闭时保留挂载（dialogField 不清空），退场动画不被切断
  const [dialogField, setDialogField] = useState<MarkdownFieldKey | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  // 风格弹窗（自定义 + 内置档位共用）：同款关闭保挂载守卫；名称输入与正文分开
  // （正文复用 MarkdownEditDialog 的编辑/预览页签），保存时组装进 draft.styles /
  // draft.styleOverrides 走统一防抖自动保存
  const [styleEditing, setStyleEditing] = useState<StyleEditingTarget | null>(null);
  const [styleDialogOpen, setStyleDialogOpen] = useState(false);
  const [styleNameDraft, setStyleNameDraft] = useState("");
  // 自定义风格列表折叠（仅页面态，不落库）：新建成功后自动展开保证新卡片可见
  const [stylesExpanded, setStylesExpanded] = useState(false);

  // 预览卡片值节流：Markdown 重解析至多每 250ms 一次（leading 跟首次、trailing 保最终值）；
  // 弹窗回填仍用 draft 原值（打开即最新，不经节流）
  const personaPreview = useThrottledValue(draft.persona, 250);
  const instructionsPreview = useThrottledValue(draft.customInstructions, 250);

  // 身份文件可被 AI/外部编辑器直接改写：每次进设置页与窗口重新聚焦时重拉，
  // 避免一直展示启动时的旧镜像（设置页只在当前分区挂载，进入即刷新）
  useEffect(() => {
    const refresh = () => {
      void refreshPersonalization().catch(() => {});
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  // sidecar 水合（或他端改动）到达且本地无未保存改动时同步草稿。
  // latest 也要一起同步：update() 以 latest 为基底，漏同步会把刷新前的旧值
  // 带进下一次保存载荷（身份文件虽由 changed 兜底，结构化字段不该依赖兜底）
  useEffect(() => {
    if (!dirty.current) {
      latest.current = prefs;
      setDraft(prefs);
    }
  }, [prefs]);

  // 防抖自动保存：连续改动折叠为最后一次，600ms 静默后落 sidecar。
  // 只提交 changedKeys 里的字段，未改动的身份文件由 sidecar 保留磁盘现值。
  const saveRunner = useDebouncedCallback(() => {
    const changed = [...changedKeys.current];
    if (changed.length === 0) {
      setSaveState("saved");
      return;
    }
    const seq = editSeq.current;
    setSaveState("pending");
    savePersonalization(latest.current, changed)
      .then(() => {
        // 保存期间又改过：新 key 留给下一轮防抖，不能在这里一起清掉
        if (editSeq.current === seq) {
          changedKeys.current.clear();
          dirty.current = false;
          // 用 sidecar 返回的整包校正草稿：未改动的身份文件由服务端保留，
          // 不能继续显示陈旧快照（比如刚刷新出来的 rules.md）
          const saved = getPersonalization();
          latest.current = saved;
          setDraft(saved);
          setSaveState("saved");
        }
      })
      .catch(() => setSaveState("error"));
  }, 600);

  const update = (patch: Partial<Personalization>) => {
    // undefined 不是「改成空」，而是「这次没改这个字段」：不能让它覆盖 latest，
    // 也不能进 changedKeys（否则后端会把它当显式清空）
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ) as Partial<Personalization>;
    if (Object.keys(defined).length === 0) return;
    const next = { ...latest.current, ...defined };
    latest.current = next;
    for (const key of Object.keys(defined) as (keyof Personalization)[]) {
      changedKeys.current.add(key);
    }
    editSeq.current += 1;
    dirty.current = true;
    setDraft(next);
    setSaveState("pending");
    saveRunner.run();
  };

  // 卸载兜底：防抖 runner 卸载时会丢弃挂起保存，这里绕过它直发最后一次（fire-and-forget）
  useEffect(
    () => () => {
      if (dirty.current) {
        void savePersonalization(latest.current, [...changedKeys.current]).catch(
          () => {},
        );
      }
    },
    [],
  );

  const openMarkdownDialog = (field: MarkdownFieldKey) => {
    setDialogField(field);
    setDialogOpen(true);
  };

  const openStyleDialog = (id: string | null) => {
    setStyleEditing({ kind: "custom", id });
    setStyleNameDraft(
      id ? (latest.current.styles.find((s) => s.id === id)?.name ?? "") : "",
    );
    setStyleDialogOpen(true);
  };

  /** 编辑内置档位：回填当前有效名称与提示词（覆盖记录优先，否则内置基线） */
  const openBuiltinStyleDialog = (id: PersonalizationBuiltinStyle) => {
    const opt = PERSONALIZATION_STYLE_OPTIONS.find((o) => o.value === id)!;
    setStyleEditing({ kind: "builtin", id });
    setStyleNameDraft(
      effectiveBuiltinName(findStyleOverride(latest.current.styleOverrides, id), t(opt.labelKey)),
    );
    setStyleDialogOpen(true);
  };

  /** 弹窗保存：自定义——名称空白回落占位名、新建超上限静默丢弃（网格加号同时禁用）；
   *  内置——稀疏覆盖记录：与基线相同的字段存空串，两字段皆空则删记录（= 恢复默认） */
  const saveStyleDialog = (prompt: string) => {
    const editing = styleEditing;
    if (!editing) return;
    const trimmedName = styleNameDraft.trim().slice(0, CUSTOM_STYLE_NAME_MAX_CHARS);
    if (editing.kind === "builtin") {
      const id = editing.id;
      const opt = PERSONALIZATION_STYLE_OPTIONS.find((o) => o.value === id)!;
      const label = t(opt.labelKey);
      const name = trimmedName && trimmedName !== label ? trimmedName : "";
      const overridePrompt = prompt === BUILTIN_STYLE_PROMPTS[id] ? "" : prompt;
      const rest = latest.current.styleOverrides.filter((o) => o.id !== id);
      update({
        styleOverrides:
          name || overridePrompt.trim()
            ? [...rest, { id, name, prompt: overridePrompt, hidden: false }]
            : rest,
      });
      return;
    }
    const name = trimmedName || t("settings.personalization.unnamedStyle");
    const styles = editing.id
      ? latest.current.styles.map((s) =>
          s.id === editing.id ? { ...s, name, prompt } : s,
        )
      : latest.current.styles.length >= CUSTOM_STYLES_MAX
        ? latest.current.styles
        : [...latest.current.styles, { id: makeCustomStyleId(), name, prompt }];
    const created = styles.length > latest.current.styles.length;
    update({ styles });
    // 新条目追加在列表末尾：自动展开，避免折叠态下"保存了却看不到"
    if (created) setStylesExpanded(true);
  };

  /** 删除自定义风格：正选中它则同时回落默认档（sidecar normalize 同款兜底） */
  const removeCustomStyle = (id: string) => {
    const patch: Partial<Personalization> = {
      styles: latest.current.styles.filter((s) => s.id !== id),
    };
    if (latest.current.style === customStyleValue(id)) patch.style = "default";
    update(patch);
  };

  /** 隐藏内置档位：保留已有内容覆盖 + hidden 标记；正选中则回落默认档（不留隐形选中态） */
  const hideBuiltinStyle = (id: PersonalizationBuiltinStyle) => {
    const prev = findStyleOverride(latest.current.styleOverrides, id);
    const rest = latest.current.styleOverrides.filter((o) => o.id !== id);
    const patch: Partial<Personalization> = {
      styleOverrides: [
        ...rest,
        { id, name: prev?.name ?? "", prompt: prev?.prompt ?? "", hidden: true },
      ],
    };
    if (latest.current.style === id) patch.style = "default";
    update(patch);
  };

  /** 恢复内置档位：删除覆盖记录（改名/文案/隐藏一并回落基线） */
  const restoreBuiltinStyle = (id: PersonalizationBuiltinStyle) => {
    update({
      styleOverrides: latest.current.styleOverrides.filter((o) => o.id !== id),
    });
  };

  /** 一键恢复所有已隐藏的内置档位 */
  const restoreAllHiddenBuiltins = () => {
    update({
      styleOverrides: latest.current.styleOverrides.filter((o) => !o.hidden),
    });
  };

  const statusText =
    saveState === "error"
      ? t("settings.personalization.statusError")
      : saveState === "pending"
        ? t("settings.personalization.statusPending")
        : t("settings.personalization.statusSaved");

  const dialogMeta = dialogField ? MARKDOWN_FIELDS[dialogField] : null;

  // 自定义风格卡片折叠可见集：选中风格保底可见，超出部分收进「显示更多」
  const activeCustomId = draft.style.startsWith(CUSTOM_STYLE_ID_PREFIX)
    ? draft.style.slice(CUSTOM_STYLE_ID_PREFIX.length)
    : null;
  const { list: visibleCustoms } = visibleCustomStyles(
    draft.styles,
    activeCustomId,
    stylesExpanded,
  );
  const showCollapseToggle =
    draft.styles.length > CUSTOM_STYLES_COLLAPSED_VISIBLE;
  // 已隐藏的内置档位（卡片收进网格下方的一行恢复条）
  const hiddenBuiltinOptions = PERSONALIZATION_STYLE_OPTIONS.filter(
    (opt) => findStyleOverride(draft.styleOverrides, opt.value)?.hidden,
  );

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="flex w-full max-w-5xl flex-col gap-8 self-center px-8 py-8">
        <div className="flex items-baseline justify-between gap-4">
          <h1 className="text-2xl font-bold tracking-tight">{t("settings.personalization.title")}</h1>
          <span
            className={cn(
              "text-ui leading-5",
              saveState === "error" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {statusText}
          </span>
        </div>

        {/* 回复风格：内置档位（可改名/改写/隐藏，覆盖记录落 kv，删记录即恢复默认）+
            自定义风格（名称与描述随整包落 kv，选中即注入提示词）+ 新建入口 */}
        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">{t("settings.personalization.replyStyle")}</h2>
          <div className="bg-muted/50 grid grid-cols-2 gap-2 rounded-2xl p-2 sm:grid-cols-3">
            {PERSONALIZATION_STYLE_OPTIONS.map((opt) => {
              const ov = findStyleOverride(draft.styleOverrides, opt.value);
              if (ov?.hidden) return null; // 隐藏的收进网格下方恢复条
              const active = draft.style === opt.value;
              const name = effectiveBuiltinName(ov, t(opt.labelKey));
              const desc = ov?.prompt.trim()
                ? customStyleDesc(
                    { id: opt.value, name, prompt: ov.prompt },
                    t("settings.personalization.styleDescEmpty"),
                  )
                : t(opt.descKey);
              return (
                <div key={opt.value} className="group relative">
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => update({ style: opt.value })}
                    className={cn(
                      "flex h-full w-full flex-col items-start gap-0.5 rounded-xl border px-3 py-2 pr-14 text-left transition-colors",
                      active
                        ? "border-primary/60 bg-background ring-primary/40 ring-1"
                        : "border-transparent bg-background/60 hover:bg-background",
                    )}
                  >
                    <span className="text-sm font-medium">{name}</span>
                    <span className="text-muted-foreground line-clamp-1 text-ui leading-5">{desc}</span>
                  </button>
                  <div className="absolute top-1.5 right-1.5 flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    <button
                      type="button"
                      aria-label={t("settings.personalization.editStyleAria", { name })}
                      title={t("settings.personalization.renameTitle")}
                      onClick={() => openBuiltinStyleDialog(opt.value)}
                      className="hover:bg-muted rounded-md p-1 transition-colors"
                    >
                      <PencilIcon className="text-muted-foreground size-3.5" />
                    </button>
                    {isBuiltinModified(ov) ? (
                      <button
                        type="button"
                        aria-label={t("settings.personalization.restoreDefaultAria", { name })}
                        title={t("settings.personalization.restoreDefaultTitle")}
                        onClick={() => restoreBuiltinStyle(opt.value)}
                        className="hover:bg-muted rounded-md p-1 transition-colors"
                      >
                        <RotateCcwIcon className="text-muted-foreground size-3.5" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        aria-label={t("settings.personalization.hideStyleAria", { name })}
                        title={t("settings.personalization.hideStyleTitle")}
                        onClick={() => hideBuiltinStyle(opt.value)}
                        className="hover:bg-muted rounded-md p-1 transition-colors"
                      >
                        <Trash2Icon className="text-muted-foreground size-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            {visibleCustoms.map((s) => {
              const value = customStyleValue(s.id);
              const active = draft.style === value;
              return (
                <div key={s.id} className="group relative">
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => update({ style: value })}
                    className={cn(
                      "flex h-full w-full flex-col items-start gap-0.5 rounded-xl border px-3 py-2 pr-14 text-left transition-colors",
                      active
                        ? "border-primary/60 bg-background ring-primary/40 ring-1"
                        : "border-transparent bg-background/60 hover:bg-background",
                    )}
                  >
                    <span className="text-sm font-medium">{s.name}</span>
                    <span className="text-muted-foreground line-clamp-1 text-ui leading-5">
                      {customStyleDesc(s, t("settings.personalization.styleDescEmpty"))}
                    </span>
                  </button>
                  <div className="absolute top-1.5 right-1.5 flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    <button
                      type="button"
                      aria-label={t("settings.personalization.editStyleAria", { name: s.name })}
                      onClick={() => openStyleDialog(s.id)}
                      className="hover:bg-muted rounded-md p-1 transition-colors"
                    >
                      <PencilIcon className="text-muted-foreground size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("settings.personalization.deleteStyleAria", { name: s.name })}
                      onClick={() => removeCustomStyle(s.id)}
                      className="hover:bg-muted rounded-md p-1 transition-colors"
                    >
                      <Trash2Icon className="text-muted-foreground size-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
            <button
              type="button"
              onClick={() => openStyleDialog(null)}
              disabled={draft.styles.length >= CUSTOM_STYLES_MAX}
              title={
                draft.styles.length >= CUSTOM_STYLES_MAX
                  ? t("settings.personalization.maxCustomStyles", { count: CUSTOM_STYLES_MAX })
                  : t("settings.personalization.newCustomStyle")
              }
              className="border-dashed! text-muted-foreground hover:bg-background! hover:text-foreground! flex min-h-[3.5rem] flex-col items-center justify-center gap-1 rounded-xl border border-input bg-transparent px-3 py-2 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
            >
              <PlusIcon className="size-4 shrink-0" />
              <span className="text-ui leading-5">{t("settings.personalization.newStyle")}</span>
            </button>
            {/* 折叠切换：仅自定义风格超出可见数时出现 */}
            {showCollapseToggle && (
              <button
                type="button"
                aria-expanded={stylesExpanded}
                onClick={() => setStylesExpanded((v) => !v)}
                className="text-muted-foreground hover:bg-background! hover:text-foreground! flex min-h-[3.5rem] flex-col items-center justify-center gap-1 rounded-xl border border-transparent bg-transparent px-3 py-2 transition-colors"
              >
                {stylesExpanded ? (
                  <ChevronUpIcon className="size-4 shrink-0" />
                ) : (
                  <ChevronDownIcon className="size-4 shrink-0" />
                )}
                <span className="text-ui leading-5">
                  {stylesExpanded
                    ? t("settings.personalization.collapse")
                    : t("settings.personalization.showMore", {
                        count:
                          draft.styles.length - CUSTOM_STYLES_COLLAPSED_VISIBLE,
                      })}
                </span>
              </button>
            )}
          </div>
          {hiddenBuiltinOptions.length > 0 && (
            <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 px-2 text-ui leading-5">
              <span>
                {t("settings.personalization.hiddenBuiltins", {
                  names: hiddenBuiltinOptions
                    .map((opt) =>
                      effectiveBuiltinName(
                        findStyleOverride(draft.styleOverrides, opt.value),
                        t(opt.labelKey),
                      ),
                    )
                    .join(t("settings.personalization.listSeparator")),
                })}
              </span>
              <button
                type="button"
                onClick={restoreAllHiddenBuiltins}
                className="hover:text-foreground underline underline-offset-2"
              >
                {t("settings.personalization.restoreAll")}
              </button>
            </p>
          )}
        </section>

        {/* 称呼与身份：双向称呼注入系统提示词 */}
        <section className="flex flex-col gap-3">
          <h2 className="text-base font-semibold">{t("settings.personalization.nameAndIdentity")}</h2>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            <SettingRow
              label={t("settings.personalization.yourName")}
              desc={t("settings.personalization.yourNameDesc")}
            >
              <Input
                className="w-44 bg-background"
                placeholder={t("settings.personalization.namePlaceholder")}
                value={draft.userName}
                onChange={(e) => update({ userName: e.target.value })}
              />
            </SettingRow>
            <SettingRow
              label={t("settings.personalization.assistantName")}
              desc={t("settings.personalization.assistantNameDesc")}
            >
              <Input
                className="w-44 bg-background"
                placeholder={t("settings.personalization.namePlaceholder")}
                value={draft.assistantName}
                onChange={(e) => update({ assistantName: e.target.value })}
              />
            </SettingRow>
          </div>
        </section>

        {/* 人设 / 自定义指令：Markdown 卡片预览，编辑走懒加载的弹窗编辑器；
            内容存全局身份文件，可外部编辑 */}
        <MarkdownFieldSection
          title={t("settings.personalization.personaTitle")}
          desc={t("settings.personalization.personaDesc")}
          emptyHint={t("settings.personalization.personaEmptyHint")}
          filePath={paths?.soul ?? "~/.kova/soul.md"}
          value={personaPreview}
          onEdit={() => openMarkdownDialog("persona")}
        />

        <MarkdownFieldSection
          title={t("settings.personalization.customInstructionsTitle")}
          desc={t("settings.personalization.customInstructionsDesc")}
          emptyHint={t("settings.personalization.customInstructionsEmptyHint")}
          filePath={paths?.rules ?? "~/.kova/rules.md"}
          value={instructionsPreview}
          onEdit={() => openMarkdownDialog("customInstructions")}
        />

        {dialogMeta && dialogField && (
          <MarkdownEditDialog
            open={dialogOpen}
            onOpenChange={setDialogOpen}
            title={t(dialogMeta.titleKey)}
            value={
              dialogField === "persona"
                ? draft.persona
                : draft.customInstructions
            }
            placeholder={t(dialogMeta.placeholderKey)}
            onSave={(next) =>
              update(
                dialogField === "persona"
                  ? { persona: next }
                  : { customInstructions: next },
              )
            }
          />
        )}

        {/* 风格编辑弹窗（自定义 + 内置档位共用）：名称输入附加在标题下方，正文走
            Markdown 编辑/预览页签；内置档已覆盖时左下出现「恢复默认」 */}
        {styleEditing && (
          <MarkdownEditDialog
            open={styleDialogOpen}
            onOpenChange={setStyleDialogOpen}
            title={
              styleEditing.kind === "builtin"
                ? t("settings.personalization.editBuiltinStyle", {
                    name: effectiveBuiltinName(
                      findStyleOverride(draft.styleOverrides, styleEditing.id),
                      t(
                        PERSONALIZATION_STYLE_OPTIONS.find(
                          (o) => o.value === styleEditing.id,
                        )!.labelKey,
                      ),
                    ),
                  })
                : styleEditing.id
                  ? t("settings.personalization.editReplyStyle")
                  : t("settings.personalization.newReplyStyle")
            }
            value={
              styleEditing.kind === "builtin"
                ? effectiveBuiltinPrompt(
                    styleEditing.id,
                    findStyleOverride(draft.styleOverrides, styleEditing.id),
                  )
                : styleEditing.id
                  ? (draft.styles.find((s) => s.id === styleEditing.id)?.prompt ?? "")
                  : ""
            }
            placeholder={
              styleEditing.kind === "builtin"
                ? t("settings.personalization.builtinPromptPlaceholder")
                : t(STYLE_PROMPT_PLACEHOLDER_KEY)
            }
            maxLength={CUSTOM_STYLE_PROMPT_MAX_CHARS}
            onSave={saveStyleDialog}
            onRestore={
              styleEditing.kind === "builtin" &&
              isBuiltinModified(findStyleOverride(draft.styleOverrides, styleEditing.id))
                ? () => restoreBuiltinStyle(styleEditing.id)
                : undefined
            }
            extraContent={
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium whitespace-nowrap">{t("settings.personalization.styleName")}</span>
                <Input
                  value={styleNameDraft}
                  maxLength={CUSTOM_STYLE_NAME_MAX_CHARS}
                  onChange={(e) => setStyleNameDraft(e.target.value)}
                  placeholder={t("settings.personalization.styleNamePlaceholder")}
                />
              </div>
            }
          />
        )}
      </div>
    </div>
  );
};
