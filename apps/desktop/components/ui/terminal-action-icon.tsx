"use client";

/**
 * 快捷命令的图标库（统一 Lucide 线条风格）。
 *
 * 分两档，为的是「随时都在渲染的那些图标」别被整套图标库拖累：
 * - **常用档**（TERMINAL_ACTION_ICONS）：13 个静态引入的 Lucide 图标。终端头部、
 *   命令列表、菜单随时在渲染它们，静态引用就是最快路径，成本只有这 13 个 svg。
 * - **全量档**：Lucide 整套（约 1.5k）走 `lucide-react/dynamic` 的按需加载——
 *   选择器打开时才拉那张「名字 → import()」的表，每格图标再各自异步拉自己的
 *   模块；没点开过选择器、也没选过常用档以外的图标时，这坨代码一行都不进主包。
 *
 * 选的图标存的是 Lucide 的 kebab 名（如 `rocket`），存量的 `play`/`code` 等
 * 本来就是这个命名，旧数据不用迁移。
 */
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useState,
  type FC,
} from "react";
import {
  Bell,
  Code,
  Columns2,
  Database,
  DicesIcon,
  FileText,
  GitBranch,
  Image as ImageIcon,
  LayoutGrid,
  Package,
  Play,
  SearchIcon,
  Shield,
  SquareTerminal,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";

export type TerminalActionIconChoice = {
  key: string;
  Icon: LucideIcon;
  label: string;
};

export const TERMINAL_ACTION_ICONS: readonly TerminalActionIconChoice[] = [
  { key: "play", Icon: Play, label: "运行" },
  { key: "squareterminal", Icon: SquareTerminal, label: "终端" },
  { key: "layoutgrid", Icon: LayoutGrid, label: "网格" },
  { key: "code", Icon: Code, label: "代码" },
  { key: "image", Icon: ImageIcon, label: "图片" },
  { key: "gitbranch", Icon: GitBranch, label: "Git" },
  { key: "columns2", Icon: Columns2, label: "分屏" },
  { key: "bell", Icon: Bell, label: "通知" },
  { key: "package", Icon: Package, label: "包" },
  { key: "shield", Icon: Shield, label: "安全" },
  { key: "database", Icon: Database, label: "数据库" },
  { key: "filetext", Icon: FileText, label: "文件" },
  { key: "zap", Icon: Zap, label: "闪电" },
];

export const TERMINAL_ACTION_ICON_BY_KEY: Record<
  string,
  TerminalActionIconChoice
> = Object.fromEntries(
  TERMINAL_ACTION_ICONS.map((choice) => [choice.key, choice]),
);

export const DEFAULT_TERMINAL_ACTION_ICON = "play";

/** `lucide-react/dynamic` 的模块形状（只是类型，不会因此把它拉进主包） */
type LucideCatalog = typeof import("lucide-react/dynamic");

/** kebab 名的粗校验：不合规的值（旧数据/手改）直接回落，不白拉一次全量表 */
const LUCIDE_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * 全量档的单图标入口：`lazy` 只在这一条路径上被引用，所以「名字 → import()」
 * 那张表随它自己的 chunk 走，常用档与终端头部不付这份钱。
 * 名字不在表里（拼错/更高版本删掉的别名）回落闪电，别让图标位空着。
 */
const DynamicLucideIcon = lazy(() =>
  import("lucide-react/dynamic").then((mod) => ({
    default: function LucideDynamicIcon({
      name,
      className,
    }: {
      name: string;
      className?: string;
    }) {
      if (!(name in mod.dynamicIconImports)) return <Zap className={className} />;
      const Icon = mod.DynamicIcon;
      return <Icon name={name as keyof LucideCatalog["dynamicIconImports"]} className={className} />;
    },
  })),
);

/** 图标值渲染：常用档走静态表；其余按 Lucide 名懒加载，未知值回落闪电 */
export const TerminalActionIcon: FC<{
  icon: string;
  className?: string;
}> = ({ icon, className }) => {
  const size = cn("size-4 shrink-0", className);
  const choice = TERMINAL_ACTION_ICON_BY_KEY[icon];
  if (choice) return <choice.Icon className={size} />;
  if (!LUCIDE_NAME_RE.test(icon)) return <Zap className={size} />;
  // 兜底用同一颗闪电：图标模块还在路上的那一两帧不至于空一块
  return (
    <Suspense fallback={<Zap className={size} />}>
      <DynamicLucideIcon name={icon} className={size} />
    </Suspense>
  );
};

const CELL_BASE =
  "relative grid size-8 shrink-0 place-items-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const CELL_IDLE = "hover:bg-muted";
const CELL_ON =
  "bg-foreground/[0.06] after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-2 after:ring-inset after:ring-foreground/40 after:content-['']";

/**
 * 搜索结果上限：每格图标都是一次独立 `import()`，全量 1.5k 一起挂会瞬间打出
 * 上千个请求。够用就好——确实要找的那个名字，多敲两个字母就落到这几十个里。
 */
const MAX_RESULTS = 96;

/** 添加/编辑弹窗里的图标选择器：常用 13 个 + 全量 Lucide 搜索（按需加载） */
export const TerminalActionIconPicker: FC<{
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}> = ({ value, onChange, disabled, className }) => {
  const t = useT();
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<LucideCatalog | null>(null);
  // 全量表在弹层打开后拉一次（模块缓存后其它选择器直接命中）
  useEffect(() => {
    let alive = true;
    void import("lucide-react/dynamic").then((mod) => {
      if (alive) setCatalog(mod);
    });
    return () => {
      alive = false;
    };
  }, []);
  const q = query.trim().toLowerCase();
  const results = useMemo(() => {
    if (!catalog || !q) return null;
    return catalog.iconNames.filter((name) => name.includes(q)).slice(0, MAX_RESULTS);
  }, [catalog, q]);

  const pickRandom = () => {
    // 表还没到就只在常用档里抽，不要为了随机去等一次网络
    if (catalog && catalog.iconNames.length > 0) {
      const pool = catalog.iconNames;
      onChange(pool[Math.floor(Math.random() * pool.length)]!);
      return;
    }
    const next =
      TERMINAL_ACTION_ICONS[
        Math.floor(Math.random() * TERMINAL_ACTION_ICONS.length)
      ]!;
    onChange(next.key);
  };

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={t("chat.terminalAction.iconLabel")}
            title={t("chat.terminalAction.iconLabel")}
            className={cn(
              "border-border/80 bg-muted/30 hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring grid size-9 shrink-0 cursor-pointer place-items-center rounded-lg border transition-colors disabled:cursor-not-allowed disabled:opacity-60",
              className,
            )}
          >
            <TerminalActionIcon icon={value} className="size-5" />
          </button>
        }
      />
      <PopoverContent
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
        className="w-[23rem] gap-0 border border-border/50 p-3 ring-0"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">
            {t("chat.terminalAction.iconLabel")}
          </span>
          <button
            type="button"
            onClick={pickRandom}
            className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-1.5 text-2xs transition-colors"
          >
            <DicesIcon className="size-3.5" />
            {t("chat.workspaceDialog.random")}
          </button>
        </div>
        {/* 搜索只在全量表就绪后可用：没到之前输入框 disabled，免得敲了半天没反应。
            拉取是弹层打开时那一次 import，正常几十毫秒内就绪 */}
        <div className="border-border/60 bg-muted/30 mt-2 flex items-center gap-1.5 rounded-md border px-2">
          <SearchIcon className="text-muted-foreground size-3.5 shrink-0" />
          <input
            type="text"
            value={query}
            disabled={!catalog}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("chat.terminalAction.iconSearch")}
            className="placeholder:text-muted-foreground/70 h-7 w-full min-w-0 bg-transparent text-xs outline-none disabled:cursor-progress"
          />
        </div>
        <div
          role="group"
          aria-label={t("chat.terminalAction.iconLabel")}
          className="mt-2 grid max-h-56 grid-cols-8 justify-items-center gap-1.5 overflow-y-auto p-1"
        >
          {results === null
            ? TERMINAL_ACTION_ICONS.map(({ key, Icon, label }) => {
                const active = value === key;
                return (
                  <button
                    key={key}
                    type="button"
                    title={label}
                    aria-label={label}
                    aria-pressed={active}
                    onClick={() => onChange(key)}
                    className={cn(CELL_BASE, active ? CELL_ON : CELL_IDLE)}
                  >
                    <Icon className="size-[18px]" />
                  </button>
                );
              })
            : results.map((name) => {
                const active = value === name;
                return (
                  <button
                    key={name}
                    type="button"
                    title={name}
                    aria-label={name}
                    aria-pressed={active}
                    onClick={() => onChange(name)}
                    className={cn(CELL_BASE, active ? CELL_ON : CELL_IDLE)}
                  >
                    {catalog ? (
                      <catalog.DynamicIcon name={name} className="size-[18px]" />
                    ) : null}
                  </button>
                );
              })}
        </div>
        {results !== null && results.length === 0 ? (
          <p className="text-muted-foreground mt-1 px-1 text-xs">
            {t("chat.terminalAction.iconEmpty")}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
};
