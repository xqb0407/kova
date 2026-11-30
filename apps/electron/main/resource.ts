/**
 * 资源管理器（对齐 resource.rs）：进程采样（本 app Chromium 进程 +
 * sidecar/PTY/Chrome 后代链）、存储扫描（仅本应用目录）、白名单清理、
 * reveal、独立窗口（加载 /resource 路由）。
 */
import { app, BrowserWindow, shell } from "electron";
import { execFile } from "node:child_process";
import { homedir, totalmem, freemem, cpus } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  trackWindow,
  getWindow,
  setWatchedSessions,
  type CmdCtx,
} from "./ipc";
import { appDataDir, appLogDir } from "./paths";
import { logInfo, logWarn } from "./logging";
import { piAgentChildPid } from "./pi-agent";
import { automationChildPid } from "./automation-service";
import { libraryRoot } from "./library";
import { taskWorkspaceRoot } from "./task-workspace-root";
import { storageClean, storageScan, storageSessionUsage, vacuumDb } from "./storage";

/** 整机 CPU 采样器：保留上一次的 per-core 时间片快照算差值。
 *  不能用 os.loadavg()/核数——在 Apple Silicon 大小核上语义完全不同
 *  （loadavg 是 runnable 队列长度，且核数口径含糊），实测会恒显示 100%。
 *  时间片差值跨全部逻辑核（含 P/E 核）求和，得到真实的整机占用。 */
const cpuTimesSnapshot: { at: number; idle: number; total: number } = { at: 0, idle: 0, total: 0 };

function sampleSystemCpu(): number {
  const cores = cpus();
  let idle = 0;
  let total = 0;
  for (const c of cores) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  const prev = { ...cpuTimesSnapshot };
  cpuTimesSnapshot.at = Date.now();
  cpuTimesSnapshot.idle = idle;
  cpuTimesSnapshot.total = total;
  if (prev.at === 0 || total <= prev.total) return 0; // 首次采样：无差值可算
  const dTotal = total - prev.total;
  const dIdle = idle - prev.idle;
  const busy = 1 - dIdle / dTotal;
  return Math.max(0, Math.min(100, busy * 100));
}

interface PsRow {
  pid: number;
  ppid: number;
  rss: number; // KB
  cpuPct: number; // ps %cpu：单核口径（100% = 一个核跑满）
  comm: string;
}

