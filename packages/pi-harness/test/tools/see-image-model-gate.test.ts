/**
 * see_image 的模型能力注册门（集成到真实会话装配）：
 * - 新会话种子工具表按当前模型决定是否注册 see_image；
 * - 模型属性 input 变更后（update_model 落库 + 目录覆盖），
 *   reloadToolsForModelChange 重建驻留会话工具表；
 * - 对话页 set_model 切到视觉模型后，工具表即时移出 see_image。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage } from "../../src/storage/storage";
import {
  credentialSet,
  customProviderUpsert,
  modelsReplace,
} from "../../src/storage/hostdb";
import {
  applyModelOverrides,
  getModels,
  registerCustomProvider,
  setCurrentModelKey,
  setLastUsedModelKey,
} from "../../src/model/model-catalog";
import { dropRun, resolveSession } from "../../src/sessions/sessions";
import { reloadToolsForModelChange } from "../../src/sessions/resolve";
import { handlers } from "../../src/protocol/handlers/models";
import { SEE_IMAGE_TOOL_NAME } from "../../src/model/image-refs";
import { resetVisionToolConfigForTest } from "../../src/tools/vision-tool-config";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-see-image-gate-"));
const prevIdentityDir = process.env.PI_IDENTITY_DIR;
const PROVIDER = "sg-gate";
const TEXT_MODEL_ID = "sg-text";
const VISION_MODEL_ID = "sg-vision";

/** 模拟 update_model 落库后的目录覆盖：写模型行再原地应用到目录对象 */
async function setTextModelInput(input: ("text" | "image")[]): Promise<void> {
  await modelsReplace(PROVIDER, [
    { modelId: TEXT_MODEL_ID, enabled: true, input: [...input] },
    { modelId: VISION_MODEL_ID, enabled: true, input: ["text", "image"] },
  ]);
  await applyModelOverrides();
}

beforeAll(async () => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
  process.env.PI_IDENTITY_DIR = path.join(tmp, "identity");
  const baseUrl = `https://${PROVIDER}.example.com/v1`;
  await customProviderUpsert({
    id: PROVIDER,
    name: PROVIDER,
    baseUrl,
    models: "[]",
    api: "openai-chat",
  });
  await credentialSet(PROVIDER, "sk-test");
  await modelsReplace(PROVIDER, [
    { modelId: TEXT_MODEL_ID, enabled: true, input: ["text"] },
    { modelId: VISION_MODEL_ID, enabled: true, input: ["text", "image"] },
  ]);
  await registerCustomProvider({ id: PROVIDER, name: PROVIDER, baseUrl, api: "openai-chat" });
  setCurrentModelKey({ provider: PROVIDER, modelId: TEXT_MODEL_ID });
});

afterAll(async () => {
  resetVisionToolConfigForTest();
  // 目录是进程级单例：只清全局键不够，测试注册的 provider 会漏给同进程的
  // 其它用例（会让 defaultModel 多出一个无凭据模型、拖慢/改写失败路径）。
  getModels().deleteProvider(PROVIDER);
  await setLastUsedModelKey(null).catch(() => {});
  setCurrentModelKey(null);
  if (prevIdentityDir === undefined) delete process.env.PI_IDENTITY_DIR;
  else process.env.PI_IDENTITY_DIR = prevIdentityDir;
});

describe("see_image 随主模型图像能力增删", () => {
  test("纯文本模型：种子工具表含 see_image；改成图像输入后重建移出，改回后恢复", async () => {
    resetVisionToolConfigForTest({ enabled: true });
    const run = await resolveSession("sg-thread");
    try {
      expect(run.agent.state.model?.provider).toBe(PROVIDER);
      expect(run.agent.state.model?.id).toBe(TEXT_MODEL_ID);
      expect(run.agent.state.model?.input).toEqual(["text"]);
      expect(run.baseTools.some((tool) => tool.name === SEE_IMAGE_TOOL_NAME)).toBe(true);

      await setTextModelInput(["text", "image"]);
      await reloadToolsForModelChange(PROVIDER, TEXT_MODEL_ID);
      expect(run.agent.state.model?.input).toEqual(["text", "image"]);
      expect(run.baseTools.some((tool) => tool.name === SEE_IMAGE_TOOL_NAME)).toBe(false);

      await setTextModelInput(["text"]);
      await reloadToolsForModelChange(PROVIDER, TEXT_MODEL_ID);
      expect(run.agent.state.model?.input).toEqual(["text"]);
      expect(run.baseTools.some((tool) => tool.name === SEE_IMAGE_TOOL_NAME)).toBe(true);
    } finally {
      dropRun(run.threadId);
    }
  });

  test("视觉模型新会话：种子工具表不含 see_image", async () => {
    resetVisionToolConfigForTest({ enabled: true });
    setCurrentModelKey({ provider: PROVIDER, modelId: VISION_MODEL_ID });
    const run = await resolveSession("sg-thread-vision");
    try {
      expect(run.agent.state.model?.id).toBe(VISION_MODEL_ID);
      expect(run.agent.state.model?.input).toEqual(["text", "image"]);
      expect(run.baseTools.some((tool) => tool.name === SEE_IMAGE_TOOL_NAME)).toBe(false);
    } finally {
      dropRun(run.threadId);
      setCurrentModelKey({ provider: PROVIDER, modelId: TEXT_MODEL_ID });
    }
  });

  test("set_model 切到视觉模型：工具表即时移出 see_image；切回文本恢复", async () => {
    resetVisionToolConfigForTest({ enabled: true });
    const run = await resolveSession("sg-thread-set-model");
    try {
      expect(run.agent.state.model?.id).toBe(TEXT_MODEL_ID);
      expect(run.baseTools.some((tool) => tool.name === SEE_IMAGE_TOOL_NAME)).toBe(true);

      await handlers.set_model("sg-set-vision", {
        type: "set_model",
        provider: PROVIDER,
        modelId: VISION_MODEL_ID,
        sessionId: run.sessionId,
      });
      expect(run.agent.state.model?.id).toBe(VISION_MODEL_ID);
      expect(run.agent.state.model?.input).toEqual(["text", "image"]);
      expect(run.baseTools.some((tool) => tool.name === SEE_IMAGE_TOOL_NAME)).toBe(false);

      await handlers.set_model("sg-set-text", {
        type: "set_model",
        provider: PROVIDER,
        modelId: TEXT_MODEL_ID,
        sessionId: run.sessionId,
      });
      expect(run.agent.state.model?.id).toBe(TEXT_MODEL_ID);
      expect(run.agent.state.model?.input).toEqual(["text"]);
      expect(run.baseTools.some((tool) => tool.name === SEE_IMAGE_TOOL_NAME)).toBe(true);
    } finally {
      dropRun(run.threadId);
    }
  });
});
