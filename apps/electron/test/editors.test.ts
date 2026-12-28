import { describe, expect, test } from "bun:test";
import { join, win32 } from "node:path";
import {
  EditorError,
  detectEditors,
  extractPngFromIcns,
  findCommandPath,
  launchEditor,
  mergeWindowsRegistryPaths,
  resolveEditorExecutable,
} from "../main/editors";

/** existsSync 注入：传入的路径集合视为存在；分隔符/大小写归一，兼容 macOS 上跑 win32 分支 */
function fakeExists(...existing: string[]) {
  const set = new Set(existing.map((p) => p.replace(/\\/g, "/").toLowerCase()));
  return (path: string) => set.has(path.replace(/\\/g, "/").toLowerCase());
}

const HOME = "/Users/tester";

describe("detectEditors (darwin)", () => {
  test("只返回已安装的编辑器，未安装的不出现", () => {
    const exists = fakeExists(
      "/Applications/Zed.app",
      "/Applications/GoLand.app",
    );
    expect(
      detectEditors({ platform: "darwin", home: HOME, exists }),
    ).toEqual([
      { id: "zed", name: "Zed", kind: "editor" },
      { id: "goland", name: "GoLand", kind: "editor" },
    ]);
  });

  test("~/Applications 下的安装位置也能识别", () => {
    const exists = fakeExists(join(HOME, "Applications", "Cursor.app"));
    expect(
      detectEditors({ platform: "darwin", home: HOME, exists }),
    ).toEqual([{ id: "cursor", name: "Cursor", kind: "editor" }]);
  });

  test("Terminal 被识别为 terminal 类候选（Finder 项由渲染层固定提供）", () => {
    const exists = fakeExists(
      "/System/Applications/Utilities/Terminal.app",
    );
    expect(
      detectEditors({ platform: "darwin", home: HOME, exists }),
    ).toEqual([{ id: "terminal", name: "Terminal", kind: "terminal" }]);
  });
});

describe("detectEditors (win32)", () => {
  const env = {
    ProgramFiles: "C:\\Program Files",
    LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
  };

  test("JetBrains 版本目录：取 bin 下 exe，不要求固定版本号", () => {
    const exists = fakeExists(
      "C:\\Program Files\\JetBrains\\IntelliJ IDEA 2024.3\\bin\\idea64.exe",
    );
    const readdir = (path: string) =>
      path.replace(/\\/g, "/").toLowerCase() ===
      "c:/program files/jetbrains"
        ? ["IntelliJ IDEA 2024.3", "IntelliJ IDEA 2023.2"]
        : [];
    expect(
      detectEditors({ platform: "win32", env, exists, readdir }),
    ).toEqual([{ id: "idea", name: "IntelliJ IDEA", kind: "editor" }]);
  });

  test("IDEA 与 IDEA CE 前缀重叠时不会互相冒领", () => {
    const exists = fakeExists(
      "C:\\Program Files\\JetBrains\\IntelliJ IDEA CE 2024.3\\bin\\idea64.exe",
    );
    const readdir = (path: string) =>
      path.replace(/\\/g, "/").toLowerCase() ===
      "c:/program files/jetbrains"
        ? ["IntelliJ IDEA CE 2024.3"]
        : [];
    expect(
      detectEditors({ platform: "win32", env, exists, readdir }),
    ).toEqual([{ id: "idea-ce", name: "IntelliJ IDEA CE", kind: "editor" }]);
  });

  test("VS Code 的 per-user 安装路径", () => {
    const exists = fakeExists(
      "C:\\Users\\tester\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
    );
    expect(
      detectEditors({ platform: "win32", env, exists }),
    ).toEqual([{ id: "vscode", name: "VS Code", kind: "editor" }]);
  });

  test("PATH 里的 CLI shim 作为兜底", () => {
    const exists = fakeExists("C:\\tools\\bin\\code.cmd");
    expect(
      findCommandPath("code", "win32", "C:\\tools\\bin", exists),
    ).toBe("C:\\tools\\bin\\code.cmd");
  });
});

