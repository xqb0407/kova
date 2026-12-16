import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReasoningText } from "@/components/assistant-ui/elements/reasoning";

/**
 * 思考展开正文早就是「限高 + 就地滚动」（max-h-64），是消息内部的局部
 * 滚动区。标记必须落在 DOM 上：视口滚动管理器靠它区分「在正文里翻阅」
 * 与「用户去读历史」——认错了会把整轮滚动权交出去，正在流的回复不再跟随。
 */
describe("ReasoningText", () => {
  test("展开正文是限高的内层滚动容器，并带 data-inner-scroll 标记", () => {
    const html = renderToStaticMarkup(<ReasoningText text="思考稿" />);
    expect(html).toContain('data-inner-scroll=""');
    expect(html).toContain("max-h-64");
    expect(html).toContain("overflow-y-auto");
  });
});
