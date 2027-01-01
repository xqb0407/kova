import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, openSync, readSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cancelTool,
  configureReadStateStore,
  configureToolOutputDir,
  disposeLocalHost,
  handleTool,
  setReadStateCapForTests,
} from "../../src/local-host/tool-exec";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kova-local-host-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  disposeLocalHost();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function call(name: string, dir: string, params: Record<string, unknown>) {
  return (await handleTool(`${name}-${Math.random()}`, {
    name,
    cwd: dir,
    params,
  })) as Record<string, unknown> & { output?: string };
}

describe("local-host read/write/edit", () => {
  test("新文件可直接 write，且写入后可再次覆盖", async () => {
    const dir = tempDir();
    const first = await call("write", dir, { file_path: "a.txt", content: "one" });
    expect(first.output).toContain("Wrote 3 bytes");
    const second = await call("write", dir, { file_path: "a.txt", content: "two" });
    expect(second.output).toContain("Wrote 3 bytes");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("two");
  });

  test("外部创建的已存在文件未 read 就 write 被拒绝", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "b.txt"), "outside");
    await expect(call("write", dir, { file_path: "b.txt", content: "next" })).rejects.toThrow(
      /read it first/,
    );
  });

  test("未 read 直接 edit 被拒绝；bash cat 回填后可 edit", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "unread.txt"), "hello world");
    await expect(
      call("edit", dir, { file_path: "unread.txt", edits: [{ oldText: "hello", newText: "hi" }] }),
    ).rejects.toThrow(/read it first/);
    await call("bash", dir, { command: "cat unread.txt" });
    const single = await call("edit", dir, {
      file_path: "unread.txt",
      edits: [{ oldText: "hello", newText: "hi" }],
    });
    expect(single.output).toContain("Replaced 1 occurrence");
    expect(readFileSync(join(dir, "unread.txt"), "utf8")).toBe("hi world");
  });

  test("bash 读命令回填：head / tail / sed -n / grep 后均可 edit", async () => {
    const dir = tempDir();
    const cases: Array<{ file: string; content: string; command: string }> = [
      { file: "h.txt", content: "one\ntwo\nthree\n", command: "head -n 2 h.txt" },
      { file: "t.txt", content: "one\ntwo\nthree\n", command: "tail -n 2 t.txt" },
      { file: "s.txt", content: "one\ntwo\nthree\n", command: "sed -n '2,3p' s.txt" },
      { file: "g.txt", content: "needle\nother\n", command: "grep needle g.txt" },
    ];
    for (const item of cases) {
      writeFileSync(join(dir, item.file), item.content);
      const bash = await call("bash", dir, { command: item.command });
      expect(String(bash.output)).not.toContain("[exit code:");
      const edited = await call("edit", dir, {
        file_path: item.file,
        edits: [{ oldText: item.file === "g.txt" ? "needle" : "two", newText: "changed" }],
      });
      expect(edited.output).toContain("Replaced 1 occurrence");
    }
  });

  test("Bash 读命令回填拒绝复杂或不安全形态", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "b.txt"), "b\n");
    const commands = [
      "cat a.txt | head -n 1",
      "cat a.txt > out.txt",
      'cat "$TARGET"',
      "cat a.txt b.txt",
      "sed -i 's/a/b/' a.txt",
      "grep missing a.txt",
      "head -n 0 a.txt",
      "echo a.txt",
    ];
    for (let i = 0; i < commands.length; i += 1) {
      writeFileSync(join(dir, `n${i}.txt`), "a\n");
      const command = commands[i]!.replaceAll("a.txt", `n${i}.txt`);
      await call("bash", dir, { command });
      await expect(
        call("edit", dir, {
          file_path: `n${i}.txt`,
          edits: [{ oldText: "a", newText: "b" }],
        }),
      ).rejects.toThrow(/read it first/);
    }
  });

  test("bash 输出截断时不回填 read-state", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "big.txt"), "x".repeat(40_000));
    await call("bash", dir, { command: "cat big.txt" });
    await expect(call("write", dir, { file_path: "big.txt", content: "next" })).rejects.toThrow(
      /read it first/,
    );
  });

  test("read 后文件被外部改动：要求重读，重读后可 edit", async () => {
    const dir = tempDir();
    const file = join(dir, "stale-edit.txt");
    writeFileSync(file, "old line\n");
    await call("read", dir, { file_path: "stale-edit.txt" });
    writeFileSync(file, "new line\n");
    await expect(
      call("edit", dir, {
        file_path: "stale-edit.txt",
        edits: [{ oldText: "new line", newText: "edited" }],
      }),
    ).rejects.toThrow(/it changed since you last read it/);
    await call("read", dir, { file_path: "stale-edit.txt" });
    const result = await call("edit", dir, {
      file_path: "stale-edit.txt",
      edits: [{ oldText: "new line", newText: "edited" }],
    });
    expect(result.output).toContain("Replaced 1 occurrence");
    expect(readFileSync(file, "utf8")).toBe("edited\n");
  });

  test("read 后 write 成功；重复全文 read 返回 wasted call", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "c.txt"), "line1\nline2");
    const read = await call("read", dir, { file_path: "c.txt" });
    expect(read.output).toContain("1\tline1");
    const again = await call("read", dir, { file_path: "c.txt" });
    expect(again.output).toContain("Wasted call");
    const write = await call("write", dir, { file_path: "c.txt", content: "changed" });
    expect(write.output).toContain("Wrote 7 bytes");
  });

  test("路径写法不同仍共享 read-state：相对 read + 带 .. 的绝对 read 命中 Wasted call", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "c-alt.txt"), "same content");
    await call("read", dir, { file_path: "c-alt.txt" });
    const alt = `${join(dir, "sub")}/../c-alt.txt`;
    const result = await call("read", dir, { file_path: alt });
    expect(result.output).toContain("Wasted call");
  });

  test("symlink 别名与真实路径共享 read-state（Wasted call）", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    writeFileSync(join(dir, "real.txt"), "same content");
    symlinkSync("real.txt", join(dir, "alias.txt"));
    await call("read", dir, { file_path: "real.txt" });
    const result = await call("read", dir, { file_path: "alias.txt" });
    expect(result.output).toContain("Wasted call");
  });

  test("edit / write 后重读返回正文，不命中 Wasted call", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "dedupe-edit.txt"), "before\n");
    await call("read", dir, { file_path: "dedupe-edit.txt" });
    await call("edit", dir, {
      file_path: "dedupe-edit.txt",
      edits: [{ oldText: "before", newText: "after" }],
    });
    const afterEdit = await call("read", dir, { file_path: "dedupe-edit.txt" });
    expect(afterEdit.output).toContain("1\tafter");
    expect(afterEdit.output).not.toContain("Wasted call");
    await call("write", dir, { file_path: "dedupe-edit.txt", content: "rewritten\n" });
    const afterWrite = await call("read", dir, { file_path: "dedupe-edit.txt" });
    expect(afterWrite.output).toContain("1\trewritten");
    expect(afterWrite.output).not.toContain("Wasted call");
  });

  test("局部 read 后完整 read 返回正文（视图不同不参与去重）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "dedupe-range.txt"), "one\ntwo\nthree\n");
    await call("read", dir, { file_path: "dedupe-range.txt", offset: 2, limit: 1 });
    const full = await call("read", dir, { file_path: "dedupe-range.txt" });
    expect(full.output).toContain("1\tone");
    expect(full.output).toContain("3\tthree");
    expect(full.output).not.toContain("Wasted call");
  });

  test("read 返回被截断时不参与去重：再次 read 返回正文", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "e-trunc.txt"), "x".repeat(100_000));
    const read = await call("read", dir, { file_path: "e-trunc.txt" });
    expect(read.output).toContain("truncated");
    const again = await call("read", dir, { file_path: "e-trunc.txt" });
    expect(again.output).toContain("truncated");
    expect(again.output).not.toContain("Wasted call");
  });

  test("截断的 read 不能作为写前已读依据，按范围重读后可 edit", async () => {
    const dir = tempDir();
    const lines = Array.from({ length: 12_000 }, (_, i) => `line ${i}`);
    writeFileSync(join(dir, "big-range.txt"), lines.join("\n"));
    const full = await call("read", dir, { file_path: "big-range.txt" });
    expect(full.output).toContain("truncated");
    await expect(
      call("edit", dir, {
        file_path: "big-range.txt",
        edits: [{ oldText: "line 0\nline 1", newText: "changed 0\nchanged 1" }],
      }),
    ).rejects.toThrow(/truncated[\s\S]*offset\/limit/);
    await call("read", dir, { file_path: "big-range.txt", offset: 1, limit: 2 });
    const edited = await call("edit", dir, {
      file_path: "big-range.txt",
      edits: [{ oldText: "line 0\nline 1", newText: "changed 0\nchanged 1" }],
    });
    expect(edited.output).toContain("Replaced 1 occurrence");
    expect(readFileSync(join(dir, "big-range.txt"), "utf8")).toContain("changed 0\nchanged 1");
  });

  test("截断的整读不顶掉已登记的可用视图（读一页→再整读仍可 edit）", async () => {
    const dir = tempDir();
    const lines = Array.from({ length: 12_000 }, (_, i) => `line ${i}`);
    writeFileSync(join(dir, "big-keep.txt"), lines.join("\n"));
    await call("read", dir, { file_path: "big-keep.txt" });
    await call("read", dir, { file_path: "big-keep.txt", offset: 1, limit: 2 });
    // 再整读一次（必然又被截断）：不能把上一步登记的可用视图顶掉
    const again = await call("read", dir, { file_path: "big-keep.txt" });
    expect(again.output).toContain("truncated");
    const edited = await call("edit", dir, {
      file_path: "big-keep.txt",
      edits: [{ oldText: "line 0\nline 1", newText: "changed 0\nchanged 1" }],
    });
    expect(edited.output).toContain("Replaced 1 occurrence");
  });

  test("read-state 落盘：重启（重新加载 store）后不用重读即可 edit；文件改过仍要求重读", async () => {
    const dir = tempDir();
    const store = join(dir, "read-state.json");
    writeFileSync(join(dir, "persist.txt"), "hello world");
    configureReadStateStore(store);
    await call("read", dir, { file_path: "persist.txt" });
    // 模拟进程重启：dispose 清空内存并解绑 store，再配一次同一份落盘文件
    disposeLocalHost();
    configureReadStateStore(store);
    const edited = await call("edit", dir, {
      file_path: "persist.txt",
      edits: [{ oldText: "hello", newText: "hi" }],
    });
    expect(edited.output).toContain("Replaced 1 occurrence");
    // 再重启，期间文件被外部改过 → 哈希对不上，仍然要求重读
    disposeLocalHost();
    configureReadStateStore(store);
    writeFileSync(join(dir, "persist.txt"), "hi world, edited elsewhere");
    await expect(
      call("edit", dir, {
        file_path: "persist.txt",
        edits: [{ oldText: "hi world", newText: "bye" }],
      }),
    ).rejects.toThrow(/changed since you last read it/);
  });

  test("edit 精确替换且 replace_all 生效", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "d.txt"), "foo bar foo");
    await call("read", dir, { file_path: "d.txt" });
    await expect(
      call("edit", dir, { file_path: "d.txt", old_string: "foo", new_string: "baz" }),
    ).rejects.toThrow(/Found 2 candidate blocks/);
    const result = await call("edit", dir, {
      file_path: "d.txt",
      old_string: "foo",
      new_string: "baz",
      replace_all: true,
    });
    expect(result.output).toContain("Replaced 2 occurrence");
    expect(readFileSync(join(dir, "d.txt"), "utf8")).toBe("baz bar baz");
  });

  test("edit 降级匹配：行号前缀 old_string 命中并回写干净内容", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "f.txt"), "function a() {\n  return 1;\n}\n");
    await call("read", dir, { file_path: "f.txt" });
    // 模型把 read 输出（N\t 行号）原样当 old_string 贴回来
    const result = await call("edit", dir, {
      file_path: "f.txt",
      old_string: "1\tfunction a() {\n2\t  return 1;\n3\t}",
      new_string: "function a() {\n  return 42;\n}",
    });
    expect(result.output).toContain("matched via line_number_prefix_stripped");
    expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("function a() {\n  return 42;\n}\n");
  });

  test("edit 降级匹配：缩进偏差命中且 not_found 文案给出恢复指引", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "g.ts"), "if (x) {\n    deep();\n}\n");
    await call("read", dir, { file_path: "g.ts" });

    // 缩进偏差（4 空格文件 vs 2 空格 old_string）→ line_trimmed 命中
    const ok = await call("edit", dir, {
      file_path: "g.ts",
      old_string: "if (x) {\n  deep();\n}",
      new_string: "if (x) {\n    deep();\n    done();\n}",
    });
    expect(ok.output).toContain("Replaced 1 occurrence");
    expect(ok.output).toContain("matched via");
    expect(readFileSync(join(dir, "g.ts"), "utf8")).toBe("if (x) {\n    deep();\n    done();\n}\n");

    // 彻底不存在的内容 → 自愈式 not_found
    writeFileSync(join(dir, "g.ts"), "if (x) {\n    deep();\n}\n");
    await call("read", dir, { file_path: "g.ts" });
    await expect(
      call("edit", dir, { file_path: "g.ts", old_string: "no such content", new_string: "x" }),
    ).rejects.toThrow(/Re-read the file with read/);
  });

  test("edit CRLF 文件：宽匹配命中且不引入混合行尾", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "crlf.txt"), "alpha\r\nbeta\r\ngamma\r\n");
    await call("read", dir, { file_path: "crlf.txt" });
    const result = await call("edit", dir, {
      file_path: "crlf.txt",
      old_string: "alpha\nbeta",
      new_string: "alpha\nbeta2",
    });
    expect(result.output).toContain("matched via");
    expect(readFileSync(join(dir, "crlf.txt"), "utf8")).toBe("alpha\r\nbeta2\r\ngamma\r\n");
  });

  test("bash 被信号杀死不谎报 timeout（#11613 同类文案矛盾）", async () => {
    const dir = tempDir();
    const result = await call("bash", dir, { command: "kill -TERM $$" });
    expect(String(result.output)).not.toContain("timeout after");
    expect(String(result.output)).toContain("terminated by signal");
  });

  test("write/edit 拒绝 symlink 越界（写根审批不可被词法路径绕过）", async () => {
    const dir = tempDir();
    const outside = mkdtempSync(join(tmpdir(), "kova-symlink-out-"));
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(outsideFile, "top secret");
    symlinkSync(outsideFile, join(dir, "link.txt"));

    // 写穿 symlink → 拒绝，且真实目标内容不变
    await expect(
      call("write", dir, { file_path: "link.txt", content: "hacked" }),
    ).rejects.toThrow(/refused/);
    expect(readFileSync(outsideFile, "utf8")).toBe("top secret");

    // edit 同样拒绝
    await call("read", dir, { file_path: "link.txt" });
    await expect(
      call("edit", dir, { file_path: "link.txt", old_string: "top", new_string: "no" }),
    ).rejects.toThrow(/refused/);
    expect(readFileSync(outsideFile, "utf8")).toBe("top secret");

    // 目录型 symlink：沿它创建新文件同样拒绝
    symlinkSync(outside, join(dir, "dirlink"));
    await expect(
      call("write", dir, { file_path: "dirlink/evil.txt", content: "x" }),
    ).rejects.toThrow(/refused/);
    rmSync(outside, { recursive: true, force: true });
  });

  test("对抗回归：词法路径在区外的写入不做 symlink 判定（/tmp 脚本是合法路径）", async () => {
    const dir = tempDir();
    const outside = mkdtempSync(join(tmpdir(), "kova-outside-write-"));
    const target = join(outside, "script.sh");
    // 绝对路径区外写入（write 工具文案明示的合法路径）必须照常工作
    const result = await call("write", dir, { file_path: target, content: "echo hi" });
    expect(String(result.output)).toContain("Wrote");
    expect(readFileSync(target, "utf8")).toBe("echo hi");
    rmSync(outside, { recursive: true, force: true });
  });

  test("edit exact 成功路径输出格式不变（回归守护）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "h.txt"), "hello world");
    await call("read", dir, { file_path: "h.txt" });
    const result = await call("edit", dir, {
      file_path: "h.txt",
      old_string: "world",
      new_string: "kova",
    });
    expect(result.output).toBe(
      `Replaced 1 occurrence(s) in h.txt (file state is current in your context — no need to Read it back)`,
    );
    expect(result.output).not.toContain("matched via");
  });

  test("write append 模式追加内容", async () => {
    const dir = tempDir();
    await call("write", dir, { file_path: "e.txt", content: "a" });
    await call("write", dir, { file_path: "e.txt", content: "b", mode: "append" });
    expect(readFileSync(join(dir, "e.txt"), "utf8")).toBe("ab");
  });

  test("JSON 文件写入非法内容被拒绝", async () => {
    const dir = tempDir();
    await expect(
      call("write", dir, { file_path: "x.json", content: "{oops" }),
    ).rejects.toThrow(/valid JSON/);
  });

  test("read 图片返回 base64 与 mimeType", async () => {
    const dir = tempDir();
    // 1x1 png
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    writeFileSync(join(dir, "p.png"), png);
    const result = await call("read", dir, { file_path: "p.png" });
    expect(result.mimeType).toBe("image/png");
    expect(result.base64).toBe(png.toString("base64"));
    expect(result.output).toContain("Image attached");
  });
});

