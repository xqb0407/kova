/**
 * 本地语音模型目录与安装器（设置 → 模型 → 语音输入）。
 *
 * 模型来自 sherpa-onnx 官方 release（GitHub，tar.bz2），每个条目钉死：
 * 归档字节数 + sha256 + 解压目录名 + 必需文件。下载支持 Range 续传，落盘先写
 * `.part`，校验通过后再解压到临时目录、原子移入模型目录；任何一步失败都保留
 * `.part` 供续传，但不会把半成品标成已安装。
 *
 * 推理在 apps/electron/main/voice/recognizer.ts（sherpa-onnx-node，N-API）。
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  statSync,
} from "node:fs";
import {
  mkdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import { appDataDir } from "../paths";
import type {
  SttLocalModelEngine,
  SttLocalModelEntry,
  SttLocalModelInstallState,
  SttLocalModelSpec,
} from "pi-protocol";

/** 形状单源 pi-protocol（渲染层设置页同一个 DTO；这里只实现目录与安装器） */
export type SttModelEngine = SttLocalModelEngine;
export type SttModelSpec = SttLocalModelSpec;
export type SttModelInstallState = SttLocalModelInstallState;
export type SttModelEntry = SttLocalModelEntry;

/** 本机模型目录：<appData>/voice/models */
export function sttModelsDir(): string {
  return join(appDataDir(), "voice", "models");
}

const releaseArchive = (name: string) => ({
  archiveUrl: `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${name}.tar.bz2`,
  extractedDir: name,
});

/**
 * 镜像解析：mirror 非空 = 「前缀 + 官方完整地址」（ghproxy 类加速的标准用法）。
 * 前缀必须是 http(s)，否则静默回落官方源（设置页/harness 已先校验，这里是
 * 最后一道防线，防止 file:// 等协议从 IPC 侧漏进来）。
 */
export function resolveArchiveUrl(spec: SttModelSpec, mirror?: string): string {
  const prefix = (mirror ?? "").trim().replace(/\/+$/, "");
  if (!prefix || !/^https?:\/\//i.test(prefix)) return spec.archiveUrl;
  return `${prefix}/${spec.archiveUrl}`;
}

/**
 * 错误展示用的下载地址：去掉 query/hash。镜像前缀可能携带私有代理的
 * 鉴权 token（?token=…），不能随失败信息回显到 UI 与日志。
 */
function displayArchiveUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split("?")[0] ?? url;
  }
}

/**
 * 可选模型清单：用户按机器性能/语言需求自行下载，应用不预装。
 * 默认推荐 SenseVoice（158MB，中英日韩粤，出字快）；Qwen3-ASR（838MB）精度
 * 更好但体积大，作为可选；Dolphin 最轻；Whisper 覆盖 99 语言。
 */
