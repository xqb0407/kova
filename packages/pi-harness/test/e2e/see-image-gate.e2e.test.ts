/**
 * see_image 注册门 e2e：真 sidecar 进程 + 本地 mock OpenAI 端点，不消耗模型额度。
 *
 * 断言的是模型请求里实际下发的内容（不是内存里的工具表）：
 * 1. 纯文本模型 + 视觉辅助开 → tools 带 see_image，图片是带 imageId 的占位；
 * 2. 模型属性改成图像输入（update_model）→ 下一请求不带 see_image，图片恢复为
 *    真实 image_url；
 * 3. 同一会话切到视觉模型（set_model 定靶）→ 同样不带；
 * 4. 切回纯文本模型 → see_image 与占位恢复。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  bootAgentSession,
  toolNamesOf,
  type BootedAgent,
} from "./harness";

let agent: BootedAgent | null = null;

/** 1x1 PNG：真实图片附件（走完附件闸门/归一化/请求组装链路） */
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

afterAll(() => {
  try {
    agent?.harness.stop();
  } catch {
    /* 已退出 */
  }
  try {
    agent?.mock.close();
  } catch {
    /* 已关闭 */
  }
  if (agent) {
    try {
      rmSync(agent.root, { recursive: true, force: true });
    } catch {
      /* 清扫失败非致命 */
    }
  }
});

describe("see_image 注册门 e2e", () => {
  test(
    "文本模型下发 see_image；改成图像输入/切到视觉模型后不再下发",
    async () => {
      const threadId = "t-see-image-gate-e2e";
      agent = await bootAgentSession({
        threadId,
        prefix: "kova-see-image-e2e-",
        router: () => ({ kind: "text", text: "ok" }),
      });

      const current = await agent.harness.command({ type: "get_model" });
      const provider = String(current.provider ?? "");
      const modelId = String(current.modelId ?? "");
      expect(provider).not.toBe("");
      expect(modelId).not.toBe("");

      await agent.harness.command({
        type: "set_vision_tool",
        settings: { enabled: true, provider: "", modelId: "" },
      });

      // 只数主对话请求（title 总结等 one-shot 的 tools 为空）；按序号取本轮
      // 请求，避免把隐藏在用户消息后的 reminder 误当成匹配文本。
      const mainRequests = () =>
        agent!.mock.requests.filter((body) => toolNamesOf(body).length > 0);
      const ask = async (
        text: string,
        attachments?: Array<Record<string, unknown>>,
      ) => {
        const before = mainRequests().length;
        await agent!.harness.prompt({
          threadId,
          sessionId: agent!.sessionId,
          cwd: agent!.workspace,
          text,
          ...(attachments ? { attachments } : {}),
        });
        // 等本轮模型请求真到：标题总结/收尾可能抢在前面的 finish 之后
        return agent!.mock.waitForRequest(
          (body) =>
            toolNamesOf(body).length > 0 &&
            mainRequests().indexOf(body) >= before,
          20_000,
        );
      };

      const req1 = await ask("one", [
        { name: "shot.png", mimeType: "image/png", data: PNG_1X1 },
      ]);
      expect(toolNamesOf(req1)).toContain("see_image");
      // 纯文本模型：图片在请求侧被换成带 imageId 的占位
      expect(JSON.stringify(req1)).toContain("imageId=");

      // update_model 路径：模型行 input 改成图像输入，驻留会话工具表重建
      await agent.harness.command({
        type: "update_model",
        provider,
        modelId,
        input: ["text", "image"],
      });
      const req2 = await ask("two");
      expect(toolNamesOf(req2)).not.toContain("see_image");
      // 视觉模型：历史里同一张图恢复成真实 image 内容，而不是占位
      expect(JSON.stringify(req2)).toContain("image_url");
      expect(JSON.stringify(req2)).not.toContain("imageId=");

      // set_model 路径：同一会话切到另一个视觉模型
      const added = await agent.harness.command({
        type: "add_custom_provider",
        name: "visionmock",
        baseUrl: agent.mock.baseUrl,
        apiKey: "test-key",
        api: "openai-chat",
        models: [
          {
            id: "mock-vision",
            name: "Mock Vision",
            input: ["text", "image"],
          },
        ],
      });
      const visionProvider = String(added.provider ?? "");
      expect(visionProvider).not.toBe("");
      await agent.harness.command({
        type: "set_model",
        provider: visionProvider,
        modelId: "mock-vision",
        sessionId: agent.sessionId,
      });
      const req3 = await ask("three");
      expect(toolNamesOf(req3)).not.toContain("see_image");
      expect(JSON.stringify(req3)).toContain("image_url");

      // 把原模型的能力改回纯文本后再切回：工具表恢复 see_image。
      // 注意先改能力再 set_model——第 2 步已把这条模型行的 input 改成图像，
      // 不先回退的话切回去本来就不该有 see_image。
      await agent.harness.command({
        type: "update_model",
        provider,
        modelId,
        input: ["text"],
      });
      await agent.harness.command({
        type: "set_model",
        provider,
        modelId,
        sessionId: agent.sessionId,
      });
      const req4 = await ask("four");
      expect(toolNamesOf(req4)).toContain("see_image");
      expect(JSON.stringify(req4)).toContain("imageId=");
    },
    120_000,
  );
});
