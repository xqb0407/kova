/**
 * 电脑控制工具（computer_windows / computer_observe / computer_act）：schema 留本侧，
 * 执行经 hostdb（hostToolCall）转到 Electron 主进程 `apps/electron/main/computer/tools.ts`
 * ——与面板的 `cu_*` 命令共用同一份门控执行面。
 *
 * 与 screenshot 的分工：
 * - `screenshot` 抓整块屏幕，看得见一切（含用户其它窗口）；
 * - `computer_observe` 只抓**用户选定的那个窗口**，坐标动作按那一帧的像素坐标系，
 *   画面在面板里也同步可见。
 *
 * 门控（全部默认关，见 computer-config.ts）：
 * - `enabled` 管整组注册；`foreground` 管能不能真的点/输入（本版只有前台档）；
 *   `observeImage` 管图能不能进模型上下文。三条缺一不可，execute 内实时判。
 *
 * 动作开始前顺带发 data-panelOpen chunk：把「电脑」标签落进属主会话并展开，
 * 用户能实时看见 agent 在操作哪个窗口（这是本能力的产品前提，不是可选装饰）。
 */
import { arr, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { hostToolCall } from "../storage/hostdb";
import { sendEventChunk } from "../protocol/stream";
import { sessionForThread } from "../sessions/pending-interactions";
import { getComputerConfig } from "./computer-config";

/** 与 tools.ts textResult 同形（AgentToolResult.details 必填） */
const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
});

const DISABLED_TEXT =
  "Computer control is disabled in Settings (设置 → 智能体 → 电脑控制 → 电脑控制). " +
  "It is off by default because it reads and can move the user's actual desktop. " +
  "Do not retry; ask the user to enable it if they want this, or use browser_* / read " +
  "for work inside the app.";

const FOREGROUND_TEXT =
  "Foreground control is off in Settings (设置 → 智能体 → 电脑控制 → 允许前台控制). " +
  "This build has no zero-focus injection path yet, so acting on a window means moving " +
  "the system pointer and bringing the window to the front — the user must authorize that " +
  "explicitly. Do not retry; observe and explain instead, or ask the user to enable it.";

/**
 * 把主进程信封转成工具结果：带 base64 且模型读得了图就是图片块，否则纯文本。
 *
 * `allowImage` 来自 tools.ts 的 `imagesReadable`：不支持视觉的模型收到 image 块
 * 既读不懂又要吃满上下文，所以这里必须与 screenshot 同口径地降级成文本。
 */
function toResult(data: Record<string, unknown>, allowImage: boolean) {
  if (allowImage && typeof data.base64 === "string" && typeof data.mimeType === "string") {
    return {
      content: [
        { type: "text" as const, text: typeof data.output === "string" ? data.output : "" },
        { type: "image" as const, data: data.base64, mimeType: data.mimeType },
      ],
      details: { bytes: data.bytes, width: data.width, height: data.height },
    };
  }
  if (typeof data.output === "string") {
    const note =
      !allowImage && typeof data.base64 === "string"
        ? "\n（当前模型读不了图，画面已省略；只能依据上面的文字与尺寸判断。）"
        : "";
    return textResult(`${data.output}${note}`);
  }
  return textResult(
    `host tool returned no readable output (fields: ${Object.keys(data).join(", ") || "none"}).`,
  );
}

/** 唤起面板：让用户看得见 agent 正在看/操作哪个窗口 */
function openPanel(threadId: string, rootId?: string): void {
  sendEventChunk(
    threadId,
    {
      type: "data-panelOpen",
      data: { type: "computer", ...(rootId ? { rootId } : {}) },
    },
    sessionForThread(threadId),
  );
}

