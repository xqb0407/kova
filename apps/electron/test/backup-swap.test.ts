import { describe, expect, test } from "bun:test";
import { swapStagingIntoPlace } from "../main/backup-swap";
import type { RestoreStep } from "../main/backup-plan";

/** 内存文件系统：值 = 文件内容（目录用空串），move 记录调用顺序 */
class MemFs {
  entries = new Map<string, string>();
  moves: [string, string][] = [];
  /** 注入失败：partial=true 模拟 EXDEV 拷贝写了一半再抛错 */
  failOn: ((src: string, dest: string) => "fail" | "partial" | null) | null = null;

  exists(path: string): boolean {
    return this.entries.has(path);
  }
  mkdirp(path: string): void {
    if (!this.entries.has(path)) this.entries.set(path, "");
  }
  move(src: string, dest: string): void {
    const mode = this.failOn?.(src, dest) ?? null;
    if (mode === "partial") {
      this.entries.set(dest, `partial:${src}`);
      throw new Error("simulated partial copy");
    }
    if (mode === "fail") throw new Error("simulated move failure");
    const value = this.entries.get(src);
    if (value === undefined) throw new Error(`ENOENT: ${src}`);
    this.entries.delete(src);
    this.entries.set(dest, value);
    this.moves.push([src, dest]);
  }
  remove(path: string): void {
    for (const key of [...this.entries.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.entries.delete(key);
    }
  }
}

function step(rel: string, dest: string, opts: { moveIn?: boolean; moveAside?: boolean } = {}): RestoreStep {
  return {
    target: { rel, section: "core", dest, kind: rel === "sessions" ? "dir" : "file" },
    moveIn: opts.moveIn ?? true,
    moveAside: opts.moveAside ?? true,
  };
}

const dirs = {
  staging: "/stage",
  aside: "/data/pre-restore",
  dataDir: "/data",
};

describe("swapStagingIntoPlace", () => {
  test("正常换入：当前数据进 aside，staging 条目就位，WAL 一并移开", () => {
    const fs = new MemFs();
    fs.entries.set("/stage/state.db", "new-db");
    fs.entries.set("/stage/sessions", "new-sessions");
    fs.entries.set("/data/state.db", "old-db");
    fs.entries.set("/data/sessions", "old-sessions");
    fs.entries.set("/data/state.db-wal", "wal");

    swapStagingIntoPlace(
      [step("state.db", "/data/state.db"), step("sessions", "/data/sessions")],
      dirs,
      fs,
    );

    expect(fs.entries.get("/data/state.db")).toBe("new-db");
    expect(fs.entries.get("/data/sessions")).toBe("new-sessions");
    expect(fs.entries.get("/data/pre-restore/state.db")).toBe("old-db");
    expect(fs.entries.get("/data/pre-restore/sessions")).toBe("old-sessions");
    expect(fs.entries.has("/stage/state.db")).toBe(false);
    expect(fs.entries.has("/stage/sessions")).toBe(false);
    // WAL：移开而不是跟着新库进 staging
    expect(fs.entries.get("/data/pre-restore/state.db-wal")).toBe("wal");
    expect(fs.entries.has("/data/state.db-wal")).toBe(false);
  });

  test("中途失败：逆序回滚已换入条目 + 恢复 WAL，staging 回到可重试状态", () => {
    const fs = new MemFs();
    fs.entries.set("/stage/state.db", "new-db");
    fs.entries.set("/stage/sessions", "new-sessions");
    fs.entries.set("/data/state.db", "old-db");
    fs.entries.set("/data/sessions", "old-sessions");
    fs.entries.set("/data/state.db-wal", "wal");
    fs.failOn = (src, dest) => (src === "/stage/sessions" && dest === "/data/sessions" ? "fail" : null);

    expect(() =>
      swapStagingIntoPlace(
        [step("state.db", "/data/state.db"), step("sessions", "/data/sessions")],
        dirs,
        fs,
      ),
    ).toThrow(/换入 sessions/);

    // 第一步已回滚：新库回 staging、旧库回原位、aside 清空
    expect(fs.entries.get("/stage/state.db")).toBe("new-db");
    expect(fs.entries.get("/data/state.db")).toBe("old-db");
    expect(fs.entries.has("/data/pre-restore/state.db")).toBe(false);
    // 失败步骤：旧数据放回，staging 原样保留（下次启动可重试）
    expect(fs.entries.get("/data/sessions")).toBe("old-sessions");
    expect(fs.entries.get("/stage/sessions")).toBe("new-sessions");
    expect(fs.entries.has("/data/pre-restore/sessions")).toBe(false);
    // WAL 回原位
    expect(fs.entries.get("/data/state.db-wal")).toBe("wal");
    expect(fs.entries.has("/data/pre-restore/state.db-wal")).toBe(false);
  });

  test("EXDEV 半成品：清掉半份数据再把旧数据放回", () => {
    const fs = new MemFs();
    fs.entries.set("/stage/sessions", "new-sessions");
    fs.entries.set("/data/sessions", "old-sessions");
    fs.failOn = (src, dest) =>
      src === "/stage/sessions" && dest === "/data/sessions" ? "partial" : null;

    expect(() =>
      swapStagingIntoPlace([step("sessions", "/data/sessions")], dirs, fs),
    ).toThrow(/换入 sessions/);

    expect(fs.entries.get("/data/sessions")).toBe("old-sessions");
    expect(fs.entries.has("/data/pre-restore/sessions")).toBe(false);
    expect(fs.entries.get("/stage/sessions")).toBe("new-sessions");
  });

  test("staging 没有的条目不动当前数据；无 DB 换入时不碰 WAL", () => {
    const fs = new MemFs();
    fs.entries.set("/data/state.db", "old-db");
    fs.entries.set("/data/state.db-wal", "wal");
    fs.entries.set("/stage/sessions", "new-sessions");
    fs.entries.set("/data/sessions", "old-sessions");
    fs.entries.set("/stage/library", "new-library");

    const steps = [
      { ...step("state.db", "/data/state.db"), moveIn: false },
      step("sessions", "/data/sessions"),
      { ...step("library", "/data/library"), moveIn: false },
    ];
    swapStagingIntoPlace(steps, dirs, fs);

    expect(fs.entries.get("/data/state.db")).toBe("old-db");
    expect(fs.entries.get("/data/state.db-wal")).toBe("wal");
    expect(fs.entries.has("/data/pre-restore/state.db-wal")).toBe(false);
    expect(fs.entries.get("/data/sessions")).toBe("new-sessions");
    expect(fs.entries.has("/data/library")).toBe(false);
  });
});
