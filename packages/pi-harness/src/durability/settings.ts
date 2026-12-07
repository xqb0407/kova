/**
 * 崩溃恢复设置（设置 → 智能体 → 智能体配置）。
 *
 * 事实源在 SQLite kv（pi.crashRecovery）；每次决策实时读内存值，所以
 * 设置页翻转即时生效，不重建工具表、不重启 sidecar。默认 auto：模型请求
 * 中断自动重试，副作用工具永不自动重跑。
 */
import {
  CRASH_RECOVERY_MODE_DEFAULT,
  normalizeCrashRecoveryMode,
  type CrashRecoveryMode,
} from "pi-protocol";
import { kvGet, kvSet } from "../storage/hostdb";
import { logErr } from "../log";

export const CRASH_RECOVERY_KV_KEY = "pi.crashRecovery";

let mode: CrashRecoveryMode = CRASH_RECOVERY_MODE_DEFAULT;
let stateLoad: Promise<void> | undefined;
/** kv 写入串行化：快速连续切换时，最后的持久化值必须等于最后的内存值 */
let writeChain: Promise<void> = Promise.resolve();

/** 启动装配调一次（index.ts 闸门内）；幂等（同 subagent settings 的 stateLoad 模式） */
export function initCrashRecoverySettings(): Promise<void> {
  stateLoad ??= (async () => {
    try {
      const row = await kvGet(CRASH_RECOVERY_KV_KEY);
      if (row?.value !== undefined) {
        mode = normalizeCrashRecoveryMode(JSON.parse(row.value));
      }
    } catch (err) {
      logErr(
        "durability-settings: load failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
  return stateLoad;
}

/** 每次写账本/生成恢复建议/受理 run_resume 时实时读 */
export function getCrashRecoveryMode(): CrashRecoveryMode {
  return mode;
}

/** 全量覆盖：内存即时生效并落 kv；单项缺省保留现值，便于旧客户端只改其它字段 */
export async function setCrashRecoveryMode(raw: unknown): Promise<CrashRecoveryMode> {
  if (raw === undefined || raw === null) return mode;
  mode = normalizeCrashRecoveryMode(raw);
  const next = mode;
  const write = writeChain
    .then(() => kvSet(CRASH_RECOVERY_KV_KEY, JSON.stringify(next)))
    .then(() => undefined);
  writeChain = write.catch(() => undefined);
  try {
    await write;
  } catch (err) {
    logErr(
      "durability-settings: save failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
  return mode;
}

/** 测试辅助：清内存与装载缓存，不删 kv */
export function resetCrashRecoverySettingsForTest(): void {
  mode = CRASH_RECOVERY_MODE_DEFAULT;
  stateLoad = undefined;
  writeChain = Promise.resolve();
}
