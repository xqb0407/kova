/**
 * 轮次切分（消息流的折叠单位）：一轮 = 一条 user 消息 + 其后直到下一条
 * user 之前的全部 assistant 消息；开场（首条 user 之前）的 assistant 预置
 * 内容自成第 0 轮。与左侧刻度条的 pickRoundAnchors 同语义，但这里从消息
 * 状态算（刻度条那条走 DOM）。
 *
 * 性能约定：索引按 messages 数组身份缓存在 WeakMap 里——流式期间每次
 * token 都会换新数组，但每个挂载消息的选择器都只做一次 O(1) 查表，
 * 不会出现 O(轮数 × 消息数) 的重复扫描。
 */
import type {
  ThreadAssistantMessage,
  ThreadAssistantMessagePart,
  ThreadMessage,
} from "@assistant-ui/react";

/** 工具调用输入里的文件路径（edit/write 用 snake_case 的 file_path）。
 *  放在这里而不是展示聚合模块（work-summary）：轮次索引是下层，反向依赖
 *  「工作块汇总」只为拿一个取值函数会把依赖方向拧过来。 */
export function toolFilePath(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const path = (input as { file_path?: unknown }).file_path;
  return typeof path === "string" ? path : undefined;
}

export type Turn = {
  /** 首条消息 id：轮次身份键（折叠状态与耗时都用它） */
  key: string;
  /** 消息下标区间 [start, end) */
  start: number;
  end: number;
  /** 本轮被手动中断（Stop / 立即发送中止）：当"已结束轮"对待，可收起。
   *  判定只看轮末消息——中断标记一定落在被中止的那条（=该轮最后一条）上。 */
  interrupted: boolean;
  /** 轮内还有消息在流式（status === "running"）：此时绝不能收起、不显示摘要行。
   *  只看线程级 isRunning 不够——它会有短暂为 false 的空窗（排队准备段、
   *  上一轮被中止的收尾），那些瞬间会被误判成"轮已结束"。 */
  running: boolean;
  /** 轮内最后一条「有实质内容」的 assistant 消息下标（尾部纯分隔线/无渲染
   *  兜底块不算，无内容消息也不算）；没有则 -1。答案面可见性挂它：空闲/
   *  手动压缩或切模型会在轮末留下一条独立的消息，轮末身份归它，但答案不能
   *  被挤进过程面——轮中消息收起后整块卸载，答案会连同那一列分隔线一起
   *  消失。 */
  answerTail: number;
  /** 下一轮是被「并入当前回复」接续的空轮（本轮没有任何 assistant 内容）：
   *  两条连续并入的 user 气泡应相邻显示，本轮不渲染「本轮过程」摘要行。
   *  只在本轮无 assistant 内容时成立——中间已有回复的轮仍保留自己的摘要。 */
  continuedBySteer: boolean;
  /** 耗时台账的作用域键：并入（steer）续段的轮键不是任务起点，这里指向被接续
   *  的第一个轮键——「已工作 N」跨并入段累计，不再从并入那一刻重新计时。
   *  普通轮缺省/等于 key。 */
  timingKey?: string;
  /** 下一轮以「已并入」user 消息开头：本轮是同一任务的中间段，摘要行只显示
   *  过程计数（不显示完成耗时，累计值由链尾承担）。 */
  followedBySteer?: boolean;
};

export type TurnIndex = {
  turns: Turn[];
  /** 消息 id → 所属轮次、是否轮首、是否答案尾位（折叠状态与耗时都用它） */
  slots: Map<
    string,
    { turnIndex: number; isHeader: boolean; isAnswerTail: boolean }
  >;
  /** 消息 id → 数组下标（选择器里的 O(1) 定位；流式期间选择器每次通知都重跑，
   *  全量 findIndex 会随消息数平方膨胀） */
  byId: Map<string, number>;
  /** 轮次键 → 轮次（packTurnSummary/getTurnParts 的 O(1) 查找） */
  turnByKey: Map<string, Turn>;
};

const indexCache = new WeakMap<readonly ThreadMessage[], TurnIndex>();

/**
 * 结构复用（流式热路径）：每来一个 token，框架都会换一个新 messages 数组身份，
 * WeakMap 必然穿透——于是「每 token 重建一次索引」。实测（4096 条消息）重建
 * ≈ 290 µs，其中约 200 µs 花在每条消息三张 Map 的插入上，内容扫描只占
 * ~36 µs；按 token 付一次就白烧。
 *
 * 但绝大多数 token 只改末条消息里的正文文本：轮次切分、answerTail、running、
 * interrupted 一位都没变，索引产物完全相同。所以这里留最近两棵树的快照，新
 * 数组若与某棵「只差末条消息的非结构性内容」就直接复用那棵树（连 Map 都是
 * 同一批对象，零分配）。
 *
 * 判据（任一命中即全量重建）：
 *  - 长度不同（追加/删除消息）；
 *  - 前缀 [0, len-1) 出现不同引用（任何一条消息被替换）；
 *  - 末条的 role / id / status / 可见性 / 中止标记 / 是否纯分隔线 不同。
 * 前两条是指针比较（4096 条 ~5 µs），第三条只看末条一条消息。
 *
 * 前提：消息对象不可变——「引用相同即内容相同」。这是全文件既有的约定（索引
 * 本身按数组身份缓存，原地改内容而不换数组同样会读到旧值）；上游若改成原地
 * 改写消息对象，这里必须一并改成按内容签名比较，否则会复用到陈旧索引。
 */
type IndexSnapshot = {
  /** 弱引用：快照只是加速手段，不能把已切走/已关闭会话的消息数组钉在内存里 */
  messages: WeakRef<readonly ThreadMessage[]>;
  /** 快照树的末条消息结构签名 */
  tailSignature: string;
};
const RECENT_INDEXES: IndexSnapshot[] = [];
/** 快照槽位数：必须 ≥ 并发流式的会话数。实测 3 条流同时流式时，2 槽会被互相
 *  驱逐到命中率 0%（每 token 退回全量重建）；主会话 + 子智能体面板 + 后台
 *  会话预览已能凑到 3 条，留 8 槽兜住（一条流一个槽，弱引用不持有对象图）。 */
const RECENT_INDEXES_LIMIT = 8;

/**
 * 开发环境计数器：结构复用到底生效没有，靠单测只能证明「分支正确」，证明不了
 * 「流式时真的每次都复用了」。流式期间应该是「重建 ≈ 0、复用 ≈ token 速率」，
 * 重建数跟 token 数同量级就说明复用判据没命中（签名漏了某个结构位）。
 * 生产构建里 NODE_ENV 被内联，自增分支整段摇掉。
 */
