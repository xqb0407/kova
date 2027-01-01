import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, openSync, readSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configureReadStateStore, configureToolOutputDir, handleTool, setReadStateCapForTests } from "../main/tool-exec";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kova-tool-exec-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeCall(id: string, dir: string, file: string, content: string) {
  return handleTool(id, {
    name: "write",
    cwd: dir,
    params: { file_path: file, content },
  }) as Promise<{ output: string }>;
}

describe("tool-exec write/read/edit 行为", () => {
  test("新文件 40KB 一次写入成功（宿主没有 16KB 输入上限）", async () => {
    const dir = tempDir();
    const content = "x".repeat(40_000);
    const result = await writeCall("w1", dir, "big.txt", content);
    expect(result.output).toContain("Wrote 40000 bytes");
    expect(readFileSync(join(dir, "big.txt"), "utf8")).toBe(content);
  });

  test("write 后再次覆盖写成功", async () => {
    const dir = tempDir();
    await writeCall("w1", dir, "a.txt", "first");
    const result = await writeCall("w2", dir, "a.txt", "second");
    expect(result.output).toContain("Wrote 6 bytes");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("second");
  });

  test("外部创建的已存在文件未 read 就被拒绝", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "b.txt"), "outside");
    let message = "";
    try {
      await writeCall("w1", dir, "b.txt", "next");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("read it first");
  });

  test("未 read 直接 edit / 批量 edit 都被拒绝；bash cat 回填后可 edit", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "unread.txt"), "hello world");
    let message = "";
    try {
      await handleTool("e1", {
        name: "edit",
        cwd: dir,
        params: { file_path: "unread.txt", edits: [{ oldText: "hello", newText: "hi" }] },
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("read it first");

    writeFileSync(join(dir, "batch-unread.txt"), "alpha\nbeta\ngamma\n");
    let batchMessage = "";
    try {
      await handleTool("e-batch", {
        name: "edit",
        cwd: dir,
        params: {
          file_path: "batch-unread.txt",
          edits: [
            { oldText: "alpha", newText: "ALPHA" },
            { oldText: "gamma", newText: "GAMMA" },
          ],
        },
      });
    } catch (err) {
      batchMessage = err instanceof Error ? err.message : String(err);
    }
    expect(batchMessage).toContain("read it first");

    // 保守识别的单文件 bash 读命令回填 read-state：cat 后可直接 edit
    await handleTool("b1", { name: "bash", cwd: dir, params: { command: "cat unread.txt" } });
    const result = (await handleTool("e2", {
      name: "edit",
      cwd: dir,
      params: { file_path: "unread.txt", edits: [{ oldText: "hello", newText: "hi" }] },
    })) as { output: string };
    expect(result.output).toContain("Replaced 1 occurrence");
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
      const bash = (await handleTool(`bash-${item.file}`, {
        name: "bash",
        cwd: dir,
        params: { command: item.command },
      })) as { output: string };
      expect(bash.output).not.toContain("[exit code:");
      const edited = (await handleTool(`edit-${item.file}`, {
        name: "edit",
        cwd: dir,
        params: {
          file_path: item.file,
          edits: [{ oldText: item.file === "g.txt" ? "needle" : "two", newText: "changed" }],
        },
      })) as { output: string };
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
      // 每条命令作用于独立文件，避免前面的副作用；命令里的 a.txt 不能命中时用真实文件名替换
      const command = commands[i]!.replaceAll("a.txt", `n${i}.txt`);
      await handleTool(`bash-neg-${i}`, { name: "bash", cwd: dir, params: { command } });
      let message = "";
      try {
        await handleTool(`edit-neg-${i}`, {
          name: "edit",
          cwd: dir,
          params: { file_path: `n${i}.txt`, edits: [{ oldText: "a", newText: "b" }] },
        });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("read it first");
    }
  });

  test("bash 输出截断时不回填 read-state", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "big.txt"), "x".repeat(40_000));
    await handleTool("b1", { name: "bash", cwd: dir, params: { command: "cat big.txt" } });
    let message = "";
    try {
      await writeCall("w1", dir, "big.txt", "next");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("read it first");
  });

  test("read 后文件被外部改动：要求重读，重读后可 edit", async () => {
    const dir = tempDir();
    const file = join(dir, "stale-edit.txt");
    writeFileSync(file, "old line\n");
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "stale-edit.txt" } });
    writeFileSync(file, "new line\n");
    let staleMessage = "";
    try {
      await handleTool("e1", {
        name: "edit",
        cwd: dir,
        params: { file_path: "stale-edit.txt", edits: [{ oldText: "new line", newText: "edited" }] },
      });
    } catch (err) {
      staleMessage = err instanceof Error ? err.message : String(err);
    }
    expect(staleMessage).toContain("it changed since you last read it");
    await handleTool("r2", { name: "read", cwd: dir, params: { file_path: "stale-edit.txt" } });
    const result = (await handleTool("e2", {
      name: "edit",
      cwd: dir,
      params: { file_path: "stale-edit.txt", edits: [{ oldText: "new line", newText: "edited" }] },
    })) as { output: string };
    expect(result.output).toContain("Replaced 1 occurrence");
    expect(readFileSync(file, "utf8")).toBe("edited\n");
  });

  test("read 之后写入成功", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "c.txt"), "outside");
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "c.txt" } });
    const result = await writeCall("w1", dir, "c.txt", "next");
    expect(result.output).toContain("Wrote 4 bytes");
  });

  test("路径写法不同仍共享 read-state：相对 read + 带 .. 的绝对 read 命中 Wasted call", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "c-alt.txt"), "same content");
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "c-alt.txt" } });
    const alt = `${join(dir, "sub")}/../c-alt.txt`;
    const result = (await handleTool("r2", {
      name: "read",
      cwd: dir,
      params: { file_path: alt },
    })) as { output: string };
    expect(result.output).toContain("Wasted call");
  });

  test("symlink 别名与真实路径共享 read-state（Wasted call）", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    writeFileSync(join(dir, "real.txt"), "same content");
    symlinkSync("real.txt", join(dir, "alias.txt"));
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "real.txt" } });
    const result = (await handleTool("r2", {
      name: "read",
      cwd: dir,
      params: { file_path: "alias.txt" },
    })) as { output: string };
    expect(result.output).toContain("Wasted call");
  });

  test("edit / write 后重读返回正文，不命中 Wasted call", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "dedupe-edit.txt"), "before\n");
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "dedupe-edit.txt" } });
    await handleTool("e1", {
      name: "edit",
      cwd: dir,
      params: { file_path: "dedupe-edit.txt", edits: [{ oldText: "before", newText: "after" }] },
    });
    const afterEdit = (await handleTool("r2", {
      name: "read",
      cwd: dir,
      params: { file_path: "dedupe-edit.txt" },
    })) as { output: string };
    expect(afterEdit.output).toContain("1\tafter");
    expect(afterEdit.output).not.toContain("Wasted call");
    await writeCall("w1", dir, "dedupe-edit.txt", "rewritten\n");
    const afterWrite = (await handleTool("r3", {
      name: "read",
      cwd: dir,
      params: { file_path: "dedupe-edit.txt" },
    })) as { output: string };
    expect(afterWrite.output).toContain("1\trewritten");
    expect(afterWrite.output).not.toContain("Wasted call");
  });

  test("局部 read 后完整 read 返回正文（视图不同不参与去重）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "dedupe-range.txt"), "one\ntwo\nthree\n");
    await handleTool("r1", {
      name: "read",
      cwd: dir,
      params: { file_path: "dedupe-range.txt", offset: 2, limit: 1 },
    });
    const full = (await handleTool("r2", {
      name: "read",
      cwd: dir,
      params: { file_path: "dedupe-range.txt" },
    })) as { output: string };
    expect(full.output).toContain("1\tone");
    expect(full.output).toContain("3\tthree");
    expect(full.output).not.toContain("Wasted call");
  });

  test("overwrite + append 分段写入成功", async () => {
    const dir = tempDir();
    await writeCall("w1", dir, "d.txt", "first");
    const result = (await handleTool("w2", {
      name: "write",
      cwd: dir,
      params: { file_path: "d.txt", content: "second", mode: "append" },
    })) as { output: string };
    expect(result.output).toContain("Appended 6 bytes");
    expect(readFileSync(join(dir, "d.txt"), "utf8")).toBe("firstsecond");
  });

  test("read 返回被截断时不参与去重：再次 read 返回正文", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "e.txt"), "x".repeat(100_000));
    const read = (await handleTool("r1", {
      name: "read",
      cwd: dir,
      params: { file_path: "e.txt" },
    })) as { output: string };
    expect(read.output).toContain("truncated");
    const again = (await handleTool("r2", {
      name: "read",
      cwd: dir,
      params: { file_path: "e.txt" },
    })) as { output: string };
    expect(again.output).toContain("truncated");
    expect(again.output).not.toContain("Wasted call");
  });

  test("截断的 read 不能作为写前已读依据，按范围重读后可 edit", async () => {
    const dir = tempDir();
    const lines = Array.from({ length: 12_000 }, (_, i) => `line ${i}`);
    writeFileSync(join(dir, "big-range.txt"), lines.join("\n"));
    const full = (await handleTool("r1", {
      name: "read",
      cwd: dir,
      params: { file_path: "big-range.txt" },
    })) as { output: string };
    expect(full.output).toContain("truncated");
    let message = "";
    try {
      await handleTool("e1", {
        name: "edit",
        cwd: dir,
        params: {
          file_path: "big-range.txt",
          edits: [{ oldText: "line 0\nline 1", newText: "changed 0\nchanged 1" }],
        },
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("truncated");
    expect(message).toContain("offset/limit");
    await handleTool("r2", {
      name: "read",
      cwd: dir,
      params: { file_path: "big-range.txt", offset: 1, limit: 2 },
    });
    const edited = (await handleTool("e2", {
      name: "edit",
      cwd: dir,
      params: {
        file_path: "big-range.txt",
        edits: [{ oldText: "line 0\nline 1", newText: "changed 0\nchanged 1" }],
      },
    })) as { output: string };
    expect(edited.output).toContain("Replaced 1 occurrence");
    expect(readFileSync(join(dir, "big-range.txt"), "utf8")).toContain("changed 0\nchanged 1");
  });

  test("截断的整读不顶掉已登记的可用视图（读一页→再整读仍可 edit）", async () => {
    const dir = tempDir();
    const lines = Array.from({ length: 12_000 }, (_, i) => `line ${i}`);
    writeFileSync(join(dir, "big-keep.txt"), lines.join("\n"));
    await handleTool("r1", {
      name: "read",
      cwd: dir,
      params: { file_path: "big-keep.txt" },
    });
    await handleTool("r2", {
      name: "read",
      cwd: dir,
      params: { file_path: "big-keep.txt", offset: 1, limit: 2 },
    });
    // 再整读一次（必然又被截断）：不能把上一步登记的可用视图顶掉
    const again = (await handleTool("r3", {
      name: "read",
      cwd: dir,
      params: { file_path: "big-keep.txt" },
    })) as { output: string };
    expect(again.output).toContain("truncated");
    const edited = (await handleTool("e1", {
      name: "edit",
      cwd: dir,
      params: {
        file_path: "big-keep.txt",
        edits: [{ oldText: "line 0\nline 1", newText: "changed 0\nchanged 1" }],
      },
    })) as { output: string };
    expect(edited.output).toContain("Replaced 1 occurrence");
  });

  test("read-state 落盘：重启（清空后重新加载 store）后不用重读即可 edit；文件改过仍要求重读", async () => {
    const dir = tempDir();
    const store = join(dir, "read-state.json");
    writeFileSync(join(dir, "persist.txt"), "hello world");
    configureReadStateStore(store);
    await handleTool("r1", {
      name: "read",
      cwd: dir,
      params: { file_path: "persist.txt" },
    });
    // 模拟进程重启：传 null 清空内存并解绑，再配同一份落盘（新进程加载）
    configureReadStateStore(null);
    configureReadStateStore(store);
    const edited = (await handleTool("e1", {
      name: "edit",
      cwd: dir,
      params: {
        file_path: "persist.txt",
        edits: [{ oldText: "hello", newText: "hi" }],
      },
    })) as { output: string };
    expect(edited.output).toContain("Replaced 1 occurrence");
    // 再重启，期间文件被外部改过 → 哈希对不上，仍然要求重读
    configureReadStateStore(null);
    configureReadStateStore(store);
    writeFileSync(join(dir, "persist.txt"), "hi world, edited elsewhere");
    let message = "";
    try {
      await handleTool("e2", {
        name: "edit",
        cwd: dir,
        params: {
          file_path: "persist.txt",
          edits: [{ oldText: "hi world", newText: "bye" }],
        },
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("changed since you last read it");
    configureReadStateStore(null);
  });
});

describe("tool-exec write append 的 JSON 校验", () => {
  test("append 校验的是“已有内容 + 追加”的最终结果", async () => {
    const dir = tempDir();
    await writeCall("w1", dir, "ok.json", '{"a":1}');
    const result = (await handleTool("w2", {
      name: "write",
      cwd: dir,
      params: { file_path: "ok.json", content: "\n", mode: "append" },
    })) as { output: string };
    expect(result.output).toContain("Appended 1 bytes");
    expect(JSON.parse(readFileSync(join(dir, "ok.json"), "utf8"))).toEqual({ a: 1 });
  });

  test("append 后不是合法 JSON：拒绝且不改动文件", async () => {
    const dir = tempDir();
    await writeCall("w1", dir, "bad.json", '{"a":1}');
    let message = "";
    try {
      await handleTool("w2", {
        name: "write",
        cwd: dir,
        params: { file_path: "bad.json", content: ",", mode: "append" },
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("not be valid JSON");
    expect(readFileSync(join(dir, "bad.json"), "utf8")).toBe('{"a":1}');
  });
});

describe("tool-exec read 的 offset 防护", () => {
  test("offset 越过 EOF：显式报错而非空串", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb\nc");
    const result = (await handleTool("r1", {
      name: "read",
      cwd: dir,
      params: { file_path: "lines.txt", offset: 10 },
    })) as { output: string; totalLines: number };
    expect(result.output).toContain("beyond EOF");
    expect(result.output).toContain("3 total lines");
    expect(result.totalLines).toBe(3);
  });

  test("offset 恰好等于总行数：返回最后一行（不误判越界）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb\nc");
    const result = (await handleTool("r2", {
      name: "read",
      cwd: dir,
      params: { file_path: "lines.txt", offset: 3 },
    })) as { output: string };
    expect(result.output).toContain("3\tc");
    expect(result.output).not.toContain("beyond EOF");
  });

  test("offset 非法值回落 1（NaN 不再给空结果）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb");
    const result = (await handleTool("r3", {
      name: "read",
      cwd: dir,
      params: { file_path: "lines.txt", offset: "abc" },
    })) as { output: string };
    expect(result.output).toContain("1\ta");
  });
});

describe("tool-exec 并行同名文件操作串行化", () => {
  test("同一批并行 edit 同一文件：两笔修改都生效，不互相覆盖", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "parallel.txt"), "line-a\nline-b\n", "utf8");
    const read = (await handleTool("pr1", {
      name: "read",
      cwd: dir,
      params: { file_path: "parallel.txt" },
    })) as { output: string };
    expect(read.output).toContain("line-a");
    await Promise.all([
      handleTool("pe1", {
        name: "edit",
        cwd: dir,
        params: {
          file_path: "parallel.txt",
          edits: [{ oldText: "line-a", newText: "line-A" }],
        },
      }),
      handleTool("pe2", {
        name: "edit",
        cwd: dir,
        params: {
          file_path: "parallel.txt",
          edits: [{ oldText: "line-b", newText: "line-B" }],
        },
      }),
    ]);
    expect(readFileSync(join(dir, "parallel.txt"), "utf8")).toBe("line-A\nline-B\n");
  });
});

