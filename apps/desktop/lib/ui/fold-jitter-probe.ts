/**
 * 折叠抖动逐帧探针（只诊断，不改任何行为）。
 *
 * 为什么要有：折叠开合的观感问题（整条 message 上下轻抖、锁定位置被"拉下来
 * 又拉回去"）在静态代码里能推导出好几条候选路径，但**到底是谁在动
 * scrollTop、动了多少、什么方向**，必须逐帧看才知道。仓库里已有的
 * e2e-fold-jitter 采样器（apps/electron/scripts/e2e-fold-jitter.mjs）做的是
 * 同一件事，但它跑在合成的空闲会话里，复现不了"流式中展开工作块"这条路径。
 *
 * 这个探针跑在**用户自己的实例**里：折叠动画一触发就逐帧采样，动画结束后把
 * 摘要写进 web.log（reportFrontendWarning），排查时直接看日志、不用开
 * devtools——Web Inspector 挂在 WKWebView 上本身就会让页面明显变慢
 * （perf-store 的注释里点名过这件事）。
 *
 * 采样内容：
 *  · st  = 视口 scrollTop；sh = scrollHeight；mx = 可滚动上限（sh - clientHeight）
 *  · ft  = 折叠根（被动画的元素）在视口里的 top —— 用户眼睛盯着的那条边
 *  · mt  = 折叠根上方那块（消息正文容器）的 top —— "整条 message 有没有动"
 *  · w   = 这一帧 scrollTop 的变更来源：
 *      clamp  = 浏览器收缩夹取（内容变矮，scrollTop 被压到新的 mx）
 *      lock   = 折叠锁回钉（fold-scroll-coordinator）
 *      follow = 贴尾写（ViewportScrollManager）
 *      pin    = 钉顶写（ViewportScrollManager）
 *      user   = 用户手势（滚轮/触摸/翻页键/拖滚动条）
 *      external= 其它来源（框架的 restore、浏览器自身等）
 *
 * **多层折叠**：外层（工作块）展开后再展开里面的工具行，是两次独立的动画，
 * 各自要有一份完整采样——所以采样是**并发**的（按 id 存多份），后开的采样
 * 不会把前一份截断（截断会把"动画结束后才发生的那段"正好切掉，那段恰恰
 * 是最关键的）。
 *
 * 只在开发构建收集：生产构建直接返回，零开销（短路同时放在调用点——
 * 函数体内的短路拦不住实参求值，那次 closest 遍历照样要付）。
 *
 * 代价（知道就行）：采样每帧要读 scrollHeight + 两个 getBoundingClientRect，
 * 都会强制一次同步布局——探针自己会把动画帧拖慢一点，帧数与真实运行时
 * 略有出入，位置/夹取这类结论不受影响。
 */

import { reportFrontendWarning } from "@/lib/frontend-logging";

/** 谁动了 scrollTop */
export type FoldWriter =
  | "clamp"
  | "lock"
  | "follow"
  | "pin"
  | "user"
  | "external"
  | "extent"
  | "-";

interface FoldFrame {
  /** 相对采样开始的毫秒 */
  t: number;
  /** scrollTop */
  st: number;
  /** 可滚动上限 = scrollHeight - clientHeight */
  mx: number;
  /** scrollHeight */
  sh: number;
  /** 顶锚垫片高度（框架写的那块）；-1 = 当前没有垫片元素 */
  rh: number;
  /** 折叠根在视口里的 top */
  ft: number | null;
  /** 折叠根上方那块（消息正文容器）的 top */
  mt: number | null;
  /** 本帧 scrollTop 变更的来源 */
  w: FoldWriter;
}

/** 一次 scrollTop 写入的记录（拦截器抓到的） */
interface FoldWrite {
  t: number;
  /** 谁写的：app = 本仓代码，framework = @assistant-ui，unknown = 其它 */
  who: "app" | "framework" | "unknown";
  /** 调用点（文件:行），截短 */
  where: string;
  /** 写法：scrollTop= 还是 scrollTo() */
  kind: string;
  /** 写前 / 写后的 scrollTop（after 是**实际生效**的值） */
  before: number;
  after: number;
  /** 请求写入的值；与 after 不同 = 这次写被浏览器夹掉了 */
  requested?: number;
}