export const turnIndexStats = { builds: 0, reuses: 0 };

/** 末条消息的结构签名（无消息为空串）。每个新数组只算这一次，复用判定与记账共用 */
function tailStructureSignature(messages: readonly ThreadMessage[]): string {
  const tail = messages.at(-1);
  return tail ? structureSignature(tail) : "";
}

/** 索引真正依赖的「结构位」——正文/思考文本的增长不算结构变化 */
function structureSignature(message: ThreadMessage): string {
  const stopped = message.content.some(
    (part) =>
      part.type === "data" && (part as { name?: string }).name === "stopped",
  );
  return [
    message.role,
    String(message.id),
    message.status?.type ?? "",
    hasVisibleContent(message) ? 1 : 0,
    stopped ? 1 : 0,
    isDividerOnlyMessage(message) ? 1 : 0,
  ].join("|");
}

/** 命中返回可整棵复用的索引；不命中返回 undefined（调用方全量重建） */
function reuseIndexIfSameStructure(
  messages: readonly ThreadMessage[],
  tailSignature: string,
): TurnIndex | undefined {
  if (messages.length === 0) return undefined;
  const tail = messages[messages.length - 1];
  for (const snapshot of RECENT_INDEXES) {
    const prev = snapshot.messages.deref();
    if (!prev || prev.length !== messages.length) continue;
    let samePrefix = true;
    for (let i = 0; i < messages.length - 1; i++) {
      if (prev[i] !== messages[i]) {
        samePrefix = false;
        break;
      }
    }
    if (!samePrefix) continue;
    if (prev[prev.length - 1] !== tail) {
      if (tailSignature !== snapshot.tailSignature) continue;
    }
    // 索引本体仍挂在 indexCache 上（WeakMap，随数组一起回收）：快照只认数组身份
    return indexCache.get(prev);
  }
  return undefined;
}

/** 记住最近建成的树（只记真正构建成功的，fail-open 的空树不进快照） */
function rememberIndex(
  messages: readonly ThreadMessage[],
  tailSignature: string,
): void {
  // 顺手清掉已被回收的快照，槽位不被死弱引用占着
  for (let i = RECENT_INDEXES.length - 1; i >= 0; i--) {
    const kept = RECENT_INDEXES[i]!.messages.deref();
    if (!kept || kept === messages) RECENT_INDEXES.splice(i, 1);
  }
  RECENT_INDEXES.unshift({ messages: new WeakRef(messages), tailSignature });
  if (RECENT_INDEXES.length > RECENT_INDEXES_LIMIT) RECENT_INDEXES.pop();
}

/** 轮次索引（缓存命中即返回，选择器里可放心调用）。
 *  构建失败一律 fail-open：返回空索引 ⇒ 每条消息都拿不到槽位 ⇒ 全部按正常方式
 *  渲染（折叠失效但内容不丢）。对齐 dsh-message-fold 的原则：无法确认的结构
 *  一律保留原样，绝不让展示层把消息吞掉。空索引只给本次兜底、不进快照：否则
 *  后续结构相同的新数组会「命中」这棵空树，折叠会静默失效一整个会话。 */
export function getTurnIndex(messages: readonly ThreadMessage[]): TurnIndex {
  const cached = indexCache.get(messages);
  if (cached) return cached;
  let built: TurnIndex | undefined;
  let tailSignature = "";
  const isDev = process.env.NODE_ENV !== "production";
  try {
    tailSignature = tailStructureSignature(messages);
    const reused = reuseIndexIfSameStructure(messages, tailSignature);
    if (reused) {
      if (isDev) turnIndexStats.reuses += 1;
      built = reused;
    } else {
      if (isDev) turnIndexStats.builds += 1;
      built = buildTurnIndex(messages);
    }
  } catch {
    built = undefined;
  }
  if (!built) {
    const fallback: TurnIndex = {
      turns: [],
      slots: new Map(),
      byId: new Map(),
      turnByKey: new Map(),
    };
    indexCache.set(messages, fallback);
    return fallback;
  }
  indexCache.set(messages, built);
  rememberIndex(messages, tailSignature);
  return built;
}

/**
 * 消息窗口（message-window）的初始挂载预算：切会话时先只挂最近这些轮，
 * 更早的历史等用户往上读到顶部附近再一批一批补挂（按需，见 message-window）。
 * 只影响「挂多少」，不卸载任何已挂消息：滚回底部也不回收——历史 DOM 一旦挂上
 * 就保持到切会话为止，避免用户再往上读时内容整段重挂造成跳动。内存由
 * 窗口上限（最近 8 轮 / ≤48 条起步）与服务端分页共同约束。
 */
export const INITIAL_VISIBLE_TURNS = 8;
/** 首帧先只挂最近这些轮（其余由 MessageWindow 在空闲帧分批补到常规窗口）：
 *  切会话要挂载的 Markdown/工具行/折叠面板是单帧长任务的主要来源（实测
 *  16 条消息 8 轮一次挂载 ~69ms，慢机/Windows 更久），先上最近 1~2 轮让首帧
 *  立即完成，再分帧补齐，避免「切过去整屏卡一下」。 */
export const FIRST_PAINT_VISIBLE_TURNS = 2;
/** 单次补挂的轮数 */
export const BACKFILL_TURNS = 8;
/** 首屏窗口最多挂多少条消息：单轮超长（一次回复拆出几十条消息）时按整轮
 *  继续往前藏，避免首帧又被拖成几百毫秒 */
export const MAX_MOUNTED_MESSAGES = 48;

/** 初始要藏在顶部的轮数：最近 INITIAL_VISIBLE_TURNS 轮，且挂载条数不超预算 */
export function initialHiddenTurns(messages: readonly ThreadMessage[]): number {
  const turns = getTurnIndex(messages).turns;
  if (turns.length === 0) return 0;
  let hidden = Math.max(0, turns.length - INITIAL_VISIBLE_TURNS);
  // 隐藏更多轮 = 挂载更少；至少保留最后一轮（切过去必须能看到最新一轮，
  // 它的 user 气泡是钉顶/刻度的锚点）
  while (
    hidden < turns.length - 1 &&
    messages.length - turns[hidden]!.start > MAX_MOUNTED_MESSAGES
  ) {
    hidden += 1;
  }
  return hidden;
}

