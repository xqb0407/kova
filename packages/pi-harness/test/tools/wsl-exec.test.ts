import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeWslOwnOutput,
  listWslDistros,
  parseWslDistroList,
  resolveWslBin,
  validateWslTarget,
} from "../../src/tools/remote/wsl-exec";
import { remoteExec, remoteExecBash, startRemoteBash } from "../../src/tools/remote/exec";
import { parseTarget } from "../../src/protocol/handlers/ssh";
import type { RemoteTarget, WslRemoteTarget } from "../../src/types";

const FAKE_SOURCE = `
const fs = require("fs");
const { spawnSync } = require("child_process");
const args = process.argv.slice(2);
if (args.includes("--list") && args.includes("--quiet")) {
  process.stdout.write(Buffer.from("\\uFEFFUbuntu-24.04\\r\\nDebian\\r\\n\\r\\nDebian\\r\\n", "utf16le"));
  process.exit(0);
}
if (process.env.FAKE_WSL_LOG) fs.appendFileSync(process.env.FAKE_WSL_LOG, JSON.stringify(args) + "\\n");
const di = args.indexOf("-d");
const distro = di >= 0 ? args[di + 1] : "";
if (distro === "Missing") {
  process.stderr.write(Buffer.from("There is no distribution with the supplied name.\\r\\n", "utf16le"));
  process.exit(1);
}
const ei = args.indexOf("-e");
const cmd = ei >= 0 ? args.slice(ei + 1) : [];
const script = cmd[2] ?? "";
if (script.includes("__KOVA_FAKE_SLEEP__")) {
  setTimeout(() => process.exit(0), 10000);
} else {
  const res = spawnSync("/bin/sh", ["-c", script], {
    stdio: "inherit",
    env: { ...process.env, FAKE_WSL_DISTRO: distro },
  });
  process.exit(res.status ?? 1);
}
`;

const isWin = process.platform === "win32";

describe("WSL 目标解析与纯辅助", () => {
  test("parseTarget 接受 WSL 字段并规范化/拒绝非法 distro", () => {
    expect(parseTarget({ kind: "wsl", distro: " Ubuntu-24.04 ", user: " dev " })).toEqual({
      kind: "wsl",
      distro: "Ubuntu-24.04",
      user: "dev",
    });
    expect(parseTarget({ kind: "wsl", distro: "Debian" })).toEqual({
      kind: "wsl",
      distro: "Debian",
    });
    expect(() => parseTarget({ kind: "wsl" })).toThrow(/发行版/);
    expect(() => parseTarget({ kind: "wsl", distro: "-bad" })).toThrow(/非法/);
    expect(() => parseTarget({ kind: "wsl", distro: "a\nb" })).toThrow(/非法/);
    // SSH 兼容路径不变
    expect(parseTarget({ host: " h ", port: 2222, username: " u " })).toEqual({
      host: "h",
      port: 2222,
      username: "u",
    });
  });

  test("decodeWslOwnOutput 识别 UTF-16LE（BOM/NUL）与普通 UTF-8", () => {
    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("Ubuntu\r\n", "utf16le"),
    ]);
    expect(decodeWslOwnOutput(utf16)).toBe("Ubuntu\r\n");
    expect(decodeWslOwnOutput(Buffer.from("plain utf8", "utf8"))).toBe("plain utf8");
    expect(parseWslDistroList("Ubuntu\r\n\r\n Debian \r\nUbuntu")).toEqual([
      "Ubuntu",
      "Debian",
    ]);
  });

  test("validateWslTarget 拒绝空值/控制字符/选项注入", () => {
    expect(validateWslTarget({ kind: "wsl", distro: " Ubuntu " })).toEqual({ distro: "Ubuntu" });
    expect(() => validateWslTarget({ kind: "wsl", distro: "" })).toThrow(/不能为空/);
    expect(() => validateWslTarget({ kind: "wsl", distro: "--help" })).toThrow(/非法/);
    expect(() => validateWslTarget({ kind: "wsl", distro: "Ubuntu", user: "-u" })).toThrow(/非法/);
  });

  test("非 Windows 且未设 PI_WSL_BIN 时 resolveWslBin 明确报错", () => {
    if (isWin) return;
    const prev = process.env.PI_WSL_BIN;
    delete process.env.PI_WSL_BIN;
    try {
      expect(() => resolveWslBin()).toThrow(/仅支持 Windows/);
    } finally {
      if (prev !== undefined) process.env.PI_WSL_BIN = prev;
      else delete process.env.PI_WSL_BIN;
    }
  });
});

