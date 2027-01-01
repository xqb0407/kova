/**
 * read-state 按会话（信封 owner / threadId）隔离：
 * A 会话读过的文件不能让 B 会话直接 write/edit 覆盖而不触发「未读先写」守卫；
 * A 的重复读取命中 Wasted call 去重时，B 仍然拿到正文（B 上下文中没有读过）。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleTool } from "../main/tool-exec";

const dirs: string[] = [];
const call = (id: string, owner: string, name: string, cwd: string, params: Record<string, unknown>) =>
  handleTool(id, { owner, name, cwd, params }) as Promise<{ output: string }>;

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("read-state 会话隔离", () => {
  test("A 会话读过文件，B 会话未读直接 edit/write 被拒绝；B 读后可用", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kova-rs-iso-"));
    dirs.push(dir);
    writeFileSync(join(dir, "a.txt"), "v1\n");

    const rA = await call("r-a", "session-A", "read", dir, { file_path: "a.txt" });
    expect(rA.output).toContain("v1");

    // B 未读直接 edit：必须拒绝（全局单例时代会错误放行）
    const errEdit = await call("e-b", "session-B", "edit", dir, { file_path: "a.txt", old_string: "v1", new_string: "b-edit" }).then(() => "", (e: unknown) => String(e));
    expect(errEdit).toContain("read it first");

    // B 未读直接 write 覆盖：同样拒绝
    const errWrite = await call("w-b", "session-B", "write", dir, { file_path: "a.txt", content: "b-write\n" }).then(() => "", (e: unknown) => String(e));
    expect(errWrite).toContain("read it first");

    // B 自己 read 后可写
    await call("r-b", "session-B", "read", dir, { file_path: "a.txt" });
    await call("w-b2", "session-B", "write", dir, { file_path: "a.txt", content: "b-write\n" });
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("b-write\n");
  });

  test("Wasted call 去重按会话隔离：A 重读命中缓存提示，B 首次读拿到正文", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kova-rs-iso-"));
    dirs.push(dir);
    writeFileSync(join(dir, "b.txt"), "hello\n");

    await call("r1", "sess-1", "read", dir, { file_path: "b.txt" });
    const againA = await call("r2", "sess-1", "read", dir, { file_path: "b.txt" });
    expect(againA.output).toContain("Wasted call");

    // 另一会话首次读：不能因为它已经被别的会话读过就给 wasted-call
    const firstB = await call("r3", "sess-2", "read", dir, { file_path: "b.txt" });
    expect(firstB.output).toContain("hello");
    expect(firstB.output).not.toContain("Wasted call");
  });
});
