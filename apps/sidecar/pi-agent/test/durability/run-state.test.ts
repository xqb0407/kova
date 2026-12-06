/**
 * 运行账本（run_state）与恢复分类的单测。
 *
 * 崩溃语义用「终端行缺席」模拟：只写 model_stream/tool_exec 相位，不写
 * done/interrupted，再跑分类器——不需要真杀进程。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunStateRow } from "pi-protocol";
import { appendRunState, scanTranscript } from "../../src/sessions/transcript";
import {
  classifyRecovery,
  pendingRunFor,
  recordRunState,
  recordRunTermination,
} from "../../src/durability/run-state";
import type { Running } from "../../src/types";
import { setCrashRecoveryMode } from "../../src/durability/settings";
import { DURABILITY_BOOT_AT } from "../../src/durability/boot";
import { initStorage, sessionPath } from "../../src/storage/storage";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kova-durability-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function setup(): string {
  const tmp = tempDir();
  initStorage(join(tmp, "state.db"), join(tmp, "sessions"));
  // appendRunState 拒绝在缺失 header 的文件上落账；单测不经过 resolveSession，
  // 这里为各用例的会话写最小 header。
  for (const id of ["s-1", "s-term", "s-done", "s-resume", "s-idle", "s-off"]) {
    writeFileSync(
      sessionPath(id),
      JSON.stringify({
        type: "header",
        schema: 1,
        id,
        cwd: tmp,
        created_at: new Date().toISOString(),
      }) + "\n",
    );
  }
  return tmp;
}

function row(overrides: Partial<RunStateRow> = {}): RunStateRow {
  const now = Date.now();
  return {
    type: "run_state",
    v: 1,
    runId: "run-1",
    sessionId: "s-1",
    phase: "model_stream",
    step: 1,
    restarts: 0,
    startedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("run_state 行", () => {
  test("last-wins：扫描返回文件序最后一条", () => {
    setup();
    appendRunState("s-1", row({ phase: "preparing", updatedAt: 1 }));
    appendRunState("s-1", row({ phase: "model_stream", updatedAt: 2 }));
    const scan = scanTranscript("s-1");
    expect(scan.runState?.phase).toBe("model_stream");
    expect(scan.messages.length).toBe(0);
  });

  test("撕裂尾行容错：坏行不影响前一条合法行", () => {
    setup();
    const file = sessionPath("s-1");
    appendRunState("s-1", row({ phase: "tool_exec" }));
    appendFileSync(file, '{"type":"run_state","runId":"broken"');
    const scan = scanTranscript("s-1");
    expect(scan.runState?.phase).toBe("tool_exec");
  });

  test("撕裂尾行后追加：先补换行，run_state 不被粘进坏行", () => {
    setup();
    const file = sessionPath("s-1");
    appendFileSync(file, '{"type":"message","seq":1,"agent":{');
    appendRunState("s-1", row({ phase: "model_stream" }));
    const scan = scanTranscript("s-1");
    expect(scan.runState?.phase).toBe("model_stream");
  });

  test("未来版本 run_state 仍按已知相位读取（协议只增不改）", () => {
    setup();
    const file = sessionPath("s-1");
    appendFileSync(file, JSON.stringify({ ...row(), v: 2 }) + "\n");
    expect(scanTranscript("s-1").runState?.phase).toBe("model_stream");
  });

  test("不占 seq：run_state 不会推进消息号段", () => {
    setup();
    appendRunState("s-1", row({ phase: "model_stream" }));
    const scan = scanTranscript("s-1");
    expect(scan.messages.length).toBe(0);
  });
});

describe("classifyRecovery", () => {
  test("崩溃在模型请求/流式：auto 自动，manual 只提示", () => {
    expect(classifyRecovery(row({ phase: "model_request" }), "user", "auto")).toMatchObject({
      kind: "auto",
    });
    expect(classifyRecovery(row({ phase: "model_stream" }), "user", "manual")).toMatchObject({
      kind: "manual",
    });
  });

  test("工具执行中：永不自动，只提示", () => {
    expect(classifyRecovery(row({ phase: "tool_exec" }), "assistant", "auto")).toMatchObject({
      kind: "manual",
    });
  });

  test("between_steps + 助手尾：仍可恢复（工具结果可能未落盘）", () => {
    expect(classifyRecovery(row({ phase: "between_steps" }), "assistant", "auto")).toMatchObject({
      kind: "auto",
    });
  });

  test("between_steps + unsafe 工具：只手动，避免诱导重跑副作用", () => {
    expect(
      classifyRecovery(
        row({ phase: "between_steps", unsafeTool: true }),
        "toolResult",
        "auto",
      ),
    ).toMatchObject({ kind: "manual" });
  });

  test("陈旧的 resuming / preparing+resumeOf：降级为手动", () => {
    expect(
      classifyRecovery(
        row({ phase: "interrupted", reason: "resuming", updatedAt: 1 }),
        "user",
        "auto",
      ),
    ).toMatchObject({ kind: "manual" });
    expect(
      classifyRecovery(
        row({ phase: "preparing", resumeOf: "run-0", updatedAt: 1 }),
        "user",
        "auto",
      ),
    ).toMatchObject({ kind: "manual" });
  });

  test("interrupted + 重启上限：返回 restart_limit", () => {
    expect(
      classifyRecovery(
        row({ phase: "interrupted", reason: "app_quit", restarts: 3 }),
        "assistant",
        "auto",
      ),
    ).toMatchObject({ kind: "restart_limit" });
  });

  test("已有完整回答：不恢复", () => {
    expect(classifyRecovery(row({ phase: "model_stream" }), "assistant", "auto")).toEqual({
      kind: "none",
    });
    // 同进程内正在收尾：不提示
    expect(classifyRecovery(row({ phase: "finishing" }), "assistant", "auto")).toEqual({
      kind: "none",
    });
  });

  test("finishing 是上个进程留下的：按未完成手动继续", () => {
    expect(
      classifyRecovery(
        row({ phase: "finishing", updatedAt: DURABILITY_BOOT_AT - 1000 }),
        "assistant",
        "auto",
      ),
    ).toMatchObject({ kind: "manual", reason: "error" });
  });

  test("auto 恢复有过期窗：太旧的中断降级手动", () => {
    const old = DURABILITY_BOOT_AT - 31 * 60 * 1000;
    expect(
      classifyRecovery(row({ phase: "model_stream", updatedAt: old }), "user", "auto"),
    ).toMatchObject({ kind: "manual", reason: "error" });
    // 最近的中断仍然自动
    expect(
      classifyRecovery(row({ phase: "model_stream" }), "user", "auto"),
    ).toMatchObject({ kind: "auto" });
  });

  test("assistant 带未执行 toolCall：仍可恢复", () => {
    expect(
      classifyRecovery(row({ phase: "model_stream" }), "assistant", "auto", true),
    ).toMatchObject({ kind: "auto" });
    expect(
      classifyRecovery(row({ phase: "model_stream" }), "assistant", "manual", true),
    ).toMatchObject({ kind: "manual" });
  });

  test("手动终止不恢复", () => {
    for (const reason of ["user_stop", "superseded", "session_delete"] as const) {
      expect(
        classifyRecovery(row({ phase: "interrupted", reason }), "assistant", "auto"),
      ).toEqual({ kind: "none" });
    }
  });

  test("正常退出/重启上限：只提示", () => {
    expect(
      classifyRecovery(row({ phase: "interrupted", reason: "app_quit" }), "assistant", "auto"),
    ).toMatchObject({ kind: "manual" });
    expect(
      classifyRecovery(row({ phase: "model_stream", restarts: 3 }), "user", "auto"),
    ).toMatchObject({ kind: "restart_limit" });
  });

  test("恢复轮 preparing 窗口：不重复恢复", () => {
    expect(
      classifyRecovery(row({ phase: "preparing", resumeOf: "run-0" }), "user", "auto"),
    ).toEqual({ kind: "none" });
  });

  test("crashRecovery=off：一律不处理", () => {
    expect(classifyRecovery(row({ phase: "model_stream" }), "user", "off")).toEqual({
      kind: "none",
    });
  });

  test("未知相位：不触发恢复", () => {
    expect(
      classifyRecovery(row({ phase: "wat" as never }), "user", "auto"),
    ).toEqual({ kind: "none" });
  });
});

describe("pendingRunFor", () => {
  test("auto/manual 映射为桌面可直接消费的字段", () => {
    expect(pendingRunFor(row({ phase: "model_stream" }), "user", "auto")).toMatchObject({
      recovery: "auto",
      runId: "run-1",
    });
    expect(pendingRunFor(row({ phase: "tool_exec" }), "assistant", "auto")).toMatchObject({
      recovery: "manual",
      phase: "tool_exec",
    });
    expect(
      pendingRunFor(row({ phase: "interrupted", reason: "user_stop" }), "assistant", "auto"),
    ).toBeUndefined();
  });
});

function fakeRun(sessionId: string, state: RunStateRow): Running {
  return {
    sessionId,
    turnId: state.runId,
    runState: state,
    stopRequested: false,
    abortEpoch: 0,
  } as unknown as Running;
}

describe("recordRunTermination", () => {
  test("app_quit：同步写终端行，供下次物化只提示", async () => {
    setup();
    await setCrashRecoveryMode("auto");
    const state = row({ sessionId: "s-term" });
    recordRunTermination(fakeRun("s-term", state), "app_quit");
    expect(scanTranscript("s-term").runState).toMatchObject({
      phase: "interrupted",
      reason: "app_quit",
    });
  });

  test("已完成的 done 不被空闲 abort 覆盖", async () => {
    setup();
    await setCrashRecoveryMode("auto");
    const state = row({ sessionId: "s-done", phase: "done" });
    appendRunState("s-done", state);
    recordRunTermination(fakeRun("s-done", state), "app_quit");
    expect(scanTranscript("s-done").runState?.phase).toBe("done");
  });

  test("resuming 允许被 user_stop 覆盖，避免卡在恢复中", async () => {
    setup();
    await setCrashRecoveryMode("auto");
    const state = row({
      sessionId: "s-resume",
      phase: "interrupted",
      reason: "resuming",
    });
    recordRunTermination(fakeRun("s-resume", state), "user_stop");
    expect(scanTranscript("s-resume").runState).toMatchObject({
      phase: "interrupted",
      reason: "user_stop",
    });
  });

  test("空闲 run（turnEnding=true）不被 shutdown 误标 interrupted", async () => {
    setup();
    await setCrashRecoveryMode("auto");
    const state = row({ sessionId: "s-idle", phase: "model_stream" });
    const run = { ...fakeRun("s-idle", state), turnEnding: true } as Running;
    recordRunTermination(run, "app_quit");
    expect(scanTranscript("s-idle").runState).toBeNull();
  });

  test("off：相位行不写，terminal 行仍写", async () => {
    setup();
    await setCrashRecoveryMode("off");
    const run = fakeRun("s-off", row({ sessionId: "s-off" }));
    recordRunState(run, { phase: "model_stream" });
    expect(scanTranscript("s-off").runState).toBeNull();
    recordRunState(run, { phase: "done" });
    expect(scanTranscript("s-off").runState?.phase).toBe("done");
  });
});
