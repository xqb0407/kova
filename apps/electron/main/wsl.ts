/**
 * WSL 远程项目（Windows）：发行版发现 + 远端目录浏览/存在性校验 + 交互终端 spawn。
 *
 * 执行通道与工具在 sidecar（packages/pi-harness/src/tools/remote/wsl-exec.ts）；
 * 本模块只负责渲染层需要的轻量命令与 PTY 参数解析。非 Windows 未设置
 * PI_WSL_BIN 时明确返回不可用，不回落本地目录。
 */
import { spawn } from "node:child_process";

/** wsl 可执行文件：PI_WSL_BIN 仅测试/高级覆盖；默认仅 Windows 可用 */
export function resolveWslBin(): string | null {
  const override = process.env.PI_WSL_BIN?.trim();
  if (override) return override;
  return process.platform === "win32" ? "wsl.exe" : null;
}

/** wsl.exe 自身输出可能是 UTF-16LE（含 NUL/BOM），Linux 命令输出为 UTF-8 */
export function decodeWslOutput(raw: Buffer): string {
  if (!raw.length) return "";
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
    text = raw.toString(pairs > 0 && zeroOdd / pairs > 0.3 ? "utf16le" : "utf8");
  }
  return text.replace(/^\uFEFF/, "").replace(/\0/g, "");
}

function validDistro(raw: unknown): string {
  const distro = String(raw ?? "").trim();
  if (!distro || /[\0\r\n]/.test(distro) || distro.startsWith("-")) {
    throw new Error("WSL 发行版名非法");
  }
  return distro;
}

/** 列出 WSL 发行版：wsl.exe --list --quiet，按行去 BOM/NUL/CR 后去重 */
export function listWslDistros(timeoutMs = 15_000): Promise<string[]> {
  const bin = resolveWslBin();
  if (!bin) return Promise.reject(new Error("WSL 仅支持 Windows 主机（当前平台不可用）"));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["--list", "--quiet"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error("WSL 发行版列表读取超时"));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "未找到 wsl.exe：请确认 Windows 已安装 WSL（wsl --install）"
            : `WSL 启动失败: ${error.message}`,
        ),
      );
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const message = decodeWslOutput(Buffer.concat(err)).trim();
        reject(new Error(message || `WSL 发行版列表读取失败（exit ${code ?? "?"}）`));
        return;
      }
      const seen = new Set<string>();
      const distros: string[] = [];
      for (const line of decodeWslOutput(Buffer.concat(out)).split(/\r?\n/)) {
        const name = line.trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        distros.push(name);
      }
      resolve(distros);
    });
  });
}

/** 交互终端 spawn 参数：wsl.exe -d <distro> [--cd <posix cwd>] */
export function interactiveWslSpawn(
  distro: string,
  cwd?: string,
): { file: string; args: string[] } | null {
  const bin = resolveWslBin();
  if (!bin) return null;
  let safeDistro: string;
  try {
    safeDistro = validDistro(distro);
  } catch {
    return null;
  }
  const args = ["-d", safeDistro];
  const posixCwd = cwd?.trim();
  if (posixCwd && posixCwd.startsWith("/")) args.push("--cd", posixCwd);
  return { file: bin, args };
}

export function setupWslCommands(register: (name: string, fn: (args: any) => any) => void): void {
  /** { } → { ok, distros, message } */
  register("wsl_list_distros", async () => {
    try {
      return { ok: true, distros: await listWslDistros() };
    } catch (error) {
      return {
        ok: false,
        distros: [],
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });

  /** { distro, path } → 远端目录浏览（复用 sidecar ssh_list_dirs 的 WSL 目标分支） */
  register("wsl_list_dirs", async (a) => {
    try {
      const distro = validDistro(a?.distro);
      const path = String(a?.path ?? "/").trim() || "/";
      if (!path.startsWith("/")) throw new Error("path must be absolute");
      const { piRequest } = await import("./pi-agent");
      const line = await piRequest({
        payload: { type: "ssh_list_dirs", target: { kind: "wsl", distro }, path },
        timeoutMs: 20_000,
      });
      const res = JSON.parse(line) as {
        ok?: boolean;
        path?: string;
        dirs?: string[];
        message?: string;
      };
      return {
        ok: res.ok === true,
        path: res.path ?? path,
        dirs: Array.isArray(res.dirs) ? res.dirs : [],
        message: res.message ?? "",
      };
    } catch (error) {
      return {
        ok: false,
        dirs: [],
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });

  /** { distro, path } → { exists, writable, message, ms }（复用 sidecar ssh_probe） */
  register("wsl_check_dir", async (a) => {
    const started = Date.now();
    try {
      const distro = validDistro(a?.distro);
      const dir = String(a?.path ?? "").trim();
      if (!dir.startsWith("/")) throw new Error("path must be absolute");
      const { piRequest } = await import("./pi-agent");
      const line = await piRequest({
        payload: {
          type: "ssh_probe",
          target: { kind: "wsl", distro },
          ...(dir ? { path: dir } : {}),
        },
        timeoutMs: 15_000,
      });
      const res = JSON.parse(line) as {
        ok?: boolean;
        exists?: boolean;
        writable?: boolean;
        message?: string;
        ms?: number;
      };
      return {
        exists: res.exists === true,
        writable: res.writable === true,
        message: typeof res.message === "string" ? res.message : "",
        ms: typeof res.ms === "number" ? res.ms : Date.now() - started,
      };
    } catch (error) {
      return {
        exists: false,
        writable: false,
        message: error instanceof Error ? error.message : String(error),
        ms: Date.now() - started,
      };
    }
  });
}