/**
 * 切会话首帧要隐藏的轮数：只挂最近 FIRST_PAINT_VISIBLE_TURNS 轮，但不比
 * 常规首屏窗口（initialHiddenTurns）藏得更少；随后由 MessageWindow 的空闲
 * 预填逐轮补回常规窗口。
 */
export function firstPaintHiddenTurns(
  messages: readonly ThreadMessage[],
): number {
  const turns = getTurnIndex(messages).turns;
  if (turns.length === 0) return 0;
  const target = initialHiddenTurns(messages);
  const firstPaint = Math.max(0, turns.length - FIRST_PAINT_VISIBLE_TURNS);
  return Math.max(target, firstPaint);
}

/**
 * 顶部隐藏 hiddenTurns 轮后，首条要挂载的消息下标。
 * 只看轮边界，不会把一轮从中间切开：轮首 user 气泡是钉顶锚点，切掉会让
 * 置顶/刻度失去目标。
 *
 * 收缩保护：hidden 超过当前轮数（重发截断/手动压缩把历史改短）时**全挂**，
 * 不夹到最后一轮——夹取会让已挂载的历史消息成批消失，观感就是「消息丢了」。
 * 窗口在收缩后宁可多挂，下一批空闲再按新轮数重新收。
 */
export function windowStartIndex(
  messages: readonly ThreadMessage[],
  hiddenTurns: number,
): number {
  const turns = getTurnIndex(messages).turns;
  if (turns.length === 0) return 0;
  const hidden = Math.max(0, Math.trunc(hiddenTurns));
  if (hidden >= turns.length) return 0;
  return turns[hidden]!.start;
}

/**
 * 窗口切片的唯一入口：把 id 列表按轮窗口切出可见后缀。
 *
 * `ids` 来自 unstable_useThreadMessageIds（与 messages 同源同序），这里仍按
 * `messages.length` 做防御性夹取，长度不一致时交给 auditMessageWindow 报告。
 */
export function windowSlice(
  ids: readonly string[],
  messages: readonly ThreadMessage[],
  hiddenTurns: number,
): { start: number; visibleIds: readonly string[] } {
  const start = Math.min(windowStartIndex(messages, hiddenTurns), ids.length);
  return { start, visibleIds: start === 0 ? ids : ids.slice(start) };
}

/**
 * 窗口一致性审计：返回空数组表示「可见集是全量 id 的正确后缀」。
 * 只供开发构建与测试调用，生产不参与渲染。
 */
export function auditMessageWindow(
  ids: readonly string[],
  messages: readonly ThreadMessage[],
  hiddenTurns: number,
): string[] {
  const issues: string[] = [];
  if (ids.length !== messages.length) {
    issues.push(`ids 与 messages 长度不一致：${ids.length} vs ${messages.length}`);
  } else {
    for (let i = 0; i < ids.length; i++) {
      const messageId = String(messages[i]!.id);
      if (ids[i] !== messageId) {
        issues.push(`ids 与 messages 在第 ${i} 位分叉：${ids[i]} vs ${messageId}`);
        break;
      }
    }
  }
  const { start, visibleIds } = windowSlice(ids, messages, hiddenTurns);
  if (start < 0 || start > ids.length) {
    issues.push(`start 越界：${start}/${ids.length}`);
  }
  if (visibleIds.length !== ids.length - start) {
    issues.push(`可见集不是后缀：${visibleIds.length} vs ${ids.length - start}`);
  } else if (ids.length > 0 && visibleIds[0] !== ids[start]) {
    issues.push(`可见集首条不是 ids[${start}]`);
  }
  if (hiddenTurns <= 0 && visibleIds.length !== ids.length) {
    issues.push(`hidden=0 但只挂载 ${visibleIds.length}/${ids.length}`);
  }
  if (messages.length > 0 && visibleIds.length === 0) {
    issues.push("窗口为空：消息非空但可见集为空");
  }
  return issues;
}

/** 是否为「已并入当前回复」的 user 消息（投影补的 data-steeredNote 标记） */
export function isSteeredUserMessage(message: ThreadMessage | undefined): boolean {
  return (
    message?.role === "user" &&
    message.content.some(
      (part) =>
        part.type === "data" &&
        (part as { name?: string }).name === "steeredNote",
    )
  );
}

export function buildTurnIndex(messages: readonly ThreadMessage[]): TurnIndex {
  const turns: Turn[] = [];
  let start = -1;
  for (let i = 0; i < messages.length; i++) {
    if (start === -1) {
      start = i;
      continue;
    }
    // user 消息起新轮：非 user（assistant/system）并入当前轮
    if (messages[i].role === "user") {
      turns.push({
        key: String(messages[start].id),
        start,
        end: i,
        interrupted: false,
        running: false,
        answerTail: -1,
        continuedBySteer: false,
      });
      start = i;
    }
  }
  if (start !== -1) {
    turns.push({
      key: String(messages[start].id),
      start,
      end: messages.length,
      interrupted: false,
      running: false,
      answerTail: -1,
      continuedBySteer: false,
    });
  }
  // 每轮补状态位（一次线性扫，索引本身已按 messages 数组身份缓存）：
  //  - running：轮内任一消息仍在流式
  //  - answerTail：轮内最后一条有实质内容的 assistant 消息（尾部纯分隔线
  //    消息不算，见 Turn.answerTail）
  //  - interrupted：answerTail 带 data-stopped（直播 abort chunk / 历史重建
  //    stopReason "aborted" 落同一个 part）。不能用轮末消息判：模型切换/
  //    压缩分隔线会被追加到轮末，把中止标记顶掉，整轮就显示成正常结束。
  for (const turn of turns) {
    for (let i = turn.start; i < turn.end; i++) {
      const message = messages[i];
      if (message.status?.type === "running") turn.running = true;
      if (message.role !== "assistant") continue;
      if (hasVisibleContent(message)) turn.answerTail = i;
    }
    const answerTail =
      turn.answerTail >= 0 ? messages[turn.answerTail] : undefined;
    turn.interrupted =
      answerTail?.role === "assistant" &&
      answerTail.content.some(
        (part) => part.type === "data" && part.name === "stopped",
      );
  }

  // 并入续轮：下一轮是带 steeredNote 的 user 消息，且本轮没有任何 assistant
  // 内容——本轮只是同一个模型轮次被并入消息切开的一段，不该在两条连续
  // user 气泡之间插「本轮过程」摘要行。中间已有回复的轮（answerTail >= 0）
  // 仍保留自己的摘要/折叠。
  //
  // 耗时作用域：并入续段的轮键不是任务起点（时间会从并入那刻重算）。整条
  // 并入链共用链首轮键作为 timingKey，TurnWorkSummary/TurnTimingRecorder 按它
  // 读写台账——「已工作 N」跨段累计。
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    const steeredContinuation =
      i > 0 && isSteeredUserMessage(messages[turn.start]);
    turn.timingKey = steeredContinuation
      ? (turns[i - 1]!.timingKey ?? turns[i - 1]!.key)
      : turn.key;
    if (
      i + 1 < turns.length &&
      isSteeredUserMessage(messages[turns[i + 1]!.start])
    ) {
      turn.followedBySteer = true;
      if (turn.answerTail === -1) turn.continuedBySteer = true;
    }
  }

  const slots = new Map<
    string,
    { turnIndex: number; isHeader: boolean; isAnswerTail: boolean }
  >();
  const byId = new Map<string, number>();
  const turnByKey = new Map<string, Turn>();
  turns.forEach((turn, turnIndex) => {
    turnByKey.set(turn.key, turn);
    for (let i = turn.start; i < turn.end; i++) {
      slots.set(String(messages[i].id), {
        turnIndex,
        isHeader: i === turn.start,
        isAnswerTail: i === turn.answerTail,
      });
      byId.set(String(messages[i].id), i);
    }
  });
  return { turns, slots, byId, turnByKey };
}

