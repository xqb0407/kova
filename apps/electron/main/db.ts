/**
 * SQLite 驱动适配层（对齐 rusqlite 用法）：
 * 优先 node:sqlite（Electron ≥37 内建 Node ≥22），不可用时回退 better-sqlite3。
 * 上层（store/data/webhook/backup…）只依赖本文件的 Db 接口。
 */
export type Row = Record<string, unknown>;

export interface Stmt {
  all(...params: unknown[]): Row[];
  get(...params: unknown[]): Row | undefined;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number };
}

export interface Db {
  prepare(sql: string): Stmt;
  exec(sql: string): void;
  transaction<T>(fn: () => T): T;
  close(): void;
}

type Ctor = new (file: string, opts?: Record<string, unknown>) => {
  prepare(sql: string): {
    all(...p: unknown[]): unknown[];
    get(...p: unknown[]): unknown;
    run(...p: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  };
  exec(sql: string): void;
  close(): void;
};

function openNative(file: string): Db | null {
  // 驱动 1：node:sqlite（node ≥ 22.5）
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require("node:sqlite");
    const DB = mod.DatabaseSync as Ctor;
    const raw = new DB(file);
    return wrap(raw);
  } catch {
    /* fall through */
  }
  // 驱动 2：better-sqlite3（若安装）
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Better = require("better-sqlite3");
    const raw = new Better(file);
    return wrap(raw);
  } catch {
    /* fall through */
  }
  // 驱动 3：bun:sqlite（仅 bun test/冒烟；生产 Electron 里 require 会失败）
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const BunSqlite = require("bun:sqlite");
    const raw = new BunSqlite.Database(file);
    return wrap(raw);
  } catch {
    return null;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function wrap(raw: any): Db {
  // prepared statement 复用：主进程每个 host_query/session_touch 都走 SQLite，
  // 50 会话并发时每次重新 prepare 的解析/编译成本会被放大；SQL 文本固定，
  // 按 SQL 缓存包装后的 Stmt（上限 256，超限整体清空防动态 SQL 无限增长）。
  const stmtCache = new Map<string, Stmt>();
  return {
    prepare(sql: string): Stmt {
      const hit = stmtCache.get(sql);
      if (hit) return hit;
      const st = raw.prepare(sql);
      const wrapped: Stmt = {
        all(...p: unknown[]): Row[] {
          return st.all(...p.map(castParam));
        },
        get(...p: unknown[]): Row | undefined {
          return st.get(...p.map(castParam)) ?? undefined;
        },
        run(...p: unknown[]) {
          const r = st.run(...p.map(castParam));
          return {
            changes: Number(r.changes ?? 0),
            lastInsertRowid: Number(r.lastInsertRowid ?? 0),
          };
        },
      };
      if (stmtCache.size >= 256) stmtCache.clear();
      stmtCache.set(sql, wrapped);
      return wrapped;
    },
    exec(sql: string) {
      raw.exec(sql);
    },
    transaction<T>(fn: () => T): T {
      raw.exec("BEGIN");
      try {
        const out = fn();
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        try {
          raw.exec("ROLLBACK");
        } catch {
          /* ignore */
        }
        throw e;
      }
    },
    close() {
      raw.close();
    },
  };
}

/** SQLite 参数仅支持 null/number/bigint/string/Uint8Array：布尔与 undefined 先转（对齐 rusqlite params! 用法） */
function castParam(v: unknown): unknown {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v === undefined || v === null) return null;
  return v;
}

export function openDb(file: string): Db {
  const db = openNative(file);
  if (!db) throw new Error("no sqlite driver available (node:sqlite / better-sqlite3 both missing)");
  // WAL：读写不互斥、写更顺序、fsync 更少；50 个会话并发时主进程的
  // session_touch/快照查询/后台写入不再互相阻塞（checkpoint 走 SQLite 自动策略）。
  // synchronous=NORMAL 在断电时可能丢最后一笔提交但不损坏库，桌面端可接受。
  try {
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec("PRAGMA synchronous=NORMAL;");
    db.exec("PRAGMA busy_timeout=5000;");
  } catch {
    /* 内存库/驱动不支持 WAL：保持默认 */
  }
  return db;
}