export const STT_MODELS: readonly SttModelSpec[] = [
  {
    id: "qwen3-asr-0.6b-int8",
    label: "Qwen3-ASR 0.6B",
    description:
      "阿里巴巴开源，52 种语言与中文方言，中英混说最稳；约 838MB，体积较大。",
    languages: ["zh", "en", "ja", "ko", "yue"],
    downloadSizeBytes: 878_702_423,
    sha256:
      "393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96",
    ...releaseArchive("sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25"),
    engine: {
      family: "qwen3",
      convFrontend: "conv_frontend.onnx",
      encoder: "encoder.int8.onnx",
      decoder: "decoder.int8.onnx",
      tokenizer: "tokenizer",
    },
  },
  {
    id: "sense-voice-int8",
    label: "SenseVoice",
    description:
      "阿里 FunAudioLLM，中英日韩粤自动识别，体积小、出字快；约 158MB。",
    languages: ["zh", "en", "ja", "ko", "yue"],
    downloadSizeBytes: 165_783_878,
    sha256:
      "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63",
    ...releaseArchive(
      "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
    ),
    engine: {
      family: "sense_voice",
      model: "model.int8.onnx",
      tokens: "tokens.txt",
    },
    recommended: true,
  },
  {
    id: "dolphin-base-int8",
    label: "Dolphin Base",
    description:
      "80MB 小模型，40 种亚洲语言与中文方言，适合低配机器先试。",
    languages: ["zh", "yue", "ja", "ko", "th", "ru", "vi", "id"],
    downloadSizeBytes: 80_671_385,
    sha256:
      "6f23da2303c3c2e5fa6445c450fa2a7133cd57e3da070ae5f97ab9e0dfbb4a54",
    ...releaseArchive(
      "sherpa-onnx-dolphin-base-ctc-multi-lang-int8-2025-04-02",
    ),
    engine: {
      family: "dolphin",
      model: "model.int8.onnx",
      tokens: "tokens.txt",
    },
  },
  {
    id: "whisper-base",
    label: "Whisper Base",
    description:
      "OpenAI Whisper 多语种版，99 种语言自动识别；约 198MB。",
    languages: ["zh", "en", "ja", "ko", "fr", "de", "es", "ru"],
    downloadSizeBytes: 207_557_382,
    sha256:
      "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de",
    ...releaseArchive("sherpa-onnx-whisper-base"),
    engine: {
      family: "whisper",
      encoder: "base-encoder.int8.onnx",
      decoder: "base-decoder.int8.onnx",
      tokens: "base-tokens.txt",
    },
  },
  {
    id: "whisper-turbo",
    label: "Whisper Turbo",
    description:
      "Whisper 大模型，99 种语言 + 粤语，CPU 上较慢但精度最高；约 538MB。",
    languages: ["zh", "en", "ja", "ko", "yue", "fr", "de", "es", "ru"],
    downloadSizeBytes: 563_790_207,
    sha256:
      "b11acbbcd660b44a8e0df33724feb5aaa709cf65668f2823d59f656312544f22",
    ...releaseArchive("sherpa-onnx-whisper-turbo"),
    engine: {
      family: "whisper",
      encoder: "turbo-encoder.int8.onnx",
      decoder: "turbo-decoder.int8.onnx",
      tokens: "turbo-tokens.txt",
    },
  },
];

export function getSttModelSpec(id: string): SttModelSpec {
  const spec = STT_MODELS.find((item) => item.id === id);
  if (!spec) throw new Error(`unknown speech model: ${id}`);
  return spec;
}

/** 该模型必须存在的文件（相对模型目录） */
export function sttModelRequiredFiles(spec: SttModelSpec): string[] {
  const engine = spec.engine;
  switch (engine.family) {
    case "qwen3":
      return [
        engine.convFrontend,
        engine.encoder,
        engine.decoder,
        join(engine.tokenizer, "vocab.json"),
        join(engine.tokenizer, "merges.txt"),
      ];
    case "sense_voice":
    case "dolphin":
      return [engine.model, engine.tokens];
    case "whisper":
      return [engine.encoder, engine.decoder, engine.tokens];
  }
}

export function sttModelDir(id: string): string {
  return join(sttModelsDir(), getSttModelSpec(id).extractedDir);
}

/** 下载停滞看门狗：超过该时长没有任何进度即中止本次尝试（保留 .part 续传） */
const DOWNLOAD_STALL_MS = 30_000;
/** 单次下载的自动重试次数（每次从 .part 的 Range 续传） */
const DOWNLOAD_MAX_ATTEMPTS = 3;
/** 重试前的退避间隔：给 CDN/代理一点恢复时间，避免连续撞断连 */
const DOWNLOAD_RETRY_DELAY_MS = 1_500;

type InFlight = {
  controller: AbortController;
  state: Extract<
    SttModelInstallState,
    { status: "downloading" | "verifying" | "extracting" }
  >;
  promise: Promise<string>;
  /** true = 用户主动取消；false + aborted = 网络停滞（看门狗触发） */
  cancelled: boolean;
};

