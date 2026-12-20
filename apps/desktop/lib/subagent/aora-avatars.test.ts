/**
 * Aora 子智能体头像纯逻辑测试。
 *
 * 守住：
 * - 七套相册目录非空、id 唯一，生成的 `builtin:aora-...` 值符合 sidecar 白名单；
 * - 解析/构造值不依赖引擎，未知组合返回 null；
 * - 默认身份稳定（trim + 小写同一身份），配色在固定池内；
 * - 运行状态 → 表情映射与「是否动画」口径；
 * - 随机值始终是合法 Aora 值，且能限定相册。
 */
import { describe, expect, test } from "bun:test";
import {
  AORA_AVATAR_PREFIX,
  AORA_COLOR_SWATCHES,
  AORA_CORE_ALBUM,
  AORA_THEMES,
  DEFAULT_AORA_PRESETS,
  aoraAvatarRef,
  aoraAvatarValue,
  randomAoraAvatarValue,
  subagentAoraAgent,
  subagentAoraSeed,
  subagentAvatarAnimated,
  subagentAvatarRunState,
  subagentAvatarState,
  subagentToolAvatarState,
} from "./aora-avatars";

const BUILTIN_ID_RE = /^builtin:[a-z0-9][a-z0-9-]{0,39}$/;

describe("Aora 主题目录", () => {
  test("七套相册，主题 id 唯一，每套都有角色", () => {
    expect(AORA_THEMES).toHaveLength(7);
    expect(new Set(AORA_THEMES.map((theme) => theme.id)).size).toBe(7);
    for (const theme of AORA_THEMES) {
      expect(theme.id).toMatch(/^[a-z0-9-]+$/);
      expect(theme.zh.trim()).not.toBe("");
      expect(theme.en.trim()).not.toBe("");
      expect(theme.style.trim()).not.toBe("");
      expect(theme.variant.trim()).not.toBe("");
      expect(theme.cards.length).toBeGreaterThan(0);
    }
  });

  test("每套主题保留自己的签名画风（不是全部退回 solid）", () => {
    expect(
      Object.fromEntries(AORA_THEMES.map((theme) => [theme.id, theme.variant])),
    ).toEqual({
      halloween: "doodle",
      christmas: "felt",
      "spring-festival": "papercut",
      "mid-autumn": "lantern",
      easter: "pastel",
      summer: "soda",
      valentine: "candy",
    });
  });

  test("核心相册覆盖完整 roster，角色 id 唯一", () => {
    expect(AORA_CORE_ALBUM.id).toBe("core");
    expect(AORA_CORE_ALBUM.cards.length).toBeGreaterThan(60);
    const ids = AORA_CORE_ALBUM.cards.map((card) => card.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("全部角色生成的头像值能过 sidecar 的 builtin 白名单", () => {
    let themeCount = 0;
    for (const theme of AORA_THEMES) {
      for (const card of theme.cards) {
        const value = `${AORA_AVATAR_PREFIX}${theme.id}-${card.id}`;
        expect(value, value).toMatch(BUILTIN_ID_RE);
        expect(value.length).toBeLessThanOrEqual("builtin:".length + 40);
        for (const swatch of AORA_COLOR_SWATCHES) {
          const colored = `${value}-c${swatch.code}`;
          expect(colored, colored).toMatch(BUILTIN_ID_RE);
        }
        expect(card.zh.trim()).not.toBe("");
        expect(card.en.trim()).not.toBe("");
        expect(card.shape.trim()).not.toBe("");
        expect(card.color.trim()).not.toBe("");
        themeCount += 1;
      }
    }
    expect(themeCount).toBe(122);

    for (const card of AORA_CORE_ALBUM.cards) {
      const value = `${AORA_AVATAR_PREFIX}${AORA_CORE_ALBUM.id}-${card.id}`;
      expect(value, value).toMatch(BUILTIN_ID_RE);
      for (const swatch of AORA_COLOR_SWATCHES) {
        const colored = `${value}-c${swatch.code}`;
        expect(colored, colored).toMatch(BUILTIN_ID_RE);
      }
    }
  });

  test("同一相册内角色 id 唯一", () => {
    for (const album of [...AORA_THEMES, AORA_CORE_ALBUM]) {
      const ids = album.cards.map((card) => card.id);
      expect(new Set(ids).size, album.id).toBe(ids.length);
    }
  });
});

describe("aoraAvatarRef / aoraAvatarValue", () => {
  test("已知值解析出主题与角色；未知/畸形值返回 null", () => {
    const ref = aoraAvatarRef("builtin:aora-halloween-floaty");
    expect(ref?.album.id).toBe("halloween");
    expect(ref?.card.id).toBe("floaty");
    expect(ref?.value).toBe("builtin:aora-halloween-floaty");

    expect(aoraAvatarRef(undefined)).toBeNull();
    expect(aoraAvatarRef("")).toBeNull();
    expect(aoraAvatarRef("builtin:clay-01")).toBeNull();
    expect(aoraAvatarRef("builtin:aora-halloween-not-a-card")).toBeNull();
    expect(aoraAvatarRef("builtin:aora-not-a-theme-floaty")).toBeNull();

    const core = aoraAvatarRef("builtin:aora-core-mochi");
    expect(core?.album.id).toBe("core");
    expect(core?.card.id).toBe("mochi");
    expect(core?.value).toBe("builtin:aora-core-mochi");

    const colored = aoraAvatarRef("builtin:aora-core-mochi-c2");
    expect(colored?.album.id).toBe("core");
    expect(colored?.card.id).toBe("mochi");
    expect(colored?.colorOverride?.id).toBe("orange");
    expect(aoraAvatarRef("builtin:aora-core-mochi-cz")).toBeNull();
  });

  test("构造值：已知组合返回完整值，未知组合返回 null", () => {
    expect(aoraAvatarValue("christmas", "xm-tree")).toBe(
      "builtin:aora-christmas-xm-tree",
    );
    expect(aoraAvatarValue("core", "mochi")).toBe("builtin:aora-core-mochi");
    expect(aoraAvatarValue("core", "mochi", "2")).toBe(
      "builtin:aora-core-mochi-c2",
    );
    expect(aoraAvatarValue("core", "mochi", "z")).toBeNull();
    expect(aoraAvatarValue("christmas", "not-a-card")).toBeNull();
    expect(aoraAvatarValue("not-a-theme", "xm-tree")).toBeNull();
  });
});

describe("默认 Aora 身份", () => {
  test("同名恒定；trim + 小写看作同一身份", () => {
    expect(subagentAoraSeed("Explorer")).toBe(subagentAoraSeed("  explorer "));
    expect(subagentAoraAgent("Explorer").id).toBe(subagentAoraAgent(" explorer ").id);
    expect(subagentAoraSeed("")).toBe("kova-subagent-subagent");
  });

  test("默认形象来自精选 cast，不再抽三角/六边形等几何形", () => {
    const shapes = new Set<string>(
      DEFAULT_AORA_PRESETS.map((preset) => preset.shape),
    );
    // 24 个精选角色的 shape 不重复，保证同名散得开
    expect(DEFAULT_AORA_PRESETS).toHaveLength(24);
    expect(shapes.size).toBe(24);

    for (const name of ["Explorer", "Fixer", "客服", "Code-reviewer", ""]) {
      const agent = subagentAoraAgent(name);
      expect(
        DEFAULT_AORA_PRESETS.some(
          (preset) =>
            preset.shape === agent.shape && preset.color === agent.color,
        ),
        name,
      ).toBe(true);
    }

    for (const awkward of ["onigiri", "hex", "gem", "star", "heart", "planet"]) {
      expect(shapes.has(awkward)).toBe(false);
    }
  });
});

describe("运行状态映射", () => {
  test("运行/等待/终态映射到对应 Aora 表情", () => {
    expect(subagentAvatarState("running")).toBe("working");
    expect(subagentAvatarState("starting")).toBe("waiting");
    expect(subagentAvatarState("queued")).toBe("waiting");
    expect(subagentAvatarState("completed")).toBe("happy");
    expect(subagentAvatarState("failed")).toBe("sad");
    expect(subagentAvatarState("expired")).toBe("sad");
    expect(subagentAvatarState("truncated")).toBe("alerting");
    expect(subagentAvatarState("stopped")).toBe("drowsy");
    expect(subagentAvatarState("interrupted")).toBe("drowsy");
    expect(subagentAvatarState(undefined)).toBeUndefined();
    expect(subagentAvatarState("unknown")).toBeUndefined();
  });

  test("只有运行/启动/排队阶段播动画", () => {
    expect(subagentAvatarAnimated("running")).toBe(true);
    expect(subagentAvatarAnimated("starting")).toBe(true);
    expect(subagentAvatarAnimated("queued")).toBe(true);
    expect(subagentAvatarAnimated("completed")).toBe(false);
    expect(subagentAvatarAnimated("failed")).toBe(false);
    expect(subagentAvatarAnimated(undefined)).toBe(false);
  });
});

describe("运行时当前动作映射", () => {
  test("未完成的工具/思考/成文切成更细的表情", () => {
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [{ kind: "tool", toolName: "read", done: false }],
      }),
    ).toBe("reading");
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [{ kind: "tool", toolName: "grep", done: false }],
      }),
    ).toBe("searching");
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [{ kind: "tool", toolName: "write", done: false }],
      }),
    ).toBe("writing");
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [{ kind: "thinking", done: false }],
      }),
    ).toBe("thinking");
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [{ kind: "text", done: false }],
      }),
    ).toBe("writing");
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [{ kind: "retry" }],
      }),
    ).toBe("waiting");
  });

  test("按最近一个未完成块取状态；未知工具回 working", () => {
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [
          { kind: "tool", toolName: "read", done: true },
          { kind: "tool", toolName: "edit", done: false },
        ],
      }),
    ).toBe("writing");
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [{ kind: "tool", toolName: "some_mcp_tool", done: false }],
      }),
    ).toBe("working");
    expect(
      subagentAvatarRunState({
        status: "running",
        blocks: [{ kind: "tool", toolName: "browser_click", done: false }],
      }),
    ).toBe("searching");
  });

  test("工具名单独映射：读/搜/写/浏览器/未知", () => {
    expect(subagentToolAvatarState("read")).toBe("reading");
    expect(subagentToolAvatarState("grep")).toBe("searching");
    expect(subagentToolAvatarState("write")).toBe("writing");
    expect(subagentToolAvatarState("browser_click")).toBe("searching");
    expect(subagentToolAvatarState("some_mcp_tool")).toBe("working");
  });

  test("终态/过期/空 run 仍按状态映射", () => {
    expect(
      subagentAvatarRunState({ status: "completed", blocks: [] }),
    ).toBe("happy");
    expect(
      subagentAvatarRunState({
        status: "running",
        expired: true,
        blocks: [],
      }),
    ).toBe("sad");
    expect(
      subagentAvatarRunState({ status: "truncated", blocks: [] }),
    ).toBe("alerting");
    expect(subagentAvatarRunState(undefined)).toBeUndefined();
  });
});

describe("randomAoraAvatarValue", () => {
  test("任意相册随机都是合法 Aora 值", () => {
    for (let i = 0; i < 20; i += 1) {
      const value = randomAoraAvatarValue();
      expect(value).not.toBeNull();
      expect(value!).toMatch(BUILTIN_ID_RE);
      expect(aoraAvatarRef(value!)).not.toBeNull();
    }
  });

  test("指定相册时只在该相册里挑", () => {
    for (let i = 0; i < 10; i += 1) {
      const value = randomAoraAvatarValue("spring-festival");
      expect(aoraAvatarRef(value!)?.album.id).toBe("spring-festival");
    }
  });

  test("随机性真实存在：跨相册多次调用不会总是同一张", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 30; i += 1) seen.add(randomAoraAvatarValue()!);
    expect(seen.size).toBeGreaterThan(5);
  });
});
