import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireDataDirLock, releaseDataDirLock, isPidAlive } from "../src/instance-lock";

const dirs: string[] = [];
const procs: ChildProcess[] = [];
afterEach(() => {
  releaseDataDirLock();
  for (const p of procs) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
  procs.length = 0;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

function externalPid(): number {
  const p = spawn("sleep", ["30"], { stdio: "ignore" });
  procs.push(p);
  return p.pid!;
}

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kova-ilock-"));
  dirs.push(d);
  return d;
}

describe("数据目录独占锁", () => {
  test("同进程重复获取幂等释放；残留死 PID 锁自动清理", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "native-host.lock"), JSON.stringify({ pid: 99999999, startedAt: 1 }));
    acquireDataDirLock(dir);
    expect(isPidAlive(process.pid)).toBe(true);
    acquireDataDirLock(dir);
    releaseDataDirLock();
  });

  test("另一存活 native-host.lock 拒绝并发接管同一目录", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "native-host.lock"), JSON.stringify({ pid: externalPid(), startedAt: Date.now() }));
    expect(() => acquireDataDirLock(dir)).toThrow(/正在使用这份数据目录|正在使用/);
  });

  test("scheduler.lock 指向存活外部进程时拒绝并发", () => {
    const dir = tmpDir();
    const autoDir = join(dir, "sessions", "automation");
    mkdirSync(autoDir, { recursive: true });
    writeFileSync(join(autoDir, "scheduler.lock"), String(externalPid()));
    expect(() => acquireDataDirLock(dir)).toThrow(/定时调度器仍在运行/);
  });
});
