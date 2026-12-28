import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commandsSnapshot,
  expandCommand,
  resetCommandsCacheForTest,
  saveCommandDoc,
  deleteCommandDoc,
} from "../../src/commands/commands";

/**
 * 自定义命令场景测试：三层发现（workspace > global > builtin）、frontmatter
 * 解析、$ARGUMENTS 替换、未知/非斜杠透传、内置 /init 可被用户同名文件覆盖。
 * 全局层经 PI_GLOBAL_COMMANDS_DIR 钉住到临时目录；工作区用临时 cwd。
 */

const tmp = mkTmp("pi-commands-");
const globalDir = join(tmp, "global");
const workspace = join(tmp, "ws");
const wsCmds = join(workspace, ".kova", "commands");

function mkTmp(prefix: string): string {
  return join(tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
}

function setup(): void {
  mkdirSync(globalDir, { recursive: true });
  mkdirSync(wsCmds, { recursive: true });
  process.env.PI_GLOBAL_COMMANDS_DIR = globalDir;
}

setup();

function write(dir: string, name: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), content, "utf8");
}

function cleanup(): void {
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.PI_GLOBAL_COMMANDS_DIR;
}
process.on("exit", cleanup);

describe("expandCommand", () => {
  test("非斜杠与未知命令：原样透传（null）", () => {
    resetCommandsCacheForTest();
    expect(expandCommand(workspace, "普通问题")).toBeNull();
    expect(expandCommand(workspace, "/no-such-cmd 参数")).toBeNull();
    // 路径形态 /etc/hosts：未知名 → 透传，不会被误展开
    expect(expandCommand(workspace, "/etc/hosts 是什么")).toBeNull();
  });

  test("内置 /init：可展开，模板含 AGENTS.md 指引；参数追加尾部", () => {
    resetCommandsCacheForTest();
    const out = expandCommand(workspace, "/init");
    expect(out).toContain("AGENTS.md");
    expect(out).not.toContain("$ARGUMENTS");
    const withArgs = expandCommand(workspace, "/init 重点是测试约定");
    expect(withArgs).toContain("AGENTS.md");
    expect(withArgs?.endsWith("重点是测试约定")).toBe(true);
  });

  test("内置 /verify：可展开，先跑 typecheck/单测、不无脑跑全量 build；列表可见", () => {
    resetCommandsCacheForTest();
    const out = expandCommand(workspace, "/verify");
    expect(out).toContain("typecheck");
    expect(out).not.toContain("$ARGUMENTS");
    // 菜单来源：builtin（前端 `/` 菜单按 source 打「内置」徽标）
    const def = commandsSnapshot(workspace).find((c) => c.name === "verify");
    expect(def?.source).toBe("builtin");
    expect(def?.description).toContain("验证");
    // 追加参数落在模板尾部（与 /init 同一套 $ARGUMENTS 缺省行为）
    expect(expandCommand(workspace, "/verify 只跑 api 包")?.endsWith("只跑 api 包")).toBe(
      true,
    );
  });

  test("无 frontmatter 文件：正文即模板；$ARGUMENTS 占位替换", () => {
    write(globalDir, "plain", "把这段话翻译成英文：$ARGUMENTS");
    resetCommandsCacheForTest();
    expect(expandCommand(workspace, "/plain 你好世界")).toBe("把这段话翻译成英文：你好世界");
    // 无参数：占位符替换为空串
    expect(expandCommand(workspace, "/plain")).toBe("把这段话翻译成英文：");
  });

  test("带 frontmatter：description/argument-hint 解析；无占位符时参数追加尾部", () => {
    write(globalDir, "codereview", [
      "---",
      "description: 审查指定文件",
      "argument-hint: <文件路径>",
      "---",
      "Review the file thoroughly.",
    ].join("\n"));
    resetCommandsCacheForTest();
    expect(expandCommand(workspace, "/codereview src/a.ts")).toBe(
      "Review the file thoroughly.\n\nsrc/a.ts",
    );
  });

  test("frontmatter 值两侧成对引号剥掉；CRLF 行尾不影响解析", () => {
    write(globalDir, "quoted", [
      "---",
      'description: "带引号的描述"',
      "argument-hint: '<参数>'",
      "---",
      "body",
    ].join("\n"));
    write(globalDir, "crlf", "---\r\ndescription: CRLF 描述\r\n---\r\n正文内容");
    resetCommandsCacheForTest();
    const snap = commandsSnapshot(workspace);
    expect(snap.find((c) => c.name === "quoted")?.description).toBe("带引号的描述");
    expect(snap.find((c) => c.name === "quoted")?.argumentHint).toBe("<参数>");
    expect(snap.find((c) => c.name === "crlf")?.description).toBe("CRLF 描述");
    expect(expandCommand(workspace, "/crlf")).toBe("正文内容");
  });

  test("三层优先：workspace > global > builtin（同名覆盖）", () => {
    write(globalDir, "deploy", "global deploy body");
    write(wsCmds, "deploy", "workspace deploy body");
    write(wsCmds, "init", [
      "---",
      "description: 自定义的 init 覆盖内置",
      "---",
      "自定义的 init 覆盖内置",
    ].join("\n"));
    resetCommandsCacheForTest();
    expect(expandCommand(workspace, "/deploy")).toBe("workspace deploy body");
    expect(expandCommand(workspace, "/init")).toBe("自定义的 init 覆盖内置");
    // 全局目录在 workspace 未覆盖时仍生效
    write(globalDir, "gonly", "global only");
    resetCommandsCacheForTest();
    expect(expandCommand(workspace, "/gonly")).toBe("global only");
  });

  test("mtime 变化：缓存失效重扫（同进程内改文件即时生效）", () => {
    write(wsCmds, "hot", "v1");
    resetCommandsCacheForTest();
    expect(expandCommand(workspace, "/hot")).toBe("v1");
    write(wsCmds, "hot", "v2");
    expect(expandCommand(workspace, "/hot")).toBe("v2");
  });
});