describe("local-host bash/task/http", () => {
  test("bash 返回 stdout 与退出码，非零退出不抛错", async () => {
    const dir = tempDir();
    const ok = await call("bash", dir, { command: "echo hello" });
    expect(ok.output).toContain("hello");
    expect(ok.exitCode).toBe(0);
    const fail = await call("bash", dir, { command: "exit 7" });
    expect(fail.exitCode).toBe(7);
    expect(fail.output).toContain("exit code: 7");
  });

  test("bash 退出码 1 且无输出：给 no matches 语义，不冒充执行失败", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), "hello\n");
    const miss = await call("bash", dir, { command: "grep -n needlex a.txt" });
    expect(miss.exitCode).toBe(1);
    expect(String(miss.output)).toContain("no stdout");
    expect(String(miss.output)).toContain("no matches");
    // 失败标记本身不能改形状：面板/子代理/脚本靠 `[exit code: 1]` 判定失败
    expect(String(miss.output)).toContain("[exit code: 1]");
    // 其它非零码保持原文案，不把真正的失败说成「没搜到」
    const hard = await call("bash", dir, { command: "exit 2" });
    expect(String(hard.output)).toContain("exit code: 2");
    expect(String(hard.output)).not.toContain("no stdout");
  });

  test("bash runInBackground 返回 taskId，task_output/task_stop 可用", async () => {
    const dir = tempDir();
    const started = await call("bash", dir, {
      command: "echo bg-output; sleep 5",
      runInBackground: true,
    });
    const taskId = Number(started.taskId);
    expect(taskId).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 300));
    const out = await call("task_output", dir, { taskId });
    expect(String(out.output)).toContain("bg-output");
    const stopped = await call("task_stop", dir, { taskId });
    expect(String(stopped.output)).toContain("killed");
  });

  test("不传 timeout：走默认短 yield 窗口，到点自动转后台", async () => {
    const dir = tempDir();
    const previous = process.env.PI_BASH_YIELD_MS;
    process.env.PI_BASH_YIELD_MS = "200";
    try {
      const started = Date.now();
      const result = await call("bash", dir, { command: "sleep 3 && echo done" });
      expect(Date.now() - started).toBeLessThan(2_000);
      const taskId = Number(result.taskId);
      expect(taskId).toBeGreaterThan(0);
      expect(result.running).toBe(true);
      expect(result.timedOut).toBe(true);
      expect(String(result.output)).toContain("still running after 200ms");
      expect(String(result.output)).not.toContain("timeout after");
      const stopped = await call("task_stop", dir, { taskId });
      expect(String(stopped.output)).toContain("killed");
    } finally {
      if (previous === undefined) delete process.env.PI_BASH_YIELD_MS;
      else process.env.PI_BASH_YIELD_MS = previous;
    }
  });

  test("显式 timeout 覆盖默认 yield 窗口：本轮多等直接拿完整结果", async () => {
    const dir = tempDir();
    const previous = process.env.PI_BASH_YIELD_MS;
    process.env.PI_BASH_YIELD_MS = "150";
    try {
      const result = await call("bash", dir, {
        command: "sleep 0.4 && echo done",
        timeout: 2_000,
      });
      expect(String(result.output)).toContain("done");
      expect(result.exitCode).toBe(0);
      expect(result.taskId).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.PI_BASH_YIELD_MS;
      else process.env.PI_BASH_YIELD_MS = previous;
    }
  });

  test("task_output waitMs：等到任务退出立即返回；超时仍返回 running", async () => {
    const dir = tempDir();
    const quick = await call("bash", dir, {
      command: "sleep 0.35 && echo finished",
      runInBackground: true,
    });
    const quickId = Number(quick.taskId);
    const waited = await call("task_output", dir, { taskId: quickId, waitMs: 2_000 });
    expect(waited.running).toBe(false);
    expect(waited.exitCode).toBe(0);
    expect(String(waited.output)).toContain("finished");
    expect(String(waited.output)).toContain("exited cleanly");

    const long = await call("bash", dir, {
      command: "sleep 3",
      runInBackground: true,
    });
    const longId = Number(long.taskId);
    const began = Date.now();
    const snapshot = await call("task_output", dir, { taskId: longId, waitMs: 150 });
    expect(snapshot.running).toBe(true);
    expect(Date.now() - began).toBeGreaterThanOrEqual(100);
    // 等待期间被取消：循环及时退出，不空等满 5s
    const cancelStarted = Date.now();
    const pending = handleTool("lh-wait-cancel", {
      name: "task_output",
      cwd: dir,
      params: { taskId: longId, waitMs: 5_000 },
    }) as Promise<{ running: boolean }>;
    setTimeout(() => cancelTool("lh-wait-cancel"), 80);
    const cancelledSnapshot = await pending;
    expect(cancelledSnapshot.running).toBe(true);
    expect(Date.now() - cancelStarted).toBeLessThan(1_500);
    const stopped = await call("task_stop", dir, { taskId: longId });
    expect(String(stopped.output)).toContain("killed");
  });

  test("http 返回文本响应与状态", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("pong", { headers: { "content-type": "text/plain" } });
      },
    });
    try {
      const dir = tempDir();
      const result = await call("http", dir, {
        url: `http://127.0.0.1:${server.port}/`,
        method: "GET",
      });
      expect(result.output).toBe("pong");
      expect(result.status).toBe(200);
      expect(result.ok).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("screenshot 在 ACP 模式明确报错", async () => {
    const dir = tempDir();
    await expect(call("screenshot", dir, {})).rejects.toThrow(/not available in ACP/);
  });
});

