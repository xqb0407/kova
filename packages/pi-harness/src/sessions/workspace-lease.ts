/**
 * 跨进程工作区租约（检查点归属的跨实例兜底）。
 *
 * 影子仓库按 cwd 共享，但 `activeTurns` 只活在单个 sidecar 进程里：
 * 打包版 + dev 版、ACP/standalone、以及桌面 settle 窗口里的另一个会话，
 * 彼此看不见。这里把「正在跑/正在结算的轮次」落成每轮一个 JSON 租约，
 * 放在用户级固定目录（`~/.kova/run-leases`），任何运行时都能读到同一份。
 *
 * 语义是 fail closed：读侧只要发现同工作区有别的活跃租约，就把本轮标 shared
 * （只展示本会话 write/edit 证据，整轮撤销禁用）；宁可少展示，也不串会话。
 *
 * 生命周期：turn 开始写入，30s 心跳刷新；turn 结束不立即删除，而是写
 * `endedAt` 保留 5min（覆盖「另一个会话在你 settle 期间开跑又立刻结束」的
 * 窄窗口）。进程崩溃留下的租约由 5min TTL + PID 存活检查淘汰。
 * 测试用 `KOVA_RUN_LEASE_DIR` 隔离。
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

export type WorkspaceLease = {
  pid: number;
  sessionId: string;
  requestId?: string;
  /** 本轮主工作目录（绝对路径） */
  cwd: string;
  /** 项目附加根（绝对路径）；与主 cwd 一起参与重叠判定 */
  externalDirs?: string[];
  /** 租约创建/最近心跳时间（毫秒） */
  heartbeatAt: number;
  /** 正常结束时间；缺省 = 仍在运行/结算中。保留 5min 供 settle 尾检 */
  endedAt?: number;
};

type LeaseHandle = {
  path: string;
  lease: WorkspaceLease;
  timer: NodeJS.Timeout;
};

const HEARTBEAT_MS = 30_000;
const STALE_MS = 5 * 60_000;
/** 正常结束的租约保留时长：settle 尾检用它识别“刚刚来过”的短轮次。
 *  取 5min 与活跃租约 TTL 对齐，避免大仓 settle 超过 60s 时尾检丢证据。 */
const END_GRACE_MS = 5 * 60_000;
const handles = new Map<string, LeaseHandle>();

function leaseDir(): string {
  const override = process.env.KOVA_RUN_LEASE_DIR?.trim();
  if (override) return override;
  // bun test / 单测：默认隔离到临时目录，别往真实 ~/.kova 写测试租约。
  // 生产桌面/ACP/standalone 不设 NODE_ENV=test，仍共享 ~/.kova。
  if (process.env.NODE_ENV === "test") {
    return join(tmpdir(), "kova-run-leases-test", String(process.pid));
  }
  // 注意：**不能**按 KOVA_DATA_DIR 分目录。standalone 会把 KOVA_DATA_DIR
  // 注入到自己的数据目录；若租约跟着分，standalone 与桌面/ACP 会互相看不见。
  // E2E 用 KOVA_RUN_LEASE_DIR 显式隔离到沙箱。
  return join(homedir(), ".kova", "run-leases");
}

/** 相对路径/大小写差异统一成可比较的规范形式；目录不存在时退回 resolve。 */
function canonicalPath(path: string): string {
  if (!path) return "";
  try {
    return realpathSync.native(path).replace(/\\/g, "/");
  } catch {
    return resolve(path).replace(/\\/g, "/");
  }
}

function comparablePaths(paths: readonly string[]): string[] {
  return paths.map(canonicalPath).filter(Boolean);
}

/** 同一目录或父子目录都算重叠：父会话的 --work-tree diff 会包含子目录改动。 */
export function workspacePathsOverlap(
  a: readonly string[],
  b: readonly string[],
): boolean {
  const pa = comparablePaths(a);
  const pb = comparablePaths(b);
  for (const left of pa) {
    for (const right of pb) {
      if (left === right) return true;
      const l = left.endsWith("/") ? left : `${left}/`;
      const r = right.endsWith("/") ? right : `${right}/`;
      if (l.startsWith(r) || r.startsWith(l)) return true;
    }
  }
  return false;
}

function leaseKey(sessionId: string, requestId: string | undefined): string {
  return createHash("sha1")
    .update(`${sessionId}\u0000${requestId ?? ""}`)
    .digest("hex")
    .slice(0, 16);
}

function leasePath(lease: WorkspaceLease): string {
  return join(
    leaseDir(),
    `${lease.pid}-${leaseKey(lease.sessionId, lease.requestId)}.json`,
  );
}

function writeLeaseFile(path: string, lease: WorkspaceLease): void {
  mkdirSync(leaseDir(), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(lease), "utf8");
  renameSync(tmp, path);
}

