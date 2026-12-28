/**
 * stdio transport：spawn `kova-worker --standalone` 子进程，stdin/stdout 走 NDJSON。
 * 与 Claude Agent SDK / Codex SDK 的本地形态一致：客户端只负责拉起进程与分帧，
 * 会话/状态在 runtime 进程里（数据目录由 `dataDir` 指定）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientTransport, TransportStatus } from "./transport";

export type StdioTransportOptions = {
  /** 可执行文件；缺省自动解析（KOVA_WORKER_BIN → 当前 bun + 仓内 pi-harness 源码入口） */
  command?: string;
  /** command 的附加参数（如源码入口路径） */
  args?: string[];
  /** standalone 数据目录（--data-dir） */
  dataDir?: string;
  /** 工作目录 */
  cwd?: string;
  /** 覆盖环境变量（与 process.env 合并） */
  env?: NodeJS.ProcessEnv;
  /** 额外附加到 worker 的参数 */
  workerArgs?: string[];
  /** stderr 日志回调（缺省静默丢弃，仅保留尾部用于报错） */
  onStderr?: (chunk: string) => void;
  /** 等待 pi_restarted 的超时（毫秒） */
  readyTimeoutMs?: number;
};

/** 把字符串分帧成完整行（保留跨 chunk 的残行） */
export function createLineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = "";
  return (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (line.trim().length > 0) onLine(line);
    }
  };
}

function sourceEntryPath(): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const entry = resolve(here, "../../pi-harness/src/main.ts");
    return existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

function resolveCommand(options: StdioTransportOptions): { command: string; args: string[] } {
  const env = options.env ?? process.env;
  const workerArgs = [
    "--standalone",
    ...(options.dataDir ? ["--data-dir", options.dataDir] : []),
    ...(options.workerArgs ?? []),
  ];
  if (options.command) {
    return { command: options.command, args: [...(options.args ?? []), ...workerArgs] };
  }
  const envBin = env.KOVA_WORKER_BIN?.trim() || process.env.KOVA_WORKER_BIN?.trim();
  if (envBin) return { command: envBin, args: workerArgs };
  // 编译分发形态：kova 与 kova-worker 同目录（resources/binaries / /app）
  const exeDir = dirname(process.execPath);
  for (const name of process.platform === "win32" ? ["kova-worker.exe", "kova-worker"] : ["kova-worker"]) {
    const sibling = join(exeDir, name);
    if (existsSync(sibling)) return { command: sibling, args: workerArgs };
  }
  const entry = sourceEntryPath();
  if (entry && process.versions.bun) {
    return { command: process.execPath, args: [entry, ...workerArgs] };
  }
  return { command: "kova-worker", args: workerArgs };
}

export class StdioTransport implements ClientTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private lineHandlers = new Set<(line: string) => void>();
  private closeHandlers = new Set<(reason?: string) => void>();
  private statusHandlers = new Set<(status: TransportStatus) => void>();
  private stderrTail = "";
  private closing = false;
  private startPromise: Promise<void> | null = null;

  constructor(private readonly options: StdioTransportOptions = {}) {}

  onLine(handler: (line: string) => void): () => void {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }

  onClose(handler: (reason?: string) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onStatus(handler: (status: TransportStatus) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  recentStderr(): string {
    return this.stderrTail;
  }

  private emitLine(line: string): void {
    for (const handler of [...this.lineHandlers]) {
      try {
        handler(line);
      } catch {
        /* 回调异常不影响读循环 */
      }
    }
  }

  private emitStatus(status: TransportStatus): void {
    for (const handler of [...this.statusHandlers]) {
      try {
        handler(status);
      } catch {
        /* ignore */
      }
    }
  }

  private emitClose(reason?: string): void {
    for (const handler of [...this.closeHandlers]) {
      try {
        handler(reason);
      } catch {
        /* ignore */
      }
    }
  }

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal().catch((err) => {
      this.startPromise = null;
      throw err;
    });
    return this.startPromise;
  }

  private startInternal(): Promise<void> {
    const { command, args } = resolveCommand(this.options);
    const child = spawn(command, args, {
      cwd: this.options.cwd,
      env: { ...process.env, ...(this.options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    const splitter = createLineSplitter((line) => {
      this.emitLine(line);
      if (line.includes('"type":"pi_restarted"')) ready();
    });
    let readySettled = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const ready = (): void => {
      if (readySettled) return;
      readySettled = true;
      clearTimeout(timer);
      resolveReady();
    };
    const fail = (error: Error): void => {
      if (readySettled) return;
      readySettled = true;
      clearTimeout(timer);
      rejectReady(error);
    };
    const timer = setTimeout(() => {
      fail(
        new Error(
          `stdio worker did not become ready in ${this.options.readyTimeoutMs ?? 20_000}ms` +
            (this.stderrTail ? `\nstderr:\n${this.stderrTail}` : ""),
        ),
      );
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }, this.options.readyTimeoutMs ?? 20_000);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => splitter(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8000);
      this.options.onStderr?.(chunk);
    });
    child.on("error", (err) => {
      fail(new Error(`failed to start kova-worker: ${err.message}`));
      this.emitStatus({ connected: false, error: err.message });
      this.emitClose(err.message);
    });
    child.on("exit", (code, signal) => {
      const reason = `worker exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      if (!readySettled) {
        fail(new Error(`${reason}${this.stderrTail ? `\nstderr:\n${this.stderrTail}` : ""}`));
      }
      this.emitStatus({ connected: false, error: reason });
      this.emitClose(reason);
    });
    child.stdin.on("error", () => {
      /* 管道关闭后的写入错误由 send 层报告 */
    });
    this.emitStatus({ connected: true });
    return readyPromise;
  }

  send(line: string): void {
    const child = this.child;
    if (!child || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("stdio transport is not connected");
    }
    child.stdin.write(`${line}\n`);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolveClose) => {
      let done = false;
      let softTimer: ReturnType<typeof setTimeout> | null = null;
      let forceTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (softTimer) clearTimeout(softTimer);
        if (forceTimer) clearTimeout(forceTimer);
        resolveClose();
      };
      child.once("exit", finish);
      try {
        if (child.stdin.writable) {
          child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
        }
      } catch {
        /* 管道已断 */
      }
      softTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* 已退出 */
        }
      }, 2500);
      softTimer.unref?.();
      forceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* 已退出 */
        }
        finish();
      }, 5000);
      forceTimer.unref?.();
    });
  }
}