describe("Windows 注册表发现", () => {
  const base = (id: string, name: string, exeNames: string[]) => ({
    id,
    name,
    kind: "editor" as const,
    command: null,
    exeNames,
    appPaths: [] as string[],
  });

  test("自定义安装目录（D:\\devTools\\Trae CN）也能被发现", () => {
    const specs = mergeWindowsRegistryPaths([base("trae", "Trae", ["Trae CN.exe"])], {
      appPaths: new Map(),
      installs: [{ name: "TRAE CN (User)", location: "D:\\devTools\\Trae CN" }],
    });
    expect(specs[0]!.appPaths).toContain(win32.join("D:\\devTools\\Trae CN", "Trae CN.exe"));
  });

  test("JetBrains 同时尝试安装根与 bin 子目录", () => {
    const specs = mergeWindowsRegistryPaths([base("idea", "IntelliJ IDEA", ["idea64.exe"])], {
      appPaths: new Map(),
      installs: [{ name: "IntelliJ IDEA 2026.3", location: "D:\\devTools\\IntelliJ IDEA 2026.3" }],
    });
    expect(specs[0]!.appPaths).toContain(
      win32.join("D:\\devTools\\IntelliJ IDEA 2026.3", "bin", "idea64.exe"),
    );
  });

  test("IDEA 与 IDEA CE 按最长别名归属，不互相冒领", () => {
    const specs = mergeWindowsRegistryPaths(
      [base("idea", "IntelliJ IDEA", ["idea64.exe"]), base("idea-ce", "IntelliJ IDEA CE", ["idea64.exe"])],
      {
        appPaths: new Map(),
        // 真实卸载项的 DisplayName 写法，而不是缩写
        installs: [{ name: "IntelliJ IDEA Community Edition", location: "D:\\tools\\idea-ce" }],
      },
    );
    expect(specs[0]!.appPaths).toHaveLength(0);
    expect(specs[1]!.appPaths).toContain(win32.join("D:\\tools\\idea-ce", "bin", "idea64.exe"));
  });

  test("App Paths 登记的全路径直接并入", () => {
    const specs = mergeWindowsRegistryPaths([base("vscode", "VS Code", ["Code.exe"])], {
      appPaths: new Map([["code.exe", "D:\\devTools\\Microsoft VS Code\\Code.exe"]]),
      installs: [],
    });
    expect(specs[0]!.appPaths).toContain("D:\\devTools\\Microsoft VS Code\\Code.exe");
  });
});

describe("launchEditor 边界", () => {
  test("未知 editor id 直接拒绝，不 spawn", async () => {
    const error = await launchEditor("not-an-editor", "/tmp/a", "file").catch(
      (err: unknown) => err,
    );
    expect(error instanceof EditorError).toBe(true);
    expect((error as EditorError).message).toBe("unknown-editor");
  });

});

describe("extractPngFromIcns", () => {
  function makeIcns(png: Buffer): Buffer {
    const header = Buffer.alloc(8);
    header.write("icns", 0);
    header.writeUInt32BE(8 + 8 + png.length, 4);
    const chunk = Buffer.alloc(8);
    chunk.write("ic07", 0);
    chunk.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([header, chunk, png]);
  }

  test("取出内嵌的最大 PNG chunk", () => {
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02,
    ]);
    const icns = makeIcns(png);
    expect(extractPngFromIcns(icns)?.equals(png)).toBe(true);
  });

  test("非 icns / 没有 PNG chunk 返回 null", () => {
    expect(extractPngFromIcns(Buffer.from("not-an-icns"))).toBeNull();
    const header = Buffer.alloc(8);
    header.write("icns", 0);
    header.writeUInt32BE(16, 4);
    const rle = Buffer.alloc(8);
    rle.write("is32", 0);
    rle.writeUInt32BE(8, 4);
    expect(extractPngFromIcns(Buffer.concat([header, rle]))).toBeNull();
  });
});

describe("resolveEditorExecutable", () => {
  test("显式 app 路径优先于 PATH 命令", () => {
    const spec = {
      id: "vscode",
      name: "VS Code",
      kind: "editor" as const,
      command: "code",
      appPaths: ["/Applications/Visual Studio Code.app"],
    };
    const exists = fakeExists(
      "/Applications/Visual Studio Code.app",
      "/usr/local/bin/code",
    );
    expect(
      resolveEditorExecutable(spec, { platform: "darwin", exists, env: { PATH: "/usr/local/bin" } }),
    ).toEqual({
      spec,
      executable: "/Applications/Visual Studio Code.app",
      via: "app",
    });
  });
});
