/**
 * 定位 kova-worker 运行时并代理执行（app-server / serve / --web）。
 *
 * 统一入口本身不承载 Agent 逻辑：app-server/serve 直接 spawn 同一份 worker
 * 并转发 stdio/信号；headless 用 kova-client 的 StdioTransport 驱动 worker。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type WorkerInvocation = {
  command: string;
  argsPrefix: string[];
};

function binaryName(): string {
  return process.platform === "win32" ? "kova-worker.exe" : "kova-worker";
}

/** 解析 worker 可执行入口：KOVA_WORKER_BIN → 同目录 kova-worker → 源码入口 → 仓内构建产物 → PATH */
export function resolveWorkerCommand(env: NodeJS.ProcessEnv = process.env): WorkerInvocation {
  const explicit = env.KOVA_WORKER_BIN?.trim();
  if (explicit) return { command: explicit, argsPrefix: [] };

  const exeDir = dirname(process.execPath);
  for (const name of process.platform === "win32" ? [binaryName(), "kova-worker"] : [binaryName()]) {
    const sibling = join(exeDir, name);
    if (existsSync(sibling)) return { command: sibling, argsPrefix: [] };
  }

  let here: string;
  try {
    here = dirname(fileURLToPath(import.meta.url));
  } catch {
    here = process.cwd();
  }
  // 源码开发态：packages/kova-cli/src → packages/pi-harness/src/main.ts
  const sourceEntry = resolve(here, "../../pi-harness/src/main.ts");
  if (existsSync(sourceEntry)) {
    if (process.versions.bun) return { command: process.execPath, argsPrefix: [sourceEntry] };
    return { command: "bun", argsPrefix: [sourceEntry] };
  }

  // 仓内编译产物（apps/electron/binaries）
  const repoBin = resolve(here, "../../../apps/electron/binaries", binaryName());
  if (existsSync(repoBin)) return { command: repoBin, argsPrefix: [] };

  return { command: "kova-worker", argsPrefix: [] };
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const n: Record<string, number> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGTERM: 15,
  };
  return 128 + (n[signal] ?? 0);
}

/** 透传 stdio 运行 worker 子命令（app-server / serve），等待其退出码 */
export async function runWorkerInherit(workerArgs: string[]): Promise<number> {
  const worker = resolveWorkerCommand();
  const child = spawn(worker.command, [...worker.argsPrefix, ...workerArgs], {
    stdio: "inherit",
    env: process.env,
  });
  // 不要用 child.killed 判断：Node 在第一次 kill() 调用后就把它置 true，
  // 之后的第二次 SIGINT/SIGTERM 永远不会再转发，父进程无法强杀卡住的 worker。
  const forward = (signal: NodeJS.Signals) => {
    try {
      child.kill(signal);
    } catch {
      /* 子进程已退出 */
    }
  };
  const onSigint = (): void => forward("SIGINT");
  const onSigterm = (): void => forward("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    return await new Promise<number>((resolveExit) => {
      child.once("error", (err) => {
        process.stderr.write(`kova: failed to start worker: ${err.message}\n`);
        resolveExit(1);
      });
      child.once("exit", (code, signal) => {
        resolveExit(code ?? signalExitCode(signal));
      });
    });
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

/** 打开系统浏览器（失败不致命，只提示；无桌面会话不尝试启动 xdg-open） */
export function openInBrowser(url: string): void {
  const override = process.env.KOVA_BROWSER_OPEN_CMD?.trim();
  if (!override && process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    process.stderr.write(
      `kova: no desktop session detected; open ${url} in a browser (or pass --no-open)\n`,
    );
    return;
  }
  try {
    const [command, args] = override
      ? [override, [url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["cmd", ["/d", "/s", "/c", "start", "", url]]
          : ["xdg-open", [url]];
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
    child.once("error", (err) => {
      process.stderr.write(
        `kova: could not open browser (${err.message}); open ${url} manually or pass --no-open\n`,
      );
    });
    child.unref();
  } catch (err) {
    process.stderr.write(
      `kova: could not open browser (${err instanceof Error ? err.message : String(err)}); ` +
        `open ${url} manually or pass --no-open\n`,
    );
  }
}

function extractReadyUrl(line: string): string | null {
  if (!line.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.event !== "listening") return null;
    if (typeof parsed.pairUrl === "string" && parsed.pairUrl.length > 0) return parsed.pairUrl;
    if (typeof parsed.httpUrl === "string" && parsed.httpUrl.length > 0) return parsed.httpUrl;
  } catch {
    /* 非 JSON 日志 */
  }
  return null;
}

/**
 * `kova --web`：启动 `--serve`，解析就绪行并在允许时自动打开浏览器；
 * worker stderr 原样转发（用户仍可看到配对链接/日志）。
 */
export async function runWebMode(webArgs: string[]): Promise<number> {
  const noOpen = webArgs.includes("--no-open");
  const passArgs = webArgs.filter((arg) => arg !== "--no-open");
  const worker = resolveWorkerCommand();
  const child = spawn(worker.command, [...worker.argsPrefix, "--serve", ...passArgs], {
    stdio: ["inherit", "inherit", "pipe"],
    env: process.env,
  });
  // 同上：每次都转发，第二次信号才能强杀卡住的 worker。
  const forward = (signal: NodeJS.Signals): void => {
    try {
      child.kill(signal);
    } catch {
      /* 子进程已退出 */
    }
  };
  const onSigint = (): void => forward("SIGINT");
  const onSigterm = (): void => forward("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  let opened = false;
  let buffer = "";
  const inspect = (text: string): void => {
    if (opened || noOpen) return;
    buffer += text;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      const url = extractReadyUrl(line);
      if (url) {
        opened = true;
        openInBrowser(url);
        break;
      }
    }
  };

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    process.stderr.write(text);
    inspect(text);
  });

  try {
    return await new Promise<number>((resolveExit) => {
      child.once("error", (err) => {
        process.stderr.write(`kova: failed to start worker: ${err.message}\n`);
        resolveExit(1);
      });
      child.once("exit", (code, signal) => {
        resolveExit(code ?? signalExitCode(signal));
      });
    });
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}
