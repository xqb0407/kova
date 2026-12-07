import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initLocalStorage, kvGet } from "../../src/storage/hostdb";
import {
  QUESTION_CONFIG_DEFAULTS,
  QUESTION_SETTINGS_KV_KEY,
  getQuestionConfig,
  initQuestionSettings,
  normalizeQuestionConfig,
  questionWaitModeFor,
  resetQuestionSettingsForTest,
  setQuestionConfig,
  setQuestionGoalSkipGraceForTest,
} from "../../src/tools/question-settings";
import {
  buildQuestionTool,
  formatAnswersForLLM,
  hasPendingQuestion,
  mergePartialAnswers,
  recommendedAnswers,
  recordQuestionPartial,
  resolveQuestionAnswer,
  type QuestionDef,
} from "../../src/tools/question-tools";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-question-settings-"));
initLocalStorage(path.join(tmp, "state.db"));

const qs: QuestionDef[] = [
  {
    title: "选哪种存储？",
    options: [{ title: "SQLite" }, { title: "Postgres", recommended: true }],
  },
];

const qsTwo: QuestionDef[] = [
  qs[0]!,
  {
    title: "部署到哪里？",
    options: [{ title: "本机" }, { title: "云端", recommended: true }],
  },
];

beforeEach(() => resetQuestionSettingsForTest());
afterEach(() => resetQuestionSettingsForTest());

function textOf(result: unknown): string {
  return (result as { content: Array<{ type: string; text?: string }> }).content[0]?.text ?? "";
}

describe("normalizeQuestionConfig", () => {
  test("缺省/非对象回落默认三档", () => {
    expect(normalizeQuestionConfig(undefined)).toEqual(QUESTION_CONFIG_DEFAULTS);
    expect(normalizeQuestionConfig(null)).toEqual(QUESTION_CONFIG_DEFAULTS);
    expect(normalizeQuestionConfig({})).toEqual(QUESTION_CONFIG_DEFAULTS);
    expect(normalizeQuestionConfig("bogus")).toEqual(QUESTION_CONFIG_DEFAULTS);
  });

  test("非法档位逐项回落，合法项保留", () => {
    expect(
      normalizeQuestionConfig({ defaultMode: "skip", goalMode: "bad", planMode: 1 }),
    ).toEqual({
      defaultMode: "skip",
      goalMode: QUESTION_CONFIG_DEFAULTS.goalMode,
      planMode: QUESTION_CONFIG_DEFAULTS.planMode,
    });
  });
});

describe("set/get/init", () => {
  test("保存后内存即时生效并落 kv", async () => {
    const saved = await setQuestionConfig({
      defaultMode: "block",
      goalMode: "auto",
      planMode: "skip",
    });
    expect(saved).toEqual({ defaultMode: "block", goalMode: "auto", planMode: "skip" });
    expect(getQuestionConfig()).toEqual(saved);
    expect(JSON.parse((await kvGet(QUESTION_SETTINGS_KV_KEY))!.value)).toEqual(saved);
  });

  test("启动恢复读回 kv", async () => {
    const saved = await setQuestionConfig({
      defaultMode: "skip",
      goalMode: "auto",
      planMode: "block",
    });
    resetQuestionSettingsForTest();
    expect(getQuestionConfig()).toEqual(QUESTION_CONFIG_DEFAULTS);
    await initQuestionSettings();
    expect(getQuestionConfig()).toEqual(saved);
  });
});

describe("questionWaitModeFor", () => {
  test("目标/计划读覆盖，其余读全局默认", async () => {
    await setQuestionConfig({ defaultMode: "block", goalMode: "skip", planMode: "auto" });
    expect(questionWaitModeFor("agent")).toBe("block");
    expect(questionWaitModeFor("ask")).toBe("block");
    expect(questionWaitModeFor(undefined)).toBe("block");
    expect(questionWaitModeFor("goal")).toBe("skip");
    expect(questionWaitModeFor("plan")).toBe("auto");
  });
});

