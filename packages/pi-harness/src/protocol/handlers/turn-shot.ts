/**
 * 轮尾截图读取（浏览器轮尾截图卡的按需取回通道，见 sessions/turn-shots.ts）。
 * 渲染端凭 data-turnShot 帧携带的 ref 拉字节；ref 只认本会话目录内的 basename，
 * 越界/不存在一律 error 应答。失败静默降级——卡片自然不渲染。
 */
import type { CommandHandler } from "../command";
import { send } from "../stream";
import { readTurnShot } from "../../sessions/turn-shots";

export const handlers: Record<string, CommandHandler> = {
  turn_shot_read: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    const ref = String(msg.ref ?? "");
    const shot = sessionId && ref ? await readTurnShot(sessionId, ref) : null;
    send({
      id: reqId,
      type: "turn_shot_read",
      sessionId,
      ref,
      ...(shot
        ? { base64: shot.base64, mimeType: shot.mimeType }
        : { error: "no-shot" }),
    });
  },
};
