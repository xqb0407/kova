import { describe, expect, test } from "bun:test";
import { parseTeamPromptChip } from "./team-message-chip";

describe("team message chip parser", () => {
  test("parses teammate brief into compact chip", () => {
    const text = [
      '<kova-team-brief team="team-x-1" member="agent3">',
      'You are teammate "agent3" in a Kova agent team.',
      "Team goal: 做示例页",
      "Your task #3: 做一个示例页验证主题风格",
      "Task details: long body",
      "</kova-team-brief>",
    ].join("\n");
    const chip = parseTeamPromptChip(text);
    expect(chip).toMatchObject({
      kind: "brief",
      teamId: "team-x-1",
      member: "agent3",
      taskId: "3",
      subject: "做一个示例页验证主题风格",
      summary: "做示例页",
    });
    expect(chip?.fullText).toContain("Task details");
  });

  test("parses continuation, auto-claim, peer and leader messages", () => {
    expect(
      parseTeamPromptChip(
        "[team t1] Continue your assigned task #1 (搭建项目骨架) from where you stopped. Your worktree is intact.",
      ),
    ).toMatchObject({ kind: "continuation", teamId: "t1", taskId: "1", subject: "搭建项目骨架" });

    expect(
      parseTeamPromptChip(
        "[team t2] You completed your previous task and automatically claimed the next one.\n\n<kova-team-brief team=\"t2\" member=\"a\">\nYour task #4: 补测试",
      ),
    ).toMatchObject({ kind: "auto_claim", teamId: "t2", taskId: "4", subject: "补测试" });

    expect(
      parseTeamPromptChip("[team t3] message from teammate api: 接口好了，可以联调"),
    ).toMatchObject({
      kind: "peer",
      teamId: "t3",
      peerName: "api",
      summary: "接口好了，可以联调",
    });

    expect(parseTeamPromptChip("[team t4] 先别改接口，等我确认")).toMatchObject({
      kind: "message",
      teamId: "t4",
      summary: "先别改接口，等我确认",
    });
    expect(parseTeamPromptChip("普通用户消息")).toBeNull();
  });
});
