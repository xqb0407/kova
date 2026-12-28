/**
 * 内置浏览器站点权限同意记录（对齐 X embeddedBrowserSitePermissions +
 * store 的最小版）：
 * - permission check handler 是同步的，记录必须常驻内存；写路径异步落盘；
 * - 设置页「清除浏览器数据」只清网页权限记录；`agent.*` 的站点授权保留（它的默认
 *   值已是放行，删掉 deny 等于静默解禁，见 browser-permissions 的 clearBrowserPermissions）；
 * - 独立 JSON（<appData>/browser-site-permissions.json）原子写（tmp + rename），
 *   不进全局 settings，避免与主题等跨窗口广播耦合；结构损坏按空记录重启
 *   （网页权限落到「每次询问」，agent 能力落到各自默认值，见 browser-debug-policy）。
 * - **初始化竞态**：load 是异步的，窗口内的写入（E2E 先 write 再驱动工具就会踩）
 *   不进内存直接丢给磁盘，而是先进 pending 队列；load 完成后把结果铺底、再按顺序
 *   回放队列，随后统一落盘。因此"先写、后 load 出旧记录"不会覆盖新决策。
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** 站点记录值：allow / deny 是明确决策；ask 只由 agent 能力授权（`agent.*`）写入，
 *  表示"这个站点的这个能力每次都问"（网页权限没有这个态，落 ask 等价于没记录）。 */
export type BrowserSitePermissionState = "allow" | "deny" | "ask";
export type BrowserSitePermissionRecord = {
  [origin: string]: { [permission: string]: BrowserSitePermissionState };
};

export interface BrowserSitePermissionStore {
  load(): Promise<BrowserSitePermissionRecord>;
  persist(record: BrowserSitePermissionRecord): Promise<void>;
}

export function createBrowserSitePermissionStore(filePath: string): BrowserSitePermissionStore {
  // 同一进程可能连续写（弹窗连续授权）：串行化，避免两次 rename 交错。
  let writeChain: Promise<void> = Promise.resolve();
  const tempPath = join(dirname(filePath), `.browser-site-permissions.${process.pid}.tmp`);

  const parseRecord = (raw: string): BrowserSitePermissionRecord => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record: BrowserSitePermissionRecord = {};
    for (const [origin, permissions] of Object.entries(parsed as Record<string, unknown>)) {
      if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) continue;
      const normalized: Record<string, BrowserSitePermissionState> = {};
      for (const [permission, state] of Object.entries(permissions as Record<string, unknown>)) {
        if (state === "allow" || state === "deny" || state === "ask") normalized[permission] = state;
      }
      if (Object.keys(normalized).length > 0) record[origin] = normalized;
    }
    return record;
  };

  return {
    async load() {
      try {
        return parseRecord(await readFile(filePath, "utf8"));
      } catch {
        return {};
      }
    },
    persist(record) {
      const run = writeChain.then(async () => {
        try {
          await mkdir(dirname(filePath), { recursive: true });
          await writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
          await rename(tempPath, filePath);
        } catch (err) {
          await rm(tempPath, { force: true }).catch(() => undefined);
          throw err;
        }
      });
      // 调用方不 await（决策已生效），但链本身必须吞掉错误，避免产生
      // unhandled rejection；写失败由 persist 的 catch 记录在模块层。
      writeChain = run.catch(() => undefined);
      return run;
    },
  };
}

/** 写命令的最小操作形态：初始化窗口内先排队，load 完成后按顺序回放。 */
type SitePermissionMutation =
  | { type: "set"; origin: string; permission: string; state: BrowserSitePermissionState }
  | { type: "remove"; origin: string; permission: string }
  | { type: "remove-origin"; origin: string }
  | { type: "clear" };

/** null = 初始化尚未完成。此窗口内的读一律按"无记录"（网页权限即每次询问）。 */
let memory: BrowserSitePermissionRecord | null = null;
let store: BrowserSitePermissionStore | null = null;
let logger: { warn(msg: string, ...args: unknown[]): void } | null = null;
/** 初始化是否在途：为真时写命令进 pending，不直接落盘。 */
let loading = false;
/** 初始化期间的写命令（保持顺序），load 完成后回放，绝不被 load 结果覆盖。 */
const pending: SitePermissionMutation[] = [];
/** 初始化 Promise：需要读到"加载后"状态的调用方（list/snapshot 的异步封装）await 它。 */
let ready: Promise<void> = Promise.resolve();

