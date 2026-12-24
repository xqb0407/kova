/**
 * WSL 执行通道（Windows 远程项目）：`wsl.exe` 的薄封装。
 *
 * 口径对齐 ssh-exec：
 * - 所有命令统一经 `/bin/sh -c` 包装（默认用户 shell 可能是 fish）；
 * - 超时/输出上限/取消（AbortSignal）/非零退出语义一致；
 * - `PI_WSL_BIN` 可覆盖可执行文件（macOS/Linux 单测用 fake 脚本）；
 * - 非 Windows 且未设 `PI_WSL_BIN` 时明确报错，不回落本地 shell。
 *
 * 已知限制：取消时杀的是本地 `wsl.exe` 进程；WSL Linux 侧子进程能否随
 * 通道终止取决于 WSL 版本/发行版（尽力而为，Windows 真机冒烟确认）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { isWslRemoteTarget, type RemoteTarget, type WslRemoteTarget } from "../../types";
import {
  REMOTE_DEFAULT_TIMEOUT_MS,
  REMOTE_MAX_TIMEOUT_MS,
  REMOTE_OUTPUT_CAP_BYTES,
  RemoteSshError,
  remoteBashScript,
  remoteScript,
  type RemoteRunOptions,
  type RemoteRunResult,
} from "./ssh-exec";

export class RemoteWslError extends RemoteSshError {
  constructor(message: string, exitCode: number | null, stderrTail: string) {
    super(message, exitCode, stderrTail);
    this.name = "RemoteWslError";
  }
}

/** 解析 wsl 可执行文件：显式环境变量 > Windows 的 wsl.exe；其余平台报错 */
export function resolveWslBin(): string {
  const override = process.env.PI_WSL_BIN?.trim();
  if (override) return override;
  if (process.platform === "win32") return "wsl.exe";
  throw new RemoteWslError(
    "WSL 远程项目仅支持 Windows（当前平台未检测到 wsl.exe；可改用 SSH 远程项目）",
    null,
    "",
  );
}

function assertSafeValue(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new RemoteWslError(`${label} 不能为空`, null, "");
  if (/[\0\r\n]/.test(trimmed)) {
    throw new RemoteWslError(`${label} 含非法控制字符`, null, "");
  }
  return trimmed;
}

/** 目标校验：发行版名/用户名仅作 argv 传递，仍拒绝空值与控制字符 */
export function validateWslTarget(target: WslRemoteTarget): { distro: string; user?: string } {
  const distro = assertSafeValue(target.distro, "WSL 发行版");
  if (distro.startsWith("-")) {
    throw new RemoteWslError(`WSL 发行版名非法: ${distro.slice(0, 64)}`, null, "");
  }
  const user = target.user?.trim() ? assertSafeValue(target.user, "WSL 用户") : undefined;
  if (user?.startsWith("-")) {
    throw new RemoteWslError(`WSL 用户名非法: ${user.slice(0, 64)}`, null, "");
  }
  return { distro, ...(user ? { user } : {}) };
}

/** wsl.exe 自身输出可能是 UTF-16LE（含 NUL/BOM）；Linux 命令输出是 UTF-8 */
export function decodeWslOwnOutput(raw: Buffer): string {
  let text: string;
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    text = raw.subarray(2).toString("utf16le");
  } else {
    const sample = Math.min(raw.length, 512);
    let zeroOdd = 0;
    const pairs = Math.floor(sample / 2);
    for (let i = 1; i < sample; i += 2) {
      if (raw[i] === 0) zeroOdd += 1;
    }
    const looksUtf16 = pairs > 0 && zeroOdd / pairs > 0.3;
    text = raw.toString(looksUtf16 ? "utf16le" : "utf8");
  }
  return text.replace(/^\uFEFF/, "").replace(/\0/g, "");
}