describe("commandsSnapshot（菜单水合）", () => {
  test("含来源标记与 argument-hint，按名排序", () => {
    resetCommandsCacheForTest();
    const snap = commandsSnapshot(workspace);
    const names = snap.map((c) => c.name);
    expect(names).toContain("init");
    expect(names).toContain("deploy");
    const init = snap.find((c) => c.name === "init")!;
    expect(init.source).toBe("workspace"); // 被 workspace 同名覆盖
    expect(init.description).toBe("自定义的 init 覆盖内置");
    const review = snap.find((c) => c.name === "codereview")!;
    expect(review.argumentHint).toBe("<文件路径>");
    expect(review.source).toBe("global");
    // 排序：字典序
    expect([...names].sort()).toEqual(names);
  });

  test("无 cwd：仍列全局与内置，不扫工作区层", () => {
    resetCommandsCacheForTest();
    const snap = commandsSnapshot(undefined);
    expect(snap.map((c) => c.name)).toContain("init");
    expect(snap.map((c) => c.name)).toContain("gonly");
    // "hot" 只在工作区层（mtime 测试写的）：无 cwd 快照不该出现
    expect(snap.map((c) => c.name)).not.toContain("hot");
  });
});

describe("saveCommandDoc / deleteCommandDoc（管理页）", () => {
  test("保存工作区命令：落盘 frontmatter + 正文，展开即生效", async () => {
    await saveCommandDoc({
      scope: "workspace",
      name: "deploy",
      description: "部署到指定环境",
      argumentHint: "<env>",
      body: "Deploy the app to $ARGUMENTS.",
      cwd: workspace,
    });
    const snap = commandsSnapshot(workspace);
    const c = snap.find((x) => x.name === "deploy")!;
    expect(c.source).toBe("workspace");
    expect(c.description).toBe("部署到指定环境");
    expect(c.argumentHint).toBe("<env>");
    expect(expandCommand(workspace, "/deploy prod")).toBe("Deploy the app to prod.");
  });

  test("保留名拒绝：前端动作命令集合（与 composer SLASH_COMMANDS 同步）", async () => {
    for (const name of ["plan", "ask", "goal", "shell", "review"]) {
      await expect(
        saveCommandDoc({ scope: "workspace", name, body: "x", cwd: workspace }),
      ).rejects.toThrow("保留名");
    }
  });

  test("非法命令名拒绝", async () => {
    await expect(
      saveCommandDoc({ scope: "workspace", name: "1bad", body: "x", cwd: workspace }),
    ).rejects.toThrow("非法命令名");
    await expect(
      saveCommandDoc({ scope: "workspace", name: "has space", body: "x", cwd: workspace }),
    ).rejects.toThrow("非法命令名");
  });

  test("改名：replaceName 清掉旧文件", async () => {
    await saveCommandDoc({ scope: "workspace", name: "old-name", body: "x", cwd: workspace });
    await saveCommandDoc({
      scope: "workspace",
      name: "new-name",
      body: "x",
      cwd: workspace,
      replaceName: "old-name",
    });
    const names = commandsSnapshot(workspace).map((c) => c.name);
    expect(names).not.toContain("old-name");
    expect(names).toContain("new-name");
  });

  test("删除：移除文件；不存在时报错", async () => {
    await saveCommandDoc({ scope: "workspace", name: "del-me", body: "x", cwd: workspace });
    expect(commandsSnapshot(workspace).map((c) => c.name)).toContain("del-me");
    await deleteCommandDoc({ scope: "workspace", name: "del-me", cwd: workspace });
    expect(commandsSnapshot(workspace).map((c) => c.name)).not.toContain("del-me");
    await expect(
      deleteCommandDoc({ scope: "workspace", name: "del-me", cwd: workspace }),
    ).rejects.toThrow("不存在");
  });

  test("全局层保存：不落工作区目录", async () => {
    await saveCommandDoc({ scope: "global", name: "g-cmd", body: "global body" });
    expect(commandsSnapshot(undefined).find((c) => c.name === "g-cmd")?.source).toBe("global");
    await deleteCommandDoc({ scope: "global", name: "g-cmd" });
    expect(commandsSnapshot(undefined).map((c) => c.name)).not.toContain("g-cmd");
  });
});

