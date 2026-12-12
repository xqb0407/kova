/**
 * Float32 PCM → 16-bit PCM WAV（16k 单声道）。
 * 远程接口一律发 WAV：OpenAI/Groq/SiliconFlow/自建 whisper 服务都认，
 * 不需要各家约定不同的裸 PCM 容器。
 */
export const STT_SAMPLE_RATE = 16_000;

export const WAV_HEADER_BYTES = 44;

/** 写 44 字节 RIFF 头 + 16bit little-endian 样本 */
export function encodeWav16(
  samples: Float32Array,
  sampleRate = STT_SAMPLE_RATE,
): Uint8Array {
  const frames = samples.length;
  const dataBytes = frames * 2;
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(out.buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = WAV_HEADER_BYTES;
  for (let i = 0; i < frames; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    // 与主流实现一致：负半轴取 0x8000，正半轴取 0x7FFF
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return out;
}

/** bytes → base64（分段编码，避免大数组展开爆栈） */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Float32 音频 → base64 WAV（远程转写载荷） */
export function wavBase64(
  samples: Float32Array,
  sampleRate = STT_SAMPLE_RATE,
): string {
  return bytesToBase64(encodeWav16(samples, sampleRate));
}

/**
 * Float32 音频 → 裸 16bit PCM 的 base64（本地 IPC 载荷）。
 * 桌面桥的 serializeArgs 会递归展开对象，TypedArray 过 IPC 会退化成普通对象，
 * 所以本地推理统一传 base64 字符串，由主进程还原成 Float32。
 */
export function pcm16Base64(samples: Float32Array): string {
  const frames = samples.length;
  const bytes = new Uint8Array(frames * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < frames; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(
      i * 2,
      clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff,
      true,
    );
  }
  return bytesToBase64(bytes);
}
