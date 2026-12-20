/**
 * 旧版 Clay 头像生成测试（会加载 DiceBear；只服务历史 `builtin:clay-XX` 值）。
 *
 * 守住：
 * - 24 个预设 id 唯一、符合 kv 校验字符集；
 * - 每个预设生成稳定的 base64 SVG data URL、参数真的进了 SVG；
 * - 未知 id 返回 null（渲染层回落 Bot，不出破图）。
 */
import { describe, expect, test } from "bun:test";
import {
  CLAY_AVATAR_PRESETS,
  builtinAvatarSrc,
} from "./clay-avatar";

const DATA_URL_PREFIX = "data:image/svg+xml;base64,";

function decodeDataUrl(url: string): string {
  return atob(url.slice(DATA_URL_PREFIX.length));
}

describe("旧版 Clay 预设", () => {
  test("id 唯一且符合 kv 校验的字符集", () => {
    const ids = CLAY_AVATAR_PRESETS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/);
  });

  test("24 个预设都还在", () => {
    expect(CLAY_AVATAR_PRESETS.length).toBe(24);
  });

  test("每个预设都能生成干净的矢量 base64 SVG data URL", () => {
    const generated = new Set<string>();
    for (const avatar of CLAY_AVATAR_PRESETS) {
      const src = builtinAvatarSrc(avatar.id);
      expect(src, avatar.id).not.toBeNull();
      expect(src!.startsWith(DATA_URL_PREFIX), avatar.id).toBe(true);

      const svg = decodeDataUrl(src!);
      expect(svg, avatar.id).toContain("<svg");
      expect(svg, avatar.id).toContain('viewBox="0 0 100 100"');
      // 内嵌位图会让"纯矢量、几 KB"的前提失效
      expect(svg, avatar.id).not.toContain("<image");
      expect(src!.length, avatar.id).toBeLessThan(16 * 1024);
      generated.add(src!);
    }
    expect(generated.size).toBe(CLAY_AVATAR_PRESETS.length);
  });

  test("同一 id 结果稳定且走缓存", () => {
    const first = builtinAvatarSrc("clay-01");
    expect(builtinAvatarSrc("clay-01")).toBe(first);
  });

  test("显式体色/背景色进入 SVG", () => {
    const svg = decodeDataUrl(builtinAvatarSrc("clay-01")!);
    expect(svg.toLowerCase()).toContain("#83b0a4"); // clay-01 体色（鼠尾草）
    expect(svg.toLowerCase()).toContain("#e2ecf4"); // clay-01 背景色（天蓝）
  });

  test("未知 id → null（渲染层回落 Bot，不出破图）", () => {
    expect(builtinAvatarSrc("does-not-exist")).toBeNull();
  });
});
