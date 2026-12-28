import { describe, expect, it } from "bun:test";
import {
  canonicalizeSnapshotImages,
  internImageDataUrl,
} from "./snapshot-images";

describe("snapshot-images", () => {
  it("在快照 content 里把 image 块 base64 原地规范成 data URL", () => {
    const block = { type: "image", data: "AAAA", mimeType: "image/png" };
    const snapshot = {
      messages: [{ role: "toolResult", content: [block] }],
    };
    canonicalizeSnapshotImages(snapshot);
    expect(block.data).toBe("data:image/png;base64,AAAA");
  });

  it("相同图片经 intern 后共享同一个字符串引用，避免多份 base64 副本", () => {
    const raw = "x".repeat(20000);
    const a = internImageDataUrl(raw, "image/jpeg");
    const b = internImageDataUrl(raw, "image/jpeg");
    expect(a).toBe(b);
    expect(a).toBe(`data:image/jpeg;base64,${raw}`);
  });

  it("完整内容作键：只在采样区间外不同的两张图不会碰撞复用", () => {
    const base = "a".repeat(60000);
    const first = `${base.slice(0, 20000)}X${base.slice(20001)}`;
    const second = `${base.slice(0, 20000)}Y${base.slice(20001)}`;
    const a = internImageDataUrl(first, "image/png");
    const b = internImageDataUrl(second, "image/png");
    expect(a).not.toBe(b);
    expect(a.endsWith(first)).toBe(true);
    expect(b.endsWith(second)).toBe(true);
  });

  it("已是 data URL 的块保持原样，不重复加前缀", () => {
    const data = "data:image/png;base64,AAAA";
    const block = { type: "image", data, mimeType: "image/png" };
    canonicalizeSnapshotImages({ messages: [{ content: [block] }] });
    expect(block.data).toBe(data);
  });

  it("跳过非图片块与非数组 content", () => {
    const text = { type: "text", text: "hello" };
    canonicalizeSnapshotImages({
      messages: [
        { role: "user", content: "plain" },
        { role: "assistant", content: [text] },
      ],
    });
    expect(text).toEqual({ type: "text", text: "hello" });
  });

  it("只规范化白名单 MIME，并把 image/jpg 归一成 image/jpeg", () => {
    const jpg = { type: "image", data: "AAAA", mimeType: "image/jpg" };
    const svg = { type: "image", data: "BBBB", mimeType: "image/svg+xml" };
    const missing = { type: "image", data: "CCCC" };
    canonicalizeSnapshotImages({
      messages: [{ role: "user", content: [jpg, svg, missing] }],
    });
    expect(jpg).toEqual({
      type: "image",
      data: "data:image/jpeg;base64,AAAA",
      mimeType: "image/jpeg",
    });
    // 非白名单/缺失 MIME 保持原样，交给投影走原有的拒绝/占位路径
    expect(svg).toEqual({ type: "image", data: "BBBB", mimeType: "image/svg+xml" });
    expect(missing).toEqual({ type: "image", data: "CCCC" });
  });
});
