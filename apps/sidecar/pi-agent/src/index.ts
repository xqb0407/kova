/**
 * Agent runtime 入口（桌面宿主/ACP/本地直跑共用）。
 *
 * 实现已抽到 packages/pi-harness；这里只保留一个极薄的进程入口，
 * 让 Electron 的构建脚本、dev.mjs 与既有 E2E 仍按 `src/index.ts` 拉起。
 */
import "pi-harness/main";
