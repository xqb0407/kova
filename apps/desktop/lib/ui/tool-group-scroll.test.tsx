import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ToolGroupContent,
  ToolGroupRoot,
  ToolGroupTrigger,
} from "@/components/assistant-ui/elements/tool-group.aui";

/**
 * 展开后的工作块列表限高后就地滚动：结构上没有测试就只能靠肉眼验，
 * 这里把「滚动容器 + 独立行容器」的形状钉住。
 */
describe("ToolGroupContent", () => {
  test("ghost 变体展开后是限高的内层滚动容器，行容器独立于它", () => {
    const html = renderToStaticMarkup(
      <ToolGroupRoot variant="ghost" open>
        <ToolGroupTrigger count={2} />
        <ToolGroupContent>
          <div>思考</div>
          <div>终端</div>
        </ToolGroupContent>
      </ToolGroupRoot>,
    );

    // 内层滚动容器：打上 data-inner-scroll 标记（视口滚动管理器据此判断
    // 「滚轮被这层吃掉」，滚动锁据此跳过它落到聊天视口上）。
    expect(html).toContain('data-inner-scroll=""');
    // 限高 + 就地滚动；上限跟视口走。
    expect(html).toContain("max-h-[min(60dvh,28rem)]");
    expect(html).toContain("overflow-y-auto");
    // overflow-y 非 visible 时 overflow-x 会从 visible 变 auto，补一条
    // overflow-x-hidden 把多余的横向滚动条掐掉。
    expect(html).toContain("overflow-x-hidden");
    // 左侧引导线画在滚动容器上：线要贯穿可见的那一段，画在行容器上会
    // 跟着内容滚走后半段缺一截。
    expect(html).toContain("border-s");
    // 引导线对齐组头 16px 图标中心（ms-2 = 8px）：挂在组头下面而不是贴着
    // 消息列左缘当分隔线。用逻辑属性 ms-*，RTL 下跟着 border-s 翻。
    expect(html).toContain("group-data-[variant=ghost]/tool-group-root:ms-2");
    // 行容器独立：缩进与行距在行容器上，不在滚动容器上。
    expect(html).toContain("ps-3");
    // 恒预留滚动条槽位：跨过 max-h 时滚动条出现/消失不再把整块内容横移。
    expect(html).toContain("[scrollbar-gutter:stable]");
    // 内层 fade 必须关掉：opacity/transform/filter 的合成层会在 Windows 分数
    // DPR 下让展开时的工具块文字重栅格化（约 1px 轻抖）。
    expect(html).not.toContain("fade-in-0");
    expect(html).not.toContain("data-open:[&>div]:animate-in");
  });

  test("live 标记落在折叠根上，内容层靠它判断这组还在不在长", () => {
    // 走 DOM 属性而不是 React 上下文：内容层也可能被渲染在 agent 面板里
    // （那儿没有 assistant-ui 运行时）。属性必须真的落到 DOM 上，
    // 否则内容层的 closest() 永远判否、跟尾静默失效。
    const live = renderToStaticMarkup(
      <ToolGroupRoot variant="ghost" open live>
        <ToolGroupTrigger count={1} />
        <ToolGroupContent>
          <div>终端</div>
        </ToolGroupContent>
      </ToolGroupRoot>,
    );
    expect(live).toContain('data-live="true"');

    const idle = renderToStaticMarkup(
      <ToolGroupRoot variant="ghost" open>
        <ToolGroupTrigger count={1} />
        <ToolGroupContent>
          <div>终端</div>
        </ToolGroupContent>
      </ToolGroupRoot>,
    );
    expect(idle).toContain('data-live="false"');
  });
});
