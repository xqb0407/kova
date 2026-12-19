/**
 * 存储清理工具：mtime 截止线、symlink 跳过、插件 source 临时目录、数据库
 * 备份识别。纯 node 模块，bun test 直接跑。
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isDbBackupEntry,
  pathBytes,
  pruneDirsByNewestMtime,
  pruneFilesByMtime,
  prunePluginSourceEntries,
  walkStats,
} from "./storage-utils";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `kova-storage-${prefix}-`));
}

function writeAt(path: string, body: string, mtimeMs: number): void {
  writeFileSync(path, body);
  const secs = mtimeMs / 1000;
  utimesSync(path, secs, secs);
}

describe("walkStats", () => {
  test("统计文件字节并跳过符号链接", async () => {
    const root = tempDir("walk");
    const outside = tempDir("walk-outside");
    writeAt(join(root, "a.txt"), "12345", NOW - DAY);
    mkdirSync(join(root, "sub"));
    writeAt(join(root, "sub", "b.txt"), "123", NOW - HOUR);
    const big = join(outside, "big.bin");
    writeAt(big, "x".repeat(4096), NOW);
    symlinkSync(big, join(root, "link.bin"));
    symlinkSync(join(outside, "missing"), join(root, "dangling"));

    const stats = await walkStats(root);
    expect(stats.bytes).toBe(8);
    expect(stats.files).toBe(2);
    expect(stats.newestMtimeMs).toBe(NOW - HOUR);
  });

  test("pathBytes 对链接按 0 计", async () => {
    const root = tempDir("path-bytes");
    const target = join(root, "target.txt");
    writeAt(target, "1234", NOW);
    const link = join(root, "link.txt");
    symlinkSync(target, link);
    expect((await pathBytes(link)).bytes).toBe(0);
    expect((await pathBytes(target)).bytes).toBe(4);
    expect((await pathBytes(join(root, "missing"))).bytes).toBe(0);
  });
});

describe("pruneFilesByMtime", () => {
  test("按截止线删除旧文件，保留新文件", async () => {
    const root = tempDir("prune-files");
    writeAt(join(root, "old.jsonl"), "old", NOW - 40 * DAY);
    writeAt(join(root, "new.jsonl"), "new", NOW - DAY);
    const r = await pruneFilesByMtime(root, NOW - 30 * DAY, { nowMs: NOW });
    expect(r.removed).toBe(1);
    expect(r.freedBytes).toBe(3);
    expect((await import("node:fs")).existsSync(join(root, "new.jsonl"))).toBe(true);
  });

  test("全部清理仍保留最近一小时写入的文件", async () => {
    const root = tempDir("prune-all");
    writeAt(join(root, "stale.live.jsonl"), "stale", NOW - 2 * HOUR);
    writeAt(join(root, "active.live.jsonl"), "active", NOW - 1000);
    const r = await pruneFilesByMtime(root, null, { nowMs: NOW, skipRecentMs: HOUR });
    expect(r.removed).toBe(1);
    expect((await import("node:fs")).existsSync(join(root, "active.live.jsonl"))).toBe(true);
  });

  test("目录与符号链接不当作文件删除", async () => {
    const root = tempDir("prune-kinds");
    mkdirSync(join(root, "dir"));
    const target = join(root, "target.txt");
    writeAt(target, "1234", NOW - DAY);
    symlinkSync(target, join(root, "link"));
    const r = await pruneFilesByMtime(root, null, { nowMs: NOW, skipRecentMs: 0 });
    expect(r.removed).toBe(1);
    // 目标被删后链接是悬空的：existsSync 会返回 false，这里直接 lstat 链接本体
    expect((await import("node:fs")).lstatSync(join(root, "link")).isSymbolicLink()).toBe(true);
  });
});

describe("pruneDirsByNewestMtime", () => {
  test("看目录内最新文件，而不是目录自身 mtime", async () => {
    const root = tempDir("prune-dirs");
    const oldDir = join(root, "old");
    mkdirSync(join(oldDir, "objects"), { recursive: true });
    writeAt(join(oldDir, "objects", "x"), "old", NOW - 60 * DAY);
    // 目录自身的 mtime 也做旧：创建目录用真实时钟，NOW 是固定值，随着真实时间
    // 越过 NOW - 30 天，只靠文件 mtime 会让 old 被目录创建时间拖住而永不过期。
    const oldDirSecs = (NOW - 60 * DAY) / 1000;
    utimesSync(join(oldDir, "objects"), oldDirSecs, oldDirSecs);
    utimesSync(oldDir, oldDirSecs, oldDirSecs);
    const activeDir = join(root, "active");
    mkdirSync(activeDir);
    writeAt(join(activeDir, "refs"), "new", NOW - DAY);
    // 目录自身 mtime 故意做旧：只看它会把 active 误删
    const oldSecs = (NOW - 90 * DAY) / 1000;
    utimesSync(activeDir, oldSecs, oldSecs);

    const r = await pruneDirsByNewestMtime(root, NOW - 30 * DAY, { nowMs: NOW });
    expect(r.removed).toBe(1);
    const fs = await import("node:fs");
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(activeDir)).toBe(true);
  });

  test("keepDir 命中的目录即使超期也保留（共享检查点里仍存在的会话）", async () => {
    const root = tempDir("prune-keep");
    const kept = join(root, "session-kept");
    mkdirSync(kept);
    writeAt(join(kept, "manifest.json"), "keep", NOW - 100 * DAY);
    utimesSync(kept, (NOW - 100 * DAY) / 1000, (NOW - 100 * DAY) / 1000);
    const orphan = join(root, "session-orphan");
    mkdirSync(orphan);
    writeAt(join(orphan, "manifest.json"), "orphan", NOW - 100 * DAY);
    utimesSync(orphan, (NOW - 100 * DAY) / 1000, (NOW - 100 * DAY) / 1000);

    const r = await pruneDirsByNewestMtime(root, null, {
      nowMs: NOW,
      skipRecentMs: 0,
      keepDir: (name) => name === "session-kept",
    });
    expect(r.removed).toBe(1);
    const fs = await import("node:fs");
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false);
  });
});

describe("prunePluginSourceEntries", () => {
  test("清 30 天前的 source 与 1 小时前的中断 tmp 目录", async () => {
    const root = tempDir("plugin-sources");
    const old = join(root, "abc123");
    mkdirSync(old);
    writeAt(join(old, "f"), "old", NOW - 40 * DAY);
    utimesSync(old, (NOW - 40 * DAY) / 1000, (NOW - 40 * DAY) / 1000);
    const branch = join(root, "def456.tmp-123");
    mkdirSync(branch);
    writeAt(join(branch, "f"), "tmp", NOW - 2 * HOUR);
    utimesSync(branch, (NOW - 2 * HOUR) / 1000, (NOW - 2 * HOUR) / 1000);
    const fresh = join(root, "fresh");
    mkdirSync(fresh);
    writeAt(join(fresh, "f"), "fresh", NOW - DAY);
    utimesSync(fresh, (NOW - DAY) / 1000, (NOW - DAY) / 1000);

    const r = await prunePluginSourceEntries(root, { nowMs: NOW });
    expect(r.removed).toBe(2);
    expect((await import("node:fs")).existsSync(fresh)).toBe(true);
  });
});

describe("isDbBackupEntry", () => {
  test("只认数据库备份，不认 state.db 本体与普通文件", () => {
    expect(isDbBackupEntry("state.db.bak-1794285191913")).toBe(true);
    expect(isDbBackupEntry("state.db.bak-2026-09-30T14-10-46-234Z")).toBe(true);
    expect(isDbBackupEntry("state.db.pre-project-cleanup-2026-11-10T11-53-53")).toBe(true);
    expect(isDbBackupEntry("state.db")).toBe(false);
    expect(isDbBackupEntry("state.db-wal")).toBe(false);
    expect(isDbBackupEntry("state.db-shm")).toBe(false);
    expect(isDbBackupEntry("backup-state.db.bak-1")).toBe(false);
  });
});
