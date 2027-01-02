import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { waitForSquirrelHandoff } from "../main/update-handoff";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("waitForSquirrelHandoff", () => {
  test("Squirrel 校验通过（update-downloaded）后立即放行", async () => {
    const nativeUpdater = new EventEmitter();
    const appEvents = new EventEmitter();
    const waiting = waitForSquirrelHandoff(nativeUpdater, appEvents, 5_000);
    nativeUpdater.emit("update-downloaded");
    expect(await waiting).toBe("downloaded");
    // 结算后不留监听：否则应用退出时会被迟到的 before-quit 再触发一次
    expect(appEvents.listenerCount("before-quit")).toBe(0);
    expect(nativeUpdater.listenerCount("update-downloaded")).toBe(0);
  });

  test("应用被其它路径退出（before-quit）时放行", async () => {
    const nativeUpdater = new EventEmitter();
    const appEvents = new EventEmitter();
    const waiting = waitForSquirrelHandoff(nativeUpdater, appEvents, 5_000);
    appEvents.emit("before-quit");
    expect(await waiting).toBe("quit");
    expect(nativeUpdater.listenerCount("update-downloaded")).toBe(0);
  });

  test("校验未完成时不提前放行（回归：固定 1s 盲退把 ShipIt 掐死）", async () => {
    const nativeUpdater = new EventEmitter();
    const appEvents = new EventEmitter();
    const waiting = waitForSquirrelHandoff(nativeUpdater, appEvents, 5_000);
    const early = await Promise.race([
      waiting.then(() => "settled"),
      sleep(30).then(() => "pending"),
    ]);
    expect(early).toBe("pending");
    nativeUpdater.emit("update-downloaded");
    expect(await waiting).toBe("downloaded");
  });

  test("Squirrel 迟迟不完成校验时超时，交给调用方回退", async () => {
    const nativeUpdater = new EventEmitter();
    const appEvents = new EventEmitter();
    expect(await waitForSquirrelHandoff(nativeUpdater, appEvents, 10)).toBe("timeout");
    expect(nativeUpdater.listenerCount("update-downloaded")).toBe(0);
    expect(appEvents.listenerCount("before-quit")).toBe(0);
  });

  test("超时后迟到的事件不会二次结算", async () => {
    const nativeUpdater = new EventEmitter();
    const appEvents = new EventEmitter();
    const results: string[] = [];
    const waiting = waitForSquirrelHandoff(nativeUpdater, appEvents, 10).then((r) => results.push(r));
    await waiting;
    nativeUpdater.emit("update-downloaded");
    await sleep(10);
    expect(results).toEqual(["timeout"]);
  });
});
