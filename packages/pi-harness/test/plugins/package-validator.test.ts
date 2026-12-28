/**
 * 插件包静态校验与 content_digest 测试（路径 containment / symlink / 严格原生 v2）。
 */
import { describe, test, expect } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertPluginPackageMatchesDigest,
  assertValidPluginPackage,
  validatePluginPackage,
} from "../../src/plugins/plugin-package-validator";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-pkg-validator-"));
const make = (name: string): string => {
  const dir = path.join(tmp, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe("plugin-package-validator", () => {
  test("content_digest 稳定且随文件内容变化，忽略 mtime", () => {
    const dir = make("digest-pack");
    writeFileSync(path.join(dir, "a.txt"), "alpha");
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    writeFileSync(path.join(dir, "sub", "b.txt"), "beta");
    const manifest = { manifestKind: "kova", schemaVersion: 2 } as const;
    const first = validatePluginPackage(dir, manifest);
    expect(first.errors).toEqual([]);
    expect(first.contentDigest).toMatch(/^sha256-tree-v1:[0-9a-f]{64}$/);
    expect(first.fileCount).toBe(2);
    expect(first.totalBytes).toBe(9);
    const second = validatePluginPackage(dir, manifest);
    expect(second.contentDigest).toBe(first.contentDigest);
    writeFileSync(path.join(dir, "a.txt"), "alpha2");
    const third = validatePluginPackage(dir, manifest);
    expect(third.contentDigest).not.toBe(first.contentDigest);
  });

  test("指向根外的符号链接报错；根内符号链接仅告警（拷贝会解引用）", () => {
    const outside = make("outside-secret.txt");
    writeFileSync(path.join(outside, "secret.txt"), "nope");
    const dir = make("symlink-pack");
    writeFileSync(path.join(dir, "real.txt"), "real");
    symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "escape.txt"));
    let result = validatePluginPackage(dir, { manifestKind: "codex" });
    expect(result.errors.some((e) => e.includes("SYMLINK_ESCAPE"))).toBe(true);
    rmSync(path.join(dir, "escape.txt"));
    symlinkSync(path.join(dir, "real.txt"), path.join(dir, "inside.txt"));
    result = validatePluginPackage(dir, { manifestKind: "codex" });
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((w) => w.includes("SYMLINK"))).toBe(true);
  });

  test("严格原生 v2：非 ASCII 路径、生命周期脚本、原生二进制报错；兼容生态仅告警", () => {
    const dir = make("strict-pack");
    writeFileSync(path.join(dir, "中文.txt"), "x");
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "p", scripts: { postinstall: "echo bad" } }),
    );
    writeFileSync(path.join(dir, "native.node"), "binary");
    const strict = validatePluginPackage(dir, {
      manifestKind: "kova",
      schemaVersion: 2,
    });
    expect(strict.errors.some((e) => e.includes("NON_PORTABLE_PATH"))).toBe(true);
    expect(strict.errors.some((e) => e.includes("LIFECYCLE_SCRIPTS"))).toBe(true);
    expect(strict.errors.some((e) => e.includes("NATIVE_BINARY"))).toBe(true);
    expect(() =>
      assertValidPluginPackage(dir, { manifestKind: "kova", schemaVersion: 2 }),
    ).toThrow(/PLUGIN_PACKAGE_INVALID/);
    const compat = validatePluginPackage(dir, { manifestKind: "codex" });
    expect(compat.errors).toEqual([]);
    expect(compat.warnings.some((e) => e.includes("LIFECYCLE_SCRIPTS"))).toBe(true);
    expect(compat.warnings.some((e) => e.includes("NATIVE_BINARY"))).toBe(true);
  });

  test("严格原生 v2 拒绝包内符号链接", () => {
    const dir = make("strict-symlink");
    writeFileSync(path.join(dir, "real.txt"), "real");
    symlinkSync(path.join(dir, "real.txt"), path.join(dir, "link.txt"));
    const result = validatePluginPackage(dir, {
      manifestKind: "kova",
      schemaVersion: 2,
    });
    expect(result.errors.some((e) => e.includes("SYMLINK"))).toBe(true);
  });

  test("非严格兼容包：摘要覆盖解引用后的符号链接目录，并忽略任意层级 .git（与安装拷贝一致）", () => {
    const dir = make("copy-digest-src");
    writeFileSync(path.join(dir, "a.txt"), "alpha");
    mkdirSync(path.join(dir, ".git"), { recursive: true });
    writeFileSync(path.join(dir, ".git", "HEAD"), "ref");
    mkdirSync(path.join(dir, "sub", ".git"), { recursive: true });
    writeFileSync(path.join(dir, "sub", ".git", "config"), "cfg");
    mkdirSync(path.join(dir, "real-dir"), { recursive: true });
    writeFileSync(path.join(dir, "real-dir", "inner.txt"), "inner");
    symlinkSync(path.join(dir, "real-dir"), path.join(dir, "linked-dir"));
    const manifest = { manifestKind: "codex" as const };
    const src = validatePluginPackage(dir, manifest);
    expect(src.errors).toEqual([]);
    // .git（根与嵌套）不参与；a.txt + real-dir/inner.txt + linked-dir/inner.txt 三个文件
    expect(src.fileCount).toBe(3);

    const dest = path.join(tmp, "copy-digest-dest");
    rmSync(dest, { recursive: true, force: true });
    cpSync(dir, dest, {
      recursive: true,
      dereference: true,
      filter: (source) => !source.split(path.sep).includes(".git"),
    });
    const copied = validatePluginPackage(dest, manifest);
    expect(copied.errors).toEqual([]);
    expect(copied.contentDigest).toBe(src.contentDigest);
    expect(() =>
      assertPluginPackageMatchesDigest(dest, manifest, "sha256-tree-v1:deadbeef"),
    ).toThrow(/PLUGIN_PACKAGE_DIGEST_MISMATCH/);
    assertPluginPackageMatchesDigest(dest, manifest, src.contentDigest);
  });
});
