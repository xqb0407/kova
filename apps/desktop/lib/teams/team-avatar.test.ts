/** 团队 agent 吉祥物映射单测。 */
import { describe, expect, test } from "bun:test";
import { teamMemberAvatarAgent, teamMemberAvatarState } from "./team-avatar";

describe("team-avatar", () => {
  test("member status maps to an animation state", () => {
    expect(teamMemberAvatarState("running")).toBe("working");
    expect(teamMemberAvatarState("starting")).toBe("spawning");
    expect(teamMemberAvatarState("needs_attention")).toBe("alerting");
    expect(teamMemberAvatarState("paused")).toBe("drowsy");
    expect(teamMemberAvatarState("completed")).toBe("happy");
    expect(teamMemberAvatarState("failed")).toBe("sad");
    expect(teamMemberAvatarState("stopped")).toBe("drowsy");
    expect(teamMemberAvatarState("interrupted")).toBe("drowsy");
    expect(teamMemberAvatarState(undefined)).toBe("idle");
    expect(teamMemberAvatarState("weird")).toBe("idle");
  });

  test("agent identity is deterministic and namespaced", () => {
    const api = teamMemberAvatarAgent("api");
    expect(api).toMatchObject({ id: "kova-team-api", name: "api" });
    expect(api.color).toBeTruthy();
    expect(api.color).not.toBe("red");
    expect(teamMemberAvatarAgent("  api ")).toEqual(api);
    expect(teamMemberAvatarAgent("")).toMatchObject({
      id: "kova-team-teammate",
      name: "teammate",
    });
  });
});
