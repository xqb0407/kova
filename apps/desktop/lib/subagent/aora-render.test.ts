/**
 * Aora 渲染支撑的集成测试（会加载引擎，体积比纯逻辑测试大，但守住真正的
 * 主题包动态 import + installTheme + 静态帧生成链路）。
 */
import { describe, expect, test } from "bun:test";
import { renderStaticSvgDataUrl } from "@aora-bot/react";
import {
  AORA_THEME_LOADER_IDS,
  ensureAoraTheme,
  renderAoraAlbumPreviews,
  renderAoraAvatarDataUrl,
  resolveAoraAvatarRender,
} from "./aora-render";
import {
  AORA_CORE_ALBUM,
  AORA_THEMES,
  DEFAULT_AORA_PRESETS,
} from "./aora-avatars";

describe("Aora 渲染支撑", () => {
  test("手写主题 loader 覆盖目录里的每一套", () => {
    expect([...AORA_THEME_LOADER_IDS].sort()).toEqual(
      AORA_THEMES.map((theme) => theme.id).sort(),
    );
  });

  test("默认 24 个 cast 预设都能渲染", () => {
    for (const preset of DEFAULT_AORA_PRESETS) {
      const src = renderStaticSvgDataUrl({
        shape: preset.shape as never,
        color: preset.color as never,
        sizePx: 32,
      });
      expect(src.startsWith("data:image/svg+xml,"), preset.shape).toBe(true);
    }
  });

  test("默认身份能生成静态帧（不依赖主题包）", async () => {
    const src = await renderAoraAvatarDataUrl(undefined, "Explorer", {
      state: "working",
      sizePx: 64,
    });
    expect(src.startsWith("data:image/svg+xml,")).toBe(true);
    expect(decodeURIComponent(src)).toContain("<svg");
  });

  test("显式主题卡会安装主题并按目录 shape/color 渲染", async () => {
    const info = await resolveAoraAvatarRender(
      "builtin:aora-halloween-floaty",
      "Explorer",
    );
    expect(info.card?.id).toBe("floaty");
    expect(info.shape).toBe("spook");
    expect(info.color).toBe("cream");
    expect(info.styleId).toBe("vector");
    expect(info.variant).toBe("doodle");

    const src = await renderAoraAvatarDataUrl(
      "builtin:aora-halloween-floaty",
      "Explorer",
      { state: "happy", sizePx: 64 },
    );
    expect(src.startsWith("data:image/svg+xml,")).toBe(true);
  });

  test("核心 cast 不需要主题包，直接按 cast 的 shape/color 渲染", async () => {
    const info = await resolveAoraAvatarRender(
      "builtin:aora-core-mochi",
      "Explorer",
    );
    expect(info.card?.id).toBe("mochi");
    expect(info.shape).toBe("mochi");
    expect(info.color).toBe("blue");
    expect(info.styleId).toBe("vector");
    expect(info.variant).toBe("solid");

    const colored = await resolveAoraAvatarRender(
      "builtin:aora-core-mochi-c2",
      "Explorer",
    );
    expect(colored.color).toBe("orange");
    expect(colored.shape).toBe("mochi");

    const previews = await renderAoraAlbumPreviews("core", 16);
    expect(previews).toHaveLength(AORA_CORE_ALBUM.cards.length);
    expect(previews[0]?.src.startsWith("data:image/svg+xml,")).toBe(true);
  });

  test("相册预览批量生成，且只包含该主题自己的角色", async () => {
    const previews = await renderAoraAlbumPreviews("valentine", 32);
    expect(previews).toHaveLength(14);
    expect(previews[0]?.card.id).toBe("vl-bonbon");
    for (const preview of previews) {
      expect(preview.src.startsWith("data:image/svg+xml,")).toBe(true);
    }
  });

  test("abort 后立即停止，不生成也不写缓存", async () => {
    const controller = new AbortController();
    controller.abort();
    const previews = await renderAoraAlbumPreviews("summer", 32, {
      signal: controller.signal,
    });
    expect(previews).toEqual([]);
  });

  test("同一相册的并发生成共享同一份结果", async () => {
    const [first, second] = await Promise.all([
      renderAoraAlbumPreviews("easter", 32),
      renderAoraAlbumPreviews("easter", 32),
    ]);
    expect(first).toBe(second);
  });

  test("生成中途 abort：返回空且不写缓存，下一次可以重新生成", async () => {
    await ensureAoraTheme("halloween");
    const controller = new AbortController();
    const pending = renderAoraAlbumPreviews("halloween", 32, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 0);

    expect(await pending).toEqual([]);
    const retried = await renderAoraAlbumPreviews("halloween", 32);
    expect(retried).toHaveLength(23);
  });
});
