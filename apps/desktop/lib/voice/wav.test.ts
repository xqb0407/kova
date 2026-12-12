import { describe, expect, test } from "bun:test";
import { encodeWav16, WAV_HEADER_BYTES } from "./wav";

describe("WAV 编码", () => {
  test("44 字节头 + 16bit PCM，单声道 16k", () => {
    const samples = new Float32Array(16);
    samples[0] = 0; // 0
    samples[1] = 1; // 0x7fff
    samples[2] = -1; // -0x8000
    const bytes = encodeWav16(samples);
    expect(bytes.length).toBe(WAV_HEADER_BYTES + 16 * 2);

    const view = new DataView(bytes.buffer);
    const ascii = (offset: number, n: number) =>
      String.fromCharCode(...bytes.subarray(offset, offset + n));
    expect(ascii(0, 4)).toBe("RIFF");
    expect(ascii(8, 4)).toBe("WAVE");
    expect(ascii(12, 4)).toBe("fmt ");
    expect(ascii(36, 4)).toBe("data");
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(16 * 2);
    expect(view.getInt16(WAV_HEADER_BYTES, true)).toBe(0);
    expect(view.getInt16(WAV_HEADER_BYTES + 2, true)).toBe(0x7fff);
    expect(view.getInt16(WAV_HEADER_BYTES + 4, true)).toBe(-0x8000);
  });

  test("超界样本夹取，不溢出", () => {
    const bytes = encodeWav16(new Float32Array([2, -2]));
    const view = new DataView(bytes.buffer);
    expect(view.getInt16(WAV_HEADER_BYTES, true)).toBe(0x7fff);
    expect(view.getInt16(WAV_HEADER_BYTES + 2, true)).toBe(-0x8000);
  });
});
