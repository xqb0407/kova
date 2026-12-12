/**
 * 截图类工具的图像能力门控：模型明确看不了图时不注册 browser_shot / screenshot。
 *
 * 起因：纯文本模型在工具表里看到 browser_shot，会反复"截图求证"；图片块在请求侧
 * 被剥成"媒体已省略"的一句说明，模型既看不到图也学不到，于是下一轮再截一次。
 * 判据与请求侧剥图同源（supportsImage 三态，缺省回退 input）；开了视觉辅助
 * （see_image 桥）时图片会变成 imageId 占位再被读回，截图仍然有意义，照常下发。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initLocalStorage, resetStorageForTest } from "../../src/storage/hostdb";
import { ensureSkillsLoaded, resetSkillsForTest } from "../../src/skills/skills";
import {
  resetBrowserConfigForTest,
  setBrowserConfigForTest,
} from "../../src/tools/browser-config";
import { resetVisionToolConfigForTest } from "../../src/tools/vision-tool-config";
import { buildTools } from "../../src/tools/tools";
import { clearLoadedSkills } from "../../src/secrets/secrets";
import { running } from "../../src/sessions/registry";

const tmp = mkdtempSync(join(tmpdir(), "pi-agent-image-gating-"));
const ws = join(tmp, "repo");
const prevSkillsDir = process.env.PI_SKILLS_DIR;
const prevCompatDir = process.env.PI_COMPAT_SKILLS_DIR;
const prevPluginsDir = process.env.PI_PLUGINS_DIR;
const THREAD = "t-image-gating";

beforeAll(() => {
  initLocalStorage(join(tmp, "state.db"));
  process.env.PI_SKILLS_DIR = join(tmp, "system-skills");
  process.env.PI_COMPAT_SKILLS_DIR = join(tmp, "compat-skills");
  process.env.PI_PLUGINS_DIR = join(tmp, "plugins");
  mkdirSync(process.env.PI_SKILLS_DIR, { recursive: true });
  mkdirSync(process.env.PI_COMPAT_SKILLS_DIR, { recursive: true });
  mkdirSync(process.env.PI_PLUGINS_DIR, { recursive: true });
});

beforeEach(async () => {
  resetSkillsForTest();
  resetBrowserConfigForTest();
  resetVisionToolConfigForTest({ enabled: false });
  clearLoadedSkills(THREAD);
  running.delete(THREAD);
  // 没有内置 control-browser 技能 = 不做技能门控，browser_* 照常注入
  await ensureSkillsLoaded(ws, []);
});

afterAll(() => {
  resetSkillsForTest();
  resetBrowserConfigForTest();
  resetVisionToolConfigForTest({ enabled: false });
  resetStorageForTest();
  clearLoadedSkills(THREAD);
  running.delete(THREAD);
  for (const [key, value] of [
    ["PI_SKILLS_DIR", prevSkillsDir],
    ["PI_COMPAT_SKILLS_DIR", prevCompatDir],
    ["PI_PLUGINS_DIR", prevPluginsDir],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

type ModelLike = { input: string[]; supportsImage?: boolean | null };

/** 只为门控用的最小模型桩：buildTools 只读 input / supportsImage 两个字段。
 *  options 是 buildTools 的最后一个参数，前面 14 个闭包全部留空。 */
function toolNames(model: ModelLike | undefined): string[] {
  const options = model === undefined ? undefined : { getMainModel: () => model as never };
  return buildTools(
    ws,
    THREAD,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options,
  ).map((tool) => tool.name);
}

const TEXT_ONLY = { id: "text-only", input: ["text"], supportsImage: false };
const VISION = { id: "vision", input: ["text", "image"] };
const UNKNOWN = { id: "custom", input: ["text"], supportsImage: null };

describe("截图类工具的图像能力门控", () => {
  test("纯文本模型：browser_shot 与 screenshot 都不下发", () => {
    setBrowserConfigForTest({ pixelShot: true, screenShot: true });
    const names = toolNames(TEXT_ONLY);
    expect(names).not.toContain("browser_shot");
    expect(names).not.toContain("screenshot");
    // 快照这类纯文本工具不受影响
    expect(names).toContain("browser_snapshot");
  });

  test("能看图的模型：两个截图工具都下发", () => {
    setBrowserConfigForTest({ pixelShot: true, screenShot: true });
    const names = toolNames(VISION);
    expect(names).toContain("browser_shot");
    expect(names).toContain("screenshot");
  });

  test("能力未知（supportsImage: null）：fail-open，照常下发", () => {
    setBrowserConfigForTest({ pixelShot: true, screenShot: true });
    const names = toolNames(UNKNOWN);
    expect(names).toContain("browser_shot");
    expect(names).toContain("screenshot");
  });

  test("纯文本模型 + 视觉辅助开启：see_image 桥在，截图仍然有意义", () => {
    setBrowserConfigForTest({ pixelShot: true, screenShot: true });
    resetVisionToolConfigForTest({ enabled: true });
    const names = toolNames(TEXT_ONLY);
    expect(names).toContain("see_image");
    expect(names).toContain("browser_shot");
    expect(names).toContain("screenshot");
  });

  test("未传模型（旧调用点）：保持历史行为，照常下发", () => {
    setBrowserConfigForTest({ pixelShot: true, screenShot: true });
    const names = toolNames(undefined);
    expect(names).toContain("browser_shot");
    expect(names).toContain("screenshot");
  });

  test("开关关闭仍是硬门：即使模型能看图也不下发", () => {
    setBrowserConfigForTest({ pixelShot: false, screenShot: false });
    const names = toolNames(VISION);
    expect(names).not.toContain("browser_shot");
    expect(names).not.toContain("screenshot");
  });
});
