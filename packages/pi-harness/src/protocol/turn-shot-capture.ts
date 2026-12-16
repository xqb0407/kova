/**
 * 浏览器轮尾截图采集（External browser_turn_end 同型）：本轮用过 browser_* 工具
 * 的轮次，在 agent_end 对该会话当前激活标签补一张「最终状态」截图。
 *
 * - 触发判定在 stream.ts（tool_execution_start 打标），本模块只做采集：
 *   browser_shot 不带 tabId 时宿主默认截「当前激活标签」（browser-tools.ts 契约）；
 * - 字节落 sessions 目录（sessions/turn-shots.ts），渲染端凭 data-turnShot 帧
 *   的 ref 经 turn_shot_read 命令按需取回——字节不进协议流、不进转录、不进模型；
 * - 纯展示增强：任何失败静默（含 ACP/本地模式没有宿主执行的场景），绝不影响
 *   已完成的轮次；Stop/错误收尾的轮不采集（半途状态不值得定格）。
 */
import { hostToolCall } from "../storage/hostdb";
import { saveTurnShot } from "../sessions/turn-shots";
import { logErr } from "../log";
import type { Running } from "../types";
import { sendEventChunk } from "./stream";

/** 采集预算：面板忙/挂起时不能拖住轮次收尾（fire-and-forget，这里只是兜底） */
const TURN_SHOT_TIMEOUT_MS = 8_000;

export type TurnShotCaptureInput = Pick<Running, "threadId" | "sessionId" | "turnId">;

export async function captureBrowserTurnShot(input: TurnShotCaptureInput): Promise<void> {
  const { threadId, sessionId, turnId } = input;
  if (!threadId || !sessionId || !turnId) return;
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), TURN_SHOT_TIMEOUT_MS);
  timeout.unref?.();
  try {
    const data = await hostToolCall("browser_shot", "", {}, timer.signal, threadId);
    // 空白帧（隐藏标签/页面未渲染）不可当页面内容用，与模型面同一判定
    if (typeof data.base64 !== "string" || typeof data.mimeType !== "string" || data.blank) {
      return;
    }
    const saved = await saveTurnShot({
      sessionId,
      base64: data.base64,
      mimeType: data.mimeType,
      ...(typeof data.width === "number" ? { width: data.width } : {}),
      ...(typeof data.height === "number" ? { height: data.height } : {}),
      ...(typeof data.url === "string" && data.url ? { url: data.url } : {}),
    });
    if (!saved) return;
    sendEventChunk(
      threadId,
      {
        type: "data-turnShot",
        data: {
          ...(turnId ? { turnId } : {}),
          ref: saved.ref,
          mimeType: data.mimeType,
          bytes: saved.bytes,
          ...(typeof data.width === "number" ? { width: data.width } : {}),
          ...(typeof data.height === "number" ? { height: data.height } : {}),
          ...(typeof data.url === "string" && data.url ? { url: data.url } : {}),
        },
      },
      sessionId,
    );
  } catch (error) {
    // ACP/本地模式没有宿主 browser 执行、面板已关、超时：全部静默
    logErr("turn-shot: capture failed (ignored):", error);
  } finally {
    clearTimeout(timeout);
  }
}
