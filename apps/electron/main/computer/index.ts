/**
 * 电脑控制（computer use）命令面。
 *
 * 阶段边界（详见 docs/computer-use-plan.md）：
 * - 只读投屏（M1）：窗口枚举 + 帧流 + 会话/中止开关；
 * - 观察与操作（M2）：`cu_observe` / `cu_act` 与 harness 的 `computer_*` 工具
 *   共用 `./tools.ts` 的门控执行面（总开关 → 前台档 → 发图，见那里的注释）。
 *   本版没有零焦点通道（原生 helper 未落地），操作只能是前台档。
 * - 默认关闭：配置落 SQLite kv `pi.computer`（见 ./config.ts），面板与命令实时读取。
 * - 帧流仅在面板打开且用户选定窗口后启动（用户手势），不随应用启动自启。
 */
import { systemPreferences } from "electron";
import { emitToWindow, getWindow, type CmdCtx } from "../ipc";
import { haltActions, resumeActions } from "./act";
import { readCuConfig } from "./config";
import {
  ackFrame,
  activeStreamInfo,
  startFrameStream,
  stopAllFrameStreams,
  stopFrameStream,
} from "./frames";
import { listRoots } from "./roots";
import { runAct, runObserve } from "./tools";

type Register = (
  name: string,
  fn: (args: Record<string, any>, ctx: CmdCtx) => unknown,
) => void;

/** agent 是否处于「正在控制」活动态（面板据此显示活动横幅） */
let sessionActive = false;

/**
 * 来源校验（纵深防御）：这些命令能移动真实光标、抓取别的应用画面。
 * 今天只有主窗装了 preload，但 panel/webview/新窗口的 webPreferences 一旦松动，
 * 任何拿到 `window.kovaHost` 的渲染面就能直接操作桌面——而且面板路径
 * （`source: "panel"`）是**不过审批卡**的，等于绕开 `computer_act` 的逐次确认。
 * 所以这里钉死"只有主窗的 webContents 可以调"。
 *
 * 进程内调用（冒烟脚本 `invokeCommand`）没有 sender：放行，与其它命令同口径。
 */
function assertTrustedSender(ctx: CmdCtx | undefined): void {
  if (!ctx?.sender) return;
  const main = getWindow("main");
  if (!main || main.isDestroyed() || main.webContents.id !== ctx.sender.id) {
    throw new Error("cu-command-untrusted: 电脑控制命令只能由主窗口发起");
  }
}

/** 屏幕录制授权（只有 macOS 有意义；Windows 无需该项授权） */
function screenRecordingPermission(): string {
  if (process.platform !== "darwin") return "not-required";
  try {
    return systemPreferences.getMediaAccessStatus("screen");
  } catch {
    return "unknown";
  }
}

/** 辅助功能授权（前台档注入在 macOS 需要它；Windows 不需要） */
function accessibilityPermission(): string {
  if (process.platform !== "darwin") return "not-required";
  try {
    return systemPreferences.isTrustedAccessibilityClient(false) ? "granted" : "denied";
  } catch {
    return "unknown";
  }
}

export function setupComputerCommands(register: Register): void {
  register("cu_status", () => {
    const cfg = readCuConfig();
    return {
      enabled: cfg.enabled,
      foreground: cfg.foreground,
      observeImage: cfg.observeImage,
      // 本版只有前台档；零焦点通道要等原生 helper
      policy: cfg.foreground ? "foreground" : "zero-focus",
      // 原生 helper 尚未接入：M3 由它回报版本与就绪态
      helperReady: false,
      helperVersion: null,
      sessionActive,
      stream: activeStreamInfo(),
      permissions: {
        accessibility: accessibilityPermission(),
        screenRecording: screenRecordingPermission(),
      },
      platform: process.platform,
    };
  });

  register("cu_roots_list", async (a, ctx) => {
    assertTrustedSender(ctx);
    if (!readCuConfig().enabled) return { enabled: false, roots: [] };
    const listed = await listRoots(Boolean(a?.force));
    return { enabled: true, ...listed };
  });

  register("cu_frame_start", (a, ctx) => {
    assertTrustedSender(ctx);
    if (!readCuConfig().enabled) throw new Error("computer-use-disabled");
    const perm = screenRecordingPermission();
    if (perm === "denied" || perm === "restricted") {
      throw new Error("permission-required: screen_recording");
    }
    // 用户重新开流 = 重新授权：解除上一次「全部中止」的封锁
    resumeActions();
    return startFrameStream(a ?? {});
  });

  register("cu_frame_stop", (a, ctx) => {
    assertTrustedSender(ctx);
    return { ok: stopFrameStream(typeof a?.streamId === "string" ? a.streamId : undefined) };
  });

  register("cu_frame_ack", (a, ctx) => {
    assertTrustedSender(ctx);
    return { ok: ackFrame(a?.streamId, a?.seq) };
  });

  // 观察/操作：面板与 harness 工具走同一份门控执行面（tools.ts）
  register("cu_observe", (a, ctx) => {
    assertTrustedSender(ctx);
    return runObserve(a ?? {}, { source: "panel" });
  });

  register("cu_act", async (a, ctx) => {
    assertTrustedSender(ctx);
    // 面板点击是用户手势：上一次「全部中止」不该把用户自己的点击也锁死
    resumeActions();
    sessionActive = true;
    try {
      return await runAct(a ?? {}, { source: "panel" });
    } finally {
      sessionActive = false;
    }
  });

  register("cu_session", (a, ctx) => {
    assertTrustedSender(ctx);
    sessionActive = Boolean(a?.active);
    if (sessionActive) resumeActions();
    return { ok: true, policy: readCuConfig().foreground ? "foreground" : "zero-focus", sessionActive };
  });

  register("cu_kill", (_a, ctx) => {
    assertTrustedSender(ctx);
    // 真中止：杀掉在飞的 PowerShell 注入，并让后续模型侧动作被拒绝
    // （以前这里只停帧流，最多 8 个动作会继续打下去）
    haltActions();
    stopAllFrameStreams();
    sessionActive = false;
    // 直采的 MediaStream 活在渲染进程：广播让面板自己停轨，
    // 否则命令面只能停主进程资源，kill 语义不完整。
    emitToWindow("main", "computer:kill", {});
    return { ok: true };
  });
}
