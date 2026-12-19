/**
 * 回归：sidecar 的 host_query `kv_set` 必须能写 `pi.computer`。
 *
 * 这行曾经也套了渲染层的 `assertRendererWritableKvKey`（data.ts 的 kv_set），
 * 于是 `set_computer → applyComputerConfig → kvSet` 老实走这条路却被拒：
 * 日志报 `kv-key-protected: pi.computer …`，开关永远落不了库，主进程
 * `readCuConfig()` 恒为默认关 → 电脑控制面板"没有可投屏的窗口"。
 *
 * 渲染层直写的拦截在 store.ts 的 kv_set 命令里，不在这里。
 */
import { describe, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";

// data.ts 只在处理个别 kind 时摸 electron（shell/app）；这里给它一个空壳，
// 免得 bun 解析到 electron 包的入口（只导出可执行文件路径，没有具名导出）。
// mock.module 是进程级全局的：后续 uhp-server.test.ts 会 import main/paths 并调
// app.setName，空壳必须补齐 paths.ts 用到的成员，否则整包测试按文件顺序跑时被污染。
mock.module("electron", () => ({
  app: {
    getPath: () => tmpdir(),
    getAppPath: () => tmpdir(),
    isPackaged: false,
    setName: () => {},
    setPath: () => {},
  },
  shell: { openPath: async () => "", openExternal: async () => {} },
}));

const { openDb } = await import("../main/db");
const { handleHostQuery, initTables } = await import("../main/data");
const { assertRendererWritableKvKey } = await import("../main/computer/kv-key");

describe("host_query kv_set", () => {
  test("允许写 pi.computer（设置页 set_computer 的落库通道）", () => {
    const db = openDb(":memory:");
    // kv 表由 store.ts 的 initStore 建（这里不拉 electron 启动链），先补上
    db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    initTables(db);
    const value = JSON.stringify({ enabled: true, foreground: true, observeImage: false });
    // 直接调用：被拦会抛 kv-key-protected，测试自然失败（.not.toThrow 不在
    // 本目录的最小 bun:test 声明里）
    expect(handleHostQuery(db, "kv_set", { key: "pi.computer", value })).toEqual({});
    expect(handleHostQuery(db, "kv_get", { key: "pi.computer" })).toEqual({ value });
  });

  test("渲染层直写仍被拦（保护没有被一起拆掉）", () => {
    expect(() => assertRendererWritableKvKey("pi.computer")).toThrow();
    // 其它键不受影响：直接调用，抛错则测试失败
    assertRendererWritableKvKey("pi.browser");
  });
});
