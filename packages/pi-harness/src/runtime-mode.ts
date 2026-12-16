/**
 * 运行时形态标记：当前进程背后有没有桌面 UI 可用。
 *
 * 桌面 host、本地直跑、ACP 都算“有”（ACP 的工具裁剪另见 acp/runtime.ts，两套
 * 集合不完全相同）；standalone 没有 Electron 壳，工具装配层据此过滤掉只对桌面
 * UI 有意义的工具（browser_ 前缀、screenshot、open_file、open_plugin_panel、
 * code_comment）。
 *
 * 计划三件套（plan_enter / plan_write / plan_exit）也按这个标记裁：它们的出口
 * 是模式级 HITL，要有人点批准，standalone 没人应答 → 进去就是挂死（见 modes.ts
 * 的 toolsForMode）。
 *
 * ask 档的出口工具 ask_needs_work 不在裁剪范围内：它只发一个 chip、不依赖宿主，
 * 由 toolsForMode 的 ask 分支单独挂载（与桌面、ACP 同一条路径），chip 经 NDJSON
 * 下发给调用方。系统提示词会要求模型调用它，去掉只会让模型去调一个不存在的工具。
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
