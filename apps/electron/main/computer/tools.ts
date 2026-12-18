/**
 * 电脑控制的**门控执行面**：`computer_windows` / `computer_observe` / `computer_act`
 * 三个工具与面板命令 `cu_observe` / `cu_act` 共用这一份实现——门控、审计、活动态
 * 广播只有一处，避免"面板走 A 路径、工具走 B 路径"这种两份策略。
 *
 * 门控分三层（与方案 §7 对齐）：
 *   1. 总开关 `enabled` 关 → 全部拒绝（`computer-use-disabled`）；
 *   2. 前台档 `foreground` 关 → `cu_act` 拒绝并回 `foreground-required`，
 *      **不静默降级**（本版没有零焦点通道，见 act.ts 顶部说明）；
 *   3. 发图 `observeImage` 关 → 只回窗口尺寸/标题，不回画面（面板看得见 ≠ 进模型）。
 *
 * 工具结果的形状就是宿主 `tool` 信封（`output` + 可选图片字段），与
 * screenshot / browser_shot 同口径：harness 侧据此拼 image 块。
 */
import { emitToWindow } from "../ipc";
import { appendAudit } from "./audit";
import { executeActions, normalizeActions, describeAction, type CuAction, type CuActOutcome } from "./act";
import { readCuConfig } from "./config";
import { observeWindow } from "./observe";
import { listRoots, type CuRoot } from "./roots";

/** 宿主工具信封（与 Rust `tool` 命令的返回形状一致） */
export type CuToolResult = {
  output: string;
  base64?: string;
  mimeType?: string;
  bytes?: number;
  width?: number;
  height?: number;
};

export type CuCallCtx = {
  /** 谁发起：工具调用（带线程 id）或面板命令 */
  source: "tool" | "panel";
  threadId?: string | null;
};

/** 动作已执行（或已尝试）后广播给面板：叠加光标/活动横幅，让用户看见"它在动" */
export const ACTION_EVENT = "computer:action";

/**
 * 每个窗口最近一次 `computer_observe` 的帧尺寸。
 *
 * 为什么必须记：`click` 的 `frameWidth/frameHeight` 是**模型自己填的入参**，
 * 服务端不复核就等于让调用方自己定义坐标系——给个 1×1 的"帧"就能把任何点击
 * 换算成"窗口左上角"，给个超大帧就能换算成任意相对位置。这里把"你真的看过
 * 这一帧"变成可检查的事实：尺寸与最近一次 observe 不一致就直接拒绝。
 *
 * 只对模型侧（`source: "tool"`）生效：面板点击用的帧是实时视频尺寸（用户手势、
 * 本机换算），不该被上一张静态截图绑住。
 */
const lastFrames = new Map<string, { width: number; height: number; at: number }>();
const FRAME_MEMORY_MS = 10 * 60_000;

function assertEnabled(): void {
  if (!readCuConfig().enabled) {
    throw new Error(
      "computer-use-disabled: 电脑控制已在设置里关闭（设置 → 智能体 → 电脑控制 → 电脑控制）。",
    );
  }
}

function formatWindows(roots: readonly CuRoot[]): string {
  if (roots.length === 0) {
    return "没有可控制的窗口（可能全部最小化，或系统未授予屏幕录制权限）。";
  }
  const shown = roots.slice(0, 60);
  const lines = shown.map((root, index) => {
    const size = root.width && root.height ? `${root.width}×${root.height}` : "尺寸未知";
    return `${index + 1}. ${root.title || "(无标题)"} — ${size} — rootId=${root.rootId}`;
  });
  if (roots.length > shown.length) lines.push(`…还有 ${roots.length - shown.length} 个窗口未列出`);
  lines.push(
    "",
    "下一步：computer_observe 传 rootId 抓一帧，坐标动作按该图的像素坐标系给 x/y。",
  );
  return lines.join("\n");
}