/**
 * 不承载答案的独立 data part：
 * - `compaction` / `model-change`：上下文事件分隔线（有横幅渲染）；
 * - `pi-bash-execution` / `pi-branch-summary` / `pi-custom-message` /
 *   `pi-unsupported-message`：投影兜底/扩展块，目前都没有注册 DataUI
 *   （渲染为空）。
 * 它们都只占一条独立 assistant 消息、不承载答案。漏认时会被当成「有实质
 * 内容」的消息抢走轮次 answerTail，真实回答被挤进收起的过程区——切换模型后
 * 上一条回答凭空消失就是这么来的。
 *
 * 注意 `pi-custom-message` 只拦「纯 data」：带正文的自定义消息仍由 text part
 * 判为有内容，不会被这条名单吃掉。
 */
const NON_ANSWER_PART_NAMES: ReadonlySet<string> = new Set([
  "compaction",
  "model-change",
  "goal-verification",
  "pi-bash-execution",
  "pi-branch-summary",
  "pi-custom-message",
  "pi-unsupported-message",
]);

function isNonAnswerPart(part: ThreadMessage["content"][number]): boolean {
  return (
    part.type === "data" &&
    NON_ANSWER_PART_NAMES.has((part as { name?: string }).name ?? "")
  );
}

/** 不撑「过程折叠」开关的 data part：上面那批不承载答案的分隔线/兜底块，
 *  外加错误占位（归答案面）。判据是「折叠后能不能看见东西」——模型切换线
 *  常显、错误卡在答案面、pi-* 兜底块渲染为空，算进来只会留下点开空白的
 *  死开关（崩溃轮跟着切换线就是这个形）。
 *  压缩横幅在「独立消息」位置仍算过程（见 packTurnSummary 的轮内扫描）；
 *  这里只判答案尾/轮末消息里的 part，沿用旧口径：纯压缩分隔线轮不出空开关。 */
const NON_PROCESS_DATA_NAMES: ReadonlySet<string> = new Set([
  ...NON_ANSWER_PART_NAMES,
  "errorAttribution",
]);

/** 该 part 是否会随过程折叠消失：正文归答案面，其余（工具/思考/成图等）算 */
function isProcessPart(part: ThreadMessage["content"][number]): boolean {
  return (
    part.type !== "text" &&
    !(
      part.type === "data" &&
      NON_PROCESS_DATA_NAMES.has((part as { name?: string }).name ?? "")
    )
  );
}

/** 轮中消息整条会被收起，所以只要它有「看得见」的 part 就算过程：正文、
 *  思考、工具、压缩横幅、错误卡都算；模型切换线常显、pi-* 兜底块渲染为空，
 *  独撑不起开关（收起/展开都看不出差别）。 */
const NON_FOLDABLE_DATA_NAMES: ReadonlySet<string> = new Set([
  "model-change",
  "goal-verification",
  "pi-bash-execution",
  "pi-branch-summary",
  "pi-custom-message",
  "pi-unsupported-message",
]);

function hasVisiblePart(message: ThreadMessage): boolean {
  return message.content.some(
    (part) =>
      !(
        part.type === "data" &&
        NON_FOLDABLE_DATA_NAMES.has((part as { name?: string }).name ?? "")
      ),
  );
}

/**
 * 消息是否有实质内容：至少一个不在上方「不承载答案」名单里的 part。空
 * content 的消息同判无内容（渲染不出东西，别占答案位）。
 */
function hasVisibleContent(message: ThreadMessage): boolean {
  return message.content.some((part) => !isNonAnswerPart(part));
}

/**
 * 纯「无答案」消息（内容全是不承载答案的 data part）：没有答案面，轮末拆分
 * 对它无意义——整条归过程区，收起隐藏、展开回原位（分隔线属于折叠里的过程
 * 记录，不在收起态露在外部）。口径比 assistant-message 操作栏的 dividerOnly
 * 窄：那里是「全是 data part」（含成图），这里只认上表里的块。
 */
export function isDividerOnlyMessage(message: ThreadMessage): boolean {
  return message.content.length > 0 && message.content.every(isNonAnswerPart);
}

/** 纯模型切换分隔线消息：它是轮间事件（解释下一轮为什么换了模型/缓存为何
 *  重建），不属于上一轮的过程细节。UI 侧必须始终可见，不能跟压缩线一起
 *  收进过程折叠区。 */
export function isModelChangeOnlyMessage(message: ThreadMessage): boolean {
  return (
    isDividerOnlyMessage(message) &&
    message.content.some(
      (part) =>
        part.type === "data" &&
        (part as { name?: string }).name === "model-change",
    )
  );
}

/** 纯目标验收分隔线消息：记录 goal_complete 的独立裁判结果（通过/未通过/
 *  验收器异常/取消），属于目标状态的关键反馈，收起态也必须看见，不能随过程
 *  折叠一起消失。 */
export function isGoalVerificationOnlyMessage(message: ThreadMessage): boolean {
  return (
    isDividerOnlyMessage(message) &&
    message.content.some(
      (part) =>
        part.type === "data" &&
        (part as { name?: string }).name === "goal-verification",
    )
  );
}

