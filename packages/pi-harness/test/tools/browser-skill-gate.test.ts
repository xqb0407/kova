/**
 * 内置 control-browser 技能门控：技能生效但未加载时不注入 browser_*；
 * 技能缺失/禁用/被遮蔽/浏览器总开关关闭时按既定规则回退。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initLocalStorage, resetStorageForTest } from "../../src/storage/hostdb";
import {
  ensureSkillsLoaded,
  renderSkillDoc,
  resetSkillsForTest,
  setSkillEnabled,
  skillsSnapshot,
  systemSkillsDir,
  workspaceSkillsDir,
} from "../../src/skills/skills";
import { BUILTIN_SKILL_MARKER } from "../../src/skills/builtin-marker";
import {
  browserToolsAllowed,
  controlBrowserSkillActive,
  CONTROL_BROWSER_SKILL,
} from "../../src/tools/browser-skill";
import {
  resetBrowserConfigForTest,
  setBrowserConfigForTest,
} from "../../src/tools/browser-config";
import { buildTools } from "../../src/tools/tools";
import {
  clearLoadedSkills,
  loadedSkillPaths,
  loadedSkills,
  migrateLoadedSkills,
  noteSkillLoaded,
} from "../../src/secrets/secrets";
import { running } from "../../src/sessions/registry";
import { reloadSkills } from "../../src/sessions/resolve";
import type { Running } from "../../src/types";

const tmp = mkdtempSync(join(tmpdir(), "pi-agent-browser-skill-gate-"));
const ws = join(tmp, "repo");
const prevSkillsDir = process.env.PI_SKILLS_DIR;
const prevCompatDir = process.env.PI_COMPAT_SKILLS_DIR;
const prevPluginsDir = process.env.PI_PLUGINS_DIR;
const THREAD = "t-browser-gate";

const controlBrowserDoc = () =>
  renderSkillDoc({
    name: CONTROL_BROWSER_SKILL,
    description: "仅在需要真实网页交互时加载",
    content: "使用 browser_* 工具操作内置浏览器。",
  });

function writeSystemControlBrowser(withMarker = true): void {
  const dir = join(systemSkillsDir(), CONTROL_BROWSER_SKILL);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), controlBrowserDoc(), "utf8");
  if (withMarker) {
    writeFileSync(join(dir, BUILTIN_SKILL_MARKER), `${CONTROL_BROWSER_SKILL}\n`, "utf8");
  }
}

beforeAll(() => {
  initLocalStorage(join(tmp, "state.db"));
  process.env.PI_SKILLS_DIR = join(tmp, "system-skills");
  process.env.PI_COMPAT_SKILLS_DIR = join(tmp, "compat-skills");
  process.env.PI_PLUGINS_DIR = join(tmp, "plugins");
  mkdirSync(process.env.PI_SKILLS_DIR, { recursive: true });
  mkdirSync(process.env.PI_COMPAT_SKILLS_DIR, { recursive: true });
  mkdirSync(process.env.PI_PLUGINS_DIR, { recursive: true });
  mkdirSync(workspaceSkillsDir(ws), { recursive: true });
});

beforeEach(async () => {
  resetSkillsForTest();
  resetBrowserConfigForTest();
  clearLoadedSkills(THREAD);
  running.delete(THREAD);
  // setSkillEnabled 会持久化到 kv；resetSkillsForTest 只清内存态。前一条用例
  // 禁用过 control-browser 时必须显式恢复，否则后续快照会读到 disabled。
  await setSkillEnabled("system", CONTROL_BROWSER_SKILL, true);
  rmSync(join(systemSkillsDir(), CONTROL_BROWSER_SKILL), { recursive: true, force: true });
  rmSync(join(workspaceSkillsDir(ws), `${CONTROL_BROWSER_SKILL}.md`), { force: true });
  await ensureSkillsLoaded(ws, []);
});

afterAll(() => {
  resetSkillsForTest();
  resetBrowserConfigForTest();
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

function hasBrowserTools(): boolean {
  return buildTools(ws, THREAD).some((tool) => tool.name === "browser_navigate");
}

function controlBrowserSkillPath(): string {
  return join(systemSkillsDir(), CONTROL_BROWSER_SKILL, "SKILL.md");
}

/** reloadSkills 用例的最小驻留 run（真实 run 的字段由 buildTools 的运行期闭包读取）。 */
function makeStubRun(): Running {
  return {
    threadId: THREAD,
    sessionId: "sess-browser-gate",
    cwd: ws,
    mode: "agent",
    appMode: "code",
    approvalLevel: "ask",
    agent: {
      state: { model: null, messages: [], tools: [] },
    },
    baseTools: [],
    subagentTools: [],
  } as unknown as Running;
}

