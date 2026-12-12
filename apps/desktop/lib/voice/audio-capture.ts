/**
 * 麦克风采集：16k 单声道 Float32，分块回调（约每 64ms 一块）。
 *
 * 首选 AudioWorklet（public/voice/pcm-worklet.js，手写静态资源），
 * 失败回退 ScriptProcessor（旧内核/受限环境）。AudioContext 直接以 16k 创建，
 * Chromium 会自动重采样设备输入；万一平台给不到 16k，再用线性插值兜底。
 */
import { STT_SAMPLE_RATE } from "./wav";
import { t } from "@/lib/i18n";

export type AudioCapture = {
  sampleRate: number;
  stop: () => void;
};

export type StartAudioCaptureOptions = {
  onSamples: (samples: Float32Array) => void;
  /** 0..1 的平滑电平（录音按钮/波形反馈用） */
  onLevel?: (level: number) => void;
};

function computeLevel(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  // RMS 的视觉映射：0.02 已经很响，放大到 0..1
  return Math.min(1, Math.sqrt(sum / Math.max(1, samples.length)) * 8);
}

/** 任意采样率 → 16k 的线性插值；跨块保留小数位置，避免每块重新对齐 */
class LinearResampler {
  private position = 0;
  private lastSample = 0;

  constructor(private readonly ratio: number) {}

  process(input: Float32Array): Float32Array {
    if (this.ratio === 1) return input;
    const outLength = Math.max(
      0,
      Math.floor((input.length - this.position) / this.ratio),
    );
    const out = new Float32Array(outLength);
    for (let i = 0; i < outLength; i += 1) {
      const pos = this.position + i * this.ratio;
      const index = Math.floor(pos);
      const frac = pos - index;
      const a =
        index <= 0 ? this.lastSample : input[index - 1] ?? this.lastSample;
      const b = input[index] ?? a;
      out[i] = a + (b - a) * frac;
    }
    this.position += outLength * this.ratio;
    // 保留不足一个样本的小数位置，并把已消费的最后样本留作下块起点
    const consumedFloor = Math.floor(this.position);
    this.lastSample =
      input[Math.min(consumedFloor, input.length - 1)] ?? this.lastSample;
    this.position -= consumedFloor;
    return out;
  }
}

async function buildGraph(
  ctx: AudioContext,
  stream: MediaStream,
  emit: (samples: Float32Array) => void,
): Promise<() => void> {
  const source = ctx.createMediaStreamSource(stream);
  // 静音增益接到 destination：保证音频图被驱动（不播放、不回授）
  const sink = ctx.createGain();
  sink.gain.value = 0;
  sink.connect(ctx.destination);

  let disposeNodes: () => void;
  try {
    const url = new URL("/voice/pcm-worklet.js", window.location.href);
    await ctx.audioWorklet.addModule(url.toString());
    const node = new AudioWorkletNode(ctx, "kova-pcm-capture", {
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    node.port.onmessage = (event: MessageEvent<Float32Array>) => {
      emit(event.data);
    };
    source.connect(node);
    node.connect(sink);
    disposeNodes = () => {
      node.port.onmessage = null;
      node.disconnect();
    };
  } catch {
    const sp = ctx.createScriptProcessor(4096, 1, 1);
    sp.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      emit(new Float32Array(input));
    };
    source.connect(sp);
    sp.connect(sink);
    disposeNodes = () => {
      sp.onaudioprocess = null;
      sp.disconnect();
    };
  }

  return () => {
    try {
      disposeNodes();
    } catch {
      // no-op
    }
    try {
      source.disconnect();
    } catch {
      // no-op
    }
    try {
      sink.disconnect();
    } catch {
      // no-op
    }
  };
}

export async function startAudioCapture(
  options: StartAudioCaptureOptions,
): Promise<AudioCapture> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.getUserMedia
  ) {
    throw new Error(t("chat.composer.micUnsupported"));
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });

  let ctx: AudioContext;
  try {
    ctx = new AudioContext({
      sampleRate: STT_SAMPLE_RATE,
      latencyHint: "interactive",
    });
  } catch {
    ctx = new AudioContext();
  }

  const resampler =
    ctx.sampleRate === STT_SAMPLE_RATE
      ? null
      : new LinearResampler(ctx.sampleRate / STT_SAMPLE_RATE);

  const emit = (source: Float32Array) => {
    const samples = resampler ? resampler.process(source) : source;
    options.onLevel?.(computeLevel(samples));
    options.onSamples(samples);
  };

  const disposeGraph = await buildGraph(ctx, stream, emit);
  if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);

  let stopped = false;
  return {
    sampleRate: STT_SAMPLE_RATE,
    stop: () => {
      if (stopped) return;
      stopped = true;
      disposeGraph();
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // no-op
        }
      }
      void ctx.close().catch(() => undefined);
    },
  };
}

/** getUserMedia 失败信息 → 可展示文案（权限拒绝/无设备分开讲） */
export function audioErrorMessage(error: unknown): string {
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return t("chat.composer.micPermissionDenied");
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return t("chat.composer.micNotFound");
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return t("chat.composer.micBusy");
  }
  return error instanceof Error ? error.message : t("chat.composer.micUnsupported");
}
