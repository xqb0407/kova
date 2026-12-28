/**
 * 登录态导入（P3a：cookie）。把本机 Chrome / Edge / Brave 的 cookie 解密后写进
 * 面板浏览器的分区（`persist:browser-panel`），让 agent 打开的站点直接是已登录态。
 *
 * 边界与取舍：
 * - 读取与解密在 browser-cookie-store.ts（纯逻辑，可单测）；本文件只负责
 *   「拿钥匙串密码 → 写入 Electron 分区 → 回报摘要」。
 * - **只回摘要**：任何返回值都不含 cookie 值（name/value 永远不出主进程），
 *   `dryRun` 时连写都不写，只报"哪些域名、各多少条"。
 * - **v20（app-bound）不解**：需要浏览器自身的密钥服务，跳过并计数告知。
 * - **密钥读取是天然确认点**：macOS/Linux 读密钥会弹系统授权，用户拒绝即失败；
 *   Windows 用 DPAPI 解 `Local State` 的 master key（同用户才能解），拿不到就整体跳过；
 *   两条路径都不会静默把身份交出去。
 * - cookie 库位置同时找 `<Profile>/Network/Cookies`（Chrome 96+）与 `<Profile>/Cookies`。
 * - 与 `browser_clear_data` 联动：清站点数据即撤销导入（cookie 同分区）。
 * - 只做 UI 命令，不给 agent 工具：agent 不该能自己把真实身份搬进它可驱动的浏览器。
 */
import { session } from "electron";
import { BROWSER_PARTITION } from "./browser-permissions";
import {
  browserCookieRoots,
  beginImportKeychainRefresh,
  chromiumExpiryToUnix,
  decryptCookieValue,
  listCookieSources,
  readBrowserImportCipher,
  readCookieRows,
  sameSiteFromChromium,
  type CookieRow,
} from "./browser-cookie-store";

export type ImportSummary = {
  dryRun: boolean;
  /** 每个配置档一条：导入/跳过计数与涉及的域名（不含任何 cookie 值） */
  profiles: {
    browser: string;
    profile: string;
    imported: number;
    skipped: number;
    domains: string[];
  }[];
  totalImported: number;
  totalSkipped: number;
  /** 为什么有跳过/失败（模型与用户都需要能读懂） */
  notes: string[];
  /** 有配置档因为浏览器正在运行（独占锁）读不出来：设置页据此等待用户退出后自动重试 */
  locked?: boolean;
};

/**
 * 导入 cookie。`domains` 给定时只导入域名后缀匹配的（按域勾选的落点）。
 *
 * 产品决定是**一次点击完成导入**：设置页不做 dryRun 预览，点完直接在结果里回报
 * 范围（每个配置档导入/跳过的条数与涉及的域名示例）。`dryRun` 只留给排障或脚本
 * 复用，不是 UI 流程的一步——不要假设调用方会先跑一次预览。
 */