const inFlight = new Map<string, InFlight>();
const failures = new Map<string, string>();

function hasRequiredFiles(dir: string, files: string[]): boolean {
  return files.every((rel) => {
    try {
      const s = statSync(join(dir, rel));
      return s.isFile() ? s.size > 0 : s.isDirectory();
    } catch {
      return false;
    }
  });
}

export function isSttModelInstalled(id: string): boolean {
  const spec = getSttModelSpec(id);
  return hasRequiredFiles(sttModelDir(id), sttModelRequiredFiles(spec));
}

/** 推理前复核：模型目录完整才允许加载，避免半成品进推理进程 */
export function assertSttModelReady(id: string): string {
  const spec = getSttModelSpec(id);
  if (!isSttModelInstalled(id)) {
    if (inFlight.has(id)) throw new Error("speech model is downloading");
    throw new Error(`speech model is not installed: ${id}`);
  }
  return sttModelDir(id);
}

function archivePath(spec: SttModelSpec): string {
  return join(sttModelsDir(), ".downloads", `${spec.extractedDir}.tar.bz2`);
}

/**
 * Windows 的 rename 在目标已存在时直接失败（POSIX 对非空目录同样失败）：
 * 收尾/续传/落位路径都可能撞上残留同名文件，这里统一先删（含目录）再改名。
 */
async function replaceFile(from: string, to: string): Promise<void> {
  await rm(to, { recursive: true, force: true });
  await rename(from, to);
}

function extractingDir(spec: SttModelSpec): string {
  return join(sttModelsDir(), ".downloads", `${spec.extractedDir}.extracting`);
}

export function listSttModels(): SttModelEntry[] {
  return STT_MODELS.map((spec) => {
    const active = inFlight.get(spec.id);
    if (active) return { spec, state: { ...active.state } };
    if (isSttModelInstalled(spec.id)) {
      return { spec, state: { status: "installed", path: sttModelDir(spec.id) } };
    }
    const failed = failures.get(spec.id);
    return {
      spec,
      state: failed
        ? { status: "failed", error: failed }
        : { status: "not-installed" },
    };
  });
}