describe("local-host read 的 offset 防护", () => {
  test("offset 越过 EOF：显式报错而非空串", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb\nc");
    const result = (await call("read", dir, { file_path: "lines.txt", offset: 10 })) as {
      output: string;
      totalLines: number;
    };
    expect(result.output).toContain("beyond EOF");
    expect(result.output).toContain("3 total lines");
    expect(result.totalLines).toBe(3);
  });

  test("offset 恰好等于总行数：返回最后一行（不误判越界）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb\nc");
    const result = (await call("read", dir, { file_path: "lines.txt", offset: 3 })) as {
      output: string;
    };
    expect(result.output).toContain("3\tc");
    expect(result.output).not.toContain("beyond EOF");
  });

  test("offset 非法值回落 1（NaN 不再给空结果）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb");
    const result = (await call("read", dir, { file_path: "lines.txt", offset: "abc" })) as {
      output: string;
    };
    expect(result.output).toContain("1\ta");
  });
});

describe("local-host read-state LRU 驱逐", () => {
  test("容量驱逐下热点文件靠『最近使用』存活，其它文件按序挤出", async () => {
    setReadStateCapForTests(8);
    try {
      const dir = tempDir();
      writeFileSync(join(dir, "hot.txt"), "v1");
      await call("read", dir, { file_path: "hot.txt" });
      for (let i = 0; i < 7; i += 1) {
        writeFileSync(join(dir, `fill-${i}.txt`), `fill ${i}`);
        await call("read", dir, { file_path: `fill-${i}.txt` });
      }
      for (let i = 0; i < 12; i += 1) {
        writeFileSync(join(dir, "hot.txt"), `v${i + 2}`);
        await call("read", dir, { file_path: "hot.txt" });
        writeFileSync(join(dir, `spill-${i}.txt`), `spill ${i}`);
        await call("read", dir, { file_path: `spill-${i}.txt` });
      }
      const hot = await call("read", dir, { file_path: "hot.txt" });
      expect(hot.output).toContain("Wasted call");
      const evicted = await call("read", dir, { file_path: "fill-0.txt" });
      expect(evicted.output).toContain("1\tfill 0");
      expect(evicted.output).not.toContain("Wasted call");
    } finally {
      setReadStateCapForTests(4096);
    }
  });

  test("未被刷新的旧文件被驱逐后：再次 read 返回正文而非 Wasted call", async () => {
    setReadStateCapForTests(4);
    try {
      const dir = tempDir();
      writeFileSync(join(dir, "stale.txt"), "old");
      await call("read", dir, { file_path: "stale.txt" });
      for (let i = 0; i < 4; i += 1) {
        await call("write", dir, { file_path: `later-${i}.txt`, content: `later ${i}` });
      }
      const result = await call("read", dir, { file_path: "stale.txt" });
      expect(result.output).toContain("1\told");
      expect(result.output).not.toContain("Wasted call");
    } finally {
      setReadStateCapForTests(4096);
    }
  });
});

