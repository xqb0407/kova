import { describe, expect, test } from "bun:test";
import { parseThemeFileValue } from "../main/theme-file-input";

describe("parseThemeFileValue", () => {
  test("对象直接返回", () => {
    const value = { theme: { preset: "kova" } };
    expect(parseThemeFileValue(value)).toBe(value);
  });

  test("JSON 字符串解析为对象", () => {
    expect(
      parseThemeFileValue('{"theme":{"preset":"kova"}}'),
    ).toEqual({ theme: { preset: "kova" } });
  });

  test("带 Markdown JSON 代码围栏也接受", () => {
    expect(
      parseThemeFileValue('```json\n{"theme":{"preset":"moss"}}\n```'),
    ).toEqual({ theme: { preset: "moss" } });
  });

  test("双重 JSON 字符串也接受", () => {
    expect(
      parseThemeFileValue(JSON.stringify('{"theme":{"preset":"ember"}}')),
    ).toEqual({ theme: { preset: "ember" } });
  });

  test("非法/非对象/空值返回 null", () => {
    expect(parseThemeFileValue("{nope")).toBeNull();
    expect(parseThemeFileValue("[1,2]")).toBeNull();
    expect(parseThemeFileValue("")).toBeNull();
    expect(parseThemeFileValue(42)).toBeNull();
    expect(parseThemeFileValue(null)).toBeNull();
  });
});
