/**
 * 内置 app-theme 技能门控：与 browser/computer 同一套“技能加载后下发”的
 * 形状，但主题工具更严格——找不到内置托管技能、技能被禁用/遮蔽、非桌面
 * 形态一律不下发，避免没有说明的工具直接改用户外观。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAcpRuntimeForTest, setAcpRuntime } from "../../src/acp/runtime";
import { setDesktopUiAvailable } from "../../src/runtime-mode";
import { initLocalStorage, resetStorageForTest } from "../../src/storage/hostdb";
import { getTransport, setTransport } from "../../src/storage/hostdb/transport";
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
import { buildTools } from "../../src/tools/tools";
import { APP_THEME_SKILL, themeToolsAllowed } from "../../src/tools/theme-skill";
import {
  clearLoadedSkills,
  loadedSkillPaths,
  noteSkillLoaded,
} from "../../src/secrets/secrets";
import { running } from "../../src/sessions/registry";
import { reloadSkills } from "../../src/sessions/resolve";
import { approvalRequiredForTool } from "../../src/agent/modes";
import type { Running } from "../../src/types";

const tmp = mkdtempSync(join(tmpdir(), "pi-agent-theme-skill-gate-"));
const ws = join(tmp, "repo");
const prevSkillsDir = process.env.PI_SKILLS_DIR;
const prevCompatDir = process.env.PI_COMPAT_SKILLS_DIR;
const prevPluginsDir = process.env.PI_PLUGINS_DIR;
const THREAD = "t-theme-gate";

const themeDoc = () =>
  renderSkillDoc({
    name: APP_THEME_SKILL,
    description: "创建或应用 Kova 外观主题时加载",
    content: "使用 theme_* 工具创建/应用/删除外观主题。",
  });

function writeSystemTheme(withMarker = true): void {
  const dir = join(systemSkillsDir(), APP_THEME_SKILL);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), themeDoc(), "utf8");
  if (withMarker) {
    writeFileSync(join(dir, BUILTIN_SKILL_MARKER), `${APP_THEME_SKILL}\n`, "utf8");
  }
}

function themeSkillPath(): string {
  return join(systemSkillsDir(), APP_THEME_SKILL, "SKILL.md");
}

function hasThemeTools(threadId = THREAD): boolean {
  return buildTools(ws, threadId).some((tool) => tool.name.startsWith("theme_"));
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
  resetAcpRuntimeForTest();
  setDesktopUiAvailable(true);
  clearLoadedSkills(THREAD);
  running.delete(THREAD);
  await setSkillEnabled("system", APP_THEME_SKILL, true);
  rmSync(join(systemSkillsDir(), APP_THEME_SKILL), { recursive: true, force: true });
  rmSync(join(workspaceSkillsDir(ws), `${APP_THEME_SKILL}.md`), { force: true });
  await ensureSkillsLoaded(ws, []);
});

afterAll(() => {
  resetSkillsForTest();
  resetAcpRuntimeForTest();
  setDesktopUiAvailable(true);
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

describe("themeToolsAllowed", () => {
  test("没有内置技能：不下发（严格，无回退）", async () => {
    expect(
      themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
    ).toBe(false);
    expect(hasThemeTools()).toBe(false);
  });

  test("系统层同名技能没有 managed 标记：不下发", async () => {
    writeSystemTheme(false);
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(
      themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
    ).toBe(false);
    expect(hasThemeTools()).toBe(false);
  });

  test("内置技能生效但未 use_skill：不下发", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    expect(
      skillsSnapshot(ws, []).entries.some(
        (entry) => entry.name === APP_THEME_SKILL && entry.builtinManaged,
      ),
    ).toBe(true);
    expect(
      themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
    ).toBe(false);
    expect(hasThemeTools()).toBe(false);
  });

  test("只有 bare name 不算；记录内置技能路径后解锁", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, APP_THEME_SKILL);
    expect(
      themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
    ).toBe(false);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());
    expect(
      themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
    ).toBe(true);
    expect(hasThemeTools()).toBe(true);
    expect(buildTools(ws, THREAD).map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "theme_get",
        "theme_create",
        "theme_update",
        "theme_apply",
        "theme_delete",
      ]),
    );
  });

  test("技能被显式禁用：不下发", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    await setSkillEnabled("system", APP_THEME_SKILL, false);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());
    expect(
      themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
    ).toBe(false);
    expect(hasThemeTools()).toBe(false);
  });

  test("被同名工作区技能遮蔽：不下发", async () => {
    writeSystemTheme();
    writeFileSync(
      join(workspaceSkillsDir(ws), `${APP_THEME_SKILL}.md`),
      renderSkillDoc({
        name: APP_THEME_SKILL,
        description: "工作区同名技能",
        content: "工作区自己的规则。",
      }),
      "utf8",
    );
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());
    expect(
      themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
    ).toBe(false);
    expect(hasThemeTools()).toBe(false);
  });

  test("IM 会话即使加载了技能也不下发", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded("im:t-theme", APP_THEME_SKILL, themeSkillPath());
    expect(
      themeToolsAllowed({
        cwd: ws,
        externalDirs: [],
        threadId: "im:t-theme",
      }),
    ).toBe(false);
    expect(hasThemeTools("im:t-theme")).toBe(false);
  });

  test("ACP / 无桌面 UI：不下发", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());

    setAcpRuntime(true);
    try {
      expect(
        themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
      ).toBe(false);
    } finally {
      resetAcpRuntimeForTest();
    }

    setDesktopUiAvailable(false);
    try {
      expect(
        themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
      ).toBe(false);
    } finally {
      setDesktopUiAvailable(true);
    }
  });

  test("加载其他技能不会解锁主题工具", async () => {
    writeSystemTheme();
    writeFileSync(
      join(systemSkillsDir(), "other-skill.md"),
      renderSkillDoc({
        name: "other-skill",
        description: "与主题无关的技能",
        content: "其他规则。",
      }),
      "utf8",
    );
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, "other-skill");
    expect(
      themeToolsAllowed({ cwd: ws, externalDirs: [], threadId: THREAD }),
    ).toBe(false);
    expect(hasThemeTools()).toBe(false);
  });

  test("reloadSkills 移除旧工具表里已失效的 theme_*", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    const run = {
      threadId: THREAD,
      sessionId: "sess-theme-gate",
      cwd: ws,
      mode: "agent",
      appMode: "code",
      approvalLevel: "ask",
      agent: { state: { model: null, messages: [], tools: [] } },
      baseTools: [],
      subagentTools: [],
    } as unknown as Running;
    run.baseTools = [
      { name: "use_skill" },
      { name: "theme_get" },
      { name: "theme_create" },
    ] as unknown as Running["baseTools"];
    running.set(THREAD, run);

    await reloadSkills();

    expect(run.baseTools.some((tool) => tool.name.startsWith("theme_"))).toBe(false);
    expect(run.baseTools.some((tool) => tool.name === "use_skill")).toBe(true);
  });
});

describe("loaded ledger", () => {
  test("loadedSkillPaths 记录内置路径", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());
    expect(loadedSkillPaths(THREAD)).toContain(themeSkillPath());
  });
});

describe("theme tool host wiring", () => {
  test("theme_delete 需要审批；apply/create/get 不需要", () => {
    expect(approvalRequiredForTool("theme_delete", {})).toBe(true);
    expect(approvalRequiredForTool("theme_apply", {})).toBe(false);
    expect(approvalRequiredForTool("theme_create", {})).toBe(false);
    expect(approvalRequiredForTool("theme_get", {})).toBe(false);
  });
  test("theme_get 经 hostdb kind=theme 调用并回传 JSON", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());

    const previous = getTransport();
    const calls: { kind: string; params: Record<string, unknown> }[] = [];
    setTransport(async (kind, params) => {
      calls.push({ kind, params });
      return {
        ok: true,
        data: {
          current: { mode: "system", preset: "kova" },
          catalog: { presets: [], accents: [] },
          savedThemes: [],
        },
      };
    });
    try {
      const tool = buildTools(ws, THREAD).find(
        (candidate) => candidate.name === "theme_get",
      );
      expect(tool).toBeTruthy();
      const result = (await (tool!.execute as unknown as (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<{ content: { type: string; text: string }[] }>)(
        "call-theme-get",
        {},
        undefined,
      )) as { content: { type: string; text: string }[] };
      expect(calls).toHaveLength(1);
      expect(calls[0]!.kind).toBe("theme");
      expect(calls[0]!.params.action).toBe("get");
      expect(result.content[0]?.text).toContain('"savedThemes"');
    } finally {
      setTransport(previous);
    }
  });

  test("theme_create 把 name/file/壁纸路径与沙箱上下文转给 host", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());

    const previous = getTransport();
    const calls: { kind: string; params: Record<string, unknown> }[] = [];
    setTransport(async (kind, params) => {
      calls.push({ kind, params });
      return { ok: true, data: { saved: { name: "圣诞主题" } } };
    });
    try {
      const tool = buildTools(ws, THREAD).find(
        (candidate) => candidate.name === "theme_create",
      );
      expect(tool).toBeTruthy();
      await (tool!.execute as unknown as (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<unknown>)(
        "call-theme-create",
        {
          name: "圣诞主题",
          file: { theme: { preset: "kova" } },
          wallpaperImagePath: "wallpaper.png",
        },
        undefined,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]!.kind).toBe("theme");
      expect(calls[0]!.params.action).toBe("create");
      const payload = calls[0]!.params.payload as Record<string, unknown>;
      expect(payload.name).toBe("圣诞主题");
      expect(payload.wallpaperImagePath).toBe("wallpaper.png");
      expect(payload.cwd).toBe(ws);
    } finally {
      setTransport(previous);
    }
  });

  test("theme_update 把部分 file 与壁纸路径转给 host", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());

    const previous = getTransport();
    const calls: { kind: string; params: Record<string, unknown> }[] = [];
    setTransport(async (kind, params) => {
      calls.push({ kind, params });
      return { ok: true, data: { updated: "圣诞主题" } };
    });
    try {
      const tool = buildTools(ws, THREAD).find(
        (candidate) => candidate.name === "theme_update",
      );
      expect(tool).toBeTruthy();
      // file 缺省 = 只改壁纸；部分对象原样透传
      await (tool!.execute as unknown as (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<unknown>)(
        "call-theme-update",
        {
          name: "圣诞主题",
          file: { theme: { overrides: { light: { surface: "#e8e4d8" } } } },
          wallpaperImagePath: "wallpaper.png",
        },
        undefined,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]!.kind).toBe("theme");
      expect(calls[0]!.params.action).toBe("update");
      const payload = calls[0]!.params.payload as Record<string, unknown>;
      expect(payload.name).toBe("圣诞主题");
      expect(payload.wallpaperImagePath).toBe("wallpaper.png");
      expect(payload.cwd).toBe(ws);
    } finally {
      setTransport(previous);
    }
  });

  test("theme_delete 把主题名转给 host", async () => {
    writeSystemTheme();
    resetSkillsForTest();
    await ensureSkillsLoaded(ws, []);
    noteSkillLoaded(THREAD, APP_THEME_SKILL, themeSkillPath());

    const previous = getTransport();
    const calls: { kind: string; params: Record<string, unknown> }[] = [];
    setTransport(async (kind, params) => {
      calls.push({ kind, params });
      return { ok: true, data: { deleted: "圣诞主题" } };
    });
    try {
      const tool = buildTools(ws, THREAD).find(
        (candidate) => candidate.name === "theme_delete",
      );
      expect(tool).toBeTruthy();
      await (tool!.execute as unknown as (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<unknown>)(
        "call-theme-delete",
        { name: "圣诞主题" },
        undefined,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]!.kind).toBe("theme");
      expect(calls[0]!.params.action).toBe("delete");
      const payload = calls[0]!.params.payload as Record<string, unknown>;
      expect(payload.name).toBe("圣诞主题");
    } finally {
      setTransport(previous);
    }
  });
});