/**
 * 该消息是否是本轮收尾（后面到下一条 user 之前再没有有实质内容的 assistant）。
 *
 * 不能直接判「下一条不是 assistant」：模型切换/压缩分隔线（以及无渲染的
 * 兜底块）会被追加在轮末，真实回答的下一条是它们——操作栏（复制/重新生成/
 * 分叉）会整轮消失。跳过这些块再判，与 packTurnSlot 的 answerTail 同一口径。
 */
export function isTurnEndMessage(
  messages: readonly ThreadMessage[],
  messageId: string,
): boolean {
  const idx = messageIndexById(messages, messageId);
  if (idx === -1) return true;
  // 分隔线自己不是答案，不能挂操作栏
  if (isDividerOnlyMessage(messages[idx]!)) return false;
  for (let i = idx + 1; i < messages.length; i++) {
    const next = messages[i]!;
    if (next.role !== "assistant") return true;
    if (!isDividerOnlyMessage(next)) return false;
  }
  return true;
}

/**
 * 消息 id → 数组下标（缓存索引查表，O(1)）；不存在返回 -1。
 * 语义与 messages.findIndex((m) => m.id === id) 一致，供消息级选择器
 * （AssistantActionBar 的 isTurnEnd 等）替代全量扫描。
 */
export function messageIndexById(
  messages: readonly ThreadMessage[],
  messageId: string,
): number {
  return getTurnIndex(messages).byId.get(messageId) ?? -1;
}

/**
 * 消息在本轮里的位置，打包成字符串供 useAuiState 选择器使用（原始值，
 * Object.is 挡住流式期间的重渲；内部走缓存索引，O(1)）：
 *   flags（逐位）`isTurnStart isTurnEnd isLastTurn interrupted turnRunning isAnswerTail dividerOnly`
 *   ——`"<flags>|<anchorUserIndex>|<turnKey>"`
 * anchorUserIndex = 本轮触发的 user 消息下标（开场 assistant 段为 -1）。
 */
export function packTurnSlot(
  messages: readonly ThreadMessage[],
  messageId: string,
): string {
  const index = getTurnIndex(messages);
  const info = index.slots.get(messageId);
  if (!info) return "";
  const turn = index.turns[info.turnIndex];
  const messageIndex = index.byId.get(messageId);
  const dividerOnly =
    messageIndex !== undefined && isDividerOnlyMessage(messages[messageIndex]);
  const isTurnEnd = String(messages[turn.end - 1]?.id) === messageId;
  const isLastTurn = info.turnIndex === index.turns.length - 1;
  const anchorUserIndex =
    messages[turn.start]?.role === "user" ? turn.start : -1;
  return [
    `${info.isHeader ? 1 : 0}${isTurnEnd ? 1 : 0}${isLastTurn ? 1 : 0}${turn.interrupted ? 1 : 0}${turn.running ? 1 : 0}${info.isAnswerTail ? 1 : 0}${dividerOnly ? 1 : 0}${turn.continuedBySteer ? 1 : 0}`,
    anchorUserIndex,
    turn.key,
  ].join("|");
}

/**
 * 本轮第一条 reasoning 所在的 assistant 消息 id（没有 reasoning 返回 null）。
 *
 * 「显示思考过程」关闭时，每轮只保留第一条思考；同一轮可能被投影切成多条
 * assistant 消息，判定必须按轮而不是按单条消息。结果按 (messages, turnKey)
 * 缓存：同一条消息流的多个 AssistantMessage 共享一次扫描，流式每 chunk 最多
 * 重算一次。
 */
const firstReasoningMessageByTurnCache = new WeakMap<
  readonly ThreadMessage[],
  Map<string, string | null>
>();

export function getFirstReasoningMessageIdInTurn(
  messages: readonly ThreadMessage[],
  messageId: string,
): string | null {
  const index = getTurnIndex(messages);
  const info = index.slots.get(messageId);
  if (!info) return null;
  const turn = index.turns[info.turnIndex];
  if (!turn) return null;
  let byTurn = firstReasoningMessageByTurnCache.get(messages);
  if (!byTurn) {
    byTurn = new Map();
    firstReasoningMessageByTurnCache.set(messages, byTurn);
  }
  if (byTurn.has(turn.key)) return byTurn.get(turn.key) ?? null;
  let first: string | null = null;
  for (let i = turn.start; i < turn.end; i++) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    if (message.content.some((part) => part.type === "reasoning")) {
      first = String(message.id);
      break;
    }
  }
  byTurn.set(turn.key, first);
  return first;
}

export type TurnSlotInfo = {
  isTurnStart: boolean;
  isTurnEnd: boolean;
  isLastTurn: boolean;
  /** 本轮被手动中断（可收起，不再按"最新轮保持展开"） */
  interrupted: boolean;
  /** 轮内仍在流式（不能收起、不显示摘要行） */
  turnRunning: boolean;
  /** 轮内最后一条有实质内容的 assistant 消息（尾部纯压缩分隔线消息不算）：
   *  答案面可见性挂它，见 Turn.answerTail */
  isAnswerTail: boolean;
  /** 纯压缩分隔线消息（没有答案面）：不走轮末拆分，整条归过程区 */
  dividerOnly: boolean;
  /** 本轮是无 assistant 内容的并入续段：轮首不渲染摘要行（连续 user 气泡相邻） */
  continuedBySteer: boolean;
  /** 本轮触发的 user 消息下标（开场 assistant 段为 -1） */
  anchorUserIndex: number;
  turnKey: string;
};

export function parseTurnSlot(packed: string): TurnSlotInfo | null {
  const [flags, anchorUserIndex, ...rest] = packed.split("|");
  if (!flags) return null;
  return {
    isTurnStart: flags[0] === "1",
    isTurnEnd: flags[1] === "1",
    isLastTurn: flags[2] === "1",
    interrupted: flags[3] === "1",
    turnRunning: flags[4] === "1",
    isAnswerTail: flags[5] === "1",
    dividerOnly: flags[6] === "1",
    continuedBySteer: flags[7] === "1",
    anchorUserIndex: Number(anchorUserIndex),
    turnKey: rest.join("|"),
  };
}

