/**
 * bash 失败的结构化判定（对齐上游 pi 的 isError 口径）。
 *
 * 背景：Kova 原先不置 isError，靠输出文本里的 `[exit code: N]` 判失败，导致
 * 面板/聊天行/子代理各自扫字符串——「输出里引用这行标记」的成功命令也会被亮红。
 * 现在判定由字段决定（exitCode + noOutput），文本标记退化为展示/兜底。
 */
import { describe, expect, test } from "bun:test";
import { bashExitIsFailure, buildTools } from "../../src/tools/tools";
import type { RemoteTarget } from "../../src/types";

describe("bashExitIsFailure", () => {
  test("exit 0 一律不算失败（含没有输出）", () => {
    expect(bashExitIsFailure("bash", { exitCode: 0 })).toBe(false);
    expect(bashExitIsFailure("bash", { exitCode: 0, noOutput: true })).toBe(false);
  });

  test("非零且有输出 ⇒ 失败", () => {
    expect(bashExitIsFailure("bash", { exitCode: 2, noOutput: false })).toBe(true);
    expect(bashExitIsFailure("bash", { exitCode: 127, noOutput: false })).toBe(true);
    // exit 1 但有输出（pnpm test 失败一类）同样是失败
    expect(bashExitIsFailure("bash", { exitCode: 1, noOutput: false })).toBe(true);
  });

  test("exit 1 且无输出 ⇒ 豁免（grep 无匹配 / diff --quiet 有差异）", () => {
    expect(bashExitIsFailure("bash", { exitCode: 1, noOutput: true })).toBe(false);
  });

  test("cancelled 不算失败（走 interrupted_by_user 诊断码）", () => {
    expect(bashExitIsFailure("bash", { exitCode: 130, cancelled: true })).toBe(false);
  });

  test("exitCode 为 null / 缺失 ⇒ 交诊断码路径，不置 isError", () => {
    expect(bashExitIsFailure("bash", { exitCode: null })).toBe(false);
    expect(bashExitIsFailure("bash", {})).toBe(false);
  });

  test("只认 bash / task_output：其他工具的非零字段不参与", () => {
    expect(bashExitIsFailure("read", { exitCode: 2 })).toBe(false);
    expect(bashExitIsFailure("http", { exitCode: 1, noOutput: false })).toBe(false);
  });

  test("task_output：后台跑完的非零退出同样判失败，exit 1 无输出豁免，运行中不判", () => {
    expect(bashExitIsFailure("task_output", { exitCode: 2, running: false, noOutput: false })).toBe(true);
    expect(bashExitIsFailure("task_output", { exitCode: 1, running: false, noOutput: true })).toBe(false);
    expect(bashExitIsFailure("task_output", { exitCode: null, running: true })).toBe(false);
  });

  test("远端缺少 noOutput 字段时按有输出处理（保守判失败）", () => {
    expect(bashExitIsFailure("bash", { exitCode: 1 })).toBe(true);
  });
});

/** 端到端（不 mock 判定，直接过 hostToolCall 传输 + 真实本地 bash）：
 *  验证 noOutput 没被传输层吃掉、包层确实把 isError 写到工具结果上。 */
describe("bash 失败判定端到端（本地宿主 + 包层）", () => {
  test("exit 1 无输出豁免 / exit 1 有输出判错 / exit 0 判成功", async () => {
    const { handleTool } = await import("../../src/local-host/tool-exec");
    const { setTransport } = await import("../../src/storage/hostdb/transport");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const dir = mkdtempSync(join(tmpdir(), "kx-bash-fail-"));
    setTransport(async (_kind, params) =>
      handleTool(`e2e-${Math.random()}`, params as Record<string, unknown>),
    );
    const tools = buildTools(dir, "bash-fail-e2e");
    const bash = tools.find((t) => t.name === "bash")!;
    try {
      // ① grep 无匹配：exit 1、无输出 ⇒ 豁免（不算失败）
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(dir, "data.txt"), "hello world\n");
      const grepMiss = await bash.execute("c1", { command: "grep zzz_no_match data.txt" }, undefined);
      expect(grepMiss.isError ?? false).toBe(false);

      // ② 脚本主动 exit 1 并带输出 ⇒ 判失败
      const failWithOut = await bash.execute("c2", { command: "echo boom && exit 1" }, undefined);
      expect(failWithOut.isError).toBe(true);
      expect(String((failWithOut.details as { exitCode?: unknown })?.exitCode)).toBe("1");

      // ③ 正常命令 exit 0 ⇒ 成功
      const ok = await bash.execute("c3", { command: "echo hi" }, undefined);
      expect(ok.isError ?? false).toBe(false);
    } finally {
      setTransport(null);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄释放延迟 */ }
    }
  });
});