/** `wsl.exe --list --quiet`：逐行返回发行版名（去 BOM/NUL/CR） */
export function parseWslDistroList(stdout: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of stdout.replace(/\0/g, "").split(/\r?\n/)) {
    const name = line.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** 列出发行版（仅发现；未安装/非 Windows 抛 RemoteWslError） */
export async function listWslDistros(options?: {
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<string[]> {
  const bin = resolveWslBin();
  const timeoutMs = Math.min(Math.max(options?.timeoutMs ?? 15_000, 1_000), REMOTE_MAX_TIMEOUT_MS);
  return await new Promise<string[]>((resolve, reject) => {
    const child = spawn(bin, ["--list", "--quiet"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", abort);
      fn();
    };
    const abort = () => {
      child.kill("SIGTERM");
      finish(() => reject(new RemoteWslError("WSL 发行版列举已取消", null, "")));
    };
    options?.signal?.addEventListener("abort", abort, { once: true });
    if (options?.signal?.aborted) {
      abort();
      return;
    }
    timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() => reject(new RemoteWslError("WSL 发行版列举超时", null, "")));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (error) => {
      finish(() =>
        reject(
          new RemoteWslError(
            (error as NodeJS.ErrnoException).code === "ENOENT"
              ? "未找到 wsl.exe：请确认 Windows 已安装 WSL（wsl --install）"
              : `WSL 启动失败: ${error.message}`,
            null,
            "",
          ),
        ),
      );
    });
    child.on("close", (code) => {
      finish(() => {
        if (code !== 0) {
          const stderr = decodeWslOwnOutput(Buffer.concat(errChunks));
          reject(normalizeWslError(stderr, code, ""));
          return;
        }
        resolve(parseWslDistroList(decodeWslOwnOutput(Buffer.concat(chunks))));
      });
    });
  });
}

function normalizeWslError(
  stderr: string,
  exitCode: number | null,
  distro: string,
): RemoteWslError {
  const tail = stderr.trim().split(/\r?\n/).slice(-4).join(" ").trim().slice(0, 600);
  const label = distro ? `「${distro}」` : "";
  if (
    /WSL_E_DISTRO_NOT_FOUND|there is no distribution with the supplied name|no installed distributions|distribution.*(?:not found|does not exist)/i.test(
      stderr,
    )
  ) {
    return new RemoteWslError(
      `WSL 发行版${label}不存在或未安装：请运行 wsl --list --quiet 查看可用发行版。${tail ? ` 诊断：${tail}` : ""}`,
      exitCode,
      tail,
    );
  }
  if (/0x8007019e|windows subsystem for linux has not been enabled|wsl.*not enabled/i.test(stderr)) {
    return new RemoteWslError(
      `WSL 未启用：请以管理员运行 wsl --install（或启用「适用于 Linux 的 Windows 子系统」功能）。${tail ? ` 诊断：${tail}` : ""}`,
      exitCode,
      tail,
    );
  }
  if (/0x80370102|0x800701bc|virtual machine|kernel.*update|wsl.*update/i.test(stderr)) {
    return new RemoteWslError(
      `WSL 无法启动（虚拟化/内核组件或 WSL 版本过旧）：请运行 wsl --update 并确认 BIOS 虚拟化已启用。${tail ? ` 诊断：${tail}` : ""}`,
      exitCode,
      tail,
    );
  }
  if (/permission denied|operation not permitted|read-only file system/i.test(stderr)) {
    return new RemoteWslError(
      `WSL${label}权限不足（Permission denied）：当前发行版用户对目标路径没有权限。${
        tail ? ` 诊断：${tail}` : ""
      }`,
      exitCode,
      tail,
    );
  }
  return new RemoteWslError(
    `WSL 命令失败（exit ${exitCode ?? "?"}）: ${tail || "无诊断输出"}`,
    exitCode,
    tail,
  );
}

function wslCommandArgs(target: WslRemoteTarget, script: string): string[] {
  const { distro, user } = validateWslTarget(target);
  return ["-d", distro, ...(user ? ["-u", user] : []), "-e", "/bin/sh", "-c", script];
}

function killWslChild(child: ChildProcess): void {
  try {
    child.kill("SIGTERM");
  } catch {
    /* 已退出 */
  }
  const grace = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }, 2_000);
  grace.unref?.();
}