export async function browserImportCookies(args: {
  browser?: unknown;
  profile?: unknown;
  domains?: unknown;
  dryRun?: unknown;
}): Promise<ImportSummary> {
  const onlyBrowser = typeof args?.browser === "string" ? args.browser : "";
  const onlyProfile = typeof args?.profile === "string" ? args.profile : "";
  const dryRun = args?.dryRun === true;
  const filter = Array.isArray(args?.domains)
    ? args.domains.filter((d): d is string => typeof d === "string" && d.length > 0)
    : [];
  const summary: ImportSummary = {
    dryRun,
    profiles: [],
    totalImported: 0,
    totalSkipped: 0,
    notes: [],
  };
  // 先拿全量再看过滤：库找到了但读到 0 条（空库/读失败）与"根本没找到库"是两回事，
  // 都报同一句"没有可导入的数据"会让用户无从排查。
  const allSources = listCookieSources();
  const inScope = allSources.filter(
    (s) =>
      (!onlyBrowser || s.browser === onlyBrowser) && (!onlyProfile || s.profile === onlyProfile),
  );
  const sources = inScope.filter((s) => s.cookies > 0);
  // 读不出来的配置档与"有没有导入成功"无关：即使其它配置档可读也要上报，
  // 否则多配置档时少导一个不会有任何提示，设置页也不会进入等待重试。
  for (const source of inScope) {
    if (!source.error) continue;
    summary.notes.push(
      `${source.browser}/${source.profile}: found ${source.path} but cannot read it — ${source.error}`,
    );
  }
  if (inScope.some((source) => source.locked)) summary.locked = true;
  if (sources.length === 0) {
    summary.notes.push(
      allSources.length === 0
        ? "no browser cookie database found (Chrome/Edge/Brave). Pass browser/profile to narrow, " +
            "or sign in inside the panel once instead."
        : `browser cookie database found (${allSources.length} profile(s)) but 0 cookies were readable. ` +
            "Sign in inside the panel once instead.",
    );
    return summary;
  }
  const partition = session.fromPartition(BROWSER_PARTITION);
  // 用户主动发起的导入：重新读钥匙串（上一轮可能被拒或超时，用户刚点了允许）。
  // 同一次点击里设置页在这之后还会调 browser_import_logins，那边也会走同一个入口——
  // 短窗口去重保证钥匙串只真读一次，系统授权不会连弹两次（见 browser-cookie-store）。
  beginImportKeychainRefresh();
  for (const source of sources) {
    const entry = {
      browser: source.browser,
      profile: source.profile,
      imported: 0,
      skipped: 0,
      domains: [] as string[],
    };
    const candidate = browserCookieRoots().find((b) => b.browser === source.browser);
    const cipher = candidate
      ? await readBrowserImportCipher(candidate)
      : { key: null, note: "this browser has no config directory" };
    if (!cipher.key) {
      entry.skipped = source.cookies;
      summary.notes.push(
        `${source.browser}/${source.profile}: ${cipher.note} — cookies were not imported.`,
      );
      summary.totalSkipped += entry.skipped;
      summary.profiles.push(entry);
      continue;
    }
    const { key, mode } = cipher;
    let rows: CookieRow[] = [];
    try {
      rows = readCookieRows(source.path);
    } catch (err) {
      summary.notes.push(
        `${source.browser}/${source.profile}: ${String((err as Error)?.message ?? err)}`,
      );
      summary.profiles.push(entry);
      continue;
    }
    const domainSet = new Set<string>();
    for (const row of rows) {
      const host = row.host.replace(/^\./, "");
      if (filter.length > 0 && !filter.some((d) => host === d || host.endsWith(`.${d}`))) continue;
      let value = "";
      try {
        value = decryptCookieValue(row.encrypted, key, mode, row.host);
      } catch {
        entry.skipped += 1;
        continue;
      }
      domainSet.add(host);
      if (dryRun) {
        entry.imported += 1;
        continue;
      }
      const expiry = chromiumExpiryToUnix(row.expiresUtc);
      try {
        await partition.cookies.set({
          url: `${row.secure ? "https" : "http"}://${host}${row.path || "/"}`,
          name: row.name,
          value,
          domain: row.host,
          path: row.path || "/",
          secure: row.secure,
          httpOnly: row.httpOnly,
          sameSite: sameSiteFromChromium(row.sameSite),
          ...(expiry ? { expirationDate: expiry } : {}),
        });
        entry.imported += 1;
      } catch {
        entry.skipped += 1;
      }
    }
    entry.domains = [...domainSet].sort();
    summary.totalImported += entry.imported;
    summary.totalSkipped += entry.skipped;
    summary.profiles.push(entry);
  }
  if (!dryRun && summary.totalImported > 0) {
    summary.notes.push(
      "Imported cookies stay in the panel's isolated profile: run browser_clear_data to revoke them.",
    );
  }
  return summary;
}
