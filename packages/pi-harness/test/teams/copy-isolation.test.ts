/**
 * copy-isolation 单测：非 Git 工作区快照隔离的复制、差异计算、三方合并与冲突策略。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyCopySnapshot,
  computeCopyChanges,
  copyDiffSummary,
  prepareCopyWorkspace,
  removeCopySnapshot,
} from "../../src/teams/copy-isolation";

let dir: string;
let source: string;
let base: string;
let member: string;
let target: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kova-copy-isolation-"));
  source = join(dir, "source");
  mkdirSync(join(source, "src"), { recursive: true });
  writeFileSync(join(source, "src", "a.txt"), "one\ntwo\n");
  writeFileSync(join(source, "b.txt"), "base-b\n");
  mkdirSync(join(source, "node_modules", "x"), { recursive: true });
  writeFileSync(join(source, "node_modules", "x", "index.js"), "ignored\n");
  mkdirSync(join(source, ".git"), { recursive: true });
  writeFileSync(join(source, ".git", "HEAD"), "ignored\n");
  base = join(dir, "base");
  member = join(dir, "member");
  target = join(dir, "target");
  prepareCopyWorkspace(source, base);
  prepareCopyWorkspace(base, member);
  prepareCopyWorkspace(source, target);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("copy isolation", () => {
  test("snapshot copies workspace but skips .git and node_modules", () => {
    expect(readFileSync(join(base, "src", "a.txt"), "utf8")).toBe("one\ntwo\n");
    expect(existsSync(join(base, ".git"))).toBe(false);
    expect(existsSync(join(base, "node_modules"))).toBe(false);
  });

  test("computes added/modified/deleted changes and diff summary", () => {
    writeFileSync(join(member, "src", "a.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(member, "c.txt"), "added\n");
    rmSync(join(member, "b.txt"));
    expect(computeCopyChanges(base, member)).toEqual([
      { path: "b.txt", kind: "deleted" },
      { path: "c.txt", kind: "added" },
      { path: join("src", "a.txt"), kind: "modified" },
    ]);
    const summary = copyDiffSummary(base, member);
    expect(summary.files).toBe(3);
    expect(summary.added).toBeGreaterThanOrEqual(2);
    expect(summary.removed).toBeGreaterThanOrEqual(1);
  });

  test("applies diffs to a clean target", () => {
    writeFileSync(join(member, "src", "a.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(member, "c.txt"), "added\n");
    rmSync(join(member, "b.txt"));
    const result = applyCopySnapshot({ baseDir: base, memberDir: member, targetDir: target });
    expect(result.status).toBe("merged");
    expect(readFileSync(join(target, "src", "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(readFileSync(join(target, "c.txt"), "utf8")).toBe("added\n");
    expect(existsSync(join(target, "b.txt"))).toBe(false);
  });

  test("aborts atomically on conflict; ours/theirs resolve explicitly", () => {
    writeFileSync(join(member, "src", "a.txt"), "member-version\n");
    writeFileSync(join(member, "c.txt"), "member-added\n");
    writeFileSync(join(target, "src", "a.txt"), "target-version\n");
    const aborted = applyCopySnapshot({ baseDir: base, memberDir: member, targetDir: target });
    expect(aborted.status).toBe("conflict");
    expect(aborted.conflicts).toEqual([join("src", "a.txt")]);
    // 冲突时不落盘（包括无冲突的 c.txt）
    expect(readFileSync(join(target, "src", "a.txt"), "utf8")).toBe("target-version\n");
    expect(existsSync(join(target, "c.txt"))).toBe(false);

    const ours = applyCopySnapshot({
      baseDir: base,
      memberDir: member,
      targetDir: target,
      strategy: "ours",
    });
    expect(ours.status).toBe("merged");
    expect(ours.resolved).toEqual([join("src", "a.txt")]);
    expect(readFileSync(join(target, "src", "a.txt"), "utf8")).toBe("target-version\n");
    expect(readFileSync(join(target, "c.txt"), "utf8")).toBe("member-added\n");

    const theirsResult = applyCopySnapshot({
      baseDir: base,
      memberDir: member,
      targetDir: target,
      strategy: "theirs",
    });
    expect(theirsResult.status).toBe("merged");
    expect(readFileSync(join(target, "src", "a.txt"), "utf8")).toBe("member-version\n");
  });

  test("snapshot copy skips symlinks from the source workspace", () => {
    const outside = join(dir, "outside-src");
    const linkedSource = join(dir, "linked-source");
    const linkedSnapshot = join(dir, "linked-snapshot");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    mkdirSync(linkedSource, { recursive: true });
    writeFileSync(join(linkedSource, "keep.txt"), "keep\n");
    symlinkSync(join(outside, "secret.txt"), join(linkedSource, "leak.txt"));
    symlinkSync(outside, join(linkedSource, "linked-dir"));
    prepareCopyWorkspace(linkedSource, linkedSnapshot);
    expect(readFileSync(join(linkedSnapshot, "keep.txt"), "utf8")).toBe("keep\n");
    expect(existsSync(join(linkedSnapshot, "leak.txt"))).toBe(false);
    expect(existsSync(join(linkedSnapshot, "linked-dir"))).toBe(false);
  });

  test("removeCopySnapshot deletes the snapshot directory", () => {
    removeCopySnapshot(member);
    expect(existsSync(member)).toBe(false);
  });

  test("ignores symlinks in snapshots and refuses symlinked target paths", () => {
    const outside = join(dir, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    symlinkSync(join(outside, "secret.txt"), join(member, "leak.txt"));
    expect(computeCopyChanges(base, member)).toEqual([]);

    symlinkSync(outside, join(target, "linkdir"));
    mkdirSync(join(member, "linkdir"), { recursive: true });
    writeFileSync(join(member, "linkdir", "pwn.txt"), "pwn\n");
    const result = applyCopySnapshot({
      baseDir: base,
      memberDir: member,
      targetDir: target,
    });
    expect(result.status).toBe("conflict");
    expect(result.conflicts).toContain(join("linkdir", "pwn.txt"));
    expect(existsSync(join(outside, "pwn.txt"))).toBe(false);
  });
});