function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isLeaseUsable(lease: WorkspaceLease, now = Date.now()): boolean {
  if (!lease || typeof lease !== "object") return false;
  if (typeof lease.pid !== "number" || typeof lease.sessionId !== "string") {
    return false;
  }
  if (typeof lease.cwd !== "string" || !lease.cwd) return false;
  if (!Number.isFinite(lease.heartbeatAt)) return false;
  // 正常结束的租约保留 END_GRACE_MS：给 settle 尾检留“刚刚来过”的证据；
  // 不要求 PID 存活（进程正常退出后仍可能有人需要这段历史）。
  if (typeof lease.endedAt === "number") {
    return Number.isFinite(lease.endedAt) && now - lease.endedAt <= END_GRACE_MS;
  }
  if (now - lease.heartbeatAt > STALE_MS) return false;
  return pidAlive(lease.pid);
}

/** 读出当前所有可用租约；坏文件/过期/死进程一律静默丢弃并顺手清理。 */
export function listWorkspaceLeases(): WorkspaceLease[] {
  const dir = leaseDir();
  if (!existsSync(dir)) return [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const now = Date.now();
  const leases: WorkspaceLease[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".tmp")) continue;
    const fullPath = join(dir, name);
    try {
      const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as WorkspaceLease;
      if (isLeaseUsable(parsed, now)) leases.push(parsed);
      else rmSync(fullPath, { force: true });
    } catch {
      /* 坏文件/半写文件：忽略并清理 */
      try {
        rmSync(fullPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  return leases;
}

/** 当前是否有别的进程/实例在同工作区跑轮次（或正在结算）。
 *  `sinceMs` 只在 settle 尾检传入：把「在 settle 开始之后才结束」的租约
 *  也算作并发，覆盖短命轮次挂牌后立刻摘掉的窗口；普通 turn 开始不传，
 *  避免把上一轮刚结束的租约误判成并发。 */
export function hasConcurrentWorkspaceLease(
  sessionId: string,
  cwd: string,
  externalDirs: readonly string[] = [],
  sinceMs?: number,
): boolean {
  if (!cwd) return false;
  const selfPaths = [cwd, ...externalDirs];
  for (const lease of listWorkspaceLeases()) {
    if (lease.sessionId === sessionId) continue;
    const endedAt = lease.endedAt;
    if (typeof endedAt === "number") {
      // 结束租约只在 settle 尾检里参与判定，且必须结束于本次 settle 起点之后
      if (sinceMs === undefined) continue;
      if (!Number.isFinite(endedAt) || endedAt < sinceMs) continue;
    } else if (lease.pid === process.pid) {
      // 同进程的活跃轮次由内存 activeTurns 覆盖；这里只看跨进程租约。
      continue;
    }
    const leaseExternalDirs = Array.isArray(lease.externalDirs)
      ? lease.externalDirs.filter(
          (dir): dir is string => typeof dir === "string" && dir.length > 0,
        )
      : [];
    if (
      workspacePathsOverlap(
        selfPaths,
        [lease.cwd, ...leaseExternalDirs],
      )
    ) {
      return true;
    }
  }
  return false;
}

/** 开租约（同一 thread 重复调用先清掉旧租约，不保留 ended 痕迹）；无 cwd 时跳过。 */
export function acquireWorkspaceLease(
  threadId: string,
  lease: Omit<WorkspaceLease, "heartbeatAt" | "endedAt">,
): void {
  releaseWorkspaceLease(threadId, false);
  if (!lease.cwd) return;
  const full: WorkspaceLease = { ...lease, heartbeatAt: Date.now() };
  const path = leasePath(full);
  try {
    writeLeaseFile(path, full);
  } catch {
    // 辅助设施不能挡住主流程：租约写失败只退化为进程内判定
    return;
  }
  const timer = setInterval(() => {
    const current = handles.get(threadId);
    if (!current) return;
    current.lease.heartbeatAt = Date.now();
    try {
      writeLeaseFile(current.path, current.lease);
    } catch {
      /* 心跳失败等下个周期；TTL 兜底 */
    }
  }, HEARTBEAT_MS);
  timer.unref?.();
  handles.set(threadId, { path, lease: full, timer });
}

/** 关租约：正常结束保留 ended 痕迹（settle 尾检用），进程退出/重开时直接删。 */
export function releaseWorkspaceLease(
  threadId: string,
  keepEnded = true,
): void {
  const handle = handles.get(threadId);
  if (!handle) return;
  handles.delete(threadId);
  clearInterval(handle.timer);
  if (keepEnded) {
    try {
      writeLeaseFile(handle.path, {
        ...handle.lease,
        endedAt: Date.now(),
        heartbeatAt: Date.now(),
      });
      return;
    } catch {
      /* 写失败退回删除 */
    }
  }
  try {
    rmSync(handle.path, { force: true });
  } catch {
    /* ignore */
  }
}

/** 进程退出兜底：清掉本进程所有租约（测试/退出钩子用）。 */
export function releaseAllWorkspaceLeases(): void {
  for (const threadId of [...handles.keys()]) {
    releaseWorkspaceLease(threadId, false);
  }
}

// 正常退出时尽量清干净；崩溃留下的由 TTL + PID 存活检查淘汰。
process.once("exit", () => {
  releaseAllWorkspaceLeases();
  if (
    process.env.NODE_ENV === "test" &&
    !process.env.KOVA_RUN_LEASE_DIR &&
    !process.env.KOVA_DATA_DIR
  ) {
    try {
      rmSync(leaseDir(), { force: true, recursive: true });
    } catch {
      /* ignore */
    }
  }
});