describe("Question 等待策略", () => {
  test("skip 档不挂起，按推荐项继续", async () => {
    await setQuestionConfig({ defaultMode: "skip", goalMode: "block", planMode: "block" });
    const tool = buildQuestionTool("t-question-skip", () => "agent");
    const result = await tool.execute("call-skip", { questions: qs });
    const text = textOf(result);
    expect(text).toContain("按当前提问设置跳过了");
    expect(text).toContain("Postgres");
    expect(hasPendingQuestion("call-skip")).toBe(false);
    expect((result.details as { skipped?: boolean }).skipped).toBe(true);
  });

  test("auto 档：waitForAnswer=false 跳过，缺省仍然挂起", async () => {
    await setQuestionConfig({ defaultMode: "auto", goalMode: "block", planMode: "block" });
    const tool = buildQuestionTool("t-question-auto", () => "agent");
    const skipped = await tool.execute("call-auto-skip", {
      questions: qs,
      waitForAnswer: false,
    });
    expect(textOf(skipped)).toContain("跳过了");

    const pending = tool.execute("call-auto-wait", { questions: qs });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hasPendingQuestion("call-auto-wait")).toBe(true);
    resolveQuestionAnswer("call-auto-wait", [
      { questionId: "q-0", selectedIds: ["o-0"] },
    ]);
    expect(textOf(await pending)).toContain("用户回答");
  });

  test("block 档忽略 waitForAnswer=false，仍必须作答", async () => {
    await setQuestionConfig({ defaultMode: "block", goalMode: "block", planMode: "block" });
    const tool = buildQuestionTool("t-question-block", () => "agent");
    const pending = tool.execute("call-block", {
      questions: qs,
      waitForAnswer: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hasPendingQuestion("call-block")).toBe(true);
    resolveQuestionAnswer("call-block", [{ questionId: "q-0", selectedIds: ["o-1"] }]);
    expect(textOf(await pending)).toContain("Postgres");
  });

  test("目标 skip：先挂起，宽限超时后按推荐项继续并结算挂起", async () => {
    setQuestionGoalSkipGraceForTest(10);
    await setQuestionConfig({ defaultMode: "block", goalMode: "skip", planMode: "block" });
    const tool = buildQuestionTool("t-question-goal", () => "goal");
    const result = await tool.execute("call-goal", { questions: qs });
    const text = textOf(result);
    expect(text).toContain("限定时间内");
    expect(text).toContain("Postgres");
    expect((result.details as { autoContinued?: string }).autoContinued).toBe("timeout");
    expect(hasPendingQuestion("call-goal")).toBe(false);
  });

  test("目标 skip：超时保留已推送的中间答案，未答按推荐项补齐", async () => {
    setQuestionGoalSkipGraceForTest(30);
    await setQuestionConfig({ defaultMode: "block", goalMode: "skip", planMode: "block" });
    const tool = buildQuestionTool("t-question-partial", () => "goal");
    const pending = tool.execute("call-partial", { questions: qsTwo });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hasPendingQuestion("call-partial")).toBe(true);

    // 用户答了 Q1 但没答 Q2：推中间答案应续期，并在超时时保留 Q1
    const partial = recordQuestionPartial("call-partial", [
      { questionId: "q-0", selectedIds: ["o-0"] },
    ]);
    expect(partial.ok).toBe(true);
    expect(partial.expiresAt).toBeTruthy();

    const result = await pending;
    const text = textOf(result);
    expect(text).toContain("SQLite");
    expect(text).not.toContain("SQLite（自动按推荐项）");
    expect(text).toContain("云端（自动按推荐项）");
    expect(text).toContain("已保留已作答内容");
    expect((result.details as { autoContinued?: string }).autoContinued).toBe("timeout");
    expect(hasPendingQuestion("call-partial")).toBe(false);
  });

  test("已结算/未知提问的中间答案返回 ok=false（前端尽力而为）", () => {
    expect(recordQuestionPartial("no-such-question", [])).toEqual({ ok: false });
  });
});

describe("recommendedAnswers / 自动继续文案", () => {
  test("单选取第一个推荐项；没有推荐项标记跳过", () => {
    expect(
      recommendedAnswers([
        qs[0],
        { title: "自由回答", freeText: true },
        // freeText 带 options 时 UI 只渲染 textarea，推荐项不能算作答
        { title: "自由回答带选项", freeText: true, options: [{ title: "x", recommended: true }] },
        { title: "多选", multiSelect: true, options: [{ title: "a", recommended: true }, { title: "b", recommended: true }] },
      ]),
    ).toEqual([
      { questionId: "q-0", selectedIds: ["o-1"] },
      { questionId: "q-1", selectedIds: [], skipped: true },
      { questionId: "q-2", selectedIds: [], skipped: true },
      { questionId: "q-3", selectedIds: ["o-0", "o-1"] },
    ]);
  });

  test("自动继续文案要求模型不要重发，并带出推荐项", () => {
    const timeout = formatAnswersForLLM(qs, {
      answers: recommendedAnswers(qs),
      autoContinued: "timeout",
    });
    expect(timeout).toContain("限定时间内");
    expect(timeout).toContain("不要原样重发");
    expect(timeout).toContain("Postgres");
    const skipped = formatAnswersForLLM(qs, {
      answers: recommendedAnswers(qs),
      autoContinued: "skip",
    });
    expect(skipped).toContain("按当前提问设置跳过了");
  });

  test("自动填充的答案带标记，用户已答的答案不带", () => {
    const merged = mergePartialAnswers(qsTwo, [
      { questionId: "q-0", selectedIds: ["o-0"] },
    ]);
    expect(merged).toEqual([
      { questionId: "q-0", selectedIds: ["o-0"] },
      { questionId: "q-1", selectedIds: ["o-1"], autoFilled: true },
    ]);
    const text = formatAnswersForLLM(qsTwo, {
      answers: merged,
      autoContinued: "timeout",
    });
    expect(text).toContain("SQLite");
    expect(text).not.toContain("SQLite（自动按推荐项）");
    expect(text).toContain("云端（自动按推荐项）");
    expect(text).toContain("已保留已作答内容");
  });
});
