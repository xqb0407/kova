import { afterEach, describe, expect, test } from "bun:test";
import { isDesktop } from "@/lib/desktop-env";

/**
 * 桌面判定只认 preload 注入的 __KOVA_DESKTOP__ 标记。
 *
 * 之前为 /dev-preview/window-chrome 加过 `?platform=windows|mac` 覆盖，让
 * isDesktop() 在纯浏览器里也为 true。预览页删除后这个覆盖留了下来：浏览器
 * 打开 `/?platform=windows` 会进入桌面运行时，但拿不到 window.kovaHost，
 * 启动卡在侧车 ping 失败后的「本地服务启动失败」开屏。这里钉住「URL 参数
 * 不能伪造桌面」，避免以后再把平台模拟塞回宿主判定。
 */

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

function setWindow(value: unknown): void {
  Object.defineProperty(globalThis, "window", {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as { window?: unknown }).window;
});

describe("isDesktop", () => {
  test("浏览器里带 ?platform=windows 也不算桌面", () => {
    setWindow({ location: { search: "?platform=windows" } });
    expect(isDesktop()).toBe(false);
  });

  test("preload 注入标记才算桌面", () => {
    setWindow({ __KOVA_DESKTOP__: true });
    expect(isDesktop()).toBe(true);
  });
});