interface ProbeRun {
  id: number;
  label: string;
  viewport: HTMLElement;
  animated: HTMLElement | null;
  reading: HTMLElement | null;
  startedAt: number;
  frames: FoldFrame[];
  /** 写入方在真正写之前打的标记，等下一帧认领 */
  pending: FoldWriter;
  /** 采样窗口内拦截到的 scrollTop 写入 */
  writes: FoldWrite[];
  /** 写入记录超过上限被截断（日志里要标出来，否则「谁写的」会缺一段） */
  writesTruncated: boolean;
  raf: number;
}

/** 并发采样：多层折叠时外层与内层各留一份，互不截断 */
const runs = new Map<number, ProbeRun>();
let nextId = 1;
/**
 * 写入拦截器：按元素装（同一元素只装一次），采样结束按元素回收。
 *
 * 早先只有一份全局拦截器、且只装在首次采样的那个元素上——换视口（模式切换
 * 会重挂视口）或折叠发生在另一个滚动容器里时，新元素完全不被拦截，日志却
 * 照样输出「(无 JS 写入)」，把「没人写」和「没采到」混为一谈。
 */
const interceptors = new Map<HTMLElement, { restore: () => void }>();

/** 输出出口：默认写前端日志（落 web.log）；测试里换成收集器。 */
type FoldProbeSink = (line: string) => void;
let sink: FoldProbeSink = (line) => reportFrontendWarning(line);

/** 换掉输出出口（测试用；传 null 恢复默认） */
export const setFoldProbeSink = (fn: FoldProbeSink | null): void => {
  sink = fn ?? ((line) => reportFrontendWarning(line));
};

/** 采样窗口比动画长：动画后的"拉回去"（贴尾写）可能落在动画结束后才发生，
 *  只覆盖动画本身会漏掉最关键的那一段。 */
const TAIL_MS = 420;
/**
 * 帧表最多留多少帧（日志行有限）。
 *
 * 采样窗口 = 动画时长 + 尾巴 420ms ≈ 620ms；120Hz 屏上就是 ~74 帧
 * （ProMotion 屏很常见）。上限定 48 会把尾巴切掉——而尾巴恰恰是
 * 「拉回去」发生的那一段，探针就白采了。96 帧够 120Hz 用满，
 * 再高日志行太长（一帧 ~60 字符）。
 */
const MAX_FRAMES = 96;
/** 写入记录最多留多少条（超了截断并标记） */
const MAX_WRITES = 40;

const round1 = (v: number) => Math.round(v * 10) / 10;

const rangeOf = (values: number[]) =>
  values.length === 0
    ? 0
    : Math.round((Math.max(...values) - Math.min(...values)) * 10) / 10;

/**
 * 写入方标记：由真正写 scrollTop 的地方在写之前调用。
 * 探针在下一帧认领这个标记（同一帧内可能有别的读操作，不影响归因）。
 */
export const noteFoldWrite = (
  writer: Exclude<FoldWriter, "-" | "external" | "clamp" | "extent">,
): void => {
  // 没有采样在跑（生产构建恒为这条）→ 什么都不用记
  if (runs.size === 0) return;
  for (const r of runs.values()) r.pending = writer;
};

/**
 * 调用栈归类：这次 scrollTop 写入是谁干的。
 *  · app      = 本仓代码（apps/desktop/…）
 *  · framework= 框架（@assistant-ui/…）——顶锚 reserve 与它的 restore 就在这里
 *  · unknown  = 其它（浏览器内部、第三方）
 */
const classifyStack = (): { who: FoldWrite["who"]; where: string } => {
  const stack = new Error().stack ?? "";
  const lines = stack.split("\n").slice(1);
  for (const line of lines) {
    if (line.includes("fold-jitter-probe")) continue;
    if (line.includes("@assistant-ui")) {
      return { who: "framework", where: line.trim().slice(0, 110) };
    }
    if (line.includes("/apps/desktop/")) {
      return { who: "app", where: line.trim().slice(0, 110) };
    }
  }
  return { who: "unknown", where: (lines[0] ?? "").trim().slice(0, 110) };
};

