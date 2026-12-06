/**
 * 可执行进程入口：桌面宿主、standalone、ACP 共用。
 *
 * 组合与模式判定都在 run.ts 的 runHarness()；这里只负责触发。
 */
import { runHarness } from "./run";

void runHarness();