function wslRunOnce(
  target: WslRemoteTarget,
  script: string,
  options: RemoteRunOptions | undefined,
  cap: number,
  timeoutMs: number,
): Promise<RemoteRunResult> {
  return new Promise((resolve, reject) => {
    const bin = resolveWslBin();
    let args: string[];
    try {
      args = wslCommandArgs(target, script);
    } catch (error) {
      reject(error);
      return;
    }
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    const abort = () => {
      if (settled) return;
      killWslChild(child);
    };
    options?.signal?.addEventListener("abort", abort, { once: true });
    if (options?.signal?.aborted) abort();

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", abort);
      killWslChild(child);
      reject(
        new RemoteWslError(
          `WSL 命令超时（${Math.round(timeoutMs / 1000)}s）：${script.slice(0, 120)}`,
          null,
          "",
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < cap) {
        stdoutBytes += chunk.length;
        stdout.push(stdoutBytes > cap ? chunk.subarray(0, chunk.length - (stdoutBytes - cap)) : chunk);
        if (stdoutBytes >= cap) truncated = true;
      } else {
        truncated = true;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 64 * 1024) return;
      stderrBytes += chunk.length;
      stderr.push(chunk);
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", abort);
      const code = (error as NodeJS.ErrnoException).code;
      reject(
        new RemoteWslError(
          code === "ENOENT"
            ? "未找到 wsl.exe：请确认 Windows 已安装 WSL（wsl --install）"
            : `WSL 启动失败: ${error.message}`,
          null,
          "",
        ),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", abort);
      const stdoutRaw = Buffer.concat(stdout);
      const stderrRaw = Buffer.concat(stderr);
      // Linux 命令输出按 UTF-8；wsl.exe 自身报错可能是 UTF-16LE（按 NUL 分布识别）
      const stdoutText = stdoutRaw.toString("utf8");
      const stderrText = decodeWslOwnOutput(stderrRaw);
      if (options?.signal?.aborted) {
        reject(new RemoteWslError("远程命令已取消", null, ""));
        return;
      }
      if (code !== 0 && !options?.resolveOnNonZeroExit) {
        reject(normalizeWslError(stderrText, code, target.distro));
        return;
      }
      resolve({ exitCode: code ?? 0, stdout: stdoutText, stderr: stderrText, truncated });
    });

    if (options?.stdin != null) {
      child.stdin?.on("error", () => {
        /* 远端进程提前退出时 EPIPE：交给 close 分支报错 */
      });
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

/** 在 WSL 发行版内执行原始脚本（调用方自带 /bin/sh -c 包装） */
export function runWslScript(
  target: RemoteTarget,
  script: string,
  options?: RemoteRunOptions,
): Promise<RemoteRunResult> {
  if (!isWslRemoteTarget(target)) {
    return Promise.reject(new RemoteWslError("runWslScript 需要 WSL 目标", null, ""));
  }
  const timeoutMs = Math.min(
    Math.max(options?.timeoutMs ?? REMOTE_DEFAULT_TIMEOUT_MS, 1_000),
    REMOTE_MAX_TIMEOUT_MS,
  );
  const cap = options?.maxOutputBytes ?? REMOTE_OUTPUT_CAP_BYTES;
  return wslRunOnce(target, script, options, cap, timeoutMs);
}

/** cd 到工作目录（可选）后执行命令（POSIX 语义） */
export function runWslRemote(
  target: RemoteTarget,
  command: string,
  options?: RemoteRunOptions,
): Promise<RemoteRunResult> {
  return runWslScript(target, remoteScript(command, options?.cwd), options);
}

/** bash 工具专用：cd 失败 exit 127 + stderr 合流 */
export function runWslBash(
  target: RemoteTarget,
  command: string,
  cwd: string,
  options?: RemoteRunOptions,
): Promise<RemoteRunResult> {
  return runWslScript(target, remoteBashScript(command, cwd), {
    ...options,
    resolveOnNonZeroExit: true,
  });
}

/** 后台任务句柄（结构与 exec.ts 的 RemoteBashHandle 一致） */
export interface WslBashHandle {
  stop(): void;
  whenDone: Promise<number | null>;
}

/** 启动 WSL 后台 bash：stdout/stderr 经 onData 回调（脚本已 exec 2>&1） */
export function startWslBash(
  target: RemoteTarget,
  command: string,
  cwd: string,
  onData: (chunk: string) => void,
): WslBashHandle {
  const bin = resolveWslBin();
  if (!isWslRemoteTarget(target)) {
    throw new RemoteWslError("startWslBash 需要 WSL 目标", null, "");
  }
  const script = remoteBashScript(command, cwd);
  const child = spawn(bin, wslCommandArgs(target, script), {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout?.on("data", (chunk: Buffer) => onData(chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => onData(chunk.toString("utf8")));
  return {
    stop: () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref?.();
    },
    whenDone: new Promise<number | null>((resolve) => {
      child.on("close", (code) => resolve(code ?? -1));
      child.on("error", () => resolve(-1));
    }),
  };
}
