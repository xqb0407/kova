import { expect, test } from "bun:test";
import {
  getSelectedFileTreeRoot,
  setSelectedFileTreeRoot,
} from "./file-tree-root";

test("文件树根记忆按会话隔离并可覆盖", () => {
  expect(getSelectedFileTreeRoot(null)).toBeNull();
  setSelectedFileTreeRoot("/ws/a", "/ws/a/extra");
  setSelectedFileTreeRoot("/ws/b", "/ws/b/extra");
  expect(getSelectedFileTreeRoot("/ws/a")).toBe("/ws/a/extra");
  expect(getSelectedFileTreeRoot("/ws/b")).toBe("/ws/b/extra");
  setSelectedFileTreeRoot("/ws/a", "/ws/a/main");
  expect(getSelectedFileTreeRoot("/ws/a")).toBe("/ws/a/main");
  expect(getSelectedFileTreeRoot("/ws/c")).toBeNull();
});
