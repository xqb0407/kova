import { describe, expect, test } from "bun:test";
import { isMeaningfulTranscript } from "./transcript-filter";

describe("转写结果过滤", () => {
  test("纯语气词与重复字丢弃（含英文）", () => {
    for (const text of [
      "嗯",
      "嗯嗯",
      "嗯，嗯。",
      "啊",
      "呃...",
      "哦哦哦",
      "啊啊啊啊",
      "唔",
      "um",
      "Uh, um...",
      "Hmm.",
      "uh, um, uh",
    ]) {
      expect(isMeaningfulTranscript(text)).toBe(false);
    }
  });

  test("纯标点/空白/符号丢弃", () => {
    for (const text of ["", " ", "。", "…", "！？", "● ○"]) {
      expect(isMeaningfulTranscript(text)).toBe(false);
    }
  });

  test("幻觉字幕丢弃（含英文常见句）", () => {
    for (const text of [
      "谢谢观看",
      "感谢观看。",
      "字幕由 Amara.org 提供",
      "请不订关注我的频道",
      "Thank you for watching",
      "Thanks for watching!",
      "Please subscribe to the channel",
      "See you in the next video",
      "Subtitles by XYZ",
    ]) {
      expect(isMeaningfulTranscript(text)).toBe(false);
    }
  });

  test("有实义内容保留（含语气词开头/英文）", () => {
    for (const text of [
      "你好",
      "嗯，我想问一下这个怎么用",
      "好的",
      "hello world",
      "打开设置",
      "。你好。",
      "um, I think we should ship it",
    ]) {
      expect(isMeaningfulTranscript(text)).toBe(true);
    }
  });
});
