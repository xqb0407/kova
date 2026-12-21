/**
 * 远程 write/edit 原子写回的集成测试：本机起一个真实 SSH 服务端（ssh2 Server，
 * 与 ssh2-client.test.ts 同款），走完整 exec 通道 + stdin EOF，由 /bin/sh -c 实跑
 * remoteWriteCommand 生成的命令串。
 *
 * 覆盖：覆盖写落盘与权限位还原、路径含空格/单引号、新文件、符号链接与多硬链接
 * 退回原地写、失败不留临时文件、GNU stat 分支（PATH 前置 stat 垫片模拟 Linux 远端）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  openSync,
  readSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Server, utils } from "ssh2";
import { closeAllSsh2 } from "../../src/tools/remote/ssh2-client";
import { remoteToolCall } from "../../src/tools/remote/remote-tool-call";
import type { RemoteTarget } from "../../src/types";

const PASSWORD = "test-secret";

let server: InstanceType<typeof Server>;
let port = 0;
/** 远端 shell 看到的 PATH；用例可临时前置 stat 垫片模拟 GNU 远端 */
let remotePath = process.env.PATH;
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kova-remote-atomic-"));
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  const hostKey = utils.generateKeyPairSync("ed25519").private;
  server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.password === PASSWORD) ctx.accept();
      else ctx.reject();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          const stream = acceptExec();
          // 模拟远端 shell：命令串交给 /bin/sh -c；客户端 stdin 转发给子进程
          //（cat > file 依赖 EOF 才收尾——不转发就是 60s 挂起）
          const child = spawn("/bin/sh", ["-c", info.command], {
            env: { ...process.env, PATH: remotePath },
          });
          stream.on("data", (d: Buffer) => child.stdin.write(d));
          stream.on("end", () => child.stdin.end());
          child.stdout.on("data", (d) => stream.write(d));
          child.stderr.on("data", (d) => stream.stderr.write(d));
          child.on("exit", (code) => {
            stream.exit(code ?? 0);
            stream.end();
          });
        });
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      port = typeof address === "object" && address ? address.port : 0;
      resolve();
    });
  });
});