describe("审查补丁回归（安全 + 图标）", () => {
  test("删除 name 过 NAME_RE：路径穿越形态拒绝", async () => {
    await expect(
      deleteCommandDoc({ scope: "workspace", name: "../evil", cwd: workspace }),
    ).rejects.toThrow("非法命令名");
    await expect(
      deleteCommandDoc({ scope: "global", name: "a/b" }),
    ).rejects.toThrow("非法命令名");
  });

  test("icon roundtrip：保存 → 清单携带；非法 icon（换行/冒号）被丢弃", async () => {
    await saveCommandDoc({
      scope: "workspace",
      name: "iconic",
      icon: "globe",
      body: "x",
      cwd: workspace,
    });
    expect(commandsSnapshot(workspace).find((c) => c.name === "iconic")?.icon).toBe("globe");
    await saveCommandDoc({
      scope: "workspace",
      name: "iconic2",
      icon: "bad\nvalue",
      body: "x",
      cwd: workspace,
    });
    expect(commandsSnapshot(workspace).find((c) => c.name === "iconic2")?.icon).toBeUndefined();
  });
});

describe("远程会话（skipWorkspace）", () => {
  test("skipWorkspace=true：工作区命令不展开，全局/内置照常", async () => {
    write(wsCmds, "remote-test-cmd", "workspace body");
    write(globalDir, "remote-global-cmd", "global body");
    resetCommandsCacheForTest();
    expect(expandCommand(workspace, "/remote-test-cmd", { skipWorkspace: true })).toBeNull();
    expect(expandCommand(workspace, "/remote-global-cmd", { skipWorkspace: true })).toBe(
      "global body",
    );
    expect(expandCommand(workspace, "/init", { skipWorkspace: true })).toContain("AGENTS.md");
    // 本地会话不受影响
    expect(expandCommand(workspace, "/remote-test-cmd")).toBe("workspace body");
  });
});

describe("expandUserCommandMessages（请求时展开，不改原消息）", () => {
  test("string 内容：/name 展开；原对象不变；非 user 角色不动", async () => {
    const { expandUserCommandMessages } = await import("../../src/commands/commands");
    const user = { role: "user", content: "/init 补测试约定", timestamp: 1 } as never;
    const assistant = { role: "assistant", content: "/init 不该动", timestamp: 2 } as never;
    const out = expandUserCommandMessages([user, assistant], workspace);
    // 本文件早先用例写过工作区 init 覆盖，展开命中它属正确语义：断言"已展开 + 参数保留"
    expect((out[0] as { content: string }).content).toContain("补测试约定");
    expect((out[0] as { content: string }).content).not.toBe("/init 补测试约定");
    expect((out[1] as { content: string }).content).toBe("/init 不该动");
    // 原消息未变
    expect((user as { content: string }).content).toBe("/init 补测试约定");
  });

  test("数组内容（图 + 文本）：文本块展开，图片块保留", async () => {
    const { expandUserCommandMessages } = await import("../../src/commands/commands");
    const user = {
      role: "user",
      content: [
        { type: "text", text: "/init" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ],
      timestamp: 1,
    } as never;
    const out = expandUserCommandMessages([user], workspace);
    const blocks = (out[0] as { content: { type: string; text?: string }[] }).content;
    expect(blocks[0].text).not.toBe("/init"); // 已展开（命中工作区覆盖或内置）
    expect(blocks[1]).toMatchObject({ type: "image", data: "abc" });
  });

  test("普通文本与未知命令原样返回同一个对象", () => {
    const plain = { role: "user", content: "你好", timestamp: 1 } as never;
    const unknown = { role: "user", content: "/nope x", timestamp: 2 } as never;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { expandUserCommandMessages } = require("../../src/commands/commands") as typeof import("../../src/commands/commands");
    const out = expandUserCommandMessages([plain, unknown], workspace);
    expect(out[0]).toBe(plain);
    expect(out[1]).toBe(unknown);
  });
});

describe("芯片形态用户消息（请求时还原）", () => {
  test("chip 原文 → 展开为模板；参数保留", async () => {
    const { expandUserCommandMessages } = await import("../../src/commands/commands");
    const chip = ":command[/init]{name=command:init} 补测试约定";
    const user = { role: "user", content: chip, timestamp: 1 } as never;
    const out = expandUserCommandMessages([user], workspace);
    const text = (out[0] as { content: string }).content;
    expect(text).not.toContain(":command[");
    expect(text).toContain("补测试约定");
    // 原消息保持芯片原文（气泡渲染芯片、编辑重发拿回芯片）
    expect((user as { content: string }).content).toBe(chip);
  });
});
