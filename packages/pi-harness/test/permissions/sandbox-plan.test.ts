import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SANDBOX_CONFIG, realResolve } from "pi-sandbox";
import type { Running } from "../../src/types";
import {
  resetProjectsForTest,
  seedProjectsForTest,
} from "../../src/agent/projects";
import {
  initSandboxConfig,
  resetSandboxConfigForTest,
  setSandboxConfig,
} from "../../src/permissions/sandbox-config";
import {
  invalidateSandboxPlans,
  sandboxPlanForRun,
} from "../../src/permissions/sandbox-plan";
import { pluginDataRootFor } from "../../src/plugins/plugins";
import { resetPluginsForTest } from "../../src/plugins/store";
import { initLocalStorage } from "../../src/storage/hostdb";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-plan-"));
const workspace = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-ws-"));

beforeAll(() => {
  initLocalStorage(path.join(tmp, "state.db"));
});

function fakeRun(): Running {
  return {
    cwd: workspace,
    sessionId: "sandbox-plan-test",
    externalDirs: [],
  } as unknown as Running;
}

describe("sandboxPlanForRun", () => {
  test("设置切换后下一次 plan 立即变化（无需重启）", async () => {
    resetSandboxConfigForTest();
    await initSandboxConfig();
    // 发布默认 off
    expect(await sandboxPlanForRun(fakeRun())).toBeNull();

    await setSandboxConfig({
      ...DEFAULT_SANDBOX_CONFIG,
      tier: "workspace",
      allowPackageCaches: false,
    });
    invalidateSandboxPlans();
    const plan = await sandboxPlanForRun(fakeRun());
    expect(plan).not.toBeNull();
    expect(plan!.cwd).toBe(realResolve(workspace));

    await setSandboxConfig({ ...DEFAULT_SANDBOX_CONFIG, tier: "off" });
    invalidateSandboxPlans();
    expect(await sandboxPlanForRun(fakeRun())).toBeNull();
  });

  test("KOVA_SANDBOX=off 优先于设置页：全局 kill switch", async () => {
    resetSandboxConfigForTest();
    await initSandboxConfig();
    await setSandboxConfig({
      ...DEFAULT_SANDBOX_CONFIG,
      tier: "workspace",
      allowPackageCaches: false,
    });
    process.env.KOVA_SANDBOX = "off";
    invalidateSandboxPlans();
    try {
      expect(await sandboxPlanForRun(fakeRun())).toBeNull();
    } finally {
      delete process.env.KOVA_SANDBOX;
    }
  });

  test("已启用插件只有 PLUGIN_DATA 进入可写根，安装根保持只读", async () => {
    const prevPluginsDir = process.env.PI_PLUGINS_DIR;
    process.env.PI_PLUGINS_DIR = path.join(tmp, "plugins");
    const pluginRoot = path.join(tmp, "plugins", "cache", "local", "sandbox-pack");
    mkdirSync(path.join(pluginRoot, ".codex-plugin"), { recursive: true });
    writeFileSync(
      path.join(pluginRoot, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "sandbox-pack", version: "1.0.0" }),
    );
    resetPluginsForTest();
    resetSandboxConfigForTest();
    await initSandboxConfig();
    await setSandboxConfig({
      ...DEFAULT_SANDBOX_CONFIG,
      tier: "workspace",
      allowPackageCaches: false,
    });
    invalidateSandboxPlans();
    try {
      const plan = await sandboxPlanForRun(fakeRun());
      expect(plan).not.toBeNull();
      expect(plan!.writeRoots).toContain(
        realResolve(pluginDataRootFor("sandbox-pack@local")),
      );
      expect(plan!.writeRoots).not.toContain(realResolve(pluginRoot));
    } finally {
      resetPluginsForTest();
      if (prevPluginsDir === undefined) delete process.env.PI_PLUGINS_DIR;
      else process.env.PI_PLUGINS_DIR = prevPluginsDir;
      await setSandboxConfig({ ...DEFAULT_SANDBOX_CONFIG, tier: "off" });
      invalidateSandboxPlans();
    }
  });

  test("KOVA_SANDBOX=workspace 强开设置页为 off 的会话", async () => {
    resetSandboxConfigForTest();
    await initSandboxConfig();
    await setSandboxConfig({
      ...DEFAULT_SANDBOX_CONFIG,
      tier: "off",
      allowPackageCaches: false,
    });
    process.env.KOVA_SANDBOX = "workspace";
    invalidateSandboxPlans();
    try {
      expect(await sandboxPlanForRun(fakeRun())).not.toBeNull();
    } finally {
      delete process.env.KOVA_SANDBOX;
    }
  });

  test("worktree 会话的沙箱写根补上原项目附加目录（与文件树展示口径对齐）", async () => {
    resetSandboxConfigForTest();
    await initSandboxConfig();
    await setSandboxConfig({
      ...DEFAULT_SANDBOX_CONFIG,
      tier: "workspace",
      allowPackageCaches: false,
    });
    const worktreeDir = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-wt-"));
    const extraDir = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-extra-"));
    const mainDir = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-main-"));
    // 注册表不可用（本测试环境未初始化项目注册表）时回退：externalDirs 已由
    // resolveSession 侧保证为空，plan 不得凭空多出目录
    const plainRun = {
      cwd: worktreeDir,
      sessionId: "sandbox-wt-plain",
      externalDirs: [],
      worktreeId: "wt-1",
      worktree: {
        id: "wt-1",
        repoRoot: mainDir,
        path: worktreeDir,
        base: "main",
        baseCommit: "0000000",
        status: "active",
      },
    } as unknown as Running;
    invalidateSandboxPlans();
    const plain = await sandboxPlanForRun(plainRun);
    expect(plain).not.toBeNull();
    expect(plain!.writeRoots).toContain(realResolve(worktreeDir));
    // 显式给了 externalDirs 的 worktree run（未来的直连路径）应原样进入写根
    const explicitRun = {
      cwd: worktreeDir,
      sessionId: "sandbox-wt-explicit",
      externalDirs: [{ path: extraDir, label: "extra" }],
    } as unknown as Running;
    invalidateSandboxPlans();
    const explicit = await sandboxPlanForRun(explicitRun);
    expect(explicit!.writeRoots).toContain(realResolve(extraDir));
    await setSandboxConfig({ ...DEFAULT_SANDBOX_CONFIG, tier: "off" });
    invalidateSandboxPlans();
  });

  test("worktree 会话：原项目附加目录进入写根，原主目录与 worktree 自身排除", async () => {
    resetSandboxConfigForTest();
    await initSandboxConfig();
    await setSandboxConfig({
      ...DEFAULT_SANDBOX_CONFIG,
      tier: "workspace",
      allowPackageCaches: false,
    });
    const repoRoot = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-repo-"));
    const extraDir = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-extra2-"));
    const worktreeDir = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-wt2-"));
    const explicitDir = mkdtempSync(path.join(tmpdir(), "pi-agent-sandbox-exp-"));
    seedProjectsForTest([
      {
        id: "proj-1",
        displayName: null,
        nameIsCustom: false,
        appearanceJson: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        archived: false,
        showWhenEmpty: true,
        hiddenFromSidebar: false,
        folders: [
          { path: repoRoot, sortOrder: 0, isPrimary: true },
          { path: extraDir, sortOrder: 1, isPrimary: false },
        ],
      },
    ]);
    const run = {
      cwd: worktreeDir,
      sessionId: "sandbox-wt-derived",
      projectId: "proj-1",
      // 显式附加根（应保留）+ 原主目录（必须被隔离排除，即使被显式带进来）
      externalDirs: [
        { path: repoRoot, label: "source-checkout" },
        { path: explicitDir, label: "explicit" },
      ],
      worktreeId: "wt-2",
      worktree: {
        id: "wt-2",
        repoRoot,
        path: worktreeDir,
        base: "main",
        baseCommit: "0000000",
        status: "active",
      },
    } as unknown as Running;
    invalidateSandboxPlans();
    try {
      const plan = await sandboxPlanForRun(run);
      expect(plan).not.toBeNull();
      expect(plan!.writeRoots).toContain(realResolve(worktreeDir));
      expect(plan!.writeRoots).toContain(realResolve(extraDir));
      expect(plan!.writeRoots).toContain(realResolve(explicitDir));
      expect(plan!.writeRoots).not.toContain(realResolve(repoRoot));
    } finally {
      resetProjectsForTest();
      await setSandboxConfig({ ...DEFAULT_SANDBOX_CONFIG, tier: "off" });
      invalidateSandboxPlans();
    }
  });
});
