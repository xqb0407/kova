/**
 * 受信仓库路径判定单测（真 .git 目录 + 临时目录）。
 *
 * 信任面：受信根下 ≤2 层且自身是 git 仓库。两层是边界——第三层不信任。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTrustedRepoPath } from "../main/trusted-repos";

const leftovers: string[] = [];
const root = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "kova-trusted-"));
  leftovers.push(dir);
  return realpathSync(dir);
};
const withGit = (dir: string): string => {
  mkdirSync(join(dir, ".git"), { recursive: true });
  return realpathSync(dir);
};

afterAll(() => {
  for (const dir of leftovers) rmSync(dir, { recursive: true, force: true });
});

describe("isTrustedRepoPath（两层受信）", () => {
  test("受信根本身：即使无 .git 也受信", () => {
    const r = root();
    expect(isTrustedRepoPath(r, [r])).toBe(true);
  });

  test("一层与两层内的仓库受信", () => {
    const r = root();
    const flat = withGit(join(r, "bridge"));
    const nested = withGit(join(r, "zkdigimax-retail", "retail-screendirect"));
    expect(isTrustedRepoPath(flat, [r])).toBe(true);
    expect(isTrustedRepoPath(nested, [r])).toBe(true);
  });

  test("第三层仓库不受信（两层为界）", () => {
    const r = root();
    const deep = withGit(join(r, "a", "b", "c"));
    expect(isTrustedRepoPath(deep, [r])).toBe(false);
  });

  test("越出受信根（.. 逃逸）不受信", () => {
    const r = root();
    const outside = withGit(join(r, "..", "outside-repo"));
    const outsideReal = realpathSync(outside);
    leftovers.push(outsideReal); // 逃逸目录也在 afterAll 清理
    expect(isTrustedRepoPath(outsideReal, [r])).toBe(false);
  });

  test("无 .git 的目录不受信", () => {
    const r = root();
    const plain = join(r, "plain");
    mkdirSync(plain);
    expect(isTrustedRepoPath(plain, [r])).toBe(false);
  });
});
