"use client";

import { type FC } from "react";
import { usePersonalization } from "@/lib/settings/personalization";
import { useLocale } from "@/lib/i18n";
import { welcomeGreeting } from "@/lib/welcome-greeting";
import { AppModeSwitch } from "./app-mode-switch";

/**
 * 新会话欢迎页：一句简短的时段问候。
 *
 * 时段（早上好 / 中午好 / 下午好 / 晚上好 / 夜深了）+ 设置 →「称呼与身份」
 * 里的称呼和 AI 名称，例如「晚上好，Herther。我是扣瓦」。称呼没填就不点名，
 * AI 名称没填回落 Kova。locale 经 useLocale 订阅——切语言后问候语即时重渲染。
 */

export const ThreadWelcome: FC = () => {
  const { userName, assistantName } = usePersonalization();
  const locale = useLocale();
  const greeting = welcomeGreeting(new Date(), userName, assistantName, locale);

  return (
    // 左对齐，贴住输入框左沿：本容器的盒子与 ViewportFooter（composer 所在）逐字
    // 同款——mx-auto w-full max-w-(--thread-max-width)，且同处在 viewport 的 px-4
    // 之内，所以两者的左沿天然重合。这里不能再补任何水平内边距（哪怕 px-4），
    // 多一层问候语就会比 composer 外壳右移几像素，整列左沿就散了。
    <div className="aui-thread-welcome-root mx-auto mb-8 w-full max-w-(--thread-max-width)">
      {/* 档位分段器移到会话区顶部居中：留在 main 的滚动视口内（absolute，
          相对 ThreadPrimitive.Viewport 的 relative 定位），不脱离内容流、
          不盖窗口 chrome；水平中心跟随内容列，不随侧栏宽度变化 */}
      <div className="pointer-events-none absolute inset-x-0 top-4 flex justify-center">
        <div className="pointer-events-auto">
          <AppModeSwitch />
        </div>
      </div>
      <p className="aui-thread-welcome-message-inner my-2 fade-in slide-in-from-bottom-1 animate-in fill-mode-both text-3xl font-medium tracking-tight duration-200">
        {greeting}
      </p>
    </div>
  );
};
