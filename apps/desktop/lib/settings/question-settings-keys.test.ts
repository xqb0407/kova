import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { zh } from "@/lib/i18n/locales/zh";
import { en } from "@/lib/i18n/locales/en";

/**
 * 提问设置区块的 key 有一部分是变量（t(row.labelKey) / t(DESC_KEYS[...]) /
 * t(`settings.question.${mode}`)），i18n 的字面量扫描覆盖不到。这里直接读
 * 组件源码，把所有 `settings.question.*` 字面量 + 三个动态档位 key 拉出来，
 * 断言 zh/en 都存在——防止 map 里拼错一个词就静默上屏原始 key。
 */

const SRC = join(
  import.meta.dir,
  "../../components/settings/components/question-settings.tsx",
);

function isKnown(dict: unknown, key: string): boolean {
  let node: unknown = dict;
  for (const seg of key.split(".")) {
    if (!node || typeof node !== "object") return false;
    node = (node as Record<string, unknown>)[seg];
  }
  return typeof node === "string";
}

describe("提问设置文案 key", () => {
  test("组件里的字面量与动态档位 key 都存在于 zh/en 词典", () => {
    const src = readFileSync(SRC, "utf8");
    const keys = new Set([
      ...[...src.matchAll(/"settings\.question\.[\w.]+"/g)].map((m) => m[0].slice(1, -1)),
      // t(`settings.question.${mode}`)
      ...["block", "skip", "auto"].map((mode) => `settings.question.${mode}`),
    ]);
    expect(keys.size).toBeGreaterThan(10);
    for (const key of keys) {
      expect(isKnown(zh, key), `zh 缺少 ${key}`).toBe(true);
      expect(isKnown(en, key), `en 缺少 ${key}`).toBe(true);
    }
  });
});
