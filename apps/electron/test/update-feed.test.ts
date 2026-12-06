import { describe, expect, test } from "bun:test";
import { releaseDirUrl } from "../main/update-feed";

describe("应用内升级 feed 推导", () => {
  test("GitHub Release 直链 → 同目录", () => {
    expect(
      releaseDirUrl(
        "https://github.com/xqb0407/kova/releases/download/v1.2.11/Kova_1.2.11_x64-setup.exe",
      ),
    ).toBe("https://github.com/xqb0407/kova/releases/download/v1.2.11/");
  });

  test("丢弃查询串与 fragment", () => {
    expect(
      releaseDirUrl("https://cdn.example.com/updates/1.2.11/Kova-setup.exe?x=1#frag"),
    ).toBe("https://cdn.example.com/updates/1.2.11/");
  });

  test("macOS dmg 直链 → 同目录", () => {
    expect(
      releaseDirUrl(
        "https://github.com/xqb0407/kova/releases/download/v1.2.11/Kova_1.2.11_arm64.dmg",
      ),
    ).toBe("https://github.com/xqb0407/kova/releases/download/v1.2.11/");
  });

  test("只接受 http(s) 与 exe/dmg 直链", () => {
    expect(releaseDirUrl("file:///Users/me/Kova-setup.exe")).toBeNull();
    expect(releaseDirUrl("https://example.com/updates/latest")).toBeNull();
    expect(releaseDirUrl("https://example.com/updates/Kova.zip")).toBeNull();
    expect(releaseDirUrl(null)).toBeNull();
    expect(releaseDirUrl("not a url")).toBeNull();
  });
});