async function psSnapshot(): Promise<PsRow[]> {
  // Windows 没有 ps（装了 Git Bash 时 PATH 里的 ps.exe 是 MSYS 进程，拉起又慢）：
  // 直接跳过——本 app 进程由 Electron metrics 覆盖，sidecar 树拿不到就不单独归组
  if (process.platform === "win32") return [];
  try {
    const { stdout } = await promisify(execFile)("ps", ["-axo", "pid=,ppid=,rss=,%cpu=,comm="], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((p) => p.length >= 5 && /^\d+$/.test(p[0]))
      .map((p) => ({
        pid: Number(p[0]),
        ppid: Number(p[1]),
        rss: Number(p[2]),
        cpuPct: Number(p[3]) || 0,
        comm: p.slice(4).join(" "),
      }));
  } catch (e: any) {
    logWarn(`[resource] ps failed: ${e?.message ?? e}`);
    return [];
  }
}

/** 后代链（pid → 子孙集合） */
function descendantsOf(rootPid: number, rows: PsRow[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const r of rows) {
    const arr = children.get(r.ppid) ?? [];
    arr.push(r.pid);
    children.set(r.ppid, arr);
  }
  const out = new Set<number>();
  const stack = [rootPid];
  while (stack.length) {
    const p = stack.pop()!;
    for (const c of children.get(p) ?? []) {
      if (!out.has(c)) {
        out.add(c);
        stack.push(c);
      }
    }
  }
  return out;
}

export async function resourceSample(): Promise<any> {
  const rows = await psSnapshot();
  const byPid = new Map<number, PsRow>(rows.map((r) => [r.pid, r]));
  const now = Date.now();
  const mainPid = process.pid;

  // CPU：Electron metrics 给出各 Chromium 进程 cpu.percentCPUUsage（整机口径百分比）
  const metrics = app.getAppMetrics();
  const chromiumPids = new Set(metrics.map((m) => m.pid));
  chromiumPids.add(mainPid);

  // sidecar + 其工具后代
  const piPid = piAgentPid();
  const piTree = piPid ? new Set<number>([piPid, ...descendantsOf(piPid, rows)]) : new Set<number>();
  // automation 调度器 + 后代：独立于 sidecar 的常驻子进程，单独归组
  const automationPid = automationChildPid();
  const automationTree = automationPid
    ? new Set<number>([automationPid, ...descendantsOf(automationPid, rows)])
    : new Set<number>();
  // pty 壳进程与后代：所有 ppid 链能触达主进程且不在 chromium/sidecar/automation 集合的进程
  const appPids = new Set<number>([...chromiumPids, ...piTree, ...automationTree]);
  const otherTree: PsRow[] = [];
  for (const r of rows) {
    if (appPids.has(r.pid)) continue;
    let p: PsRow | undefined = r;
    let hops = 0;
    let attached = false;
    while (p && hops < 8) {
      if (appPids.has(p.ppid) || piTree.has(p.ppid)) {
        attached = true;
        break;
      }
      p = byPid.get(p.ppid);
      hops++;
    }
    if (attached) otherTree.push(r);
  }

  const cpuCount = cpus().length || 1;
  let appCpu = 0;
  let appMem = 0;
  const groups: any[] = [];

  let kovaCpu = 0;
  let kovaMem = 0;
  for (const m of metrics) {
    kovaCpu += m.cpu?.percentCPUUsage ?? 0;
    kovaMem += (m.memory?.workingSetSize ?? 0) * 1024; // KB → bytes
  }
  appCpu += kovaCpu;
  appMem += kovaMem;
  groups.push({
    id: "kova",
    label: "Kova 应用",
    count: metrics.length + 1,
    cpu: kovaCpu / cpuCount,
    mem: kovaMem,
    processes: metrics.map((m) => ({
      pid: m.pid,
      name: friendlyName(m.type ?? "unknown", m.pid),
      detail: m.type ?? "",
      cpu: (m.cpu?.percentCPUUsage ?? 0) / cpuCount,
      mem: (m.memory?.workingSetSize ?? 0) * 1024,
    })),
  });

  if (piPid && byPid.has(piPid)) {
    const t = collectTree(piTree, byPid, cpuCount);
    appCpu += t.cpu;
    appMem += t.mem;
    groups.push({ id: "pi-agent", label: "AI 运行时", count: t.procs.length, cpu: t.cpu, mem: t.mem, processes: t.procs });
  }

  if (automationPid && byPid.has(automationPid)) {
    const t = collectTree(automationTree, byPid, cpuCount);
    appCpu += t.cpu;
    appMem += t.mem;
    groups.push({
      id: "automation",
      label: "自动化调度器",
      count: t.procs.length,
      cpu: t.cpu,
      mem: t.mem,
      processes: t.procs,
    });
  }

  if (otherTree.length > 0) {
    const t = {
      cpu: otherTree.reduce((s, r) => s + cpuOf(r.pid), 0),
      mem: otherTree.reduce((s, r) => s + r.rss * 1024, 0),
      procs: otherTree.map((r) => ({
        pid: r.pid,
        name: shortName(r.comm),
        detail: r.comm,
        cpu: cpuOf(r.pid),
        mem: r.rss * 1024,
      })),
    };
    appCpu += t.cpu; // t.cpu 已是"占整机"（每进程已除核数）
    appMem += t.mem;
    groups.push({ id: "tools", label: "终端与工具进程", count: t.procs.length, cpu: t.cpu, mem: t.mem, processes: t.procs });
  }

  const cpuTotal = totalmem();
  return {
    tsMs: now,
    appName: app.getName(),
    cpuCount,
    appCpu: appCpu / cpuCount,
    appMem,
    sysCpu: sampleSystemCpu(),
    sysMemUsed: cpuTotal - freemem(),
    sysMemTotal: cpuTotal,
    processCount: groups.reduce((s, g) => s + g.count, 0),
    groups,
  };

  function cpuOf(pid: number): number {
    // ps %cpu 是单核口径（100% = 一个核跑满）：先按核数归一到"占整机"百分比
    const row = byPid.get(pid);
    return row ? row.cpuPct / cpuCount : 0;
  }
}

/** 进程树汇总：cpu 与内存都按"占整机"口径（ps %cpu ÷ 逻辑核数，含大小核） */
function collectTree(tree: Set<number>, byPid: Map<number, PsRow>, cpuCount: number) {
  const procs: any[] = [];
  let cpu = 0;
  let mem = 0;
  for (const pid of tree) {
    const r = byPid.get(pid);
    if (!r) continue;
    const cpuPct = r.cpuPct / cpuCount;
    cpu += cpuPct;
    mem += r.rss * 1024;
    procs.push({ pid: r.pid, name: shortName(r.comm), detail: r.comm, cpu: cpuPct, mem: r.rss * 1024 });
  }
  return { cpu, mem, procs };
}

function shortName(comm: string): string {
  const base = comm.split("/").pop() ?? comm;
  return base.slice(0, 40);
}
function friendlyName(type: string, pid: number): string {
  // app.getAppMetrics() 的 type 取值为 "Browser"/"Tab"/"GPU"/"Utility"/…（大小写不定），
  // 统一小写比较，别按大写匹配（否则 Browser/Tab 全部落 default）
  switch (type.toLowerCase()) {
    case "browser":
    case "main":
      return "主进程";
    case "tab":
    case "renderer":
      return "渲染进程";
    case "gpu":
    case "gpu-process":
      return "GPU 进程";
    case "utility":
      return "服务进程";
    default:
      return `${type} ${pid}`;
  }
}

let piPidResolved: { pid: number | null; at: number } = { pid: null, at: 0 };
function piAgentPid(): number | null {
  if (Date.now() - piPidResolved.at < 2000) return piPidResolved.pid;
  const pid = piAgentChildPid() ?? null;
  piPidResolved = { pid, at: Date.now() };
  return pid;
}

/* ------------------------------ 存储命令 ------------------------------ */

/** 存储扫描/清理的实现在 storage.ts；资源管理器与设置页共用同一份类目与白名单 */
export async function resourceStorageScan(args: Record<string, any> = {}, ctx?: CmdCtx): Promise<any> {
  return storageScan(args, ctx);
}

export async function resourceStorageClean(args: {
  ids?: string[];
  olderThanDays?: number;
  all?: boolean;
}): Promise<any> {
  return storageClean(args);
}

export async function resourceSessionUsage(): Promise<any> {
  return storageSessionUsage();
}

export function resourceVacuumDb(): any {
  return vacuumDb();
}

export function resourceReveal(args: { path: string }): null {
  // 只放行本应用自己的数据根内路径（对齐 resource.rs 白名单）；
  // 任务产物/资料库可能被用户改到数据目录之外，按各自事实源一起放行。
  const p = String(args.path ?? "");
  const extra: string[] = [];
  for (const root of [taskWorkspaceRoot, libraryRoot]) {
    try {
      const value = root();
      if (value) extra.push(value);
    } catch {
      /* 未初始化：忽略 */
    }
  }
  const allowed = [appDataDir(), appLogDir(), join(homedir(), ".kova"), ...extra];
  if (!allowed.some((root) => p === root || p.startsWith(root + "/") || p.startsWith(root + "\\"))) {
    throw new Error("path-not-allowed");
  }
  void shell.openPath(p);
  return null;
}

/* ------------------------------ 资源窗口 ------------------------------ */

export async function resourceOpenWindow(): Promise<null> {
  const existing = getWindow("resource");
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return null;
  }
  const devUrl = (globalThis as any).__KOVA_DEV_URL as string | undefined; // index.ts 在 --dev 时写入
  const win = new BrowserWindow({
    width: 980,
    height: 640,
    title: "资源管理器",
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  trackWindow("resource", win);
  // 资源窗口不订阅任何 pi 会话：声明空观看集合，主进程不再向它投递逐 token 增量
  setWatchedSessions(win.webContents, []);
  // 诊断可观测性：窗口消失/渲染进程崩溃/加载失败都要留痕（此前静默，无法定位）
  win.on("closed", () => logInfo("[resource] window closed"));
  win.webContents.on("render-process-gone", (_e, details) => {
    logWarn(`[resource] renderer gone: ${details?.reason ?? "unknown"} (exitCode=${details?.exitCode ?? "?"})`);
  });
  win.webContents.on("did-fail-load", (_e, code, desc, url) => {
    logWarn(`[resource] load failed (${code}): ${desc} — ${url}`);
  });
  // 静态导出路由是 out/resource.html：走 kova://app/resource（协议处理器按
  // 精确→path.html→path/index.html 的顺序命中）；dev 用 Next 路由 URL
  if (devUrl) {
    void win.loadURL(`${devUrl}/resource`).catch((e) => logWarn(`[resource] loadURL failed: ${e?.message ?? e}`));
  } else {
    void win.loadURL("kova://app/resource").catch((e) => logWarn(`[resource] loadURL failed: ${e?.message ?? e}`));
  }
  return null;
}

export function setupResourceCommands(
  register: (name: string, fn: (args: any, ctx: CmdCtx) => any) => void,
): void {
  register("resource_sample", () => resourceSample());
  register("resource_storage_scan", (a, ctx) => resourceStorageScan(a, ctx));
  register("resource_storage_clean", (a) => resourceStorageClean(a));
  register("resource_session_usage", () => resourceSessionUsage());
  register("resource_vacuum_db", () => resourceVacuumDb());
  register("resource_reveal", (a) => resourceReveal(a));
  register("resource_open_window", () => resourceOpenWindow());
}
