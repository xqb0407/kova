/**
 * sherpa-onnx-node 的最小类型面（N-API 原生模块；平台包由 optionalDependencies
 * 提供预编译产物）。只声明我们用到的部分，避免引入上游的类型包。
 */
declare module "sherpa-onnx-node" {
  export type OfflineRecognizerResult = {
    text: string;
    tokens?: string[];
    timestamps?: number[];
    lang?: string;
  };

  export class OfflineStream {
    acceptWaveform(input: {
      sampleRate: number;
      samples: Float32Array;
    }): void;
  }

  export class OfflineRecognizer {
    constructor(config: unknown);
    static createAsync(config: unknown): Promise<OfflineRecognizer>;
    createStream(hotwords?: string): OfflineStream;
    decodeAsync(stream: OfflineStream): Promise<OfflineRecognizerResult>;
    decode(stream: OfflineStream): void;
    getResult(stream: OfflineStream): OfflineRecognizerResult;
  }
}
