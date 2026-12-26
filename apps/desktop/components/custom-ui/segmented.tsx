"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";

export type SegmentedOption<T extends string> = {
  value: T;
  /** 文案或文案 + 计数等行内节点；分段器只负责排版，不解析内容 */
  label: ReactNode;
  /** 可选前导图标，渲染在文字左侧（纯文字段不受影响） */
  icon?: ReactNode;
  /** 原生 tooltip：分段器里放不下说明文字，需要时挂在按钮上 */
  title?: string;
};

/**
 * 分段选择器：胶囊容器内互斥单选，激活段以主色（--primary）高亮。
 * 滑块是常驻节点 + 「激活段相对容器的 left/top/width/height」CSS 变量
 * + CSS transition（曲线与 ui/tabs 一致：500ms cubic-bezier(.16,1,.3,1)）。
 *
 * 刻意不用 framer 的 layoutId 共享布局：dialog popup 按内容高度垂直
 * 居中，切换页签时高度瞬时塌缩又弹回，整块列表在视口里重定位；framer
 * 按视口坐标做投影，会把这次「祖先被重新居中」回放成滑块的飞行动画
 * （纵向漂移 bug，与 ui/tabs 同根因，layoutRoot 也挡不住外部 reflow）。
 * 这里的变量由 getBoundingClientRect 差值量得（容器系内相对坐标，
 * 祖先平移/居中对两边等量作用、差值不变），ResizeObserver 跟随尺寸
 * 变化重测，天然免疫祖先 reflow。
 * motion-safe: 前缀处理 prefers-reduced-motion；泛型 T 由 options
 * 字面量推断，onChange 回传具体联合类型。
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
  size = "md",
  stretch = false,
  tone = "primary",
  className,
  ariaLabel,
  describedBy,
  remeasureKey,
}: {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  /** md = 默认（h-7 / text-xs，设置页与市场用）；lg 给主区里的主操作（h-9 / text-sm） */
  size?: "md" | "lg";
  /** true = 整宽等分（各选项 flex-1，指示器随之等宽）；默认按内容宽度排列 */
  stretch?: boolean;
  /** primary = 跟主题主色（黑白主题下即黑白）；antd = antd 默认的中性轨道 + 白色滑块 */
  tone?: "primary" | "antd";
  className?: string;
  /** 分组语义：屏幕阅读器把选项读成同一组互斥选择 */
  ariaLabel?: string;
  /** 关联的说明文案 id：读档位时同时读出当前档位的解释 */
  describedBy?: string;
  /** 变化时重新测量滑块：父级动画（缩放/展开）结束、字体或布局稳定后调用 */
  remeasureKey?: unknown;
}) {
  const large = size === "lg";
  const antd = tone === "antd";
  // 胶囊半径跟主题圆角一起缩放（外观 → 圆角改的是 --radius）：
  // 默认半径 10px 时 md 容器 = 16px、内层 = 14px，正好是 h-7 布局的旧胶囊
  // （容器 32 高、按钮 28 高）；lg 对应 21 / 18。同心规则：内层 = 外层 − 内边距。
  const radiusVars = {
    "--seg-radius": `calc(var(--radius) + ${large ? 11 : 6}px)`,
    "--seg-inner-radius": `calc(var(--radius) + ${large ? 8 : 4}px)`,
  } as CSSProperties;
  const containerRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<T, HTMLButtonElement>());
  const [vars, setVars] = useState<CSSProperties>({});
  // 首次测量前不渲染滑块：否则滑块从 0×0 起被 transition 一路"长"过来
  const [ready, setReady] = useState(false);

  const measure = useCallback(() => {
    const cont = containerRef.current;
    const btn = itemRefs.current.get(value);
    if (!cont || !btn) return;
    const c = cont.getBoundingClientRect();
    const b = btn.getBoundingClientRect();
    // 挂载过渡里（portal 刚进顶栏槽位 / 祖先还在动画）可能量到零高或负偏移，
    // 写进去滑块就会停在半空（实报：远程页首次进入时黑胶囊变成顶上一根细条，
    // 切一次 Tab 才恢复）。不可信的测量直接跳过，等下面的补测。
    if (b.height < 8 || c.height < 8) return;
    setVars({
      "--seg-left": `${b.left - c.left}px`,
      "--seg-top": `${b.top - c.top}px`,
      "--seg-width": `${b.width}px`,
      "--seg-height": `${b.height}px`,
    } as CSSProperties);
    setReady(true);
  }, [value]);

  // value 切换 / 字体异步就绪导致文本宽度变化，都要在绘制前跟上
  useLayoutEffect(measure, [measure]);

  // 首帧补测：useLayoutEffect 那一次可能落在 portal 挂载/字体未就绪的中间帧，
  // ResizeObserver 又只对"尺寸变化"回调（位置/排版微调不触发），这里在绘制后
  // 连续两帧、字体就绪、窗口尺寸变化时各补一次，滑块位置自愈
  useEffect(() => {
    let second = 0;
    const first = requestAnimationFrame(() => {
      measure();
      second = requestAnimationFrame(measure);
    });
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    void document.fonts?.ready.then(() => measure()).catch(() => {});
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
      window.removeEventListener("resize", onResize);
    };
    // remeasureKey：父级弹层缩放动画结束后再测一次，避免把动画中途的
    // 缩放后 rect 记成最终滑块位置（transform 不触发 ResizeObserver）
  }, [measure, remeasureKey]);

  // 选项集合签名（消费方常传内联数组，不能用引用相等做依赖）
  const shape = options.map((o) => `${o.value}\0${o.label}`).join("\x01");
  useEffect(() => {
    const cont = containerRef.current;
    if (!cont) return;
    const ro = new ResizeObserver(measure);
    ro.observe(cont);
    for (const el of itemRefs.current.values()) ro.observe(el);
    return () => ro.disconnect();
  }, [measure, shape]);

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label={ariaLabel}
      aria-describedby={describedBy}
      style={radiusVars}
      className={cn(
        "relative flex shrink-0 items-center gap-0.5 border-[length:var(--hairline)]",
        antd
          ? "rounded-lg border-transparent bg-muted/70"
          : "rounded-(--seg-radius) bg-background/70",
        large ? "p-[3px]" : "p-0.5",
        stretch && "w-full",
        className,
      )}
    >
      {ready ? (
        <span
          aria-hidden
          style={vars}
          className={cn(
            "pointer-events-none absolute left-(--seg-left) top-(--seg-top) h-(--seg-height) w-(--seg-width)",
            antd
              ? "rounded-md bg-card shadow-sm"
              : "rounded-(--seg-inner-radius) bg-primary",
            "motion-safe:transition-[left,top,width,height,border-radius] motion-safe:duration-500 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)]",
          )}
        />
      ) : null}
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <div
            key={opt.value}
            className={cn("relative", stretch && "flex-1", disabled && "opacity-60")}
          >
            <button
              ref={(el) => {
                if (el) itemRefs.current.set(opt.value, el);
                else itemRefs.current.delete(opt.value);
              }}
              type="button"
              disabled={disabled}
              title={opt.title}
              aria-pressed={active}
              onClick={() => !active && onChange(opt.value)}
              className={cn(
                "relative z-10 inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-(--seg-inner-radius) bg-transparent",
                stretch && "w-full",
                large ? "h-9 px-3.5 text-sm" : "h-7 px-3 text-xs",
                "transition-colors",
                "disabled:cursor-not-allowed",
                // 指示器负责选中底，按钮自身保持透明，避免底色与滑动块叠出双层圆角；
                // primary 档未选中悬浮给淡主色，antd 档只加深文字
                active
                  ? antd
                    ? "text-foreground"
                    : "text-primary-foreground"
                  : antd
                    ? "text-muted-foreground hover:text-foreground"
                    : "text-muted-foreground hover:bg-primary/10 hover:text-foreground",
              )}
            >
              {opt.icon}
              {opt.label}
            </button>
          </div>
        );
      })}
    </div>
  );
}