export function buildComputerTools(
  threadId: string,
  opts: { imagesReadable: boolean },
): AgentTool[] {
  const allowImage = opts.imagesReadable;
  return [
    {
      name: "computer_windows",
      label: "Computer Windows",
      description:
        "List the local windows this app is allowed to capture (title + rootId). " +
        "Gate it hard: call it ONLY when the user explicitly asks you to look at, watch, or " +
        'operate a window of another desktop app ("看一下我的 XX 窗口", "帮我在 XX 里点…"). ' +
        "Never proactively, and never just because the task mentions an app, a file in one, or " +
        "the desktop — if the request can be done with read / shell / browser_*, do it there " +
        "instead; this is screen capture and the user sees the panel open. " +
        "Follow up with computer_observe to look at one window; act with computer_act only " +
        "if the user asked for it, because acting moves their real pointer.",
      parameters: obj({}),
      execute: async () => {
        if (!getComputerConfig().enabled) return textResult(DISABLED_TEXT);
        const data = await hostToolCall("computer_windows", "", {});
        return toResult(data as unknown as Record<string, unknown>, allowImage);
      },
    },
    {
      name: "computer_observe",
      label: "Computer Observe",
      description:
        "Look at one local window (screen capture; the capture panel opens on screen): " +
        "capture a single frame and (when the user allowed image sharing) return it as an " +
        "image you can see. Only use it as a follow-up to that same explicit user request — " +
        "do not chain it from computer_windows out of curiosity or \"to understand the " +
        "desktop\". The result tells you the frame pixel size — coordinates for computer_act " +
        "are in exactly that pixel space. This is a snapshot, not a live stream; capture again " +
        "after the window changes. If the result says the picture was not sent, the user has " +
        "image sharing off: do not guess what the window shows.",
      parameters: obj({
        rootId: str({
          description: "Window id from computer_windows, e.g. \"window:131234:0\"",
        }),
        dim: opt(
          num({ description: "Longest edge in pixels after capture (640-1920, default 1280)" }),
        ),
      }),
      execute: async (_id, params, signal) => {
        const cfg = getComputerConfig();
        if (!cfg.enabled) return textResult(DISABLED_TEXT);
        const p = params as { rootId?: unknown };
        if (typeof p?.rootId === "string" && p.rootId) openPanel(threadId, p.rootId);
        const data = await hostToolCall(
          "computer_observe",
          "",
          params as Record<string, unknown>,
          signal ?? undefined,
          threadId,
        );
        return toResult(data as unknown as Record<string, unknown>, allowImage);
      },
    },
    {
      name: "computer_act",
      label: "Computer Act",
      description:
        "Perform input actions on a local window: click at a point, type text, press keys, " +
        "scroll. Coordinates are pixels in the frame returned by computer_observe — pass the " +
        "same frameWidth/frameHeight you got there. This moves the user's real pointer and " +
        "brings the window to the front, so reserve it for requests where the user explicitly " +
        "asked you to operate that app — never to explore or demonstrate; every call is shown " +
        "to them and written to the audit log. After acting, observe again to verify — a " +
        "delivery receipt is not proof the UI changed. Prefer one action per call unless no " +
        "observation is needed in between.",
      parameters: obj({
        rootId: str({ description: "Window id from computer_windows / computer_observe" }),
        actions: arr(
          obj({
            action: str({
              description: "click | typeText | keypress | scroll",
            }),
            x: opt(num({ description: "click: x in frame pixels" })),
            y: opt(num({ description: "click: y in frame pixels" })),
            frameWidth: opt(
              num({ description: "click: width reported by computer_observe" }),
            ),
            frameHeight: opt(
              num({ description: "click: height reported by computer_observe" }),
            ),
            button: opt(str({ description: "click: left (default) | right | middle" })),
            count: opt(num({ description: "click: 1-3 clicks (default 1)" })),
            text: opt(
              str({
                description:
                  "typeText: text to type into the focused field. Click the field first in a " +
                  "previous call, or put the click before typeText in the same array.",
              }),
            ),
            keys: opt(
              arr(
                str({
                  description:
                    "keypress: keys, e.g. [\"Control\",\"C\"], [\"Enter\"], [\"Shift\",\"Tab\"]",
                }),
              ),
            ),
            dy: opt(
              num({ description: "scroll: wheel notches, negative = up (max ±5)" }),
            ),
          }),
        ),
      }),
      execute: async (_id, params, signal) => {
        const cfg = getComputerConfig();
        if (!cfg.enabled) return textResult(DISABLED_TEXT);
        if (!cfg.foreground) return textResult(FOREGROUND_TEXT);
        const p = params as { rootId?: unknown };
        if (typeof p?.rootId === "string" && p.rootId) openPanel(threadId, p.rootId);
        const data = await hostToolCall(
          "computer_act",
          "",
          params as Record<string, unknown>,
          signal ?? undefined,
          threadId,
        );
        return toResult(data as unknown as Record<string, unknown>, allowImage);
      },
    },
  ];
}
