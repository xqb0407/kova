/**
 * 麦克风 PCM 采集 AudioWorklet：攒 1024 个样本（16k 下约 64ms）发一次，
 * 用 transfer 把 Float32Array 所有权交给主线程，避免每 128 帧一条消息。
 */
class KovaPcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(1024);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i += 1) {
      this.buffer[this.filled] = channel[i];
      this.filled += 1;
      if (this.filled === this.buffer.length) {
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Float32Array(1024);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("kova-pcm-capture", KovaPcmCapture);