/**
 * TurnSlot 的呈现分支（纯函数，单测锁住顺序）：分支顺序是行为的一部分——
 * 「轮末拆分」必须先于「整条渲染」，否则已结束的轮末（isTurnEnd 恒真）会被
 * 当成流式整条渲染；「运行中强制展开」必须先于普通折叠，否则跑着的长轮
 * 只剩最后一块可见。
 *
 *  - summary：轮首，正文 + 工作摘要行
 *  - split：轮末/答案尾，过程面（可收起）+ 回答面（常显）——**流式中也是这一
 *    面**，只是过程面强制展开：结构在「跑」与「跑完」之间不变，轮末只换面板
 *    开合，答案面不重挂（不重解析 markdown、不重建操作栏/产物卡）
 *  - full：压缩分隔线（横幅是那段唯一的进度反馈）/ 编辑中 / 并入续段轮首
 *  - forced：本轮仍在跑，过程恒展开（不受折叠态影响）
 *  - collapsible：普通过程消息（含工具成图），跟随折叠态
 */
export type TurnSlotPresentation =
  | "summary"
  | "split"
  | "full"
  | "forced"
  | "collapsible";

export function resolveTurnSlotPresentation(
  slot: TurnSlotInfo,
  ctx: { isEditing: boolean; threadRunning: boolean },
): TurnSlotPresentation {
  if (slot.isTurnStart) {
    // 并入续段：轮首只渲染 user 气泡，不插「本轮过程」摘要行——两条连续
    // 「已并入」user 气泡应相邻，摘要归真正有回复的下一轮。
    return slot.continuedBySteer ? "full" : "summary";
  }
  // 轮末从流式第一帧起就走两面结构：轮结束时只是把过程面板从「强制展开」
  // 换成「按用户开合」，答案面原地不动。此前流式走 full、结束切 split，等于
  // 把答案面整棵重挂一遍（markdown 重解析 + 操作栏/产物卡重建 + 高度突变）。
  if (
    (slot.isTurnEnd || slot.isAnswerTail) &&
    !slot.dividerOnly &&
    !ctx.isEditing
  ) {
    return "split";
  }
  // 纯分隔线消息在压缩进行中也要整条渲染：横幅是那段唯一的进度反馈
  const streamingDividerEnd =
    slot.isTurnEnd &&
    slot.dividerOnly &&
    (slot.turnRunning || (slot.isLastTurn && ctx.threadRunning));
  if (streamingDividerEnd || ctx.isEditing) return "full";
  if (slot.turnRunning || (slot.isLastTurn && ctx.threadRunning)) {
    return "forced";
  }
  return "collapsible";
}

/**
 * 本轮触发 user 消息的稳定投影 id（pi-msg:<seq>）；开场段/越界返回 ""。
 * 检查点卡/产物卡的锚点匹配用：数组下标会随 compaction/model-change 分隔线
 * 插入、截断漂移，id 跨列表结构变化稳定。
 */
export function turnAnchorUserId(
  messages: readonly ThreadMessage[],
  slot: Pick<TurnSlotInfo, "anchorUserIndex">,
): string {
  if (slot.anchorUserIndex < 0) return "";
  return String(messages[slot.anchorUserIndex]?.id ?? "");
}

/**
 * 折叠轮的「过程叙述」正文集合（折叠面的切分，纯函数便于单测）。
 *
 * 为什么要切：一轮（= 一次 loop）在投影侧被合并成**一条**消息，消息里夹着
 * 每一步的叙述正文（"换个词搜一下" 这类过程记录，见 messageProjection 的
 * 合并语义）。收起一轮时该收的是整个过程——叙述正文与工具行、思考一样归过程面，
 * 最外层只留**最后一次动手（工具调用 / 思考）之后的正文**，也就是最终回答；
 * 不切的话收起态会摊出一墙过程叙述（真实回归：一轮 22 步留下 15 段叙述）。
 *
 * 兜底：最后一次动手之后没有正文（用户手动中断、停在工具调用上）时退回
 * 「最后一次开口说的话」——被中断的轮也该看得见它停在哪句话上，而不是收起成
 * 一行空白。「回答」为空的极端情况（整轮没写过正文）返回空集合，收起后只剩
 * 工作摘要行。
 *
 * 返回按对象身份匹配的集合：渲染回调拿不到 part 下标（GroupedParts 只给 part
 * 本身），而库里 text part 的 state 对象与 message.parts[i] 是同一个引用
 * （part client 的浅记忆化 subject），按身份判是 O(1) 且无下标扫描。
 * 认不出（身份不成立）时集合为空 ⇒ 正文全部留在答案面，退回改动前的行为：
 * 宁可不折叠，不吞正文。
 *
 * `fallback`（默认开）：最后一次动手之后没有正文时，「最后一次开口说的话」算
 * 回答——中断的轮也该看得见它停在哪句话上。**流式中必须关掉**：轮末从流式
 * 第一帧起就是 process/answer 两面结构（见 resolveTurnSlotPresentation），
 * 而答案面排在过程面之后，兜底会把最后一段过程叙述判成回答、让它从工具行
 * 上方跳到下方（交错顺序被重排）。流式里没有「回答」就是没有，过程面收着
 * 叙述即可；轮结束后（含中断）再由兜底定案。
 */
export function collectProcessTexts(
  parts: readonly { type?: string; text?: string }[],
  options: { fallback?: boolean } = {},
): WeakSet<object> {
  const fallback = options.fallback ?? true;
  // 「有内容的正文」才算数：投影会留下只有空白的 text part（工具间隙的换行），
  // 拿它当回答会让收起态看起来是空的
  const hasText = (part: { type?: string; text?: string } | undefined) =>
    part?.type === "text" && (part.text ?? "").trim().length > 0;
  // 最后一次「动手」的位置：工具调用与思考都算，与过程面的呈现口径一致
  let lastWork = -1;
  for (let i = 0; i < parts.length; i++) {
    const type = parts[i]?.type;
    if (type === "tool-call" || type === "reasoning") lastWork = i;
  }
  let answerFrom = lastWork + 1;
  let hasAnswerText = false;
  for (let i = answerFrom; i < parts.length; i++) {
    if (hasText(parts[i])) {
      hasAnswerText = true;
      break;
    }
  }
  if (!hasAnswerText && fallback) {
    let lastText = -1;
    for (let i = 0; i < parts.length; i++) {
      if (hasText(parts[i])) lastText = i;
    }
    answerFrom = lastText >= 0 ? lastText : parts.length;
  }

  const processTexts = new WeakSet<object>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part?.type !== "text") continue;
    // 界外的正文（更早的叙述）+ 只有空白的正文都归过程面：空白渲染不出内容，
    // 别占着答案面的位置
    if (i < answerFrom || !hasText(part)) processTexts.add(part);
  }
  return processTexts;
}

