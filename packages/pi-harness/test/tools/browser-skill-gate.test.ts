/**
 * 内置 control-browser 技能门控：工具面分两组——核心驱动/读页面工具只要总开关
 * 开着就常驻；console/network/evaluate 等扩展组在技能生效但未 use_skill 加载时
 * 不下发。技能缺失/禁用/被遮蔽/浏览器总开关关闭时按既定规则回退。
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
  browserCoreToolsAllowed,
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

/** 扩展组（门控组）是否在工具表里：用 evaluate 作标记，核心组常驻后 navigate 不能代表门控状态。 */
function hasExtendedBrowserTools(): boolean {
  return buildTools(ws, THREAD).some((tool) => tool.name === "browser_evaluate");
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
  test("没有内置技能时回退旧行为：核心与扩展组都注入", async () => {
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(browserCoreToolsAllowed()).toBe(true);
    expect(hasBrowserTools()).toBe(true);
    expect(hasExtendedBrowserTools()).toBe(true);
  });

  test("系统层同名技能不是 seed 产物（无 managed 标记）：不触发门控", async () => {
    writeSystemControlBrowser(false);
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasBrowserTools()).toBe(true);
    expect(hasExtendedBrowserTools()).toBe(true);
  });

  test("内置技能生效但未 use_skill：核心组常驻，扩展组不注入", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(skillsSnapshot(ws, []).entries.some((e) => e.name === CONTROL_BROWSER_SKILL)).toBe(true);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(hasBrowserTools()).toBe(true);
    expect(hasExtendedBrowserTools()).toBe(false);
  });

  test("use_skill 加载后：扩展组恢复注入", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    // 只有 bare name 不算：供应商/插件同名技能不能解锁系统内置门控。
    noteSkillLoaded(THREAD, CONTROL_BROWSER_SKILL);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(hasExtendedBrowserTools()).toBe(false);
    // 记录内置技能文件路径后解锁。
    noteSkillLoaded(THREAD, CONTROL_BROWSER_SKILL, controlBrowserSkillPath());
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasExtendedBrowserTools()).toBe(true);
  });

  test("技能被显式禁用：扩展组不注入，核心组照旧", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    await setSkillEnabled("system", CONTROL_BROWSER_SKILL, false);
    // 目录里已经读不到使用说明，就不给高危通道（设置页卡片锁死，正常拼不出）。
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(browserCoreToolsAllowed()).toBe(true);
    expect(hasBrowserTools()).toBe(true);
    expect(hasExtendedBrowserTools()).toBe(false);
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
    expect(hasExtendedBrowserTools()).toBe(true);
  });

  test("加载其他技能不会解锁扩展组", async () => {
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
    expect(hasBrowserTools()).toBe(true);
    expect(hasExtendedBrowserTools()).toBe(false);
  });

  test("线程改绑迁移台账后新 thread 继续解锁扩展组", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded("old-thread", CONTROL_BROWSER_SKILL, controlBrowserSkillPath());
    migrateLoadedSkills("old-thread", THREAD);
    expect(loadedSkills("old-thread")).toEqual([]);
    expect(loadedSkillPaths("old-thread")).toEqual([]);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasExtendedBrowserTools()).toBe(true);
  });

  test("浏览器总开关关闭：核心与扩展组一律不下发", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, CONTROL_BROWSER_SKILL, controlBrowserSkillPath());
    setBrowserConfigForTest({ enabled: false });
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(browserCoreToolsAllowed()).toBe(false);
    expect(hasBrowserTools()).toBe(false);
    expect(hasExtendedBrowserTools()).toBe(false);
  });

  test("reloadSkills 检测门控变化：技能生效未加载时移除已有扩展组", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    const snapshot = skillsSnapshot(ws, []);
    expect(controlBrowserSkillActive(snapshot)).toBe(true);
    expect(browserToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD, snapshot })).toBe(false);
    const run = makeStubRun();
    // 模拟旧工具表：已有 use_skill、核心组与扩展组（例如技能文件刚被 seed 进来）。
    run.baseTools = [
      { name: "use_skill" },
      { name: "browser_navigate" },
      { name: "browser_evaluate" },
    ] as unknown as Running["baseTools"];
    running.set(THREAD, run);

    await reloadSkills();

    expect(run.baseTools.some((tool) => tool.name === "browser_navigate")).toBe(true);
    expect(run.baseTools.some((tool) => tool.name === "browser_evaluate")).toBe(false);
    expect(run.baseTools.some((tool) => tool.name === "use_skill")).toBe(true);
  });

  test("reloadSkills：技能被显式禁用后收走已注入的扩展组", async () => {
    writeSystemControlBrowser();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    const run = makeStubRun();
    // 模拟已加载过技能、扩展组在表里：禁用后应被收走，而核心组留下。
    run.baseTools = [
      { name: "use_skill" },
      { name: "browser_navigate" },
      { name: "browser_evaluate" },
    ] as unknown as Running["baseTools"];
    running.set(THREAD, run);

    await setSkillEnabled("system", CONTROL_BROWSER_SKILL, false);
    await reloadSkills();
    expect(run.baseTools.some((tool) => tool.name === "browser_navigate")).toBe(true);
    expect(run.baseTools.some((tool) => tool.name === "browser_evaluate")).toBe(false);

    // 再启用但未加载：扩展组仍不在（门控回到「加载才给」）
    await setSkillEnabled("system", CONTROL_BROWSER_SKILL, true);
    await reloadSkills();
    expect(run.baseTools.some((tool) => tool.name === "browser_navigate")).toBe(true);
    expect(run.baseTools.some((tool) => tool.name === "browser_evaluate")).toBe(false);
  });

  test("IM 驱动的轮次没有桌面交互面：核心与扩展组都不注入", async () => {
    // 没有内置门控技能时核心组本来会常驻，IM 排除在这里才能被单独证伪。
    expect(hasBrowserTools()).toBe(true);
    const imNames = buildTools(ws, "im:t-browser-gate").map((tool) => tool.name);
    expect(imNames.some((name) => name.startsWith("browser_"))).toBe(false);
  });
});
