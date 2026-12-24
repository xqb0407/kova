import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkspaceIgnore } from "../../src/agent/workspace-ignore";
import { buildTools } from "../../src/tools/tools";
import { searchProjectDirFull } from "../../src/search/project-search";

const textOf = (r: unknown): string =>
  ((r as { content?: Array<{ text?: string }> }).content ?? [])
    .map((b) => b.text ?? "")
    .join("");

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "kova-ignore-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "ignored-dir"), { recursive: true });
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "keep.ts"), "needle keep\n");
  writeFileSync(join(dir, "ignored.ts"), "needle ignored\n");
  writeFileSync(join(dir, "src", "nested.ts"), "needle nested\n");
  writeFileSync(join(dir, "ignored-dir", "inside.ts"), "needle inside\n");
  writeFileSync(join(dir, "dist", "bundle.js"), "needle dist\n");
  writeFileSync(join(dir, ".gitignore"), "only-git.ts\n");
  writeFileSync(join(dir, "only-git.ts"), "needle gitignored\n");
  writeFileSync(join(dir, ".kovaignore"), "ignored.ts\nignored-dir/\n");
  return dir;
}

describe(".kovaignore 工作区忽略规则", () => {
  test("单一真相源：.kovaignore 优先；缺失回退 .gitignore；再回退内置默认", () => {
    const dir = fixture();
    try {
      const ig = loadWorkspaceIgnore(dir);
      expect(ig.source).toBe(".kovaignore");
      expect(ig.ignores("ignored.ts")).toBe(true);
      expect(ig.ignores("ignored-dir", true)).toBe(true);
      expect(ig.ignores("keep.ts")).toBe(false);
      expect(ig.ignores(".kovaignore")).toBe(true);
      // .kovaignore 存在时不叠加 .gitignore
      expect(ig.ignores("only-git.ts")).toBe(false);

      // UTF-8 BOM 不应吞掉首条规则
      writeFileSync(join(dir, ".kovaignore"), "\uFEFFignored.ts\n");
      expect(loadWorkspaceIgnore(dir).ignores("ignored.ts")).toBe(true);
      writeFileSync(join(dir, ".kovaignore"), "ignored.ts\nignored-dir/\n");

      rmSync(join(dir, ".kovaignore"));
      const git = loadWorkspaceIgnore(dir);
      expect(git.source).toBe(".gitignore");
      expect(git.ignores("only-git.ts")).toBe(true);

      rmSync(join(dir, ".gitignore"));
      const builtin = loadWorkspaceIgnore(dir);
      expect(builtin.source).toBe("builtin");
      expect(builtin.ignores("node_modules", true)).toBe(true);
      expect(builtin.ignores("dist", true)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("glob / grep / 项目搜索遵循 .kovaignore", async () => {
    const dir = fixture();
    try {
      const tools = buildTools(dir, "t-ignore");
      const glob = tools.find((t) => t.name === "glob")!;
      const grep = tools.find((t) => t.name === "grep")!;
      const globOut = textOf(await glob.execute("g1", { pattern: "**/*.ts" }));
      expect(globOut).toContain("keep.ts");
      expect(globOut).toContain("src/nested.ts");
      expect(globOut).not.toContain("ignored.ts");
      expect(globOut).not.toContain("ignored-dir/inside.ts");
      // .kovaignore 存在时 .gitignore 单独规则不生效；dist 也不在自定义规则内
      expect(globOut).toContain("only-git.ts");

      const grepOut = textOf(await grep.execute("g2", { pattern: "needle" }));
      expect(grepOut).toContain("keep.ts");
      expect(grepOut).not.toContain("ignored.ts");
      expect(grepOut).not.toContain("ignored-dir/inside.ts");

      const search = await searchProjectDirFull(dir, "needle");
      expect(search.contents.some((h) => h.rel === "keep.ts")).toBe(true);
      expect(search.contents.some((h) => h.rel === "ignored.ts")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
