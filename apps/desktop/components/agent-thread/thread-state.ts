"use client";

import type { AssistantState } from "@assistant-ui/react";
import { useLayoutEffect, useRef } from "react";
import { isLocalThreadId } from "@/lib/pi/pi-runtime/runtime/thread-missing";

// Startup exposes a loading placeholder thread; treat it as a new chat so
// the composer mounts centered. Loads after startup keep the docked layout.
//
// 「已经聊过」闩锁：按 mainThreadId 记，只增不清。发送首条消息时运行时会
// 重建一次线程快照（消息列表瞬时读空）并触发会话列表 reload（threads.isLoading
// 同时为真），只看快照会把这一刻判回「新对话」——空态布局（composer 居中 +
// 墨底）重新挂上、下一帧再拆掉，观感就是输入框「先下来、弹回居中、又下来」。
// 草稿会话的 id 是新的 __LOCALID_ 且在本会话内不变（只有刷新恢复的线程才与
// 真实会话同 id），所以按 id 记既挡得住发送瞬间的空窗，点「新对话」拿到新
// 草稿 id 时又会正常回到居中。
// 闩锁挂 globalThis 而不是模块级变量：dev 下每次 HMR 都会重建模块，模块级
// Set 随之清空——清空后长轮次流式期间只要快照出现瞬时空窗（大内容重建更慢、
// 窗口更宽），isNewChatView 就会把正在跑的会话判回「新对话」，空态布局一闪，
// 落座动画把输入卡连同「已完成」胶囊抬起再掉下（用户实拍即此形态，且只在
// 数据多 + 运行 + 流式输出时命中）。globalThis 跨 HMR 存活，闩锁不再丢。
const globalScope = globalThis as typeof globalThis & {
  __kovaDockedThreads?: Set<string>;
};
const dockedThreads =
  globalScope.__kovaDockedThreads ?? (globalScope.__kovaDockedThreads = new Set<string>());

export const isNewChatView = (s: AssistantState) => {
  const threadId = s.threads.mainThreadId ?? "";
  if (s.thread.messages.length > 0) {
    dockedThreads.add(threadId);
    return false;
  }
  if (dockedThreads.has(threadId)) return false;
  // 恢复的会话首帧可能还没进入 loading（快照尚未到），此时按「新对话」渲染
  // 会把 composer 放居中；下一拍消息到达再贴底，就是整块 CLS。只有草稿
  // 线程（__LOCALID_）允许空态居中；真实 sessionId/空 id 的空窗一律按
  // 已贴底处理（恢复的会话在列表里必然有消息，不会误伤真正的新对话）。
  if (!isLocalThreadId(threadId)) {
    dockedThreads.add(threadId);
    return false;
  }
  // 跑到一半的轮一律不是「新对话页」：用户在空态按下发送时，运行时先把
  // draft 清空、消息要晚一拍才乐观上屏——只认消息就会让「居中 + 问候」
  // 多活一帧，那一帧里输入卡因为清空草稿变矮、居中的整块跟着下移一小段，
  // 观感是「先动一下、再往下滑」（2026-12 实测）。isRunning 和清空草稿
  // 同一次提交，所以这里提前贴底，落座动画能从发送前的位置一气滑到底。
  if (s.thread.isRunning) {
    dockedThreads.add(threadId);
    return false;
  }
  // 不再看 `threads.isLoading`（会话列表后台 reload）：长会话冷读时列表接口
  // 排在慢快照后面进管理串行队列，该标志会真 true 一阵，参与判定会把切换
  // 途中的骨架屏顶成新对话页（闪「新对话」的历史病根）。「未加载完」已在
  // usePiThreadStore 源头计入 isLoading（pending 也算加载中），这里无需补位。
  return !s.thread.isLoading;
};

// A switched thread that is still fetching its history: skeleton, not welcome.
// isLoading 在源头（usePiThreadStore）把 pending 也算作加载中，所以「挂载后、
// load 生效前」的空窗不会漏回欢迎页；threads.isLoading（列表 reload）不再
// 参与，骨架屏与新对话按 isLoading 严格二选一，后台刷新不改变主区域语义。
export const isHistoryLoadingView = (s: AssistantState) =>
  s.thread.messages.length === 0 &&
  s.thread.isLoading &&
  !s.thread.isDisabled;

/**
 * 新对话「落座」：空态（composer 居中、问候 + 推荐区在它周围）切到贴底
 * （composer 落到 footer 末位、推荐区卸载）是一次纯布局切换——`justify-center`、
 * `margin: auto`、`position: sticky` 都不可过渡，同一次提交也是硬跳。这里用
 * FLIP 补上位移的连续性：提交前（渲染期，DOM 还是旧样式）记下位置，提交后在
 * layout effect 里把新位置反向偏回去、再让 WAAPI 把 transform 归零——视觉上是
 * 一段「滑到底」，布局仍是同一次提交完成，不会出现中间停一帧。
 *
 * 同时包进这次位移的还有那一刻冒出来的免责声明（视口外、压缩视口高度）：
 * 量的是切换前后的真实位置差，所以这类同时发生的位移会被一起吸收进这段动画。
 */
/** 落座位移动画的位移上限（px）：超过即硬切。
 *  空态居中→贴底的实际落差接近整屏（实测 394px），做成滑动会被读成「输入框被
 *  抬高又掉下去」；只有小幅位移（如侧栏/面板开合引起的几十像素）才值得补动画。 */
const DOCK_FLIP_MAX_PX = 120;

export function useDockFlip(empty: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const prevEmpty = useRef(empty);
  const beforeTop = useRef<number | null>(null);
  // 上一段动画：连续两次切换（发送后马上点新对话）时先收掉，免得两段 transform
  // 抢同一个属性
  const animRef = useRef<Animation | null>(null);
  if (prevEmpty.current !== empty) {
    prevEmpty.current = empty;
    // 渲染期读旧 DOM 量切换前的位置（此刻新样式还没提交）
    beforeTop.current = ref.current?.getBoundingClientRect().top ?? null;
  }
  useLayoutEffect(() => {
    const before = beforeTop.current;
    beforeTop.current = null;
    const el = ref.current;
    if (before === null || !el) return;
    const dy = before - el.getBoundingClientRect().top;
    // 切会话/重挂时量不到旧位置（null），差几像素也不必做成动画
    if (Math.abs(dy) < 4) return;
    // 大位移直接硬切，不做位移动画：空态居中 → 贴底的落差接近整屏高度
    // （实测 394px），把它做成 280ms 的 translateY 会让输入卡连同「已完成」胶囊
    // 先被抬到视口中部再滑回底部，读起来就是「对话框被抬高又掉下去」（用户抓帧
    // 实拍即此形态，且误以为是折叠导致）。超过阈值的落座与主流聊天端一致：
    // 一次提交直接到位，不播放跨屏滑动。
    if (Math.abs(dy) > DOCK_FLIP_MAX_PX) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    animRef.current?.cancel();
    animRef.current = el.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
      { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }, [empty]);
  return ref;
}
