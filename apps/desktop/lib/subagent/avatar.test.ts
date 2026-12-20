/**
 * 子智能体头像纯逻辑测试（不加载引擎/Clay 生成器）。
 *
 * 守住：
 * - 头像值分流：data URL 出图、旧版 Clay 进 clay 分支、Aora 进主题分支、
 *   空/未知回落按名称自动的 Aora；
 * - 同步芯片路径只认 data URL，Clay/Aora 交给宿主异步升级；
 * - 头像值的放行规则与 sidecar 的 normalizeSubagentAvatar 对齐。
 *
 * Clay 预设的实际 SVG 生成测试在 clay-avatar.test.ts。
 */
import { describe, expect, test } from "bun:test";
import {
  BUILTIN_AVATAR_PREFIX,
  SUBAGENT_AVATAR_MAX_LENGTH,
  legacyClayId,
  resolveSubagentAvatar,
  resolveSubagentAvatarSrc,
  subagentAvatarSrc,
  subagentAvatarValidationError,
} from "./avatar";

const PNG_1PX =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("subagentAvatarSrc", () => {
  test("图片 data URL 原样返回；builtin/其它形态一律 null", () => {
    expect(subagentAvatarSrc(PNG_1PX)).toBe(PNG_1PX);
    expect(subagentAvatarSrc("data:image/svg+xml;base64,PHN2Zy8+")).toBe(
      "data:image/svg+xml;base64,PHN2Zy8+",
    );
    expect(subagentAvatarSrc(`${BUILTIN_AVATAR_PREFIX}clay-01`)).toBeNull();
    expect(subagentAvatarSrc("builtin:aora-halloween-floaty")).toBeNull();
    expect(subagentAvatarSrc("https://example.com/a.png")).toBeNull();
    expect(subagentAvatarSrc("/Users/me/a.png")).toBeNull();
    expect(subagentAvatarSrc("data:text/html;base64,PGI+")).toBeNull();
    expect(subagentAvatarSrc("")).toBeNull();
    expect(subagentAvatarSrc(undefined)).toBeNull();
    expect(subagentAvatarSrc(null)).toBeNull();
  });
});

describe("legacyClayId（旧版 Clay 值解析）", () => {
  test("只认 builtin:clay- 前缀，返回裸 id", () => {
    expect(legacyClayId("builtin:clay-01")).toBe("clay-01");
    expect(legacyClayId("builtin:clay-24")).toBe("clay-24");
    expect(legacyClayId("builtin:aora-halloween-floaty")).toBeNull();
    expect(legacyClayId("builtin:other-01")).toBeNull();
    expect(legacyClayId(PNG_1PX)).toBeNull();
    expect(legacyClayId("")).toBeNull();
    expect(legacyClayId(undefined)).toBeNull();
  });
});

describe("resolveSubagentAvatar（显式值 → 渲染分支）", () => {
  test("旧版 Clay → clay 分支；Aora → 主题分支；data URL → 图片分支", () => {
    expect(resolveSubagentAvatar("builtin:clay-07")).toEqual({
      kind: "clay",
      id: "clay-07",
    });

    const aoraValue = "builtin:aora-halloween-floaty";
    const aora = resolveSubagentAvatar(aoraValue);
    expect(aora.kind).toBe("aora-theme");
    if (aora.kind === "aora-theme") {
      expect(aora.ref.value).toBe(aoraValue);
      expect(aora.ref.album.id).toBe("halloween");
      expect(aora.ref.card.id).toBe("floaty");
    }

    const colored = resolveSubagentAvatar("builtin:aora-core-mochi-c2");
    expect(colored.kind).toBe("aora-theme");
    if (colored.kind === "aora-theme") {
      expect(colored.ref.card.id).toBe("mochi");
      expect(colored.ref.colorOverride?.id).toBe("orange");
    }

    expect(resolveSubagentAvatar(PNG_1PX)).toEqual({
      kind: "image",
      src: PNG_1PX,
    });
  });

  test("空/未知/非法值回落按名称自动的 Aora", () => {
    for (const value of [
      undefined,
      null,
      "",
      "builtin:does-not-exist",
      "builtin:clay-",
      "https://example.com/a.png",
    ]) {
      expect(resolveSubagentAvatar(value)).toEqual({ kind: "aora-auto" });
    }
  });
});

describe("resolveSubagentAvatarSrc（同步芯片路径）", () => {
  test("只有 data URL 同步返回；Clay/Aora/空值返回 null", () => {
    expect(resolveSubagentAvatarSrc(PNG_1PX)).toBe(PNG_1PX);
    expect(resolveSubagentAvatarSrc("builtin:clay-01")).toBeNull();
    expect(resolveSubagentAvatarSrc("builtin:aora-halloween-floaty")).toBeNull();
    expect(resolveSubagentAvatarSrc(undefined)).toBeNull();
    expect(resolveSubagentAvatarSrc("")).toBeNull();
    expect(resolveSubagentAvatarSrc("https://example.com/a.png")).toBeNull();
  });
});

describe("subagentAvatarValidationError（与 sidecar 规则对齐）", () => {
  test("空=清除、Clay/Aora 内置 id、图片 data URL 都合法", () => {
    expect(subagentAvatarValidationError("")).toBeUndefined();
    expect(subagentAvatarValidationError("   ")).toBeUndefined();
    expect(subagentAvatarValidationError("builtin:clay-01")).toBeUndefined();
    expect(
      subagentAvatarValidationError("builtin:aora-spring-festival-sf-waddle-scarf"),
    ).toBeUndefined();
    expect(subagentAvatarValidationError("builtin:aora-core-mochi-c2")).toBeUndefined();
    // 最长主题卡 + 单字符色号 = 40，刚好卡在白名单上限
    expect(
      subagentAvatarValidationError(
        "builtin:aora-spring-festival-sf-lulu-crackers-ca",
      ),
    ).toBeUndefined();
    expect(subagentAvatarValidationError(PNG_1PX)).toBeUndefined();
    expect(subagentAvatarValidationError("data:image/webp;base64,UklGRg==")).toBeUndefined();
  });

  test("http 地址 / 本地路径 / 非图片 MIME / 畸形内置 id 给出错误文案", () => {
    for (const bad of [
      "https://example.com/a.png",
      "/Users/me/a.png",
      "data:text/html;base64,PGI+",
      "data:image/png,notbase64",
      "builtin:",
      "builtin:Clay 01",
      `builtin:aora-halloween-${"x".repeat(40)}`,
    ]) {
      expect(subagentAvatarValidationError(bad)).toBeString();
    }
  });

  test("超过体积上限的 data URL 报'过大'而不是'不支持'", () => {
    const huge = `data:image/png;base64,${"A".repeat(SUBAGENT_AVATAR_MAX_LENGTH)}`;
    expect(subagentAvatarValidationError(huge)).toMatch(/过大/);
  });
});
