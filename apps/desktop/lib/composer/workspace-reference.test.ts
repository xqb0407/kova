import { describe, expect, it } from "bun:test";
import {
  buildWorkspaceDirective,
  buildWorkspaceDirectiveId,
  collectWorkspaceReferenceIds,
  ensureDirPath,
  expandWorkspaceDirectives,
  formatWorkspaceReference,
  parseWorkspaceDirectiveId,
} from "./workspace-reference";

describe("工作区引用（文件树「添加到对话」）", () => {
  describe("buildWorkspaceDirectiveId ↔ parseWorkspaceDirectiveId", () => {
    it("回环：文件（rel / absPath / isDir=false）", () => {
      const ref = {
        rel: "src/foo.ts",
        absPath: "/Users/me/proj/src/foo.ts",
        isDir: false,
      };
      const id = buildWorkspaceDirectiveId(ref);
      expect(id.startsWith("file:")).toBe(true);
      expect(parseWorkspaceDirectiveId(id)).toEqual({
        rel: ref.rel,
        absPath: ref.absPath,
        isDir: false,
      });
    });

    it("回环：文件夹（尾斜杠/中文/空格）", () => {
      const ref = {
        rel: "组件/我的 文件夹",
        absPath: "/Users/me/proj/组件/我的 文件夹",
        isDir: true,
      };
      const id = buildWorkspaceDirectiveId(ref);
      expect(id.startsWith("folder:")).toBe(true);
      expect(parseWorkspaceDirectiveId(id)).toEqual({
        rel: ref.rel,
        absPath: ref.absPath,
        isDir: true,
      });
    });

    it("路径里的冒号编码后不串味（Windows 盘符/文件名）", () => {
      const ref = {
        rel: "a:b/c.ts",
        absPath: "C:\\proj\\a:b\\c.ts",
        isDir: false,
      };
      expect(parseWorkspaceDirectiveId(buildWorkspaceDirectiveId(ref))).toEqual({
        rel: ref.rel,
        absPath: ref.absPath,
        isDir: false,
      });
    });

    it("非法 id → null（不猜、不吞）", () => {
      expect(parseWorkspaceDirectiveId("")).toBeNull();
      expect(parseWorkspaceDirectiveId("file:only-one")).toBeNull();
      expect(parseWorkspaceDirectiveId("other:a:b")).toBeNull();
      expect(parseWorkspaceDirectiveId("file:%E0%A4%A:x")).toBeNull();
    });
  });

  describe("buildWorkspaceDirective ↔ 展开", () => {
    it("芯片序列化格式与库的 formatter 同源，文件/文件夹类型分开", () => {
      expect(
        buildWorkspaceDirective({
          rel: "src/foo.ts",
          absPath: "/abs/src/foo.ts",
          isDir: false,
        }),
      ).toBe(
        ":file[src/foo.ts]{name=file:src%2Ffoo.ts:%2Fabs%2Fsrc%2Ffoo.ts}",
      );
      expect(
        buildWorkspaceDirective({
          rel: "src/components",
          absPath: "/abs/src/components",
          isDir: true,
        }),
      ).toBe(
        ":folder[src/components/]{name=folder:src%2Fcomponents:%2Fabs%2Fsrc%2Fcomponents}",
      );
    });

    it("回环：芯片文本展开回一行路径引用", () => {
      const ref = {
        rel: "src/foo.ts",
        absPath: "/Users/me/proj/src/foo.ts",
        isDir: false,
      };
      expect(expandWorkspaceDirectives(buildWorkspaceDirective(ref))).toBe(
        "[工作区文件] src/foo.ts → `/Users/me/proj/src/foo.ts`",
      );
    });

    it("文件夹：label 与展开路径都补尾斜杠", () => {
      const ref = {
        rel: "src/components",
        absPath: "/Users/me/proj/src/components",
        isDir: true,
      };
      expect(expandWorkspaceDirectives(buildWorkspaceDirective(ref))).toBe(
        "[工作区文件夹] src/components/ → `/Users/me/proj/src/components/`",
      );
    });

    it("中文/空格路径：芯片可序列化并原样回环", () => {
      const ref = {
        rel: "组件/我的 文件夹",
        absPath: "/Users/me/proj/组件/我的 文件夹",
        isDir: true,
      };
      const chip = buildWorkspaceDirective(ref);
      expect(chip.startsWith(":folder[")).toBe(true);
      expect(expandWorkspaceDirectives(chip)).toBe(
        "[工作区文件夹] 组件/我的 文件夹/ → `/Users/me/proj/组件/我的 文件夹/`",
      );
    });

    it("Windows 文件夹：绝对路径补 `\\`，不混用 `/`", () => {
      const ref = {
        rel: "src/components",
        absPath: "C:\\proj\\src\\components",
        isDir: true,
      };
      expect(expandWorkspaceDirectives(buildWorkspaceDirective(ref))).toBe(
        "[工作区文件夹] src/components/ → `C:\\proj\\src\\components\\`",
      );
    });

    it("混合文本：芯片展开、其它指令与正文原样保留", () => {
      const text = `看看 ${buildWorkspaceDirective({
        rel: "src/foo.ts",
        absPath: "/abs/src/foo.ts",
        isDir: false,
      })} 和 :skill[网页搜索]{name=skill:web} 怎么改`;
      expect(expandWorkspaceDirectives(text)).toBe(
        "看看 [工作区文件] src/foo.ts → `/abs/src/foo.ts` 和 :skill[网页搜索]{name=skill:web} 怎么改",
      );
    });

    it("解析不了 / 无芯片 → 一字不动", () => {
      expect(expandWorkspaceDirectives("普通消息")).toBe("普通消息");
      expect(expandWorkspaceDirectives(":file[乱七八糟]")).toBe(
        ":file[乱七八糟]",
      );
    });

    it("超长路径：label 截到 1024 字符内，完整路径仍可从 id 展开", () => {
      const rel = `deep/${"a".repeat(1100)}.ts`;
      const absPath = `/abs/${rel}`;
      const chip = buildWorkspaceDirective({ rel, absPath, isDir: false });
      // core 0.3.44 serialize 对长 id 会切 {label="..."} 属性形式并丢 id——
      // 工作区指令固定手动括号形式：label ≤1024 且以 … 结尾，id 完整保留。
      const match = /^:file\[([^\]\n]*)\]\{name=(.+)\}$/u.exec(chip);
      const label = match?.[1] ?? "";
      const id = match?.[2] ?? "";
      expect(Array.from(label).length).toBeLessThanOrEqual(1024);
      expect(label.endsWith("…")).toBe(true);
      expect(id).toContain(encodeURIComponent(rel));
      expect(expandWorkspaceDirectives(chip)).toBe(
        `[工作区文件] ${rel} → \`${absPath}\``,
      );
    });
  });

  describe("collectWorkspaceReferenceIds（重复添加去重）", () => {
    it("只收工作区引用 id，其它指令与正文不影响", () => {
      const file = {
        rel: "a.ts",
        absPath: "/abs/a.ts",
        isDir: false,
      };
      const folder = {
        rel: "dir",
        absPath: "/abs/dir",
        isDir: true,
      };
      const text = `${buildWorkspaceDirective(file)} 正文 :skill[x]{name=skill:x} ${buildWorkspaceDirective(folder)}`;
      const ids = collectWorkspaceReferenceIds(text);
      expect(ids.size).toBe(2);
      expect(ids.has(buildWorkspaceDirectiveId(file))).toBe(true);
      expect(ids.has(buildWorkspaceDirectiveId(folder))).toBe(true);
      expect(collectWorkspaceReferenceIds("普通消息").size).toBe(0);
    });
  });

  describe("formatWorkspaceReference", () => {
    it("路径含反引号时退回双引号包裹", () => {
      expect(
        formatWorkspaceReference({
          rel: "weird`name.ts",
          absPath: "/abs/weird`name.ts",
          isDir: false,
        }),
      ).toBe('[工作区文件] weird`name.ts → "/abs/weird`name.ts"');
    });

    it("路径里的换行压成空格，不把引用串拆成多行", () => {
      expect(
        formatWorkspaceReference({
          rel: "a\nb.ts",
          absPath: "/abs/a\r\nb.ts",
          isDir: false,
        }),
      ).toBe("[工作区文件] a b.ts → `/abs/a b.ts`");
    });

    it("ensureDirPath：Windows 盘符/UNC 用 `\\`，POSIX（含反斜杠文件名）用 `/`", () => {
      expect(ensureDirPath("C:\\proj\\dir")).toBe("C:\\proj\\dir\\");
      expect(ensureDirPath("C:/proj/dir")).toBe("C:\\proj\\dir\\");
      expect(ensureDirPath("C:\\")).toBe("C:\\");
      expect(ensureDirPath("\\\\server\\share")).toBe("\\\\server\\share\\");
      expect(ensureDirPath("/abs/foo\\bar")).toBe("/abs/foo\\bar/");
    });
  });
});