/**
 * 消息是否带「过程面」内容：工具调用 / 思考 / 非答案的 data part（成图、压缩线、
 * 模型切换线、扩展块）。答案面只认正文与错误占位，其余都归过程面。
 *
 * 两个用途：轮末拆分时决定要不要套过程面板（纯文本回答套了就是一块空面板），
 * 以及决定运行指示器（GroupedParts 注入的合成 part）落在哪一面。
 */
export function hasProcessContent(
  parts: readonly { type?: string; name?: string }[],
): boolean {
  for (const part of parts) {
    if (part.type === "tool-call" || part.type === "reasoning") return true;
    if (part.type === "data" && part.name !== "errorAttribution") return true;
  }
  return false;
}

/**
 * 本轮全部 assistant 消息的 parts（按顺序摊平），引用按 messages 数组身份
 * 缓存——折叠轮里轮中消息不挂载，产物卡/检查点这类「交付物」统一挂到轮末，
 * 需要按本轮整体取数据。
 */
const turnPartsCache = new WeakMap<
  readonly ThreadMessage[],
  Map<string, ThreadAssistantMessage["content"]>
>();

export function getTurnParts(
  messages: readonly ThreadMessage[],
  turnKey: string,
): ThreadAssistantMessage["content"] {
  let byKey = turnPartsCache.get(messages);
  if (!byKey) {
    byKey = new Map();
    turnPartsCache.set(messages, byKey);
  }
  const cached = byKey.get(turnKey);
  if (cached) return cached;
  const turn = getTurnIndex(messages).turnByKey.get(turnKey);
  const parts: ThreadAssistantMessagePart[] = [];
  if (turn) {
    for (let i = turn.start; i < turn.end; i++) {
      const message = messages[i];
      if (message.role !== "assistant") continue;
      parts.push(...message.content);
    }
  }
  const frozen: ThreadAssistantMessage["content"] = parts;
  byKey.set(turnKey, frozen);
  return frozen;
}

/** 轮内任一 assistant 切块挂着 requires-action（审批/提问）：AgentReviewSummary
 *  的 gate 不能只看当前消息——长轮会被投影切成多条，审批卡可能落在别的切块，
 *  只看当前消息会在整轮真正暂停时提前出结论卡。 */
export function turnHasPendingAction(
  messages: readonly ThreadMessage[],
  turnKey: string,
): boolean {
  const turn = getTurnIndex(messages).turnByKey.get(turnKey);
  if (!turn) return false;
  for (let i = turn.start; i < turn.end; i += 1) {
    const status = (messages[i] as { status?: { type?: string } }).status;
    if (status?.type === "requires-action") return true;
  }
  return false;
}

/** 摘要行需要展示的轮次数据（只在真正渲染摘要行时提取，不进流式选择器） */
export type TurnSummary = {
  /** 本轮消息条数 */
  messageCount: number;
  /** 本轮是否有「可收起的过程」：轮中消息，或轮末消息里除正文/压缩线之外的 part
   *  （工具、思考、data）——没有过程时摘要行是空开关，不占位 */
  hasProcess: boolean;
  /** 可收起过程块数（轮内 tool-call + reasoning part 数）：无耗时时摘要行显示它。
   *  旧口径「轮中消息数 + 轮末是否有过程」在新投影链路失效——一轮的
   *  assistant+toolResult 全合并进一条消息，轮内恒 2 条，计数恒等于 1。 */
  collapsedCount: number;
  /** 工具调用次数 */
  toolCount: number;
  /** 改动到的不同文件数（edit/write 的 file_path 去重） */
  fileCount: number;
  /** 用户提问全文（渲染时截断） */
  userText: string;
  /** 末条 assistant 消息的正文（渲染时截断） */
  answerText: string;
  hasAssistant: boolean;
  /** 本轮 assistant 是否已经出现实质内容（text/reasoning/tool-call）。
   *  首 token 前（连接中/空占位）为 false：摘要行不占位，避免两个 loading */
  hasContent: boolean;
  /** 本轮最后一条 assistant 消息的结束时刻（ms）；仅本轮直播结束后才有 */
  timingEnd: number | null;
  /** 轮首消息的时间戳（ms）：台账缺 start 时算耗时的兜底开始时刻 */
  timingStart: number | null;
  /** 并入续段的耗时作用域（链首轮键）；非续段为空串 */
  timingKey: string;
  /** 下一轮是并入续段：本段是任务中间段，不显示完成耗时 */
  followedBySteer: boolean;
};

/** 消息时间戳 → epoch ms；Date 与字符串两种形态都要认（见 artifacts.ts）。
 *  投影在消息缺 timestamp 时给的是 `new Date(0)`（messageProjection 的
 *  createdAtOf），1970 与「真的没有时间」无法区分：拿来当耗时起点会得到
 *  几十万小时的荒谬读数、当终点又会算出 0 而被判成「算不出」。所以低于
 *  2000 年的一律按缺失处理。 */
const EPOCH_FLOOR = Date.UTC(2000, 0, 1);

function toEpoch(raw: unknown): number {
  const ms =
    raw instanceof Date
      ? raw.getTime()
      : typeof raw === "string"
        ? Date.parse(raw)
        : Number.NaN;
  return Number.isFinite(ms) && ms >= EPOCH_FLOOR ? ms : Number.NaN;
}

/**
 * 打包成字符串选择器（同 ToolGroupSection 的用法）：值不变时 Object.is
 * 相等，流式期间摘要头不会因新对象身份反复重渲。按轮次键查找（不用下标：
 * 往上翻历史 prepend 后下标会漂移）。
 */
