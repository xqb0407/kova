import { describe, expect, test } from "bun:test";
import { formatTurnShotUrl } from "./turn-shot-url";

describe("formatTurnShotUrl", () => {
  test("本地文件：只出文件名（完整路径留给 title）", () => {
    expect(
      formatTurnShotUrl("file:///Users/herther/Library/Application%20Support/app/index.html"),
    ).toBe("index.html");
  });

  test("http(s)：host + path，去掉协议与查询串", () => {
    expect(formatTurnShotUrl("https://nimbus.dev/pricing?a=1")).toBe("nimbus.dev/pricing");
    expect(formatTurnShotUrl("http://nimbus.dev/")).toBe("nimbus.dev");
  });

  test("非 URL 串与空串原样返回", () => {
    expect(formatTurnShotUrl("not a url")).toBe("not a url");
    expect(formatTurnShotUrl("  ")).toBe("");
  });
});