describe("tool-exec read-state LRU 驱逐", () => {
  test("容量驱逐下热点文件靠『最近使用』存活，其它文件按序挤出", async () => {
    // 容量测试缝调到 8：真实驱动驱逐路径（4096 的生产容量无法在小测里触顶）
    setReadStateCapForTests(8);
    try {
      const dir = tempDir();
      const read = (id: string, file: string) =>
        handleTool(id, { name: "read", cwd: dir, params: { file_path: file } }) as Promise<{
          output: string;
        }>;
      writeFileSync(join(dir, "hot.txt"), "v1");
      await read("r-hot-0", "hot.txt");
      for (let i = 0; i < 7; i += 1) {
        writeFileSync(join(dir, `fill-${i}.txt`), `fill ${i}`);
        await read(`r-fill-${i}`, `fill-${i}.txt`);
      }
      // 热点内容变化后重新 read（recordContent 应把它移到队尾）+ 新条目进队触发驱逐
      for (let i = 0; i < 12; i += 1) {
        writeFileSync(join(dir, "hot.txt"), `v${i + 2}`);
        await read(`r-hot-${i}`, "hot.txt");
        writeFileSync(join(dir, `spill-${i}.txt`), `spill ${i}`);
        await read(`r-spill-${i}`, `spill-${i}.txt`);
      }
      // 热点仍在表里且是完整未截断的 Read → 再 read 命中 Wasted call
      const hot = await read("r-hot-final", "hot.txt");
      expect(hot.output).toContain("Wasted call");
      // 最老的填充文件已被挤出 → 再 read 返回正文
      const evicted = await read("r-fill-final", "fill-0.txt");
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
      await handleTool("r0", { name: "read", cwd: dir, params: { file_path: "stale.txt" } });
      // 4 个新条目把 stale.txt 挤出（它是最老的未刷新条目）
      for (let i = 0; i < 4; i += 1) {
        await handleTool(`b${i}`, {
          name: "write",
          cwd: dir,
          params: { file_path: `later-${i}.txt`, content: `later ${i}` },
        });
      }
      const result = (await handleTool("r1", {
        name: "read",
        cwd: dir,
        params: { file_path: "stale.txt" },
      })) as { output: string };
      expect(result.output).toContain("1\told");
      expect(result.output).not.toContain("Wasted call");
    } finally {
      setReadStateCapForTests(4096);
    }
  });
});

