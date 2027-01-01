"use client";

// 里程表数字：把数字按位拆成 1em 高的裁切窗口，数值变化时每一位沿「数值移动
// 的方向」滚动——进位 9→0 继续往上滚，退位 0→9 继续往下滚，而不是按「新数字
// 更小」往回弹。用在消息过程里会随工具调用跳变的计数上（思考 N 次 / 执行 N
// 命令）：数字本身就是状态，滚一格比硬切更能让人看出「又走了一步」。
//
// 基线对齐沿用 number-ticker 的结论：overflow 非 visible 的 inline-block 基线
// 取盒底，数字会整体浮到基线上方；所以裁切用 clip-path（overflow 保持
// visible），并在流内留一个隐藏的 "0" 撑出行盒，行高压到 1——数字与相邻文字
// 才落在同一条基线上。
//
// 每一位只叠「旧数字 + 新数字」两层，不铺 0-9 长列：读数按 1 递增时两层就是
// 完整的里程表动作（进位那一位的方向也已按数值方向修正），长列反而会为每次
// 变化挂上十来个节点。
//
// 位数变少（10 → 9）时整个高位槽位退场：AnimatePresence 的 popLayout 会把退场
// 槽位从流里摘出去绝对定位在原位，于是剩下的位立即按新读数落位，高位自己沿
// 方向滚出并淡出——不会先多显示一位、等滚完再跳回去。

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type Ref,
} from "react";
import { EASE_OUT } from "@/lib/motion/ease";
import { cn } from "@/lib/utils";

/** 单次滚动时长（秒）：比组头扫光快一个量级，读数落地跟手又不显拖沓 */
const ROLL_SECONDS = 0.22;
const ROLL_TRANSITION = { duration: ROLL_SECONDS, ease: EASE_OUT } as const;

/** 数字移动的方向：1 = 变大（往上滚），-1 = 变小（往下滚）。
 *  按整串数值比较而不是逐位比较——进位时个位是 9→0，逐位看像是「变小」，
 *  实际要跟着整体往上滚；等长数字串的字典序与数值序一致，长度不同时长的更大。 */
export function resolveRollDirection(
  prevText: string,
  nextText: string,
): 1 | -1 {
  if (nextText.length !== prevText.length) {
    return nextText.length > prevText.length ? 1 : -1;
  }
  return nextText >= prevText ? 1 : -1;
}

const DigitSlot: FC<{
  digit: string;
  direction: 1 | -1;
  /** 该位是数值变长时新长出来的高位：挂载即按滚动方向滑入 */
  entering: boolean;
  /** AnimatePresence 的 popLayout 以 ref 注入做退场测量：必须落到真实 DOM 上，
   *  否则量不到尺寸，退场元素不会被摘出布局（数字会先多显示一位再跳回去）。 */
  ref?: Ref<HTMLSpanElement>;
}> = ({ digit, direction, entering, ref }) => {
  // 只在挂载时取一次：历史消息回填 / 页面首次渲染不该有入场动画，只有运行中
  // 新长出来的高位才需要「滑进来」。
  const [animateMount] = useState(entering);
  return (
    <motion.span
      ref={ref}
      className="relative inline-block"
      style={{
        height: "1em",
        width: "1ch",
        lineHeight: 1,
        clipPath: "inset(0)",
      }}
      // 位数变少时整个槽位退场：跟着数值方向滚出并淡出（退场期间由 popLayout
      // 绝对定位在原位，不占布局）
      exit={{ y: direction > 0 ? "-100%" : "100%", opacity: 0 }}
      transition={ROLL_TRANSITION}
    >
      <span className="invisible">0</span>
      <AnimatePresence initial={animateMount}>
        <motion.span
          key={digit}
          initial={{ y: direction > 0 ? "100%" : "-100%" }}
          animate={{ y: "0%" }}
          exit={{ y: direction > 0 ? "-100%" : "100%" }}
          transition={ROLL_TRANSITION}
          className="absolute inset-x-0 top-0 block h-[1em] text-center leading-none"
        >
          {digit}
        </motion.span>
      </AnimatePresence>
    </motion.span>
  );
};