function applyMutation(target: BrowserSitePermissionRecord, mutation: SitePermissionMutation): void {
  if (mutation.type === "set") {
    target[mutation.origin] = { ...target[mutation.origin], [mutation.permission]: mutation.state };
    return;
  }
  if (mutation.type === "remove") {
    const permissions = target[mutation.origin];
    if (!permissions) return;
    const next = { ...permissions };
    delete next[mutation.permission];
    if (Object.keys(next).length === 0) delete target[mutation.origin];
    else target[mutation.origin] = next;
    return;
  }
  if (mutation.type === "remove-origin") {
    delete target[mutation.origin];
    return;
  }
  for (const origin of Object.keys(target)) delete target[origin];
}

export async function initBrowserSitePermissions(input: {
  store?: BrowserSitePermissionStore;
  logger?: { warn(msg: string, ...args: unknown[]): void };
}): Promise<void> {
  store = input.store ?? null;
  logger = input.logger ?? null;
  memory = null;
  loading = true;
  // 注意：不清 pending——初始化之前（命令早于装配）写下的记录也要在本次
  // 回放里落到 load 结果之上，否则同样会被磁盘记录覆盖。
  ready = (async () => {
    let loaded: BrowserSitePermissionRecord = {};
    if (store) {
      try {
        loaded = await store.load();
      } catch (err) {
        logger?.warn("[browser-permission] site permission store load failed:", err);
      }
    }
    // 先铺 load 结果，再按顺序回放初始化期间收到的写命令：否则 load 的
    // await 窗口里写下的 allow/deny 会被磁盘上的旧记录覆盖。
    const merged = loaded ?? {};
    const replay = pending.splice(0, pending.length);
    for (const mutation of replay) applyMutation(merged, mutation);
    memory = merged;
    loading = false;
    if (replay.length > 0) await persist();
  })()
    .catch((err) => {
      logger?.warn("[browser-permission] site permission init failed:", err);
      const merged: BrowserSitePermissionRecord = memory ?? {};
      for (const mutation of pending.splice(0, pending.length)) applyMutation(merged, mutation);
      memory = merged;
      loading = false;
    })
    .then(() => undefined);
  await ready;
}

/** 等初始化完成（拿不到 electron 时也可调用：无 store 时立即 resolve）。 */
export async function ensureSitePermissionsReady(): Promise<void> {
  await ready;
}

export function getBrowserSitePermission(
  origin: string,
  permission: string,
): BrowserSitePermissionState | undefined {
  // Electron 的 permission check handler 是同步的：这里不能 await。初始化窗口内
  // memory 为 null，读到的就是"无记录"→ 由调用方按各自默认值处理（网页权限询问，
  // agent 能力按 browser-debug-policy 的默认值）。
  return memory?.[origin]?.[permission];
}

export function getBrowserSitePermissionSnapshot(): BrowserSitePermissionRecord {
  return structuredClone(memory ?? {});
}

export async function writeBrowserSitePermission(
  origin: string,
  permission: string,
  state: BrowserSitePermissionState,
): Promise<void> {
  await mutate({ type: "set", origin, permission, state });
}

export async function removeBrowserSitePermission(
  origin: string,
  permission: string,
): Promise<void> {
  await mutate({ type: "remove", origin, permission });
}

export async function removeBrowserSitePermissionOrigin(origin: string): Promise<void> {
  await mutate({ type: "remove-origin", origin });
}

export async function clearBrowserSitePermissions(): Promise<void> {
  await mutate({ type: "clear" });
}

/** 写命令统一入口：初始化在途时排队并等回放完成，否则直接写内存 + 落盘。 */
async function mutate(mutation: SitePermissionMutation): Promise<void> {
  if (loading) {
    pending.push(mutation);
    // 回放由 init 负责（含落盘）：等它完成后本次写才算生效，调用方读得到。
    await ready;
    return;
  }
  // 还没初始化过（命令早于装配到达）：同样进队列，交给首次 load 之后回放。
  if (!memory) pending.push(mutation);
  memory = memory ?? {};
  applyMutation(memory, mutation);
  await persist();
}

async function persist(): Promise<void> {
  if (!store || !memory) return;
  try {
    await store.persist(memory);
  } catch (err) {
    // 内存记录已生效；落盘失败只降级为重启后回到默认值，不阻塞决策。
    logger?.warn("[browser-permission] site permission store persist failed:", err);
  }
}

/** 仅测试用：隔离模块级状态。 */
export function resetBrowserSitePermissionsForTest(): void {
  memory = null;
  loading = false;
  pending.length = 0;
  ready = Promise.resolve();
  store = null;
  logger = null;
}