/**
 * 在采样窗口内拦截视口的 scrollTop 写入：包一层 scrollTop 的存取器 + scrollTo，
 * 每次写入抓一次调用栈——这样"位置被谁动了"就是确定的答案，而不是推断。
 *
 * 浏览器**内部**的收缩夹取不经过 JS 存取器（它直接改内部滚动位置），
 * 所以拦截器看不到它；帧数据里 scrollTop 变小而内容同时变矮 = 夹取。
 */
const installWriteInterceptor = (
  viewport: HTMLElement,
  onWrite: (write: FoldWrite) => void,
): (() => void) => {
  // 没有 DOM（单测环境）就没有可拦截的原型存取器：安静地不拦截
  if (typeof Element === "undefined") return () => {};
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  if (!desc?.get || !desc.set) return () => {};

  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return desc.get!.call(this);
    },
    set(this: Element, value: number) {
      const before = desc.get!.call(this);
      const { who, where } = classifyStack();
      desc.set!.call(this, value);
      // 记**实际生效**的值，不是请求写入的值：超出可滚动范围的写入会被
      // 浏览器同步夹到上限（Element.scrollTop 的写入是同步夹取），
      // 记请求值会把「被夹掉的写」误报成「写成功」——这次排查就被这条
      // 带偏过（实测：请求 483，实际停在 457）。
      onWrite({
        t: 0,
        who,
        where,
        kind: "scrollTop=",
        before: Math.round(before * 10) / 10,
        after: Math.round(desc.get!.call(this) * 10) / 10,
        requested: Math.round(value * 10) / 10,
      });
    },
  });

  const originalScrollTo = viewport.scrollTo.bind(viewport);
  const patchedScrollTo = ((
    optionsOrX?: ScrollToOptions | number,
    y?: number,
  ) => {
    const before = viewport.scrollTop;
    const { who, where } = classifyStack();
    const result =
      typeof optionsOrX === "number"
        ? originalScrollTo(optionsOrX, y ?? 0)
        : originalScrollTo(optionsOrX ?? {});
    const requestedTop =
      typeof optionsOrX === "number"
        ? optionsOrX
        : typeof optionsOrX?.top === "number"
          ? optionsOrX.top
          : undefined;
    onWrite({
      t: 0,
      who,
      where,
      kind: "scrollTo",
      before: Math.round(before * 10) / 10,
      after: Math.round(viewport.scrollTop * 10) / 10,
      requested:
        requestedTop === undefined
          ? undefined
          : Math.round(requestedTop * 10) / 10,
    });
    return result;
  }) as HTMLElement["scrollTo"];
  viewport.scrollTo = patchedScrollTo;

  return () => {
    delete (viewport as unknown as Record<string, unknown>).scrollTop;
    delete (viewport as unknown as Record<string, unknown>).scrollTo;
  };
};

/** 结束某一次采样并输出摘要（不传 id = 全部结束） */
export const endFoldProbe = (id?: number): void => {
  if (id === undefined) {
    for (const key of [...runs.keys()]) finishRun(key);
    return;
  }
  finishRun(id);
};

