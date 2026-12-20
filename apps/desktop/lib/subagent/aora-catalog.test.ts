/**
 * 生成目录与引擎 manifest 的一致性守卫。
 *
 * 目录是 @aora-bot/react 的生成物；升级依赖后忘记重跑生成器时，主题 id、
 * cast 顺序/数量会在这里直接报错，而不是等运行时形状/颜色对不上。
 */
import { describe, expect, test } from "bun:test";
import { THEME_MANIFEST } from "@aora-bot/react";
import { AORA_THEMES } from "./aora-avatars";

describe("Aora 生成目录 ↔ THEME_MANIFEST", () => {
  test("七套主题 id、顺序一致", () => {
    expect(AORA_THEMES.map((theme) => theme.id)).toEqual(
      THEME_MANIFEST.map((theme) => theme.id),
    );
  });

  test("每套相册只收该主题自己的 cast，且顺序与 manifest 一致", () => {
    for (const album of AORA_THEMES) {
      const manifest = THEME_MANIFEST.find((theme) => theme.id === album.id);
      expect(manifest, album.id).toBeDefined();
      expect(album.cards.map((card) => card.id), album.id).toEqual([
        ...manifest!.cast,
      ]);
    }
  });
});