if (!isWin) {
  describe("WSL 远程执行（fake PI_WSL_BIN）", () => {
    let root = "";
    let fake = "";
    let logFile = "";
    let workDir = "";
    let quotedDir = "";
    const prevBin = process.env.PI_WSL_BIN;
    const prevLog = process.env.FAKE_WSL_LOG;

    const readLog = (): string[][] =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "kova-wsl-exec-"));
      fake = join(root, "fake-wsl");
      const fakeJs = join(root, "fake-wsl.js");
      writeFileSync(fakeJs, FAKE_SOURCE, "utf8");
      writeFileSync(
        fake,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeJs)} "$@"\n`,
        "utf8",
      );
      chmodSync(fake, 0o755);
      logFile = join(root, "calls.log");
      workDir = join(root, "work");
      quotedDir = join(root, "dir with 'quote");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(quotedDir, { recursive: true });
      process.env.PI_WSL_BIN = fake;
      process.env.FAKE_WSL_LOG = logFile;
    });

    afterAll(() => {
      if (prevBin === undefined) delete process.env.PI_WSL_BIN;
      else process.env.PI_WSL_BIN = prevBin;
      if (prevLog === undefined) delete process.env.FAKE_WSL_LOG;
      else process.env.FAKE_WSL_LOG = prevLog;
      rmSync(root, { recursive: true, force: true });
    });

    const wsl = (distro = "Ubuntu-24.04", user?: string): WslRemoteTarget => ({
      kind: "wsl",
      distro,
      ...(user ? { user } : {}),
    });

    test("listWslDistros 解码 UTF-16LE 输出并去重/去空行", async () => {
      expect(await listWslDistros()).toEqual(["Ubuntu-24.04", "Debian"]);
    });

    test("remoteExec 经 wsl.exe 执行：参数、user、cwd 引号、stdin", async () => {
      const target = wsl("Ubuntu-24.04", "dev");
      const res = await remoteExec(target, "printf ok", { cwd: quotedDir });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("ok");
      const calls = readLog();
      expect(calls.length).toBe(1);
      expect(calls[0]).toContain("-d");
      expect(calls[0]).toContain("Ubuntu-24.04");
      expect(calls[0]).toContain("-u");
      expect(calls[0]).toContain("dev");
      expect(calls[0]).toContain("-e");
      expect(calls[0]).toContain("/bin/sh");
      expect(calls[0]).toContain("-c");
      expect(calls[0]!.at(-1)).toContain("cd ");
      expect(calls[0]!.at(-1)).toContain("printf ok");

      const cat = await remoteExec(target, "cat", { stdin: "hello wsl" });
      expect(cat.stdout).toBe("hello wsl");
    });

    test("remoteExecBash 非零退出作为结果返回，输出按字节上限截断", async () => {
      const res = await remoteExecBash(wsl(), "echo out; echo err >&2; exit 7", workDir);
      expect(res.exitCode).toBe(7);
      expect(res.stdout).toContain("out");
      expect(res.stdout).toContain("err");
      const big = await remoteExec(wsl(), "printf '%0200d' 0", { maxOutputBytes: 64 });
      expect(big.truncated).toBe(true);
      expect(big.stdout.length).toBeLessThanOrEqual(64);
    });

    test("发行版不存在错误归一（wsl.exe UTF-16 stderr）", async () => {
      let message = "";
      try {
        await remoteExec(wsl("Missing"), "printf hi");
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("「Missing」");
      expect(message).toContain("不存在或未安装");
      expect(message).toContain("wsl --list --quiet");
    });

    test("超时与 AbortSignal 取消", async () => {
      await expect(
        remoteExec(wsl(), "__KOVA_FAKE_SLEEP__", { timeoutMs: 1_000 }),
      ).rejects.toThrow(/超时/);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      await expect(
        remoteExec(wsl(), "__KOVA_FAKE_SLEEP__", {
          timeoutMs: 10_000,
          signal: controller.signal,
        }),
      ).rejects.toThrow(/已取消/);
    });

    test("startRemoteBash 后台句柄流式输出并返回退出码", async () => {
      const chunks: string[] = [];
      const handle = startRemoteBash(
        wsl(),
        "echo bg1; echo bg2; exit 3",
        workDir,
        (chunk) => chunks.push(chunk),
      );
      expect(await handle.whenDone).toBe(3);
      expect(chunks.join("")).toContain("bg1");
      expect(chunks.join("")).toContain("bg2");
    });

    test("非法目标不会 spawn 本地 shell（fail-closed）", async () => {
      const bad = { kind: "wsl", distro: "" } as unknown as RemoteTarget;
      await expect(remoteExec(bad, "printf local")).rejects.toThrow(/不能为空/);
    });
  });
}