describe("tool-exec read 的 limit 钳制", () => {
  test("limit 为 0/负数：钳到 1 行，不再静默返回空切片", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb\nc");
    for (const limit of [0, -3]) {
      const result = (await handleTool(`l${limit}`, {
        name: "read",
        cwd: dir,
        params: { file_path: "lines.txt", offset: 2, limit },
      })) as { output: string };
      expect(result.output).toContain("2\tb");
      expect(result.output).toContain("1 more lines");
    }
  });
});

describe("tool-exec bash 截断全量落盘", () => {
  test("截断时落盘并在 suffix 给出路径，文件含全量输出", async () => {
    const dir = tempDir();
    const outDir = tempDir();
    configureToolOutputDir(outDir);
    const result = (await handleTool("bash-big", {
      name: "bash",
      cwd: dir,
      params: { command: "yes x | head -c 40000" },
    })) as { output: string; truncated: boolean; fullOutputPath?: string };
    expect(result.truncated).toBe(true);
    const m = result.output.match(/Full output: (.+?) — read it for the full output/);
    expect(m).toBeTruthy();
    expect(result.fullOutputPath).toBe(m![1]);
    expect(readFileSync(m![1], "utf8")).toHaveLength(40000);
  });

  test("未截断不落盘、不带 fullOutputPath", async () => {
    const dir = tempDir();
    const outDir = tempDir();
    configureToolOutputDir(outDir);
    const result = (await handleTool("bash-small", {
      name: "bash",
      cwd: dir,
      params: { command: "echo hi" },
    })) as { truncated: boolean; fullOutputPath?: string };
    expect(result.truncated).toBe(false);
    expect(result.fullOutputPath).toBeUndefined();
  });

  test("30KB..10MB 的输出不再杀进程：命令跑完、exit code 保留、尾部在全量文件里", async () => {
    const dir = tempDir();
    const outDir = tempDir();
    configureToolOutputDir(outDir);
    const result = (await handleTool("bash-1mb", {
      name: "bash",
      cwd: dir,
      params: { command: "yes y | head -c 1000000; echo EXIT_OK" },
    })) as { output: string; truncated: boolean; exitCode: number | null; fullOutputPath?: string };
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.output).not.toContain("EXIT_OK");
    expect(result.output).toContain("Full output:");
    const m = result.output.match(/Full output: (.+?) — read it for the full output/);
    expect(m).toBeTruthy();
    const saved = readFileSync(m![1], "utf8");
    expect(saved.length).toBeGreaterThanOrEqual(1_000_000);
    expect(saved).toContain("EXIT_OK");
  });

  test("超过 10MB 收集上限才杀进程，落盘为已收集部分（封顶 10MB）", async () => {
    const dir = tempDir();
    const outDir = tempDir();
    configureToolOutputDir(outDir);
    const result = (await handleTool("bash-flood", {
      name: "bash",
      cwd: dir,
      params: { command: "yes z | head -c 12000000" },
    })) as { output: string; truncated: boolean; fullOutputPath?: string };
    expect(result.output).toContain("killed: output exceeded the 10MB collection cap");
    expect(result.truncated).toBe(true);
    const m = result.output.match(/Full output( \(first 10MB\))?: (.+?) — read it for the full output/);
    expect(m).toBeTruthy();
    const size = statSync(m![2]).size;
    expect(size).toBeLessThanOrEqual(10 * 1024 * 1024);
    expect(size).toBeGreaterThan(9 * 1024 * 1024);
  });

  test("落盘目录惰性清理 7 天前的旧文件", async () => {
    const dir = tempDir();
    const outDir = tempDir();
    configureToolOutputDir(outDir);
    const oldFile = join(outDir, "bash-stale-1.log");
    writeFileSync(oldFile, "stale");
    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, stale, stale);
    const result = (await handleTool("bash-clean", {
      name: "bash",
      cwd: dir,
      params: { command: "yes x | head -c 40000" },
    })) as { truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(existsSync(oldFile)).toBe(false);
  });
});