/** `computer_windows`：列可控制窗口（只读） */
export async function runWindowsList(ctx: CuCallCtx): Promise<CuToolResult> {
  assertEnabled();
  const { roots, error } = await listRoots(true);
  if (error) {
    return {
      output:
        `枚举窗口失败：${error}\n` +
        (process.platform === "darwin"
          ? "macOS 需要在系统设置 → 隐私与安全 → 屏幕录制里授权本应用后重启。"
          : "可以稍后重试；若持续失败请检查桌面会话是否可用。"),
    };
  }
  void ctx;
  return { output: formatWindows(roots) };
}

export type CuObserveArgs = {
  rootId?: unknown;
  dim?: unknown;
  quality?: unknown;
};

/**
 * `computer_observe`：抓一帧目标窗口。
 * 永远回文本（窗口信息）；画面是否随结果回给模型由 `observeImage` 决定。
 */
export async function runObserve(
  args: CuObserveArgs,
  ctx: CuCallCtx,
): Promise<CuToolResult> {
  assertEnabled();
  const cfg = readCuConfig();
  const rootId = String(args?.rootId ?? "").trim();
  if (!rootId) throw new Error("computer_observe requires rootId (see computer_windows)");

  const shot = await observeWindow(rootId, { dim: args?.dim, quality: args?.quality });
  // 记下这一帧的尺寸：后续 click 必须报同一组数字（见 lastFrames 注释）
  lastFrames.set(shot.rootId, { width: shot.width, height: shot.height, at: Date.now() });
  const header =
    `窗口「${shot.title || "(无标题)"}」 rootId=${shot.rootId}\n` +
    `画面 ${shot.width}×${shot.height}（坐标动作按这个像素坐标系给 x/y）`;

  if (!cfg.observeImage) {
    return {
      output:
        `${header}\n` +
        "画面没有发给模型：设置里的「允许把窗口画面发给 AI」是关闭的。" +
        "需要看图时请让用户开启（设置 → 智能体 → 电脑控制 → 允许看图）；" +
        "不要重试，也不要猜画面内容。",
      width: shot.width,
      height: shot.height,
    };
  }

  void ctx;
  return {
    output: `${header}\nJPEG ${Math.max(1, Math.round(shot.bytes / 1024))} KB`,
    base64: shot.base64,
    mimeType: shot.mimeType,
    bytes: shot.bytes,
    width: shot.width,
    height: shot.height,
  };
}

/**
 * `computer_act`：执行动作数组（前台档）。
 *
 * 结果一定是「outcome + 逐步回执」，失败也落审计——"它到底点没点"必须可查。
 * 抛错只用于**没执行**的情形（门控拒绝、参数不合法、窗口不存在），
 * 执行中的失败转成 `outcome: "didnt"` 正常返回，模型能据此重新观察。
 */
