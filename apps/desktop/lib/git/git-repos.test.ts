import { describe, expect, it } from "bun:test";
import type { ProjectRecord } from "@/lib/pi/pi-projects";
import { resolveWorkspaceGitDirs } from "./git-repos";

const project = (
  id: string,
  folders: { path: string; isPrimary?: boolean; sortOrder?: number }[],
): ProjectRecord => ({
  id,
  displayName: null,
  nameIsCustom: false,
  appearanceJson: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archived: false,
  showWhenEmpty: false,
  hiddenFromSidebar: false,
  folders: folders.map((folder, index) => ({
    path: folder.path,
    isPrimary: folder.isPrimary ?? index === 0,
    sortOrder: folder.sortOrder ?? index,
  })),
});

const multi = project("proj-1", [
  { path: "/repos/zkdigimax-cms", isPrimary: true },
  { path: "/Users/herther/Desktop/cms-web" },
]);

describe("resolveWorkspaceGitDirs", () => {
  it("有 projectId：项目全部 folders 都参与扫描，主目录在前", () => {
    const result = resolveWorkspaceGitDirs({
      workspace: "/repos/zkdigimax-cms",
      projectId: "proj-1",
      projects: [multi],
      remote: false,
    });
    expect(result.dirs).toEqual([
      "/repos/zkdigimax-cms",
      "/Users/herther/Desktop/cms-web",
    ]);
    expect(result.projectKey).toBe("project:proj-1");
    expect(result.preferredCwd).toBe("/repos/zkdigimax-cms");
  });

  it("旧会话没有 projectId：按 cwd 落在附加目录里反查项目，补回全部 folders", () => {
    const result = resolveWorkspaceGitDirs({
      workspace: "/Users/herther/Desktop/cms-web",
      projectId: null,
      projects: [multi],
      remote: false,
    });
    // 附加目录优先（会话 cwd 在这里），主目录也要在，否则主仓库扫不到
    expect(result.dirs).toEqual([
      "/Users/herther/Desktop/cms-web",
      "/repos/zkdigimax-cms",
    ]);
    expect(result.projectKey).toBe("project:proj-1");
  });

  it("旧会话 cwd 是项目目录的子目录：仍反查到项目", () => {
    const result = resolveWorkspaceGitDirs({
      workspace: "/Users/herther/Desktop/cms-web/packages/app",
      projectId: null,
      projects: [multi],
      remote: false,
    });
    // 包含会话 cwd 的仓库目录优先扫；cwd 自身也保留（可能是嵌套仓库/worktree）
    expect(result.dirs).toEqual([
      "/Users/herther/Desktop/cms-web",
      "/repos/zkdigimax-cms",
      "/Users/herther/Desktop/cms-web/packages/app",
    ]);
    expect(result.projectKey).toBe("project:proj-1");
  });

  it("不属于任何项目：只扫 cwd，键回退到 cwd", () => {
    const result = resolveWorkspaceGitDirs({
      workspace: "/tmp/scratch",
      projectId: null,
      projects: [multi],
      remote: false,
    });
    expect(result.dirs).toEqual(["/tmp/scratch"]);
    expect(result.projectKey).toBe("cwd:/tmp/scratch");
  });

  it("远程 workspace 不做本地 git 查询", () => {
    const result = resolveWorkspaceGitDirs({
      workspace: "/remote/path",
      projectId: "proj-1",
      projects: [multi],
      remote: true,
    });
    expect(result.dirs).toEqual([]);
    expect(result.projectKey).toBe("project:proj-1");
  });
});