describe("tool-exec edit 批量（edits[]）", () => {
  test("多成员一次替换成功，文件整批更新", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "code.txt"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "code.txt" } });
    const result = (await handleTool("e1", {
      name: "edit",
      cwd: dir,
      params: {
        file_path: "code.txt",
        edits: [
          { oldText: "const a = 1;", newText: "const a = 10;" },
          { oldText: "const c = 3;", newText: "const c = 30;" },
        ],
      },
    })) as { output: string };
    expect(result.output).toContain("Successfully replaced 2 block(s) in code.txt");
    expect(readFileSync(join(dir, "code.txt"), "utf8")).toBe("const a = 10;\nconst b = 2;\nconst c = 30;\n");
  });

  test("整批原子：任一成员未命中，文件保持原样", async () => {
    const dir = tempDir();
    const original = "aaa\nbbb\n";
    writeFileSync(join(dir, "f.txt"), original);
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "f.txt" } });
    let message = "";
    try {
      await handleTool("e1", {
        name: "edit",
        cwd: dir,
        params: {
          file_path: "f.txt",
          edits: [
            { oldText: "aaa", newText: "XXX" },
            { oldText: "ccc", newText: "YYY" },
          ],
        },
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("no changes were written");
    expect(message).toContain("edits[1]");
    expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe(original);
  });

  test("replace_all 与多成员互斥", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "f.txt"), "x\n");
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "f.txt" } });
    let message = "";
    try {
      await handleTool("e1", {
        name: "edit",
        cwd: dir,
        params: {
          file_path: "f.txt",
          replace_all: true,
          edits: [
            { oldText: "x", newText: "y" },
            { oldText: "x", newText: "z" },
          ],
        },
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("replace_all applies to single-edit calls only");
  });

  test("旧形态 old_string/new_string 仍被接受（直呼宿主路径）", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "f.txt"), "legacy\n");
    await handleTool("r1", { name: "read", cwd: dir, params: { file_path: "f.txt" } });
    const result = (await handleTool("e1", {
      name: "edit",
      cwd: dir,
      params: { file_path: "f.txt", old_string: "legacy", new_string: "modern" },
    })) as { output: string };
    expect(result.output).toContain("Replaced 1 occurrence(s) in f.txt");
    expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("modern\n");
  });
});