export async function runAct(
  args: { rootId?: unknown; actions?: unknown },
  ctx: CuCallCtx,
): Promise<CuToolResult> {
  assertEnabled();
  const cfg = readCuConfig();
  const rootId = String(args?.rootId ?? "").trim();
  if (!rootId) throw new Error("computer_act requires rootId (see computer_windows)");
  if (!cfg.foreground) {
    throw new Error(
      "foreground-required: 这次操作需要移动系统光标并抢占前台窗口，但设置里的" +
        "「允许前台控制」是关闭的。本版没有零焦点通道（原生 helper 未落地），" +
        "所以不会静默降级。请让用户在 设置 → 智能体 → 电脑控制 → 允许前台控制 里授权后重试。",
    );
  }

  const actions = normalizeActions(args?.actions);
  const listed = await listRoots(false).catch(() => ({ roots: [] as CuRoot[] }));
  const title = listed.roots.find((root) => root.rootId === rootId)?.title ?? null;
  // 清单里没有这个窗口：不拿"反正能拿到 HWND"就当合法目标。清单为空时（枚举
  // 失败/权限未给）放行给脚本自己判 window-not-found，避免因为枚举抖动全拒。
  if (title === null && listed.roots.length > 0) {
    throw new Error(
      `window-not-found: ${rootId} 不在可控制窗口清单里（可能已关闭）；先 computer_windows 重新取 rootId`,
    );
  }
  if (ctx.source === "tool") assertFrameMatchesObserve(rootId, actions);

  let outcome: CuActOutcome;
  let failure: string | undefined;
  try {
    outcome = await executeActions(rootId, actions);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
    outcome = {
      outcome: "didnt",
      policy: "foreground",
      steps: actions.map((action) => ({
        action: action.action,
        detail: `${describeAction(action)}（未完成）`,
      })),
      elapsedMs: 0,
      completed: 0,
      error: failure,
    };
  }

  // 写完再返回：审计是"它到底点没点"的唯一凭证，不能因为进程随后退出就丢
  await appendAudit({
    ts: new Date().toISOString(),
    source: ctx.source,
    threadId: ctx.threadId ?? null,
    rootId,
    title,
    actions: actions.map(describeAction),
    outcome: outcome.outcome,
    policy: outcome.policy,
    elapsedMs: outcome.elapsedMs,
    ...(failure ? { error: failure } : {}),
  });

  emitToWindow("main", ACTION_EVENT, {
    rootId,
    title,
    steps: outcome.steps,
    outcome: outcome.outcome,
    policy: outcome.policy,
    ts: Date.now(),
  });

  if (failure) {
    // 中止/中断不等于"没发生"：中止前可能已经发出过动作，让模型先去确认画面，
    // 不要整批重放（重放会重复点击/重复键入）。
    const aborted = /computer-action-aborted/.test(failure);
    return {
      output:
        aborted
          ? `动作被中止：${failure}\n` +
            "中止前可能已经执行了部分动作。先 computer_observe 看一眼现状，再决定剩下的要不要重做——不要整批重放。"
          : `动作没有执行：${failure}\n` +
            "窗口可能已关闭或最小化。用 computer_windows 重新拿 rootId，再 computer_observe 确认画面。",
    };
  }

  const lines = outcome.steps.map((step, index) => `${index + 1}. ${step.detail}`);
  if (outcome.error) {
    lines.push(
      "",
      `结果：${outcome.outcome}（前台档，${outcome.elapsedMs}ms）：前 ${outcome.completed} 个动作已执行，` +
        `之后中断——${outcome.error}`,
      "先 computer_observe 确认现在的画面，只补做失败之后的部分，不要整批重放。",
    );
    return { output: lines.join("\n") };
  }
  lines.push("", `结果：${outcome.outcome}（前台档，${outcome.elapsedMs}ms）`);
  lines.push("屏幕已经变了：再 computer_observe 一次确认结果，不要只凭这次回执下结论。");
  return { output: lines.join("\n") };
}

/**
 * 点击尺寸必须与最近一次 observe 的帧一致（只对模型侧生效，见 lastFrames）。
 * 对不上就拒绝执行——宁可让模型重看一帧，也不能按它自己编的坐标系点下去。
 */
function assertFrameMatchesObserve(rootId: string, actions: readonly CuAction[]): void {
  const clicks = actions.filter((action) => action.action === "click");
  if (clicks.length === 0) return;
  const seen = lastFrames.get(rootId);
  if (!seen) {
    throw new Error(
      "computer_act requires computer_observe first: a click must use the frame size you actually saw " +
        "(otherwise the coordinates mean nothing). Call computer_observe, then pass its width/height as frameWidth/frameHeight.",
    );
  }
  if (Date.now() - seen.at > FRAME_MEMORY_MS) {
    throw new Error(
      "frame-too-old: the last computer_observe for this window is more than 10 minutes old; observe again before clicking",
    );
  }
  for (const click of clicks) {
    if (click.action !== "click") continue;
    if (
      Math.abs(seen.width - click.frameWidth) > 1 ||
      Math.abs(seen.height - click.frameHeight) > 1
    ) {
      throw new Error(
        `frame-size-mismatch: click says ${click.frameWidth}×${click.frameHeight} but the last ` +
          `computer_observe returned ${seen.width}×${seen.height}; observe again and use that size`,
      );
    }
  }
}
