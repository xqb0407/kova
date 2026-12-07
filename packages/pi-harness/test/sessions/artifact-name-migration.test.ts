import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  ARTIFACT_PREFIX_MIGRATION_MARKER,
  migrateArtifactFilePrefixes,
} from "../../src/sessions/artifact-name-migration";
import { writeToolArtifact } from "../../src/sessions/artifact-store";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function setup(sessionId = "s1"): Promise<{ root: string; dir: string }> {
  const root = await mkdtemp(join(tmpdir(), "kova-artifact-migration-"));
  roots.push(root);
  const dir = join(root, "artifacts", sessionId);
  await mkdir(dir, { recursive: true });
  return { root, dir };
}

/** 模拟真实转录：回执正文 + details.reference 都带旧绝对路径 */
async function writeTranscript(
  root: string,
  sessionId: string,
  oldPath: string,
): Promise<void> {
  const lines = [
    JSON.stringify({ type: "header", schema: 1, id: sessionId, cwd: "" }),
    JSON.stringify({
      type: "message",
      seq: 1,
      ui: null,
      agent: {
        role: "toolResult",
        content: [
          {
            type: "text",
            text: `[Tool output externalized]\nArtifact: ${oldPath}\nRead strategy: grep.`,
          },
        ],
        details: { externalized: true, reference: oldPath },
      },
    }),
  ];
  await writeFile(join(root, `${sessionId}.jsonl`), lines.join("\n") + "\n", "utf8");
}

describe("artifact 文件名 pi- 前缀迁移", () => {
  test("旧文件改名，回执正文与 details.reference 同步改写", async () => {
    const { root, dir } = await setup();
    const oldName = "pi-01a20e92-call_1-WebFetch.txt";
    const newName = "01a20e92-call_1-WebFetch.txt";
    const oldPath = join(dir, oldName);
    const newPath = join(dir, newName);
    await writeFile(oldPath, "hello", "utf8");
    await writeTranscript(root, "s1", oldPath);

    const result = migrateArtifactFilePrefixes(root);
    expect(result).toMatchObject({
      skipped: false,
      renamed: 1,
      rewritten: 1,
      conflicts: 0,
      failures: 0,
    });
    expect(existsSync(newPath)).toBe(true);
    expect(existsSync(oldPath)).toBe(false);

    const raw = await readFile(join(root, "s1.jsonl"), "utf8");
    expect(raw).toContain(newPath);
    expect(raw).not.toContain(oldName);
    // 两条引用都改写（整行字符串替换，不区分字段）
    expect(raw.split(newPath).length - 1).toBe(2);
    expect(existsSync(join(root, ARTIFACT_PREFIX_MIGRATION_MARKER))).toBe(true);

    // 幂等：第二次直接跳过
    expect(migrateArtifactFilePrefixes(root).skipped).toBe(true);
  });

  test("转录引用使用 realpath 形态（/var → /private/var）时也能改写", async () => {
    const { root, dir } = await setup();
    const oldName = "pi-01a20e92-call_1-WebFetch.txt";
    const newName = "01a20e92-call_1-WebFetch.txt";
    await writeFile(join(dir, oldName), "hello", "utf8");
    // 写盘时 reference 走 realpath；历史转录里可能保存的是解析后的路径
    const realDir = realpathSync(dir);
    await writeTranscript(root, "s1", join(realDir, oldName));

    const result = migrateArtifactFilePrefixes(root);
    expect(result).toMatchObject({ renamed: 1, rewritten: 1, failures: 0 });
    const raw = await readFile(join(root, "s1.jsonl"), "utf8");
    expect(raw).toContain(join(realDir, newName));
    expect(raw).not.toContain(oldName);
  });

  test("崩溃恢复：文件已改名、转录仍是旧引用时补改写", async () => {
    const { root, dir } = await setup();
    const oldName = "pi-01a20e92-call_1-WebFetch.txt";
    const newName = "01a20e92-call_1-WebFetch.txt";
    await writeFile(join(dir, newName), "hello", "utf8");
    await writeTranscript(root, "s1", join(dir, oldName));

    const result = migrateArtifactFilePrefixes(root);
    expect(result).toMatchObject({
      renamed: 0,
      rewritten: 1,
      conflicts: 0,
      failures: 0,
    });
    const raw = await readFile(join(root, "s1.jsonl"), "utf8");
    expect(raw).toContain(newName);
    expect(raw).not.toContain(oldName);
  });

  test("新命名产物不会被迁移误伤（写入端与迁移端命名严格一致）", async () => {
    const { root } = await setup();
    const artifact = await writeToolArtifact(
      {
        sessionId: "s1",
        turnId: "pi-01a20e92-4ecc-71e6-8685-76ed8e01254d",
        toolCallId: "call_1",
        toolName: "WebFetch",
        text: "hello",
      },
      { root },
    );
    expect(basename(artifact.reference).startsWith("pi-")).toBe(false);

    const result = migrateArtifactFilePrefixes(root);
    expect(result).toMatchObject({ renamed: 0, rewritten: 0, failures: 0 });
    expect(existsSync(artifact.reference)).toBe(true);
  });

  test("未被转录引用的旧文件也会改名", async () => {
    const { root, dir } = await setup();
    const oldName = "pi-deadbeef-call_9-grep.txt";
    await writeFile(join(dir, oldName), "orphan", "utf8");

    const result = migrateArtifactFilePrefixes(root);
    expect(result).toMatchObject({ renamed: 1, rewritten: 0, failures: 0 });
    expect(existsSync(join(dir, "deadbeef-call_9-grep.txt"))).toBe(true);
    expect(existsSync(join(dir, oldName))).toBe(false);
  });

  test("目标名已存在：保留旧文件、不改引用、不写标记", async () => {
    const { root, dir } = await setup();
    const oldName = "pi-01a20e92-call_1-WebFetch.txt";
    const newName = "01a20e92-call_1-WebFetch.txt";
    const oldPath = join(dir, oldName);
    await writeFile(oldPath, "old", "utf8");
    await writeFile(join(dir, newName), "new", "utf8");
    await writeTranscript(root, "s1", oldPath);

    const result = migrateArtifactFilePrefixes(root);
    expect(result).toMatchObject({
      renamed: 0,
      rewritten: 0,
      conflicts: 1,
      failures: 0,
    });
    expect(existsSync(oldPath)).toBe(true);
    const raw = await readFile(join(root, "s1.jsonl"), "utf8");
    expect(raw).toContain(oldName);
    expect(existsSync(join(root, ARTIFACT_PREFIX_MIGRATION_MARKER))).toBe(false);
  });

  test("没有旧数据时不写标记，之后出现的旧文件仍能被迁移", async () => {
    const { root, dir } = await setup();
    await writeFile(join(dir, "other-call_2-grep.txt"), "new", "utf8");

    const first = migrateArtifactFilePrefixes(root);
    expect(first).toMatchObject({ renamed: 0, rewritten: 0 });
    expect(existsSync(join(root, ARTIFACT_PREFIX_MIGRATION_MARKER))).toBe(false);

    const oldName = "pi-01a20e92-call_1-WebFetch.txt";
    await writeFile(join(dir, oldName), "restored", "utf8");
    const second = migrateArtifactFilePrefixes(root);
    expect(second.renamed).toBe(1);
    expect(existsSync(join(dir, "01a20e92-call_1-WebFetch.txt"))).toBe(true);
  });
});
