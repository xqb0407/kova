import { describe, expect, test } from "bun:test";
import { resolveArchiveUrl, STT_MODELS } from "../main/voice/models";

const SENSE = STT_MODELS.find((m) => m.id === "sense-voice-int8")!;

describe("模型下载地址解析", () => {
  test("官方源：mirror 空/非法回落 GitHub 官方地址", () => {
    const official = SENSE.archiveUrl;
    expect(resolveArchiveUrl(SENSE, undefined)).toBe(official);
    expect(resolveArchiveUrl(SENSE, "")).toBe(official);
    expect(resolveArchiveUrl(SENSE, "  ")).toBe(official);
    // 非 http 协议（file:// 等）不允许从 IPC 侧漏进下载器
    expect(resolveArchiveUrl(SENSE, "file:///etc")).toBe(official);
    expect(resolveArchiveUrl(SENSE, "not-a-url")).toBe(official);
  });

  test("镜像前缀：拼接在官方完整地址前，尾斜杠归一", () => {
    expect(resolveArchiveUrl(SENSE, "https://mirror.ghproxy.com")).toBe(
      `https://mirror.ghproxy.com/${officialUrl(SENSE)}`,
    );
    expect(resolveArchiveUrl(SENSE, "https://mirror.ghproxy.com/")).toBe(
      `https://mirror.ghproxy.com/${officialUrl(SENSE)}`,
    );
  });

  test("目录清单：5 个模型、id 唯一、归档字节数与 sha256 已钉死", () => {
    expect(STT_MODELS.length).toBe(5);
    expect(new Set(STT_MODELS.map((m) => m.id)).size).toBe(5);
    for (const spec of STT_MODELS) {
      expect(spec.downloadSizeBytes).toBeGreaterThan(0);
      expect(spec.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(spec.archiveUrl).toMatch(/^https:\/\/github\.com\//);
    }
  });
});

function officialUrl(spec: { archiveUrl: string }): string {
  // 官方地址本身以 https:// 开头；镜像语义 = prefix/整条官方 URL
  return spec.archiveUrl;
}
