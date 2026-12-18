/**
 * 电脑控制（computer use）开关：设置 → 智能体 → 电脑控制。
 *
 * - `enabled`：总开关，关掉时 `computer_*` 工具不进工具表，主进程 `cu_*` 也拒绝；
 * - `foreground`：前台档授权（移动系统光标 / 抢前台）。本版没有零焦点通道，
 *   所以这个开关实际决定"能不能操作"，默认关；
 * - `observeImage`：允许把窗口画面发给模型。面板里看得见 ≠ 进模型上下文，
 *   这两件事必须分开授权。
 *
 * 事实源是 SQLite kv 的 `pi.computer` 整包 JSON：主进程（`apps/electron/main/
 * computer/config.ts`）与 harness 读同一行，设置页经 `set_computer` 协议写入。
 * 工具在 tools.ts 按开关条件注册，翻转让 `reloadCapabilityTools` 重建工具表，
 * execute 内再实时读一次作第二道防线。
 */
import { kvGet, kvSet } from "../storage/hostdb";
import { logErr } from "../log";

export const COMPUTER_KV_KEY = "pi.computer";

export type ComputerConfig = {
  enabled: boolean;
  foreground: boolean;
  observeImage: boolean;
};

export const DEFAULT_COMPUTER_CONFIG: ComputerConfig = {
  enabled: false,
  foreground: false,
  observeImage: false,
};

export function normalizeComputerConfig(raw: unknown): ComputerConfig {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : DEFAULT_COMPUTER_CONFIG.enabled,
    foreground:
      typeof r.foreground === "boolean" ? r.foreground : DEFAULT_COMPUTER_CONFIG.foreground,
    observeImage:
      typeof r.observeImage === "boolean"
        ? r.observeImage
        : DEFAULT_COMPUTER_CONFIG.observeImage,
  };
}

let current: ComputerConfig = { ...DEFAULT_COMPUTER_CONFIG };

export function getComputerConfig(): ComputerConfig {
  return current;
}

/** 启动恢复：kv 整包 JSON → 内存；失败保持全关（不阻断启动） */
export async function initComputerConfig(): Promise<void> {
  try {
    const row = await kvGet(COMPUTER_KV_KEY);
    if (row?.value) current = normalizeComputerConfig(JSON.parse(row.value));
  } catch (err) {
    logErr("computer-config: load failed:", err);
  }
}

/** 测试辅助：只改内存不落 kv */
export function setComputerConfigForTest(cfg: Partial<ComputerConfig>): void {
  current = normalizeComputerConfig({ ...current, ...cfg });
}

export function resetComputerConfigForTest(): void {
  current = { ...DEFAULT_COMPUTER_CONFIG };
}

/** 应用新设置：内存即时生效并落 kv（主进程读同一行，写进去就生效） */
export async function applyComputerConfig(raw: unknown): Promise<ComputerConfig> {
  const next = normalizeComputerConfig(raw);
  current = next;
  try {
    await kvSet(COMPUTER_KV_KEY, JSON.stringify(next));
  } catch (err) {
    logErr("computer-config: persist failed:", err);
  }
  return next;
}