describe("local-host read 的 limit 钳制", () => {
  test("limit 为 0/负数：钳到 1 行，不再静默返回空切片", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb\nc");
    for (const limit of [0, -3]) {
      const result = await call("read", dir, { file_path: "lines.txt", offset: 2, limit }) as {
        output: string;
      };
      expect(result.output).toContain("2\tb");
      expect(result.output).toContain("1 more lines");
    }
  });
});

describe("local-host bash 截断全量落盘（与宿主逐字同步段）", () => {
  test("截断时落盘并在 suffix 给出路径，文件含全量输出", async () => {
    const outDir = tempDir();
    configureToolOutputDir(outDir);
    const dir = tempDir();
    const result = await call("bash", dir, { command: "yes x | head -c 40000" });
    expect(result.truncated).toBe(true);
    const m = String(result.output).match(/Full output: (.+?) — read it for the full output/);
    expect(m).toBeTruthy();
    expect(readFileSync(m![1], "utf8")).toHaveLength(40000);
  });

  test("未截断不落盘", async () => {
    const outDir = tempDir();
    configureToolOutputDir(outDir);
    const dir = tempDir();
    const result = await call("bash", dir, { command: "echo hi" });
    expect(result.truncated).toBe(false);
    expect(result.fullOutputPath).toBeUndefined();
  });
});

