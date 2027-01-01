import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleTool } from "../../src/local-host/tool-exec";

const dirs: string[] = [];
const call = (id: string, owner: string, name: string, cwd: string, params: Record<string, unknown>) =>
  handleTool(id, { owner, name, cwd, params }) as Promise<{ output: string }>;

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("local-host read-state 会话隔离", () => {
  test("A 会话 read 后 B 会话不能未读 edit/write；bash cat 回填也只对本会话生效", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kova-lrs-iso-"));
    dirs.push(dir);
    writeFileSync(join(dir, "f.txt"), "line1\n");

    await call("r-a", "A", "read", dir, { file_path: "f.txt" });
    await expect(
      call("e-b", "B", "edit", dir, { file_path: "f.txt", old_string: "line1", new_string: "changed" }),
    ).rejects.toThrow(/read it first/);

    // A 会话 bash cat 回填 read-state → A 可以 edit
    await call("cat-a", "A", "bash", dir, { command: "cat f.txt" });
    await call("e-a", "A", "edit", dir, { file_path: "f.txt", old_string: "line1", new_string: "changed" });
    expect(readFileSync(join(dir, "f.txt"), "utf8")).toBe("changed\n");

    // C 会话未读依然不能写
    await expect(
      call("w-c", "C", "write", dir, { file_path: "f.txt", content: "other\n" }),
    ).rejects.toThrow(/read it first/);
  });
});