const finishRun = (id: number): void => {
  const current = runs.get(id);
  if (!current) return;
  runs.delete(id);
  if (current.raf) cancelAnimationFrame(current.raf);
  // 这个视口上还有别的采样在跑就不回收（多份采样共用一个拦截器）
  if (![...runs.values()].some((r) => r.viewport === current.viewport)) {
    interceptors.get(current.viewport)?.restore();
    interceptors.delete(current.viewport);
  }
  const frames = current.frames;
  if (frames.length === 0) return;

  const st = frames.map((f) => f.st);
  const ft = frames
    .map((f) => f.ft)
    .filter((v): v is number => typeof v === "number");
  const mt = frames
    .map((f) => f.mt)
    .filter((v): v is number => typeof v === "number");

  // 逐帧位移：相邻两帧 scrollTop 的差（正=往下滚，负=被夹取往上收）
  const deltas: number[] = [];
  for (let i = 1; i < frames.length; i += 1) {
    const d = frames[i].st - frames[i - 1].st;
    if (Math.abs(d) > 0.5) deltas.push(round1(d));
  }

  // 方向反转次数：scrollTop 先往一个方向走、再折回 = 用户说的"抖"。
  // 一次"拉下来又拉回去"在这里就是 1 次反转。
  let reversals = 0;
  let lastSign = 0;
  for (const d of deltas) {
    const sign = d > 0 ? 1 : d < 0 ? -1 : 0;
    if (sign !== 0 && lastSign !== 0 && sign !== lastSign) reversals += 1;
    if (sign !== 0) lastSign = sign;
  }
  const maxStep = deltas.length
    ? Math.max(...deltas.map((d) => Math.abs(d)))
    : 0;

  const rh = frames.map((f) => f.rh).filter((v) => v >= 0);
  const writers = new Map<FoldWriter, number>();
  for (const f of frames) {
    if (f.w === "-") continue;
    writers.set(f.w, (writers.get(f.w) ?? 0) + 1);
  }
  const writerText = [...writers.entries()]
    .map(([k, v]) => `${k}:${v}`)
    .join(",");

  // 写入清单：谁在动 scrollTop（栈归类 + 文件:行）
  // after 是**实际生效**的值；与 requested 不同 = 这次写被浏览器夹掉了
  const writeText = current.writes
    .map((w) => {
      const m = /([^/\\]+\.(?:ts|tsx|js|mjs)):(\d+)/.exec(w.where);
      const at = m ? `${m[1]}:${m[2]}` : w.where.slice(0, 40);
      const clamped =
        w.requested !== undefined && Math.abs(w.requested - w.after) > 0.5
          ? ` 请求${w.requested}被夹`
          : "";
      return `${w.who}/${at} ${w.kind} ${w.before}→${w.after}${clamped}`;
    })
    .join(" | ");

  sink(
    `[fold-probe] ${current.label}#${current.id} n=${frames.length} st=[${round1(
      Math.min(...st),
    )},${round1(Math.max(...st))}] Δst=[${Math.min(...deltas, 0)},${Math.max(
      ...deltas,
      0,
    )}] sh=[${round1(Math.min(...frames.map((f) => f.sh)))},${round1(
      Math.max(...frames.map((f) => f.sh)),
    )}] rh=[${rh.length ? round1(Math.min(...rh)) : -1},${rh.length ? round1(Math.max(...rh)) : -1}] ftRange=${rangeOf(ft)} mtRange=${rangeOf(mt)} rev=${reversals} maxStep=${round1(
      maxStep,
    )} writers={${writerText}}`,
  );

  sink(
    `[fold-probe] ${current.label}#${current.id} writes ${
      writeText || "(无 JS 写入)"
    }${current.writesTruncated ? " …(写入记录已截断)" : ""}`,
  );

  sink(
    `[fold-probe] ${current.label}#${current.id} frames ` +
      frames
        .map(
          (f) =>
            `${f.t}ms st=${round1(f.st)} mx=${round1(f.mx)} sh=${round1(
              f.sh,
            )} rh=${f.rh} ft=${f.ft ?? "-"} mt=${f.mt ?? "-"} w=${f.w}`,
        )
        .join(" | "),
  );
};

/**
 * 开始一次采样。折叠动画一触发就调，动画结束后自动收尾出摘要。
 *
 * 多层折叠（外层工作块展开后再展开里面的工具行）是两次独立动画，各开一份
 * 采样：后开的不会截断先开的——截断正好会切掉"动画结束后才发生"的那段。
 */