describe("local-host edit 批量（与宿主逐字同步段）", () => {
  test("多成员整批替换成功", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "f.txt"), "aaa\nbbb\nccc\n");
    await call("read", dir, { file_path: "f.txt" });
    const result = await call("edit", dir, {
      file_path: "f.txt",
      edits: [
        { oldText: "aaa", newText: "AAA" },
        { oldText: "ccc", newText: "CCC" },
      ],
    });
    expect(result.output).toContain("Successfully replaced 2 block(s)");
    expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("AAA\nbbb\nCCC\n");
  });

  test("整批原子：未命中成员让原文保持原样", async () => {
    const dir = tempDir();
    const original = "aaa\nbbb\n";
    writeFileSync(join(dir, "f.txt"), original);
    await call("read", dir, { file_path: "f.txt" });
    await expect(
      call("edit", dir, {
        file_path: "f.txt",
        edits: [
          { oldText: "aaa", newText: "X" },
          { oldText: "zzz", newText: "Y" },
        ],
      }),
    ).rejects.toThrow(/no changes were written/);
    expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe(original);
  });
});

describe("local-host write/edit 原子写（与宿主逐字同步段）", () => {
  const tmpLeftovers = (dir: string) => readdirSync(dir).filter((name) => name.includes(".tmp-"));
  const mode = (path: string) => statSync(path).mode & 0o777;

  test("edit 改一行：可执行位保留，目录无临时文件残留", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "run.sh"), "#!/bin/sh\\necho v1\\n");
    chmodSync(join(dir, "run.sh"), 0o755);
    await call("read", dir, { file_path: "run.sh" });
    await call("edit", dir, { file_path: "run.sh", old_string: "echo v1", new_string: "echo v2" });
    expect(readFileSync(join(dir, "run.sh"), "utf8")).toBe("#!/bin/sh\\necho v2\\n");
    expect(mode(join(dir, "run.sh"))).toBe(0o755);
    expect(tmpLeftovers(dir)).toEqual([]);
  });

  test("write 覆盖已有文件保留权限；新文件正常落盘", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "secret.txt"), "old");
    chmodSync(join(dir, "secret.txt"), 0o600);
    await call("read", dir, { file_path: "secret.txt" });
    await call("write", dir, { file_path: "secret.txt", content: "new" });
    expect(readFileSync(join(dir, "secret.txt"), "utf8")).toBe("new");
    expect(mode(join(dir, "secret.txt"))).toBe(0o600);

    await call("write", dir, { file_path: "fresh.txt", content: "fresh" });
    expect(readFileSync(join(dir, "fresh.txt"), "utf8")).toBe("fresh");
    expect(tmpLeftovers(dir)).toEqual([]);
  });

  test("目标是工作区内的符号链接：写到真实文件，链接保持为链接", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "real.txt"), "alpha beta");
    symlinkSync("real.txt", join(dir, "link.txt"));
    await call("read", dir, { file_path: "link.txt" });
    await call("edit", dir, { file_path: "link.txt", old_string: "beta", new_string: "gamma" });
    expect(readFileSync(join(dir, "real.txt"), "utf8")).toBe("alpha gamma");
    expect(lstatSync(join(dir, "link.txt")).isSymbolicLink()).toBe(true);
    expect(tmpLeftovers(dir)).toEqual([]);
  });

  test("悬空符号链接指向工作区内：write 沿链接创建目标", async () => {
    const dir = tempDir();
    symlinkSync("created.txt", join(dir, "dangling.txt"));
    await call("write", dir, { file_path: "dangling.txt", content: "via link" });
    expect(readFileSync(join(dir, "created.txt"), "utf8")).toBe("via link");
    expect(lstatSync(join(dir, "dangling.txt")).isSymbolicLink()).toBe(true);
  });

  test("多硬链接：原地写，所有链接同步更新（旧行为）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), "one");
    linkSync(join(dir, "a.txt"), join(dir, "b.txt"));
    await call("read", dir, { file_path: "a.txt" });
    await call("edit", dir, { file_path: "a.txt", old_string: "one", new_string: "two" });
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("two");
    expect(tmpLeftovers(dir)).toEqual([]);
  });

  test("目标是目录：原地写报错，不产生临时文件", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sub"));
    await expect(call("write", dir, { file_path: "sub", content: "x" })).rejects.toThrow(/failed to write/);
    expect(statSync(join(dir, "sub")).isDirectory()).toBe(true);
    expect(tmpLeftovers(dir)).toEqual([]);
  });

  test("目录不可写但文件可写：退回原地写，不因建不出临时文件而失败", async () => {
    if (process.getuid?.() === 0) return; // root 不受目录权限约束
    const dir = tempDir();
    const file = join(dir, "ro.txt");
    writeFileSync(file, "before");
    chmodSync(dir, 0o500);
    try {
      await call("read", dir, { file_path: "ro.txt" });
      const result = await call("edit", dir, { file_path: "ro.txt", old_string: "before", new_string: "after" });
      expect(result.output).toContain("Replaced 1 occurrence");
      expect(readFileSync(file, "utf8")).toBe("after");
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("local-host 原子写回归：写到一半失败（与宿主逐字同步段）", () => {
  const TOOL_EXEC_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "local-host", "tool-exec.ts");

  test("写到一半失败（进程文件大小上限）：目标文件保持完整旧内容", async () => {
    if (process.platform === "win32") return; // ulimit -f 是 POSIX 机制
    const dir = tempDir();
    const file = join(dir, "big.ts");
    // 约 48KB：小于 read 的 64KB 输出上限（不触发截断、可正常通过读守卫），
    // 又超过下面给子进程设的写入上限（ulimit -f 40，约 40KB）
    const content = "// padding line to push the file past the write limit\n".repeat(900) + "export const target = 1;\n";
    writeFileSync(file, content);
    // 子进程走真实 handleTool（read → edit）。直接覆盖写在这里会先把原文件截空再写到超限，
    // 目标只剩半截；原子写只损坏临时文件，目标分毫未动
    const child = join(dir, "child.ts");
    writeFileSync(
      child,
      [
        `const { handleTool } = await import(${JSON.stringify(TOOL_EXEC_SRC)});`,
        `const cwd = ${JSON.stringify(dir)};`,
        `await handleTool("r", { name: "read", cwd, params: { file_path: "big.ts" } });`,
        `await handleTool("e", { name: "edit", cwd, params: { file_path: "big.ts", old_string: "export const target = 1;", new_string: "export const target = 2;" } });`,
      ].join("\n"),
    );
    const res = spawnSync("/bin/sh", ["-c", 'ulimit -f 40; exec "$1" "$2"', "sh", process.execPath, child], {
      env: { ...process.env, KOVA_DATA_DIR: dir },
    });
    expect(String(res.stderr)).toContain("failed to write big.ts"); // 子进程确实跑到了写入并超限失败
    expect(res.status).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe(content); // 原文件分毫未动
    expect(readdirSync(dir).filter((name) => name.includes(".tmp-"))).toEqual([]); // 失败路径清理临时文件
  });
});

describe("local-host 非普通文件 / 超长文件名：退回原地写（与宿主逐字同步段）", () => {
  const tmpLeftovers = (dir: string) => readdirSync(dir).filter((name) => name.includes(".tmp-"));

  test("目标是 FIFO：原地写入管道，不把 FIFO 换成普通文件", async () => {
    const dir = tempDir();
    const fifo = join(dir, "pipe");
    try {
      execFileSync("mkfifo", [fifo]);
    } catch {
      return; // 无 mkfifo（非 POSIX 环境）
    }
    // 先开一个读端（O_RDWR|O_NONBLOCK 不会阻塞）：否则写端 open 会一直等到有读端
    const reader = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      await call("write", dir, { file_path: "pipe", content: "payload" });
      const buffer = Buffer.alloc(16);
      const read = readSync(reader, buffer, 0, 16, null);
      expect(buffer.subarray(0, read).toString()).toBe("payload"); // 数据真的进了管道
      expect(lstatSync(fifo).isFIFO()).toBe(true); // FIFO 还是 FIFO
      expect(tmpLeftovers(dir)).toEqual([]);
    } finally {
      closeSync(reader);
    }
  });

  test("目标是设备文件（/dev/null）：原地写，不建临时文件", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const result = await call("write", dir, { file_path: "/dev/null", content: "void" });
    expect(result.output).toContain("Wrote 4 bytes");
  });

  test("文件名接近长度上限：放不下 .tmp- 后缀时退回原地写", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const name = `${"x".repeat(251)}.txt`; // 255 字节
    try {
      writeFileSync(join(dir, name), ""); // 先确认本机文件系统接受这个长度，否则跳过
      rmSync(join(dir, name));
    } catch {
      return;
    }
    const result = await call("write", dir, { file_path: name, content: "long name" });
    expect(result.output).toContain("Wrote 9 bytes");
    expect(readFileSync(join(dir, name), "utf8")).toBe("long name");
    expect(tmpLeftovers(dir)).toEqual([]);
  });
});

