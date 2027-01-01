import { afterEach, describe, expect, test } from "bun:test";
import {
  applyModelGateChunk,
  clearModelGateState,
  modelGateStateForTest,
  resetModelGateStateForTest,
  syncModelGateSnapshot,
} from "./pi-model-gate-state";

afterEach(() => resetModelGateStateForTest());

describe("pi-model-gate-state", () => {
  test("排队事件写入/位置更新/放行清除", () => {
    applyModelGateChunk("s1", { queued: true, position: 2, active: 1, queuedTotal: 3, limit: 1 });
    expect(modelGateStateForTest("s1")).toEqual({
      queued: true,
      position: 2,
      active: 1,
      queuedTotal: 3,
      limit: 1,
    });
    applyModelGateChunk("s1", { queued: true, position: 1 });
    expect(modelGateStateForTest("s1")?.position).toBe(1);
    applyModelGateChunk("s1", { queued: false, position: null });
    expect(modelGateStateForTest("s1")).toBeNull();
  });

  test("快照水合缺省清残留；非排队 metadata 不污染", () => {
    syncModelGateSnapshot("s1", { queued: true, position: 1 });
    expect(modelGateStateForTest("s1")?.queued).toBe(true);
    syncModelGateSnapshot("s1", undefined);
    expect(modelGateStateForTest("s1")).toBeNull();
    applyModelGateChunk("s1", { queued: true, position: 1 });
    clearModelGateState("s1");
    expect(modelGateStateForTest("s1")).toBeNull();
  });
});