export const OdometerNumber = memo(function OdometerNumber({
  value,
  className,
}: {
  /** 计数：非负整数（小数四舍五入、负数按 0） */
  value: number;
  className?: string;
}) {
  const reduceMotion = useReducedMotion() ?? false;
  const text = String(Math.max(0, Math.round(value)));
  // 上一次渲染的读数：变化方向与「哪些位是新长出来的」都靠它算。写回放在
  // effect 里（不在 render 中改 ref），StrictMode 的重复渲染也拿到同一方向。
  const prevTextRef = useRef(text);
  const prevText = prevTextRef.current;
  useEffect(() => {
    prevTextRef.current = text;
  }, [text]);

  if (reduceMotion) {
    return <span className={cn("tabular-nums", className)}>{text}</span>;
  }

  const direction = resolveRollDirection(prevText, text);

  return (
    <span
      // relative：给内部 sr-only（position: absolute）提供就近定位基准。
      // 缺它时 sr-only 的包含块会落到聊天视口上，折叠面板 overflow:hidden 裁不到，
      // 收起动画期间这些残留定位点撑大视口 scrollHeight，把输入框顶上去再掉下。
      className={cn("relative tabular-nums", className)}
      // 组头运行中套着 .shimmer（渐变裁字 + transparent 文字填充）：数字位带
      // 自己的位移与裁切，参与不了那层渐变，显式回填文字色保证可见
      style={{ WebkitTextFillColor: "currentColor" }}
    >
      <span className="sr-only">{text}</span>
      {/* inline-block + relative：数字整体不折行，同时给退场槽位的绝对定位一个
          就近的定位基准（popLayout 用 offsetTop/offsetLeft 量位置，基准远在
          视口外层时会随聊天滚动偏位）。leading-none 让这层盒子高度等于 1em，
          不把组头行撑高。 */}
      <span aria-hidden className="relative inline-block leading-none">
        <AnimatePresence initial={false} mode="popLayout">
          {Array.from(text).map((digit, index) => {
            // 按「从右往左」的位序做 key：进位时新位插在最左，个十百位不会换
            // 身份重挂（重挂 = 动画从零开始）。
            const fromRight = text.length - 1 - index;
            return (
              <DigitSlot
                key={fromRight}
                digit={digit}
                direction={direction}
                entering={fromRight >= prevText.length}
              />
            );
          })}
        </AnimatePresence>
      </span>
    </span>
  );
});

/** 把文案切成「静态文字 / 数字段」：数字段交给里程表数字滚动，单位词、标点、
 *  语序原样保留（「已工作 1 分 3 秒」里只有 1 和 3 会滚）。
 *  前导零的段（"03"）不参与滚动：按数值渲染会丢掉零，宁可不动也不改字面。 */
export function splitOdometerSegments(
  text: string,
): Array<{ text: string; value?: number }> {
  const segments: Array<{ text: string; value?: number }> = [];
  let cursor = 0;
  for (const match of text.matchAll(/\d+/g)) {
    const start = match.index ?? 0;
    if (start > cursor) segments.push({ text: text.slice(cursor, start) });
    const run = match[0];
    segments.push(
      /^0\d/.test(run) ? { text: run } : { text: run, value: Number(run) },
    );
    cursor = start + run.length;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor) });
  return segments;
}

/** 任意文案的里程表版本：里面的数字段按位滚动，其余字符原样输出。
 *  用在耗时（「工作中 12 秒」「已工作 1 分 3 秒」「持续 8 秒」）和数量
 *  （「3 条结果」）这类文案里——文案仍由 i18n 拼，滚动只发生在数字上。 */
export const OdometerText = memo(function OdometerText({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const segments = useMemo(() => splitOdometerSegments(text), [text]);
  return (
    <span className={className}>
      {segments.map((segment, index) =>
        segment.value === undefined ? (
          segment.text
        ) : (
          <OdometerNumber key={index} value={segment.value} />
        ),
      )}
    </span>
  );
});