async function downloadToFile(input: {
  spec: SttModelSpec;
  controller: AbortController;
  /** 下载镜像前缀（空/非法 = 官方源），由 resolveArchiveUrl 解析 */
  mirror?: string;
  onProgress: (receivedBytes: number, totalBytes: number) => void;
  netFetch: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<void> {
  const { spec, controller, mirror, onProgress, netFetch } = input;
  const dest = archivePath(spec);
  const part = `${dest}.part`;
  await mkdir(dirname(dest), { recursive: true });

  const archiveUrl = resolveArchiveUrl(spec, mirror);
  const readOffset = (): number => {
    if (!existsSync(part)) return 0;
    try {
      return statSync(part).size;
    } catch {
      return 0;
    }
  };

  // 最多 3 次尝试，每次从 .part 续传：GitHub/CDN 偶发断连不应让整包重下，
  // 也不该直接判失败（用户可看到进度继续往前爬）。每次尝试一个自己的
  // AbortController：停滞看门狗只中止本次尝试，用户取消才中止整个下载。
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt += 1) {
    if (controller.signal.aborted) throw new Error("model download cancelled");

    const offset = readOffset();
    if (offset >= spec.downloadSizeBytes) {
      await replaceFile(part, dest);
      return;
    }

    const attemptController = new AbortController();
    const onUserAbort = () => attemptController.abort();
    controller.signal.addEventListener("abort", onUserAbort, { once: true });

    let lastProgressAt = Date.now();
    let stalled = false;
    const stallWatchdog = setInterval(() => {
      if (Date.now() - lastProgressAt > DOWNLOAD_STALL_MS) {
        stalled = true;
        attemptController.abort();
      }
    }, 5_000);
    const touch = () => {
      lastProgressAt = Date.now();
    };

    try {
      const res = await netFetch(archiveUrl, {
        signal: attemptController.signal,
        headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
        // 模型归档不跟随跨主机重定向以外的特殊处理；GitHub release 会 302 到 CDN
        redirect: "follow",
      } as RequestInit);
      touch();

      if (!res.ok) {
        if (res.status === 416 && offset === spec.downloadSizeBytes) {
          // 已经下满：交给后面的大小/哈希校验
          await replaceFile(part, dest);
          return;
        }
        throw new Error(
          `model download failed: HTTP ${res.status} ${res.statusText} (${displayArchiveUrl(archiveUrl)})`.trim(),
        );
      }
      if (!res.body) throw new Error("model download failed: empty response body");

      const appended = res.status === 206 && offset > 0;
      const startOffset = appended ? offset : 0;
      const contentLength = Number(res.headers.get("content-length") ?? "");
      const totalBytes =
        Number.isFinite(contentLength) && contentLength > 0
          ? startOffset + contentLength
          : spec.downloadSizeBytes;

      const nodeStream = Readable.fromWeb(res.body as never);
      let received = startOffset;
      nodeStream.on("data", (chunk: Buffer) => {
        received += chunk.length;
        touch();
        onProgress(received, totalBytes);
      });

      await pipeline(
        nodeStream,
        createWriteStream(part, { flags: appended ? "a" : "w" }),
        { signal: attemptController.signal },
      );
      touch();
      onProgress(received, totalBytes);
    } catch (error) {
      if (controller.signal.aborted) throw new Error("model download cancelled");
      lastError = stalled
        ? new Error(
            `model download stalled: no progress for ${DOWNLOAD_STALL_MS / 1000}s`,
          )
        : error instanceof Error
          ? error
          : new Error(String(error));
      // 半截 .part 保留：下一轮从这里 Range 续传
    } finally {
      clearInterval(stallWatchdog);
      controller.signal.removeEventListener("abort", onUserAbort);
    }

    if (readOffset() >= spec.downloadSizeBytes) {
      await replaceFile(part, dest);
      return;
    }
    if (attempt < DOWNLOAD_MAX_ATTEMPTS) {
      // 瞬时断连退避一下再续；取消信号在这里也已退出循环
      await new Promise((r) => setTimeout(r, DOWNLOAD_RETRY_DELAY_MS));
    }
  }

  throw lastError ?? new Error("model download failed");
}

async function verifyArchive(spec: SttModelSpec): Promise<void> {
  const path = archivePath(spec);
  const size = (await stat(path)).size;
  if (size !== spec.downloadSizeBytes) {
    // 传输被提前截断（连接中断/代理截流）：退回 .part，下次按 Range 续传
    await rename(path, `${path}.part`).catch(() => undefined);
    throw new Error(
      `model archive size mismatch: expected ${spec.downloadSizeBytes}, got ${size}`,
    );
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex") !== spec.sha256) {
    await rm(path, { force: true });
    throw new Error("model archive sha256 mismatch");
  }
}

async function extractArchive(
  spec: SttModelSpec,
  controller: AbortController,
): Promise<void> {
  const archive = archivePath(spec);
  const dest = extractingDir(spec);
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", ["xf", archive, "-C", dest], {
      stdio: "ignore",
      signal: controller.signal,
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar exited with code ${code}`));
    });
  });
}

/**
 * 只保留一个本地模型：新模型装好后删掉其它模型目录，释放磁盘与运行内存。
 * 只动目录清单里的已知条目，不碰 `.downloads` 里其它模型的可续传 `.part`。
 */
async function pruneOtherModels(keepId: string): Promise<void> {
  for (const spec of STT_MODELS) {
    if (spec.id === keepId) continue;
    if (!existsSync(sttModelDir(spec.id))) continue;
    await rm(sttModelDir(spec.id), { recursive: true, force: true });
  }
}

/**
 * 确保模型可用：已安装直接返回；未安装则下载 → 校验 → 解压 → 原子移入。
 * 并发调用同一模型共享一次传输。装好后自动删除其它本地模型（只保留一个）。
 */
export function ensureSttModel(
  id: string,
  hooks: {
    onProgress?: (state: SttModelInstallState) => void;
    netFetch: (url: string, init: RequestInit) => Promise<Response>;
    /** 下载镜像前缀（设置页「下载源」）；空/非法 = 官方源 */
    mirror?: string;
  },
): Promise<string> {
  const spec = getSttModelSpec(id);
  const existing = inFlight.get(id);
  if (existing) return existing.promise;
  if (isSttModelInstalled(id)) return Promise.resolve(sttModelDir(id));

  failures.delete(id);
  const controller = new AbortController();
  const entry: InFlight = {
    controller,
    cancelled: false,
    state: { status: "downloading", receivedBytes: 0, totalBytes: spec.downloadSizeBytes },
    promise: Promise.resolve(""),
  };
  const report = (state: SttModelInstallState) => {
    if (
      state.status === "downloading" ||
      state.status === "verifying" ||
      state.status === "extracting"
    ) {
      entry.state = state;
    }
    hooks.onProgress?.({ ...state });
  };

  entry.promise = (async () => {
    try {
      if (!existsSync(archivePath(spec))) {
        const part = `${archivePath(spec)}.part`;
        const partialBytes = existsSync(part) ? statSync(part).size : 0;
        report({
          status: "downloading",
          receivedBytes: partialBytes,
          totalBytes: spec.downloadSizeBytes,
        });
      }
      await downloadToFile({
        spec,
        controller,
        mirror: hooks.mirror,
        netFetch: hooks.netFetch,
        onProgress: (receivedBytes, totalBytes) =>
          report({ status: "downloading", receivedBytes, totalBytes }),
      });

      report({ status: "verifying" });
      await verifyArchive(spec);

      report({ status: "extracting" });
      await extractArchive(spec, controller);

      const extracted = join(extractingDir(spec), spec.extractedDir);
      const files = sttModelRequiredFiles(spec);
      if (!hasRequiredFiles(extracted, files)) {
        throw new Error("model archive is missing required files");
      }
      await replaceFile(extracted, sttModelDir(id));
      await rm(archivePath(spec), { force: true });
      await rm(extractingDir(spec), { recursive: true, force: true });
      // 只保留一个：旧模型目录在新区块落位后删除，下载失败时旧模型还在
      await pruneOtherModels(id);
      report({ status: "installed", path: sttModelDir(id) });
      return sttModelDir(id);
    } catch (error) {
      if (entry.cancelled) {
        throw new Error("model download cancelled");
      }
      if (controller.signal.aborted) {
        throw new Error(
          `model download stalled: no progress for ${DOWNLOAD_STALL_MS / 1000}s (.part kept for resume)`,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      failures.set(id, message);
      throw error;
    } finally {
      inFlight.delete(id);
    }
  })();
  inFlight.set(id, entry);
  return entry.promise;
}

/** 取消下载：中止传输；已下载的 `.part` 保留供下次续传 */
export function cancelSttModelDownload(id: string): boolean {
  const entry = inFlight.get(id);
  if (!entry) return false;
  entry.cancelled = true;
  entry.controller.abort();
  return true;
}

export async function deleteSttModel(id: string): Promise<void> {
  if (inFlight.has(id)) throw new Error("model is downloading");
  const spec = getSttModelSpec(id);
  failures.delete(id);
  await rm(sttModelDir(id), { recursive: true, force: true });
  await rm(archivePath(spec), { force: true });
  await rm(`${archivePath(spec)}.part`, { force: true });
  await rm(extractingDir(spec), { recursive: true, force: true });
}