describe("tool-exec write/edit 原子写", () => {
  // 与 local-host 侧测试同形的调用入口：name + cwd + params
  const call = (name: string, dir: string, params: Record<string, unknown>) =>
    handleTool(`${name}-${Math.random()}`, { name, cwd: dir, params }) as Promise<Record<string, unknown> & { output?: string }>;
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
    let error = "";
    try {
      await call("write", dir, { file_path: "sub", content: "x" });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    expect(error).toMatch(/failed to write/);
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

describe("tool-exec 原子写回归：写到一半失败", () => {
  const TOOL_EXEC_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "main", "tool-exec.ts");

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

describe("tool-exec 非普通文件 / 超长文件名：退回原地写", () => {
  const tmpLeftovers = (dir: string) => readdirSync(dir).filter((name) => name.includes(".tmp-"));

  // 与 local-host 侧测试同形的调用入口：name + cwd + params
  const call = (name: string, dir: string, params: Record<string, unknown>) =>
    handleTool(`${name}-${Math.random()}`, { name, cwd: dir, params }) as Promise<Record<string, unknown> & { output?: string }>;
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

describe("tool-exec 悬空符号链接越界守卫", () => {
    // 与 local-host 侧测试同形的调用入口：name + cwd + params
  const call = (name: string, dir: string, params: Record<string, unknown>) =>
    handleTool(`${name}-${Math.random()}`, { name, cwd: dir, params }) as Promise<Record<string, unknown> & { output?: string }>;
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