afterAll(() => {
  closeAllSsh2();
  server?.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const target = (): RemoteTarget => ({ host: "127.0.0.1", port, username: "tester", password: PASSWORD });

function call(dir: string, name: "write" | "edit", params: Record<string, unknown>) {
  return remoteToolCall(name, dir, params, undefined, "owner", target());
}

const mode = (path: string) => statSync(path).mode & 0o777;
const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.includes(".tmp-"));

describe("远程 write/edit 原子写回（真实 SSH exec 通道 + /bin/sh -c）", () => {
  test("write 覆盖已有文件：内容替换、可执行位还原、无临时文件残留", async () => {
    const dir = tempDir();
    const file = join(dir, "run.sh");
    writeFileSync(file, "old\n");
    chmodSync(file, 0o755);
    await call(dir, "write", { file_path: "run.sh", content: "new\n" });
    expect(readFileSync(file, "utf8")).toBe("new\n");
    expect(mode(file)).toBe(0o755);
    expect(leftovers(dir)).toEqual([]);
  }, 20_000);

  test("edit 改一行：落盘且无残留", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), "alpha beta\n");
    const result = await call(dir, "edit", { file_path: "a.txt", old_string: "beta", new_string: "gamma" });
    expect(result.output).toContain("1 replacement");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("alpha gamma\n");
    expect(leftovers(dir)).toEqual([]);
  }, 20_000);

  test("路径含空格与单引号：write 与 edit 都正常", async () => {
    const dir = tempDir();
    const name = "it's a file.txt";
    await call(dir, "write", { file_path: name, content: "v1\n" });
    expect(readFileSync(join(dir, name), "utf8")).toBe("v1\n");
    await call(dir, "edit", { file_path: name, old_string: "v1", new_string: "v2" });
    expect(readFileSync(join(dir, name), "utf8")).toBe("v2\n");
    expect(leftovers(dir)).toEqual([]);
  }, 20_000);

  test("新文件 write：正常创建，权限取 umask 默认值", async () => {
    const dir = tempDir();
    await call(dir, "write", { file_path: "fresh.txt", content: "fresh" });
    expect(readFileSync(join(dir, "fresh.txt"), "utf8")).toBe("fresh");
    expect(statSync(join(dir, "fresh.txt")).isFile()).toBe(true);
    expect(leftovers(dir)).toEqual([]);
  }, 20_000);

  test("目标是符号链接：原地写到链接指向的文件，链接保持为链接", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "real.txt"), "before\n");
    symlinkSync("real.txt", join(dir, "link.txt"));
    await call(dir, "write", { file_path: "link.txt", content: "after\n" });
    expect(readFileSync(join(dir, "real.txt"), "utf8")).toBe("after\n");
    expect(lstatSync(join(dir, "link.txt")).isSymbolicLink()).toBe(true);
    expect(leftovers(dir)).toEqual([]);
  }, 20_000);

  test("多硬链接：原地写，两个链接同步更新", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), "one\n");
    linkSync(join(dir, "a.txt"), join(dir, "b.txt"));
    await call(dir, "write", { file_path: "a.txt", content: "two\n" });
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("two\n");
    expect(statSync(join(dir, "a.txt")).ino).toBe(statSync(join(dir, "b.txt")).ino);
    expect(leftovers(dir)).toEqual([]);
  }, 20_000);

  test("失败不留临时文件：目标是目录时报错，目录原样", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sub"));
    await expect(call(dir, "write", { file_path: "sub", content: "x" })).rejects.toThrow();
    expect(statSync(join(dir, "sub")).isDirectory()).toBe(true);
    expect(leftovers(dir)).toEqual([]);
  }, 20_000);

  test("GNU stat 分支（stat 垫片模拟 Linux 远端）：权限位与链接数判定同样生效", async () => {
    const dir = tempDir();
    const file = join(dir, "run.sh");
    writeFileSync(file, "old\n");
    chmodSync(file, 0o750);
    const linked = join(dir, "hard.txt");
    writeFileSync(linked, "h1\n");
    linkSync(linked, join(dir, "hard2.txt"));

    // 垫片只认 GNU 的 -c %a / -c %h，遇到 -f 按非法选项退出——迫使命令走 GNU 分支；
    // 内部用绝对路径调本机 BSD stat 取值。每次被调用都落一个标记文件——
    // 没有标记就说明命令根本没走 GNU 分支，本用例的断言不成立
    const shim = tempDir();
    const used = join(shim, "used");
    writeFileSync(
      join(shim, "stat"),
      [
        "#!/bin/sh",
        `: > ${JSON.stringify(used)}`,
        'case "$1" in',
        "  -c) case \"$2\" in",
        '    %a) /usr/bin/stat -f %Lp "$3" ;;',
        '    %h) /usr/bin/stat -f %l "$3" ;;',
        "    *) exit 1 ;;",
        "  esac ;;",
        '  *) echo "stat: illegal option" >&2; exit 1 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(join(shim, "stat"), 0o755);
    remotePath = `${shim}${delimiter}${process.env.PATH}`;
    try {
      await call(dir, "write", { file_path: "run.sh", content: "new\n" });
      expect(readFileSync(file, "utf8")).toBe("new\n");
      expect(mode(file)).toBe(0o750); // -c %a 分支算出的权限位

      await call(dir, "write", { file_path: "hard.txt", content: "h2\n" });
      expect(readFileSync(join(dir, "hard2.txt"), "utf8")).toBe("h2\n"); // -c %h > 1 → 原地写
      expect(leftovers(dir)).toEqual([]);
      expect(existsSync(used)).toBe(true); // 垫片确实被调用：走的是 GNU 分支
    } finally {
      remotePath = process.env.PATH;
    }
  }, 20_000);
  test("目录不可写但文件可写：建不出临时文件时重放原地写（旧行为）", async () => {
    if (process.getuid?.() === 0) return; // root 不受目录权限约束
    const dir = tempDir();
    writeFileSync(join(dir, "ro.txt"), "before\n");
    chmodSync(dir, 0o500);
    try {
      await call(dir, "write", { file_path: "ro.txt", content: "after\n" });
      expect(readFileSync(join(dir, "ro.txt"), "utf8")).toBe("after\n");
      expect(leftovers(dir)).toEqual([]);
    } finally {
      chmodSync(dir, 0o700);
    }
  }, 20_000);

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
      await call(dir, "write", { file_path: "pipe", content: "payload" });
      const buffer = Buffer.alloc(16);
      const read = readSync(reader, buffer, 0, 16, null);
      expect(buffer.subarray(0, read).toString()).toBe("payload"); // 数据真的进了管道
      expect(lstatSync(fifo).isFIFO()).toBe(true); // FIFO 还是 FIFO
      expect(leftovers(dir)).toEqual([]);
    } finally {
      closeSync(reader);
    }
  }, 20_000);

  test("文件名接近长度上限：放不下 .tmp- 后缀时重放原地写", async () => {
    const dir = tempDir();
    const name = `${"x".repeat(251)}.txt`; // 255 字节
    try {
      writeFileSync(join(dir, name), ""); // 先确认本机文件系统接受这个长度，否则跳过
      rmSync(join(dir, name));
    } catch {
      return;
    }
    await call(dir, "write", { file_path: name, content: "long name" });
    expect(readFileSync(join(dir, name), "utf8")).toBe("long name");
    expect(leftovers(dir)).toEqual([]);
  }, 20_000);
});
