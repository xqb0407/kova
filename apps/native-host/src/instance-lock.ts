/**
 * 数据目录独占锁（数据共享的安全前提：交替使用，绝不并发写同一个库）。
 *
 * 两层防护：
 *  1. 自家锁文件 <dataDir>/native-host.lock：防两个 native-host 指向同一目录。
 *  2. 外部占用检测：检测 <dataDir>/state.db 是否有其它进程打开句柄（macOS/Linux lsof），
 *     以及 automation 调度器锁 sessions/automation/scheduler.lock 是否被存活进程持有。
 *     这能拦住「Electron 桌面版正在跑这份目录，native-host 又去拉起另一个 sidecar」的情况。
 *
 * 为什么不能用「两个宿主共享同一 dataDir 同时写」：
 *  - 两个 sidecar 会各自把对方正在跑的后台 bash 当孤儿回收掉（reapOrphanBgTasks）；
 *  - sessions/*.jsonl 没有跨进程 turn 锁；
 *  - 两个自动化调度器会重复触发定时任务。
 *
 * 逃生门：显式设置 KOVA_NATIVE_IGNORE_LOCK=1 跳过外部占用检测（仅限你确定对方没在写、
 * 例如拷贝了正在写的目录到临时沙箱做测试时使用——lsof 检测的是「当前这个路径」的文件，
 * 拷贝后的新路径本来就不会被占，正常不需要逃生门）。
 */
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

type LockInfo = { pid: number; startedAt: number; token?: string };

let heldLockPath: string | null = null;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 读取 automation scheduler.lock（纯 PID 数字，见 automation-core FileSchedulerLock） */
function readSchedulerLockPid(lockPath: string): number | null {
  try {
    if (!existsSync(lockPath)) return null;
    const fd = openSync(lockPath, "r");
    try {
      const buf = Buffer.alloc(32);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const pid = Number.parseInt(buf.subarray(0, n).toString("utf8").trim(), 10);
      return Number.isFinite(pid) && pid > 0 ? pid : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** 用 lsof 查哪些进程当前打开了 state.db / state.db-wal（非数字/本进程 pid 过滤） */
function findExternalDbOpeners(dbPath: string): number[] {
  if (process.platform === "win32") return [];
  const candidates = [dbPath, `${dbPath}-wal`].filter((p) => existsSync(p));
  if (candidates.length === 0) return [];
  const pids = new Set<number>();
  try {
    const out = execFileSync("lsof", ["-t", "--", ...candidates], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    for (const line of out.split(/\r?\n/)) {
      const pid = Number.parseInt(line.trim(), 10);
      if (Number.isFinite(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) {
        pids.add(pid);
      }
    }
  } catch (err) {
    // lsof 无匹配时退出码为 1，属于正常「没人占用」；其它错误保守返回空集不阻塞启动
    const stdout = (err as { stdout?: string | Buffer })?.stdout;
    if (stdout) {
      for (const line of String(stdout).split(/\r?\n/)) {
        const pid = Number.parseInt(line.trim(), 10);
        if (Number.isFinite(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) pids.add(pid);
      }
    }
  }
  return [...pids];
}

function checkDataDirNotInUseByOthers(dataDir: string): void {
  if (process.env.KOVA_NATIVE_IGNORE_LOCK === "1") return;

  const dbOpeners = findExternalDbOpeners(join(dataDir, "state.db")).filter(
    (pid) => !isOurDescendantOrSelf(pid),
  );
  if (dbOpeners.length > 0) {
    throw new Error(
      `数据目录正被其它进程占用（PID: ${dbOpeners.join(", ")}）：${dataDir}。\n` +
        "为保证数据共享不互相覆盖/误杀后台任务，请先完全退出 Kova 桌面版（或另一个 Kova Native），再启动原生宿主。",
    );
  }

  const schedPid = readSchedulerLockPid(join(dataDir, "sessions", "automation", "scheduler.lock"));
  if (schedPid && schedPid !== process.pid && isPidAlive(schedPid) && !isOurDescendantOrSelf(schedPid)) {
    throw new Error(
      `检测到该数据目录的定时调度器仍在运行（PID: ${schedPid}）：${dataDir}。\n` +
        "请先退出正在使用这份数据的 Kova 实例。",
    );
  }
}

function isOurDescendantOrSelf(pid: number): boolean {
  if (pid === process.pid || pid === process.ppid) return true;
  return false;
}

function readExistingLock(lockPath: string): LockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockInfo>;
    return typeof parsed?.pid === "number" ? { pid: parsed.pid, startedAt: Number(parsed.startedAt ?? 0) } : null;
  } catch {
    return null;
  }
}

export function acquireDataDirLock(dataDir: string): void {
  releaseDataDirLock();
  checkDataDirNotInUseByOthers(dataDir);

  const lockPath = join(dataDir, "native-host.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() } satisfies LockInfo), {
        flag: "wx",
        mode: 0o600,
      });
      heldLockPath = lockPath;
      process.on("exit", releaseDataDirLock);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const existing = readExistingLock(lockPath);
      if (!existing || !isPidAlive(existing.pid)) {
        // 陈旧锁：尝试清除后重试一次（只删确认过 PID 已死的同名文件）
        try {
          unlinkSync(lockPath);
        } catch {
          /* 被其他进程同时清掉了 */
        }
        continue;
      }
      throw new Error(
        `另一个 Kova Native 宿主正在使用这份数据目录（PID: ${existing.pid}）：${dataDir}。\n` +
          "同一数据目录同一时刻只允许一个宿主接管。",
      );
    }
  }
  throw new Error(`无法获取数据目录锁：${lockPath}`);
}

export function releaseDataDirLock(): void {
  if (!heldLockPath) return;
  const lockPath = heldLockPath;
  heldLockPath = null;
  try {
    const existing = readExistingLock(lockPath);
    if (existing && existing.pid === process.pid) unlinkSync(lockPath);
  } catch {
    /* ignore */
  }
}