export const beginFoldProbe = (options: {
  label: string;
  viewport: HTMLElement;
  animated: HTMLElement | null;
  /** 折叠根上方那块：消息正文容器（用户感知的"整条 message"） */
  reading: HTMLElement | null;
  /** 动画时长（毫秒） */
  durationMs: number;
}): void => {
  if (process.env.NODE_ENV === "production") return;

  const id = nextId++;
  const current: ProbeRun = {
    id,
    label: options.label,
    viewport: options.viewport,
    animated: options.animated,
    reading: options.reading,
    startedAt: performance.now(),
    frames: [],
    pending: "-",
    writes: [],
    writesTruncated: false,
    raf: 0,
  };
  runs.set(id, current);

  // 拦截器按视口装：同一视口上多份采样共用一个，写入记录喂给所有活跃采样
  if (!interceptors.has(options.viewport)) {
    interceptors.set(options.viewport, {
      restore: installWriteInterceptor(options.viewport, (write) => {
        for (const r of runs.values()) {
          if (r.writes.length >= MAX_WRITES) {
            r.writesTruncated = true;
            continue;
          }
          const t = Math.round(performance.now() - r.startedAt);
          r.writes.push({ ...write, t });
        }
      }),
    });
  }

  let prev: FoldFrame | null = null;
  const tick = () => {
    if (!runs.has(id)) return;
    const viewport = current.viewport;
    const st = viewport.scrollTop;
    const sh = viewport.scrollHeight;
    const mx = Math.max(0, sh - viewport.clientHeight);
    // 垫片高度：可滚动范围靠它撑住。垫片一撤，浏览器立刻把 scrollTop
    // 夹到新的上限——「被拉下来」的起点就在这里。
    const reserveEl =
      typeof viewport.querySelector === "function"
        ? viewport.querySelector<HTMLElement>(
            "[data-aui-top-anchor-reserve]",
          )
        : null;
    const rh = reserveEl ? Math.round(reserveEl.offsetHeight * 10) / 10 : -1;
    const ft = current.animated
      ? round1(current.animated.getBoundingClientRect().top)
      : null;
    const mt = current.reading
      ? round1(current.reading.getBoundingClientRect().top)
      : null;

    let w: FoldWriter = "-";
    if (prev) {
      const d = st - prev.st;
      const dMx = mx - prev.mx;
      if (Math.abs(d) > 0.5) {
        // 位置变了。**先判浏览器夹取**：位置变小 + 可滚动范围同时变小 = 位置
        // 被浏览器回收了（内容变矮导致），不管上一帧有没有写入方标记——标记只
        // 说明「有人写过」，不代表这次位置变化就是它造成的；写入被浏览器夹掉
        // 时位置同样变小，先认标记会把夹取数淹没（实测 writers 里 lock 十几、
        // clamp 零，实际每帧都被夹）。
        // 唯一例外是用户手势：用户自己滚的就算用户的，哪怕同一帧内容也变矮了。
        if (current.pending === "user") w = "user";
        else if (d < 0 && dMx < -0.5) w = "clamp";
        else if (current.pending !== "-") w = current.pending;
        else w = "external";
      } else if (Math.abs(dMx) > 0.5) {
        // 位置没动、可滚动上限变了：内容高度变了（夹取被回写抵消，或本来就不在底部）
        w = current.pending !== "-" ? current.pending : "extent";
      }
    }
    current.pending = "-";

    const frame: FoldFrame = {
      t: Math.round(performance.now() - current.startedAt),
      st: round1(st),
      mx: round1(mx),
      sh: round1(sh),
      rh,
      ft,
      mt,
      w,
    };
    if (current.frames.length < MAX_FRAMES) current.frames.push(frame);
    prev = frame;

    if (performance.now() - current.startedAt < options.durationMs + TAIL_MS) {
      current.raf = requestAnimationFrame(tick);
    } else {
      finishRun(id);
    }
  };
  current.raf = requestAnimationFrame(tick);
};

/**
 * 折叠根上方那块（阅读锚点）：消息正文容器优先，其次轮过程区。
 * 用户感知的是"整条 message 有没有动"，所以锚点取消息容器而不是折叠根本身
 * （折叠根的 top 在动画里本来就不该变，但它在消息顶部，两者几乎等价）。
 */
export const foldReadingAnchor = (
  animated: HTMLElement | null,
): HTMLElement | null => {
  if (!animated) return null;
  return (
    animated.closest<HTMLElement>('[data-slot="aui_assistant-message-content"]') ??
    animated.closest<HTMLElement>('[data-slot="aui_turn-process"]') ??
    animated.parentElement
  );
};