describe("browserToolsAllowed", () => {
  test("没有内置技能时回退旧行为：浏览器工具照常注入", async () => {
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasBrowserTools()).toBe(true);
  });

  test("系统层同名技能不是 seed 产物（无 managed 标记）：不触发门控", async () => {
    writeSystemControlBrowser(false);
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasBrowserTools()).toBe(true);
  });

  test("内置技能生效但未 use_skill：门控生效，browser_* 不注入", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(skillsSnapshot(ws, []).entries.some((e) => e.name === CONTROL_BROWSER_SKILL)).toBe(true);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(hasBrowserTools()).toBe(false);
  });

  test("use_skill 加载后：browser_* 恢复注入", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    // 只有 bare name 不算：供应商/插件同名技能不能解锁系统内置门控。
    noteSkillLoaded(THREAD, CONTROL_BROWSER_SKILL);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    // 记录内置技能文件路径后解锁。
    noteSkillLoaded(THREAD, CONTROL_BROWSER_SKILL, controlBrowserSkillPath());
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasBrowserTools()).toBe(true);
  });

  test("技能被禁用：回退旧行为", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    await setSkillEnabled("system", CONTROL_BROWSER_SKILL, false);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
  });

  test("被同名工作区技能遮蔽：回退旧行为", async () => {
    writeSystemControlBrowser();
    writeFileSync(
      join(workspaceSkillsDir(ws), `${CONTROL_BROWSER_SKILL}.md`),
      renderSkillDoc({
        name: CONTROL_BROWSER_SKILL,
        description: "工作区同名技能",
        content: "工作区自己的规则。",
      }),
      "utf8",
    );
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasBrowserTools()).toBe(true);
  });

  test("加载其他技能不会解锁浏览器工具", async () => {
    writeSystemControlBrowser();
    writeFileSync(
      join(systemSkillsDir(), "other-skill.md"),
      renderSkillDoc({
        name: "other-skill",
        description: "与浏览器无关的技能",
        content: "其他规则。",
      }),
      "utf8",
    );
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, "other-skill");
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(hasBrowserTools()).toBe(false);
  });

  test("线程改绑迁移台账后新 thread 继续解锁", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded("old-thread", CONTROL_BROWSER_SKILL, controlBrowserSkillPath());
    migrateLoadedSkills("old-thread", THREAD);
    expect(loadedSkills("old-thread")).toEqual([]);
    expect(loadedSkillPaths("old-thread")).toEqual([]);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
  });

  test("浏览器总开关关闭：一律不下发", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, CONTROL_BROWSER_SKILL, controlBrowserSkillPath());
    setBrowserConfigForTest({ enabled: false });
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(hasBrowserTools()).toBe(false);
  });

  test("reloadSkills 检测门控变化：技能生效未加载时移除已有 browser_*", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    const snapshot = skillsSnapshot(ws, []);
    expect(controlBrowserSkillActive(snapshot)).toBe(true);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD, snapshot })).toBe(false);
    const run = makeStubRun();
    // 模拟旧工具表：已有 use_skill 和 browser_*（例如技能文件刚被 seed 进来）。
    run.baseTools = [
      { name: "use_skill" },
      { name: "browser_navigate" },
    ] as unknown as Running["baseTools"];
    running.set(THREAD, run);

    await reloadSkills();

    expect(run.baseTools.some((tool) => tool.name === "browser_navigate")).toBe(false);
    expect(run.baseTools.some((tool) => tool.name === "use_skill")).toBe(true);
  });

  test("reloadSkills 在技能禁用后重新注入 browser_*，再启用后移除", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    const run = makeStubRun();
    run.baseTools = [{ name: "use_skill" }] as unknown as Running["baseTools"];
    running.set(THREAD, run);

    // 禁用：按既定回退语义，browser_* 重新进入工具表
    await setSkillEnabled("system", CONTROL_BROWSER_SKILL, false);
    await reloadSkills();
    expect(run.baseTools.some((tool) => tool.name === "browser_navigate")).toBe(true);

    // 再启用：技能生效但未加载，browser_* 再次收走
    await setSkillEnabled("system", CONTROL_BROWSER_SKILL, true);
    await reloadSkills();
    expect(run.baseTools.some((tool) => tool.name === "browser_navigate")).toBe(false);
  });
});
