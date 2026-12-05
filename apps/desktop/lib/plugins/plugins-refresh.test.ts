/**
 * 插件链变更后的镜像补刷：安装/卸载/启停会改变技能与子智能体的插件层，
 * 但两个前端 store 都不会自己感知（skills 只在无快照时拉取，subagents 只在
 * workspace 变化时拉取）。这里锁住两点：
 * - 变更完成后确实补刷了 skills / subagents；
 * - 补刷用的是**当前工作区**，不是插件操作携带的 cwd（多文件夹/worktree 下
 *   两者可能不同；子智能体是全局单快照，刷错 cwd 会把输入框清单覆盖掉）。
 */
import { beforeEach, expect, mock, test } from "bun:test";

type Call = [store: "skills" | "subagents" | "mcp", cwd: string | null];
const calls: Call[] = [];
let activeWorkspace: string | null = "/active";

mock.module("@/lib/workspace/workspace-store", () => ({
  getWorkspace: () => activeWorkspace,
  // plugins.ts 的补刷会带项目归属（分支 WIP 新增）；测试只需要过掉读取
  getProjectId: () => null,
}));

mock.module("@/lib/skills/skills", () => ({
  refreshSkills: async (cwd: string | null) => {
    calls.push(["skills", cwd]);
  },
}));

mock.module("@/lib/subagent/subagents", () => ({
  refreshSubagents: async (cwd: string | null) => {
    calls.push(["subagents", cwd]);
  },
}));

mock.module("@/lib/mcp/mcp", () => ({
  refreshMcpServers: async (cwd: string | null) => {
    calls.push(["mcp", cwd]);
  },
}));

mock.module("@/lib/i18n", () => ({
  t: (key: string) => key,
}));

mock.module("@/lib/pi/pi-bridge", () => ({
  piRequest: async () => ({
    type: "plugins",
    plugins: [],
    workspaceCwd: activeWorkspace,
  }),
}));

// 补刷 helper 在非浏览器环境会直接 return；测试里只需过掉这个守卫。
(globalThis as { window?: unknown }).window = {};

const { setPluginEnabled } = await import("@/lib/plugins/plugins");

const waitForDebounce = () => new Promise((resolve) => setTimeout(resolve, 180));

beforeEach(() => {
  calls.length = 0;
  activeWorkspace = "/active";
});

test("插件启停后补刷技能/子智能体，并使用当前工作区而非操作 cwd", async () => {
  await setPluginEnabled("alpha@local", true, "/project-primary");
  await waitForDebounce();

  expect(calls).toContainEqual(["skills", "/active"]);
  expect(calls).toContainEqual(["subagents", "/active"]);
  // 操作 cwd 仍然要刷 MCP（设置页/插件详情消费的项目主目录桶）
  expect(calls).toContainEqual(["mcp", "/project-primary"]);
  expect(calls).toContainEqual(["mcp", "/active"]);
  // 子智能体绝不能落在非活动工作区
  expect(calls).not.toContainEqual(["subagents", "/project-primary"]);
});
