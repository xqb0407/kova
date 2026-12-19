/**
 * 渲染端桌面直采的**短时授权窗口**。
 *
 * 背景：主窗口的 media 权限策略（见 window.ts）只放行"自身页面 + 要音频"的
 * 请求，video-only 一律拒绝——而桌面直采（`chromeMediaSource: "desktop"`）正好
 * 是 video-only，于是永远被自家策略挡掉，只能回退主进程 JPEG 帧流。反过来直接
 * 放行所有 video-only 请求等于把摄像头也一起放开。
 *
 * 折中：只有面板刚调过 `cu_frame_start`（mode=renderer）之后的短时间窗内，
 * 才允许自身页面发起 video-only 采集；其余情况继续拒绝。
 *
 * 独立成文件是为了不引入循环依赖：window.ts 与 computer/ 都能引，它不引任何东西。
 */
let armedUntil = 0;
/** 直采是"申请 → 立刻 getUserMedia"，给 15s 足够覆盖一次重试，又不会长期敞着 */
const ARM_TTL_MS = 15_000;

/** 面板申请了渲染端帧流：短时放行一次 video-only 采集 */
export function armRendererCapture(): void {
  armedUntil = Date.now() + ARM_TTL_MS;
}

/** 是否处在授权窗口内（window.ts 的权限 handler 用） */
export function isRendererCaptureArmed(): boolean {
  return Date.now() < armedUntil;
}
