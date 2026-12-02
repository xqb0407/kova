/**
 * 项目目录健康检查：缺失 = stat 不到或不是目录；探测不可用（非桌面端/桥失败）
 * 返回 null，调用方保持"未知"而不是误标缺失。
 */
import { beforeEach, expect, mock, test } from "bun:test";
// 同上：整模块替换必须带上真实导出，否则后续文件链接期失败（见 canvas-doc-list.test.ts）
import * as realWorkspaceFs from "../workspace/fs";

type Stat = { path: string; exists: boolean; isDirectory?: boolean };
let stats: Stat[] | null = [];
let requested: string[][] = [];

mock.module("@/lib/workspace/fs", () => ({
  ...realWorkspaceFs,
  fsStatMany: async (_cwd: string, paths: readonly string[]) => {
    requested.push([...paths]);
    if (stats === null) return null;
    return paths.map(
      (path) => stats?.find((entry) => entry.path === path) ?? { path, exists: false },
    );
  },
}));

const { missingFolderPaths } = await import("@/lib/projects/project-health");

beforeEach(() => {
  stats = [];
  requested = [];
});

test("全部存在且是目录 → 空集合", async () => {
  stats = [
    { path: "/a", exists: true, isDirectory: true },
    { path: "/b", exists: true, isDirectory: true },
  ];
  const missing = await missingFolderPaths(["/a", "/b"]);
  expect(missing).toEqual(new Set());
  expect(requested).toEqual([["/a", "/b"]]);
});

test("stat 不到或不是目录都算缺失", async () => {
  stats = [
    { path: "/a", exists: false },
    { path: "/b", exists: true, isDirectory: false },
    { path: "/c", exists: true, isDirectory: true },
  ];
  const missing = await missingFolderPaths(["/a", "/b", "/c"]);
  expect(missing).toEqual(new Set(["/a", "/b"]));
});

test("探测不可用（非桌面端/桥失败）→ null，不误报缺失", async () => {
  stats = null;
  expect(await missingFolderPaths(["/a"])).toBeNull();
});

test("空路径与重复路径先去重，不打空 stat", async () => {
  stats = [{ path: "/a", exists: true, isDirectory: true }];
  const missing = await missingFolderPaths(["", "  ", "/a", "/a"]);
  expect(missing).toEqual(new Set());
  expect(requested).toEqual([["/a"]]);
});

test("超过 host 单次 20 条上限时按批探测，末尾目录不会被截断", async () => {
  const paths = Array.from({ length: 25 }, (_, i) => `/p${i}`);
  stats = paths.map((path) => ({ path, exists: true, isDirectory: true }));
  const missing = await missingFolderPaths(paths);
  expect(missing).toEqual(new Set());
  expect(requested.map((batch) => batch.length)).toEqual([20, 5]);
});