describe("local-host 悬空符号链接越界守卫（与宿主逐字同步段）", () => {
  
  /** 返回拒绝文案；空串表示放行 */
  const refusal = async (dir: string, params: Record<string, unknown>) => {
    try {
      await call("write", dir, params);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };

  test("悬空符号链接指向工作区外：write 被拒绝，区外不被创建", async () => {
    const dir = tempDir();
    const outside = mkdtempSync(join(tmpdir(), "kova-dangling-out-"));
    try {
      // 目标是区外的绝对路径
      symlinkSync(join(outside, "escaped.txt"), join(dir, "dangling.txt"));
      expect(await refusal(dir, { file_path: "dangling.txt", content: "x" })).toMatch(/refused/);
      // 相对路径 ../ 逃出工作区
      symlinkSync(join("..", basename(outside), "rel.txt"), join(dir, "rel.txt"));
      expect(await refusal(dir, { file_path: "rel.txt", content: "x" })).toMatch(/refused/);
      // 悬空链接出现在路径中间：mkdir -p 会沿链接把目录建到区外
      symlinkSync(join(outside, "newdir"), join(dir, "dirlink"));
      expect(await refusal(dir, { file_path: join("dirlink", "deep", "file.txt"), content: "x" })).toMatch(/refused/);
      // append 模式同样拒绝
      expect(await refusal(dir, { file_path: "dangling.txt", content: "x", mode: "append" })).toMatch(/refused/);
      // 自指链接（环路）：拒绝，而不是死循环
      symlinkSync("loop.txt", join(dir, "loop.txt"));
      expect(await refusal(dir, { file_path: "loop.txt", content: "x" })).toMatch(/refused/);

      expect(readdirSync(outside)).toEqual([]); // 区外什么都没被创建
      expect(lstatSync(join(dir, "dangling.txt")).isSymbolicLink()).toBe(true); // 链接本身原样
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("悬空符号链接指向工作区内：照常沿链接创建目标", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "nested"));
    symlinkSync(join("nested", "created.txt"), join(dir, "ok.txt"));
    expect(await refusal(dir, { file_path: "ok.txt", content: "via link" })).toBe("");
    expect(readFileSync(join(dir, "nested", "created.txt"), "utf8")).toBe("via link");
  });
});
