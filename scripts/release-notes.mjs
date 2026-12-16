#!/usr/bin/env node
/**
 * 从 CHANGELOG.md / CHANGELOG_EN.md 提取指定版本的更新说明，生成 GitHub Release 正文。
 * 发布 job 用它把 release notes 写进 Release，并同步到 Cloudflare KV 的通知清单。
 *
 * 用法：
 *   node scripts/release-notes.mjs 1.3.7
 *   node scripts/release-notes.mjs v1.3.7 --out release-notes.md
 *
 * 输出：`## Kova vX.Y.Z` + 中文 Added/Changed/Fixed + 英文 Added/Changed/Fixed。
 * 两份额外缺失该版本、或其中一份为空时非零退出，避免发版发出空白说明。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
let rawVersion = null;
let outFile = null;
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--out") {
    outFile = argv[i + 1] ?? null;
    i += 1;
  } else if (!arg.startsWith("-") && rawVersion === null) {
    rawVersion = arg;
  }
}
const version = (rawVersion ?? "").replace(/^v/, "");

if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error("用法: node scripts/release-notes.mjs <版本号> [--out <文件>]   例: node scripts/release-notes.mjs 1.3.7");
  process.exit(1);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractSection(file, label) {
  const source = readFileSync(join(root, file), "utf8").replace(/\r\n?/g, "\n");
  const heading = new RegExp(
    `^##\\s+\\[?v?${escapeRegExp(version)}\\]?\\s*(?:-\\s*(.+?))?\\s*$`,
    "m",
  );
  const match = heading.exec(source);
  if (!match) {
    console.error(`✗ ${label} 里找不到版本 ${version} 的节`);
    process.exit(1);
  }
  const rest = source.slice(match.index + match[0].length);
  const next = rest.search(/^##\s+/m);
  const body = (next >= 0 ? rest.slice(0, next) : rest).trim();
  if (!body) {
    console.error(`✗ ${label} 的 ${version} 节是空的`);
    process.exit(1);
  }
  return body;
}

const ZH_SECTION_TITLES = {
  Added: "新增 / Added",
  Changed: "改进 / Changed",
  Fixed: "修复 / Fixed",
  Deprecated: "废弃 / Deprecated",
  Removed: "移除 / Removed",
  Security: "安全 / Security",
};

const EN_SECTION_TITLES = {
  Added: "Added (English)",
  Changed: "Changed (English)",
  Fixed: "Fixed (English)",
  Deprecated: "Deprecated (English)",
  Removed: "Removed (English)",
  Security: "Security (English)",
};

function localizeSections(body, titles) {
  return body.replace(/^###[ \t]+(.+?)[ \t]*$/gm, (line, title) => {
    const mapped = titles[title];
    return mapped ? `### ${mapped}` : line;
  });
}

const zh = localizeSections(extractSection("CHANGELOG.md", "CHANGELOG.md"), ZH_SECTION_TITLES);
const en = localizeSections(extractSection("CHANGELOG_EN.md", "CHANGELOG_EN.md"), EN_SECTION_TITLES);
const output = [`## Kova v${version}`, "", zh, "", en, ""].join("\n");

if (outFile) {
  writeFileSync(outFile, output, "utf8");
  console.log(`✓ 发布说明（v${version}）→ ${outFile}`);
} else {
  process.stdout.write(output);
}
