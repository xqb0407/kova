#!/usr/bin/env node
/**
 * 内置技能嵌入生成器：把 packages/pi-harness/builtin-skills/<skill>/SKILL.md
 * 生成为 packages/pi-harness/src/skills/builtin.generated.ts。
 *
 * 为什么要生成 TS 而不是运行时读 Markdown：
 * - sidecar 是 `bun --compile` 单文件产物，运行时没有仓库里的 Markdown 资源；
 * - 生成后的字符串随 JS 打进二进制，桌面 / standalone / ACP 四种形态一致；
 * - 源 Markdown 仍留在仓库里，方便编辑与 review。
 *
 * 用法：
 *   node scripts/build-builtin-skills.mjs           # 重新生成
 *   node scripts/build-builtin-skills.mjs --check   # 校验生成产物与源一致
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = join(root, "packages", "pi-harness", "builtin-skills");
const target = join(
  root,
  "packages",
  "pi-harness",
  "src",
  "skills",
  "builtin.generated.ts",
);
const checkOnly = process.argv.includes("--check");

function parseFrontmatter(raw, file) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) throw new Error(`${file}: 缺少 frontmatter`);
  const frontmatter = match[1];
  const nameMatch = frontmatter.match(/^name:\s*(.+?)\s*$/m);
  const descriptionMatch = frontmatter.match(/^description:\s*(.+?)\s*$/m);
  if (!nameMatch) throw new Error(`${file}: frontmatter 缺少 name`);
  if (!descriptionMatch) throw new Error(`${file}: frontmatter 缺少 description`);
  const unquote = (value) => {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };
  return {
    name: unquote(nameMatch[1]),
    description: unquote(descriptionMatch[1]),
    content: raw,
  };
}

function loadBuiltinSkills() {
  let dirs;
  try {
    dirs = readdirSync(sourceDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    throw new Error(`读取内置技能目录失败：${String(err)}`);
  }
  if (dirs.length === 0) throw new Error(`内置技能目录为空：${sourceDir}`);

  return dirs.map((dirName) => {
    const file = join(sourceDir, dirName, "SKILL.md");
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      throw new Error(`读取 ${file} 失败：${String(err)}`);
    }
    const parsed = parseFrontmatter(raw, file);
    if (parsed.name !== dirName) {
      throw new Error(
        `${file}: name "${parsed.name}" 必须与目录名 "${dirName}" 一致`,
      );
    }
    return { ...parsed, dirName };
  });
}

function render(entries) {
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(`${entry.name}\u0000${entry.content}\u0000`);
  }
  const version = hash.digest("hex");
  const skills = entries
    .map(
      (entry) =>
        `  {\n    name: ${JSON.stringify(entry.name)},\n    content: ${JSON.stringify(entry.content)},\n  },`,
    )
    .join("\n");
  return `/**
 * 内置技能（由 scripts/build-builtin-skills.mjs 从
 * packages/pi-harness/builtin-skills/<skill>/SKILL.md 生成，请勿手改）。
 *
 * 运行时由 skills/builtin-sync.ts 写入系统技能目录；sidecar 单文件产物
 * 只携带本文件里的字符串，不依赖仓库中的 Markdown 资源。
 */
export type BuiltinSkill = {
  name: string;
  content: string;
};

export const BUILTIN_SKILLS_VERSION = ${JSON.stringify(version)};

export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
${skills}
];
`;
}

function main() {
  const entries = loadBuiltinSkills();
  const output = render(entries);
  if (checkOnly) {
    let current = "";
    try {
      current = readFileSync(target, "utf8");
    } catch {
      console.error(`✗ 缺少生成产物：${target}`);
      process.exit(1);
    }
    if (current !== output) {
      console.error(`✗ 内置技能生成产物与源不一致：${target}`);
      console.error("  运行 node scripts/build-builtin-skills.mjs 重新生成");
      process.exit(1);
    }
    console.log(`✓ 内置技能已同步（${entries.length} 个）`);
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, output, "utf8");
  console.log(`✓ 生成 ${target}（${entries.length} 个内置技能）`);
}

main();
