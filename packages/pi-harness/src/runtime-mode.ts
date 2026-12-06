/**
 * 运行时形态标记：当前进程背后有没有桌面 UI 可用。
 *
 * 桌面 host、本地直跑、ACP 都算“有”（ACP 的工具裁剪另见 acp/runtime.ts，两套
 * 集合不完全相同）；standalone 没有 Electron 壳，也没有前端消费面板类 chip，
 * 工具装配层据此过滤掉只对桌面 UI 有意义的工具（browser_ 前缀、screenshot、
 * open_file、open_plugin_panel、code_review_comment、ask_needs_work）。
 *
 * 注意与 docs/event-triggers-headless.md 的 “Headless” 不是一回事：那里指桌面
 * 关窗后的托盘常驻，本进程仍然有完整的桌面宿主。
 *
 * 与 acp/runtime.ts 同型：零依赖布尔值，避免 tools.ts 早期加载时引入 SDK。
 */
let desktopUiAvailable = true;

export function setDesktopUiAvailable(value: boolean): void {
  desktopUiAvailable = value;
}

export function hasDesktopUi(): boolean {
  return desktopUiAvailable;
}

export function resetDesktopUiForTest(): void {
  desktopUiAvailable = true;
}
