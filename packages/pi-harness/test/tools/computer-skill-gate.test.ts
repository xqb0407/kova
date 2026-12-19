/**
 * 内置 computer-use 技能门控：技能生效但未加载时不注入 computer_*；
 * 技能缺失/禁用/被遮蔽/电脑控制总开关关闭时按既定规则回退。
 * 与 browser-skill-gate.test.ts 同一套规则，只是工具与开关不同。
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
  computerToolsAllowed,
  CONTROL_COMPUTER_SKILL,
} from "../../src/tools/computer-skill";
import {
  resetComputerConfigForTest,
  setComputerConfigForTest,
} from "../../src/tools/computer-config";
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

const tmp = mkdtempSync(join(tmpdir(), "pi-agent-computer-skill-gate-"));
const ws = join(tmp, "repo");
const prevSkillsDir = process.env.PI_SKILLS_DIR;
const prevCompatDir = process.env.PI_COMPAT_SKILLS_DIR;
const prevPluginsDir = process.env.PI_PLUGINS_DIR;
const THREAD = "t-computer-gate";

const controlComputerDoc = () =>
  renderSkillDoc({
    name: CONTROL_COMPUTER_SKILL,
    description: "仅在用户明确要求看/操作本机应用窗口时加载",
    content: "使用 computer_* 工具观察与操作本机窗口。",
  });

function writeSystemControlComputer(withMarker = true): void {
  const dir = join(systemSkillsDir(), CONTROL_COMPUTER_SKILL);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), controlComputerDoc(), "utf8");
  if (withMarker) {
    writeFileSync(join(dir, BUILTIN_SKILL_MARKER), `${CONTROL_COMPUTER_SKILL}\n`, "utf8");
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
  resetComputerConfigForTest();
  clearLoadedSkills(THREAD);
  running.delete(THREAD);
  // setSkillEnabled 会持久化到 kv、resetSkillsForTest 只清内存态：前一条用例
  // 禁用过技能时必须显式恢复。setComputerConfigForTest 只改内存，重置即可。
  setComputerConfigForTest({ enabled: true });
  await setSkillEnabled("system", CONTROL_COMPUTER_SKILL, true);
  rmSync(join(systemSkillsDir(), CONTROL_COMPUTER_SKILL), { recursive: true, force: true });
  rmSync(join(workspaceSkillsDir(ws), `${CONTROL_COMPUTER_SKILL}.md`), { force: true });
  await ensureSkillsLoaded(ws, []);
});

afterAll(() => {
  resetSkillsForTest();
  resetComputerConfigForTest();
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

function hasComputerTools(): boolean {
  return buildTools(ws, THREAD).some((tool) => tool.name === "computer_windows");
}

function controlComputerSkillPath(): string {
  return join(systemSkillsDir(), CONTROL_COMPUTER_SKILL, "SKILL.md");
}

/** reloadSkills 用例的最小驻留 run（真实 run 的字段由 buildTools 的运行期闭包读取）。 */
function makeStubRun(): Running {
  return {
    threadId: THREAD,
    sessionId: "sess-computer-gate",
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

describe("computerToolsAllowed", () => {
  test("没有内置技能时回退旧行为：总开关开着工具照常注入", async () => {
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasComputerTools()).toBe(true);
  });

  test("系统层同名技能不是 seed 产物（无 managed 标记）：不触发门控", async () => {
    writeSystemControlComputer(false);
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasComputerTools()).toBe(true);
  });

  test("内置技能生效但未 use_skill：门控生效，computer_* 不注入", async () => {
    writeSystemControlComputer();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(
      skillsSnapshot(ws, []).entries.some((e) => e.name === CONTROL_COMPUTER_SKILL),
    ).toBe(true);
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(hasComputerTools()).toBe(false);
  });

  test("use_skill 加载后：computer_* 恢复注入", async () => {
    writeSystemControlComputer();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    // 只有 bare name 不算：插件/工作区同名技能不能解锁系统内置门控。
    noteSkillLoaded(THREAD, CONTROL_COMPUTER_SKILL);
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    // 记录内置技能文件路径后解锁。
    noteSkillLoaded(THREAD, CONTROL_COMPUTER_SKILL, controlComputerSkillPath());
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasComputerTools()).toBe(true);
  });

  test("技能被禁用：回退旧行为", async () => {
    writeSystemControlComputer();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    await setSkillEnabled("system", CONTROL_COMPUTER_SKILL, false);
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
  });

  test("被同名工作区技能遮蔽：回退旧行为", async () => {
    writeSystemControlComputer();
    writeFileSync(
      join(workspaceSkillsDir(ws), `${CONTROL_COMPUTER_SKILL}.md`),
      renderSkillDoc({
        name: CONTROL_COMPUTER_SKILL,
        description: "工作区同名技能",
        content: "工作区自己的规则。",
      }),
      "utf8",
    );
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
    expect(hasComputerTools()).toBe(true);
  });

  test("加载其他技能不会解锁电脑控制工具", async () => {
    writeSystemControlComputer();
    writeFileSync(
      join(systemSkillsDir(), "other-skill.md"),
      renderSkillDoc({
        name: "other-skill",
        description: "与电脑控制无关的技能",
        content: "其他规则。",
      }),
      "utf8",
    );
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, "other-skill");
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(hasComputerTools()).toBe(false);
  });

  test("线程改绑迁移台账后新 thread 继续解锁", async () => {
    writeSystemControlComputer();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded("old-thread", CONTROL_COMPUTER_SKILL, controlComputerSkillPath());
    migrateLoadedSkills("old-thread", THREAD);
    expect(loadedSkills("old-thread")).toEqual([]);
    expect(loadedSkillPaths("old-thread")).toEqual([]);
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(true);
  });

  test("电脑控制总开关关闭：一律不下发（即使技能已加载）", async () => {
    writeSystemControlComputer();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, CONTROL_COMPUTER_SKILL, controlComputerSkillPath());
    setComputerConfigForTest({ enabled: false });
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD })).toBe(false);
    expect(hasComputerTools()).toBe(false);
  });

  test("reloadSkills 检测门控变化：技能生效未加载时移除已有 computer_*", async () => {
    writeSystemControlComputer();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    const snapshot = skillsSnapshot(ws, []);
    expect(computerToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD, snapshot })).toBe(
      false,
    );
    const run = makeStubRun();
    // 模拟旧工具表：已有 use_skill 和 computer_*（例如技能文件刚被 seed 进来）。
    run.baseTools = [
      { name: "use_skill" },
      { name: "computer_windows" },
    ] as unknown as Running["baseTools"];
    running.set(THREAD, run);

    await reloadSkills();

    expect(run.baseTools.some((tool) => tool.name === "computer_windows")).toBe(false);
    expect(run.baseTools.some((tool) => tool.name === "use_skill")).toBe(true);
  });

  test("reloadSkills 在技能禁用后重新注入 computer_*，再启用后移除", async () => {
    writeSystemControlComputer();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    const run = makeStubRun();
    run.baseTools = [{ name: "use_skill" }] as unknown as Running["baseTools"];
    running.set(THREAD, run);

    // 禁用：按既定回退语义，computer_* 重新进入工具表
    await setSkillEnabled("system", CONTROL_COMPUTER_SKILL, false);
    await reloadSkills();
    expect(run.baseTools.some((tool) => tool.name === "computer_windows")).toBe(true);

    // 再启用：技能生效但未加载，computer_* 再次收走
    await setSkillEnabled("system", CONTROL_COMPUTER_SKILL, true);
    await reloadSkills();
    expect(run.baseTools.some((tool) => tool.name === "computer_windows")).toBe(false);
  });
});