export function packTurnSummary(messages: readonly ThreadMessage[], turnKey: string): string {
  const turn = getTurnIndex(messages).turnByKey.get(turnKey);
  if (!turn) return "";
  let toolCount = 0;
  let processParts = 0;
  let userText = "";
  let answerText = "";
  let hasAssistant = false;
  let hasContent = false;
  let timingEnd: number | null = null;
  // 台账缺 start（首条内容出现前就结束、或旧转录）时用轮首消息的时间戳兜底，
  // 否则中断/快速轮永远算不出时长，只能显示「本轮过程」。
  // 并入续段用链首（timingKey）的时间戳：时间跨并入段累计，不从并入那刻重算。
  const timingKey =
    turn.timingKey && turn.timingKey !== turn.key ? turn.timingKey : "";
  const timingAnchor =
    (timingKey ? getTurnIndex(messages).turnByKey.get(timingKey) : undefined) ??
    turn;
  const firstTs = toEpoch(messages[timingAnchor.start]?.createdAt);
  const timingStart = Number.isFinite(firstTs) ? firstTs : null;
  const files = new Set<string>();

  for (let i = turn.start; i < turn.end; i++) {
    const message = messages[i];
    if (message.role === "user") {
      if (!userText) {
        const text = message.content.find((p) => p.type === "text");
        userText = text?.type === "text" ? text.text.slice(0, 400) : "";
      }
      continue;
    }
    if (message.role !== "assistant") continue;
    hasAssistant = true;
    // data-only 的压缩/模型切换分隔线不算「开始回复」
    if (message.content.some((part) => part.type !== "data")) hasContent = true;
    for (const part of message.content) {
      if (part.type === "reasoning") {
        processParts += 1;
        continue;
      }
      if (part.type !== "tool-call") continue;
      processParts += 1;
      toolCount += 1;
      if (part.toolName === "edit" || part.toolName === "write") {
        const path = toolFilePath(part.args);
        if (path) files.add(path);
      }
    }
    const timing = message.metadata?.timing;
    if (timing?.totalStreamTime !== undefined) {
      timingEnd = timing.streamStartTime + timing.totalStreamTime;
    } else {
      // 框架没 finalize（手动停止/中断/旧转录）时用轮内最后一条消息的时间戳
      // 兜底：这类轮此前恒显示「本轮过程」而不是「已工作 X」——转录里的开始
      // 时刻早就在台账里，缺的只是结束时刻。（运行中的轮由
      // computeTurnDurationMs 直接返回 undefined，不会被这里的临时值影响）
      // createdAt 在部分路径上是字符串（见 artifacts.ts 的同字段处理），两种
      // 形态都要认，否则兜底会被静默跳过。
      const ts = toEpoch(message.createdAt);
      if (Number.isFinite(ts)) {
        timingEnd = timingEnd === null ? ts : Math.max(timingEnd, ts);
      }
    }
    // 末条（含 streaming 中的最新文本）作回答摘要
    for (let j = message.content.length - 1; j >= 0; j--) {
      const part = message.content[j];
      if (part.type === "text" && part.text.trim()) {
        answerText = part.text.slice(0, 400);
        break;
      }
    }
  }

  // 过程面判定：只算「折叠后真会消失」的内容。
  // 旧口径是消息数 > 2（user + 至少两条 assistant），但模型切换线、空消息
  // 也会被数进去——一轮只报了 400、后面跟一条「已切换到 X」分隔线时，摘要行
  // 就自称「本轮过程」，点开却是空白（错误卡归答案面、切换线常显）。
  let hasProcess = false;
  const answerTail = turn.answerTail;
  if (answerTail >= 0) {
    // 答案尾：正文留在答案面，工具/思考/成图才随过程收起
    hasProcess = messages[answerTail]!.content.some(isProcessPart);
  }
  if (!hasProcess) {
    const endIndex = turn.end - 1;
    for (let i = turn.start + 1; i < turn.end; i++) {
      if (i === answerTail) continue;
      // 没有答案尾时，轮末那条留给下面的旧口径判（纯压缩分隔线不撑开关）
      if (answerTail < 0 && i === endIndex) continue;
      const message = messages[i];
      if (message.role !== "assistant") continue;
      // 渲染不出东西的轮中消息（空消息 / 只剩切换线、兜底块）撑不起开关；
      // 错误态例外：空 content 也会画错误卡，展开是看得见的
      if (!hasVisiblePart(message) && message.status?.type !== "incomplete") {
        continue;
      }
      hasProcess = true;
      break;
    }
  }
  if (!hasProcess && answerTail < 0) {
    // 没有答案尾（崩溃轮 / 纯分隔线轮）：只看轮末，口径同旧实现——除正文、
    // 压缩横幅、错误占位外还有 part 才算有过程
    const endMessage = messages[turn.end - 1];
    hasProcess = endMessage !== undefined && endMessage.content.some(isProcessPart);
  }
  // 过程块口径（tool-call + reasoning）：消息数口径在新投影链路恒 1，见类型注释
  const collapsedCount = processParts;

  return [
    turn.end - turn.start,
    hasProcess ? 1 : 0,
    collapsedCount,
    toolCount,
    files.size,
    timingEnd ?? -1,
    hasAssistant ? 1 : 0,
    hasContent ? 1 : 0,
    userText,
    answerText,
    // 追加在末尾：中途插入会让 parseTurnSummary 的既有下标全部错位
    timingStart ?? -1,
    timingKey,
    turn.followedBySteer === true ? 1 : 0,
  ].join("\u0000");
}

/**
 * 直播耗时打点的作用域：最后一段 UI 轮的 timingKey（并入链首）+ 是否在跑 +
 * 链上 assistant 实质内容条数。返回 `key|live|count`（字符串选择器，流式时
 * 值不变就不重渲）。并入续段沿用链首键，计时不重置。
 */
export function packTurnTimingScope(
  messages: readonly ThreadMessage[],
  threadRunning: boolean,
): string {
  const index = getTurnIndex(messages);
  const last = index.turns.at(-1);
  if (!last) return "";
  const key = last.timingKey ?? last.key;
  const root = index.turnByKey.get(key) ?? last;
  const live = last.running || threadRunning;
  let contentCount = 0;
  for (let i = root.start; i < last.end; i++) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    if (message.content.some((part) => part.type !== "data")) contentCount += 1;
  }
  return `${key}|${live ? 1 : 0}|${contentCount}`;
}

export function parseTurnSummary(packed: string): TurnSummary {
  const [
    messageCount,
    hasProcess,
    collapsedCount,
    toolCount,
    fileCount,
    timingEnd,
    hasAssistant,
    hasContent,
    userText,
    answerText,
    timingStart,
    timingKey,
    followedBySteer,
  ] = packed.split("\u0000");
  return {
    messageCount: Number(messageCount) || 0,
    hasProcess: hasProcess === "1",
    collapsedCount: Number(collapsedCount) || 0,
    toolCount: Number(toolCount) || 0,
    fileCount: Number(fileCount) || 0,
    timingEnd: Number(timingEnd) >= 0 ? Number(timingEnd) : null,
    hasAssistant: hasAssistant === "1",
    hasContent: hasContent === "1",
    userText: userText ?? "",
    answerText: answerText ?? "",
    timingStart: Number(timingStart) >= 0 ? Number(timingStart) : null,
    timingKey: timingKey ?? "",
    followedBySteer: followedBySteer === "1",
  };
}
