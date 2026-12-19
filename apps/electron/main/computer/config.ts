/**
 * 电脑控制配置（主进程侧读取）。
 *
 * 单一事实源：SQLite kv 的 `pi.computer` 整包 JSON，由 sidecar 的
 * `set_computer` 协议消息写入（设置页 → sidecar → kv）。主进程与 harness 读
 * 的是**同一行**，不另开键——两处各写一份必然漂移（M1 时用的是裸字符串
 * `computer.use`，只有总开关，M2 需要整包后统一到这里）。
 *
 * 默认全关：电脑控制是「应用操作用户真实桌面」的例外能力（方案 §7）。
 */
import { kvGet } from "../store";
import { COMPUTER_KV_KEY } from "./kv-key";

export { COMPUTER_KV_KEY, assertRendererWritableKvKey } from "./kv-key";

export type CuConfig = {
  /** 总开关：关掉时所有 cu_* 与 computer_* 一律拒绝 */
  enabled: boolean;
  /** 前台控制：允许移动系统光标 / 抢占前台（M2 唯一的注入档） */
  foreground: boolean;
  /** 允许把窗口画面发给模型（进上下文，不只是面板里看） */
  observeImage: boolean;
};

export const DEFAULT_CU_CONFIG: CuConfig = {
  enabled: false,
  foreground: false,
  observeImage: false,
};

/** 读配置：库未就绪 / JSON 坏掉一律按全关处理（宁可不投屏、不注入） */
export function readCuConfig(): CuConfig {
  try {
    const raw = kvGet(COMPUTER_KV_KEY);
    if (!raw) return { ...DEFAULT_CU_CONFIG };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      enabled: parsed?.enabled === true,
      foreground: parsed?.foreground === true,
      observeImage: parsed?.observeImage === true,
    };
  } catch {
    return { ...DEFAULT_CU_CONFIG };
  }
}

export function isComputerUseEnabled(): boolean {
  return readCuConfig().enabled;
}
