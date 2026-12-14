import { describe, expect, test } from "bun:test";
import {
  closeTerminalPane,
  countTerminalPanes,
  createTerminalPane,
  findTerminalPane,
  firstTerminalPane,
  listTerminalPanes,
  normalizeTerminalPaneNode,
  setTerminalPaneSession,
  setTerminalSplitRatio,
  splitTerminalPane,
  terminalPaneSessionIds,
} from "./layout";

const leaf = (id: string, sessionId: string | null = `s-${id}`) =>
  createTerminalPane(sessionId, id);

describe("terminal pane tree", () => {
  test("split leaf into row/column and collect ids", () => {
    const root = leaf("a");
    const row = splitTerminalPane(root, "a", "row", leaf("b"), "split");
    expect(row).toMatchObject({
      kind: "split",
      id: "split",
      direction: "row",
      ratio: 0.5,
    });
    expect(countTerminalPanes(row)).toBe(2);
    expect(listTerminalPanes(row).map((p) => p.id)).toEqual(["a", "b"]);
    expect(terminalPaneSessionIds(row)).toEqual(["s-a", "s-b"]);
    expect(firstTerminalPane(row).id).toBe("a");
    expect(findTerminalPane(row, "b")?.sessionId).toBe("s-b");
  });

  test("nested split targets the active leaf; missing target no-op", () => {
    const root = splitTerminalPane(leaf("a"), "a", "row", leaf("b"), "s1");
    const nested = splitTerminalPane(root, "b", "column", leaf("c"), "s2");
    expect(nested).toMatchObject({ kind: "split", id: "s1" });
    expect((nested as any).second).toMatchObject({
      kind: "split",
      id: "s2",
      direction: "column",
    });
    expect(terminalPaneSessionIds(nested)).toEqual(["s-a", "s-b", "s-c"]);
    expect(splitTerminalPane(nested, "missing", "row", leaf("d"))).toBe(nested);
  });

  test("close collapses parent; last pane returns null", () => {
    const root = splitTerminalPane(leaf("a"), "a", "row", leaf("b"), "s1");
    expect(closeTerminalPane(root, "a")).toEqual(leaf("b"));
    const nested = splitTerminalPane(root, "b", "column", leaf("c"), "s2");
    expect(closeTerminalPane(nested, "a")).toMatchObject({
      kind: "split",
      id: "s2",
      first: { id: "b" },
      second: { id: "c" },
    });
    expect(closeTerminalPane(root, "missing")).toBe(root);
    expect(closeTerminalPane(leaf("a"), "a")).toBeNull();
  });

  test("set session and clamp ratio", () => {
    const root = splitTerminalPane(leaf("a"), "a", "row", leaf("b"), "s1");
    expect(setTerminalPaneSession(root, "a", "s-new")).toMatchObject({
      first: { sessionId: "s-new" },
    });
    expect(setTerminalSplitRatio(root, "s1", 0.99)).toMatchObject({ ratio: 0.8 });
    expect(setTerminalSplitRatio(root, "s1", -1)).toMatchObject({ ratio: 0.2 });
    expect(setTerminalSplitRatio(root, "missing", 0.6)).toBe(root);
  });

  test("normalize rejects bad shapes and accepts old/new values", () => {
    const root = splitTerminalPane(leaf("a"), "a", "row", leaf("b"), "s1");
    expect(normalizeTerminalPaneNode(root)).toEqual(root);
    expect(normalizeTerminalPaneNode(null)).toBeNull();
    expect(normalizeTerminalPaneNode({ kind: "leaf", id: "x" })).toEqual({
      kind: "leaf",
      id: "x",
      sessionId: null,
    });
    expect(normalizeTerminalPaneNode({ kind: "nope" })).toBeNull();
    expect(
      normalizeTerminalPaneNode({
        kind: "split",
        id: "s",
        direction: "row",
        ratio: 0.5,
        first: { kind: "leaf", id: "a", sessionId: "s-a" },
        second: { kind: "leaf", id: "b", sessionId: "s-b" },
      }),
    ).toMatchObject({ kind: "split", id: "s" });
  });
});
