/**
 * 内置编辑的协议全链路回归：dispatch → handlers.subagents → kv 覆盖 → 清单应答。
 *
 * 只测新分支（save/delete with scope=builtin）；定义层语义另有
 * subagent-definitions.test.ts 的单测。系统定义目录用 PI_SUBAGENTS_DIR 隔离，
 * 避免读真实用户数据。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  builtinSubagents,
  resetSubagentsForTest,
} from "../../src/subagent/subagent-definitions";
import { dispatch } from "../../src/protocol/protocol";
import { resetStorageForTest } from "../../src/storage/hostdb";
import { initStorage } from "../../src/storage/storage";

const tmp = mkdtempSync(join(tmpdir(), "pi-agent-subagent-cmds-"));
const prevSystemDir = process.env.PI_SUBAGENTS_DIR;
const lines: string[] = [];
let origWrite: typeof process.stdout.write;

const lastFrame = (type: string): Record<string, unknown> | undefined =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .reverse()
    .find((frame) => frame.type === type);

const agentEntry = (
  frame: Record<string, unknown> | undefined,
  name: string,
): Record<string, unknown> | undefined =>
  (frame?.agents as Array<Record<string, unknown>> | undefined)?.find(
    (agent) => agent.name === name,
  );

const explorerDefinition = {
  name: "Explorer",
  description: "customized explorer",
  tools: ["read", "glob", "grep", "bash"],
  prompt: "custom explorer prompt",
  maxTurns: 120,
};

beforeAll(() => {
  process.env.PI_SUBAGENTS_DIR = join(tmp, "system-subagents");
  initStorage(join(tmp, "state.db"), join(tmp, "sessions"));
  origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (
    chunk: unknown,
  ) => {
    lines.push(String(chunk));
    return true;
  };
});

afterAll(() => {
  (process.stdout as unknown as { write: unknown }).write = origWrite;
  resetSubagentsForTest();
  resetStorageForTest();
  if (prevSystemDir === undefined) delete process.env.PI_SUBAGENTS_DIR;
  else process.env.PI_SUBAGENTS_DIR = prevSystemDir;
});

test("save_subagent(scope=builtin) 写 kv 覆盖并回带 overridden 的新清单", async () => {
  await dispatch("req-save", {
    type: "save_subagent",
    scope: "builtin",
    name: "Explorer",
    definition: explorerDefinition,
  });
  const frame = lastFrame("subagents")!;
  const entry = agentEntry(frame, "Explorer")!;
  expect(entry.overridden).toBe(true);
  expect(entry.editable).toBe(true);
  expect(entry.maxTurns).toBe(120);
  expect(entry.prompt).toBe("custom explorer prompt");
  expect(String(entry.raw)).toContain("maxTurns: 120");
});

test("delete_subagent(scope=builtin) 清除覆盖、恢复出厂定义", async () => {
  await dispatch("req-reset", {
    type: "delete_subagent",
    scope: "builtin",
    name: "Explorer",
  });
  const frame = lastFrame("subagents")!;
  const entry = agentEntry(frame, "Explorer")!;
  expect(entry.overridden).toBeUndefined();
  expect(entry.maxTurns).toBe(
    builtinSubagents().find((def) => def.name === "Explorer")!.maxTurns,
  );
});

test("内置改名 / 缺少原名都被协议层拒绝", async () => {
  await expect(
    dispatch("req-rename", {
      type: "save_subagent",
      scope: "builtin",
      name: "Explorer",
      definition: { ...explorerDefinition, name: "Explorer-renamed" },
    }),
  ).rejects.toThrow(/不支持改名/);

  await expect(
    dispatch("req-noname", {
      type: "save_subagent",
      scope: "builtin",
      definition: explorerDefinition,
    }),
  ).rejects.toThrow(/requires the original name/);
});
