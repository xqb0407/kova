/**
 * 消息流显示设置（设置 → 智能体 → 智能体配置 → 消息流显示）。
 *
 * 仅 UI 展示偏好，不改转录、上下文或工具行为：
 * - showReasoning：开启时渲染每轮全部思考块；关闭时每轮只保留第一条思考，
 *   其余隐藏（渲染、计数与分组都不再算它），对齐 External 的 messageStreamShowReasoning。
 *
 * 事实源在 SQLite kv（key pi.messageStream）；桌面端经
 * get_message_stream_settings / set_message_stream_settings 推拉，错误值回落到默认。
 */
import { kvGet, kvSet } from "../storage/hostdb";
import { logErr } from "../log";

export interface MessageStreamConfig {
  showReasoning: boolean;
}

export const MESSAGE_STREAM_SETTINGS_KV_KEY = "pi.messageStream";

export const MESSAGE_STREAM_CONFIG_DEFAULTS: MessageStreamConfig = {
  showReasoning: true,
};

let config: MessageStreamConfig = { ...MESSAGE_STREAM_CONFIG_DEFAULTS };
let stateLoad: Promise<void> | undefined;

/** 宽松规整：非对象或非法字段回落到默认，坏配置不该让消息流不可用 */
export function normalizeMessageStreamConfig(raw: unknown): MessageStreamConfig {
  const out: MessageStreamConfig = { ...MESSAGE_STREAM_CONFIG_DEFAULTS };
  if (!raw || typeof raw !== "object") return out;
  const value = raw as Record<string, unknown>;
  if (typeof value.showReasoning === "boolean") {
    out.showReasoning = value.showReasoning;
  }
  return out;
}

/** 启动装配调一次（run.ts 闸门内）；幂等，读取失败保持默认 */
export function initMessageStreamSettings(): Promise<void> {
  stateLoad ??= (async () => {
    try {
      const row = await kvGet(MESSAGE_STREAM_SETTINGS_KV_KEY);
      if (!row?.value) return;
      config = normalizeMessageStreamConfig(JSON.parse(row.value));
    } catch (err) {
      logErr(
        "message-stream-settings: load failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
  return stateLoad;
}

export function getMessageStreamConfig(): MessageStreamConfig {
  return { ...config };
}

/** 全量覆盖（桌面端 set_message_stream_settings 推送）；内存即时生效并落 kv */
export async function setMessageStreamConfig(
  raw: unknown,
): Promise<MessageStreamConfig> {
  config = normalizeMessageStreamConfig(raw);
  try {
    await kvSet(MESSAGE_STREAM_SETTINGS_KV_KEY, JSON.stringify(config));
  } catch (err) {
    logErr(
      "message-stream-settings: save failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
  return getMessageStreamConfig();
}

/** 测试辅助：清内存与装载缓存，不删 kv */
export function resetMessageStreamSettingsForTest(): void {
  config = { ...MESSAGE_STREAM_CONFIG_DEFAULTS };
  stateLoad = undefined;
}
