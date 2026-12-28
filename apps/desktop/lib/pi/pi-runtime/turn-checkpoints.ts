// 本地新增（react-pi 迁移缺口2·检查点卡接回）：旧链路 pi-transport 的
// postTransform 管线在 start chunk 打影子仓库快照、finish/error 结算检查点卡
// （git 集成 M2）。新链路没有 per-request 流，改挂全局事件通道：
// DesktopPiClient 在 agent_start / agent_end 帧上调本模块的 begin/settle。
//
// 锚点语义（与旧链路 messages.indexOf(lastUser) 对齐）：anchorIndex = 触发本轮
// 的 user 消息在渲染列表中的下标。渲染列表 = 转录的投影（assistant+toolResult
// 会合并成一条、隐藏 custom 不占位），不是转录下标——所以用与 UI 同一个投影
// 函数对「转录前缀（截至触发 user 消息）」投影一次，末项下标即锚点。
// ⚠ agent_start 早于本轮 user 行落盘（core 先 emit agent_start 再 message_end
// →persist），begin 快照可能缺触发行、锚到上一轮。因此锚点在 settle 重算：
// begin 只记 baselineLastSeq（快照内最大 seq）与 triggerSeq（快照末条恰为
// 本轮 user 行时的 seq），settle 按它们在最新转录里重定位（见 resolveTurnAnchor），
// 并产出稳定 anchorMessageId（pi-msg:<seq>）——渲染端优先按 id 匹配，
// compaction/model-change 分隔线插入、截断导致的下标漂移不再影响锚点。
//
// 刷新重挂桥（saveRunHash/loadRunHash，sessionStorage）：begin 打完快照即把
// {cwd, hash, 锚点} 落盘；页面刷新后新实例错过 agent_start，settle 时台账
// 无条目则从桥上恢复补结算。begin 会先作废桥上残留（新 run 不能复用上轮基线）。
import { gitCheckpointCreate, gitCheckpointDiff } from "@/lib/git/git";
import { refreshGitStatus } from "@/lib/git/git-status";
import {
  clearRunCheckpointsForSession,
  loadRunHash,
  pushRunCheckpoint,
  saveRunHash,
} from "@/lib/pi/pi-checkpoints";
import { clearTurnShotsForSession } from "@/lib/pi/pi-turn-shots";
import {
  fetchTurnEditStatus,
  isPrimaryTurnEdit,
  type TurnEditMap,
  type TurnEditStatus,
} from "@/lib/pi/pi-edits";

/** 归一化本轮全部段 turnId（去重、保序；turnId 为空时返回空数组） */
export function mergeTurnIds(
  ...lists: readonly (readonly (string | null | undefined)[])[]
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const id of list) {
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** 按一组 turnId 查询并合并所有权清单（任一段失败不拖垮其它段的归属证据） */
export async function mergeOwnershipForTurns(
  query: (
    sessionId: string,
    cwd: string,
    turnId: string | null,
  ) => Promise<TurnEditStatus> | TurnEditStatus | undefined,
  sessionId: string,
  cwd: string,
  turnIds: readonly string[],
): Promise<TurnEditStatus> {
  const ids = mergeTurnIds(turnIds);
  if (ids.length === 0) return { edits: new Map(), shared: false };
  const results = await Promise.all(
    ids.map((id) => Promise.resolve(query(sessionId, cwd, id)).catch(() => null)),
  );
  const edits: TurnEditMap = new Map();
  let shared = false;
  for (const res of results) {
    if (!res) continue;
    // queryFailed 的 shared 是 RPC 超时兜底，不是真实并发：某一段查询抖一下
    // 不能把整轮翻成 shared 把 bash/脚本改动全部藏掉
    if (res.shared && !res.queryFailed) shared = true;
    for (const [key, edit] of res.edits) edits.set(key, edit);
  }
  return { edits, shared };
}
import { getWorkspace } from "@/lib/workspace/workspace-store";
import { projectPiThreadMessages } from "./runtime/messageProjection";
import type { PiAgentMessage, PiThreadSnapshot } from "./types";

/** 依赖注入面：真实实现走 git/检查点 store/工作区 store，测试换假件 */
export interface TurnCheckpointDeps {
  now(): number;
  create(cwd: string, tag: string): Promise<string | null>;
  diff(
    cwd: string,
    hash: string,
    opts?: { paths?: readonly string[]; snapshot?: boolean; toHash?: string },
  ): Promise<{
    files: {
      path?: string;
      oldPath?: string | null;
      added: number;
      removed: number;
    }[];
    /** 文件清单被截断：未列出的文件不可归因，整轮撤销必须 fail closed */
    truncated?: boolean;
  } | null>;
  refreshStatus(cwd: string): void;
  resolveCwd(snapshot: PiThreadSnapshot): string | null;
  /** 无目录会话的任务目录兜底：<task-workspace>/<sessionId>（与 usePanelCwd
   *  第三级同源）。begin/settle 时快照 metadata 常缺 workspacePath（任务目录
   *  形态的首轮），ownership 查询（checkpoint_status）的 cwd 必须与 manifest
   *  cwd（sidecar 的 taskSessionCwd）一致，否则整条结算链静默空转。 */
  resolveTaskSessionCwd?(sessionId: string): Promise<string | null>;
  fetchSnapshot(sessionId: string): Promise<PiThreadSnapshot | undefined>;
  saveHash: typeof saveRunHash;
  loadHash: typeof loadRunHash;
  push: typeof pushRunCheckpoint;
  /** 条目所有权层：本轮逐文件编辑 + shared（同工作区并发）判定。
   *  可选——旧测试假件/旧链路缺它时按 legacy 全仓 diff 结算。 */
  turnStatus?(
    sessionId: string,
    cwd: string,
    turnId: string | null,
  ): Promise<TurnEditStatus>;
  /** 影子仓库没有改动（或快照失败）时，从条目所有权层取本轮全部编辑聚合；
   *  主根/附加根都算——gitignored 文件的编辑只在所有权层里可见。 */
  editsSummary(
    sessionId: string,
    cwd: string,
    turnId: string | null,
  ): Promise<{ files: number; added: number; removed: number } | null>;
  /** settle 尾检：diff 完成后、冻结 paths 前再查一次同工作区并发。
   *  sinceMs = 本轮 turn 起点（续段用首段起点）：把「整段落在本轮期间、
   *  settle 前已结束」的跨进程短命租约也算并发。
   *  可选——旧测试假件缺它时跳过（只依赖 settle 开头的 turnStatus 判定）。 */
  recheckShared?(
    sessionId: string,
    cwd: string,
    turnId: string | null,
    sinceMs: number,
  ): Promise<boolean>;
}

/** 一轮全部逐文件编辑的聚合（主根 + 附加根，按 root+rel 去重） */
export function editsSummaryOf(
  edits: TurnEditMap,
): { files: number; added: number; removed: number } | null {
  let files = 0;
  let added = 0;
  let removed = 0;
  const seen = new Set<string>();
  for (const edit of edits.values()) {
    const key = `${edit.root ?? ""}\u0000${edit.rel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    files += 1;
    if (edit.additions > 0) added += edit.additions;
    if (edit.deletions > 0) removed += edit.deletions;
  }
  return files > 0 ? { files, added, removed } : null;
}

/** 结算时定格的归属文件清单（含改名旧路径）：后续按它过滤 diff/产物，
 *  同工作区其它会话在结算之后改/新增的文件不会混进本轮卡片。 */
function settlePathList(
  files: readonly { path?: string; oldPath?: string | null }[],
): string[] {
  const out = new Set<string>();
  for (const file of files) {
    if (file.path) out.add(file.path);
    if (file.oldPath) out.add(file.oldPath);
  }
  return [...out];
}

export const defaultTurnCheckpointDeps = (): TurnCheckpointDeps => ({
  now: () => Date.now(),
  create: (cwd, tag) => gitCheckpointCreate(cwd, tag),
  diff: (cwd, hash, opts) => gitCheckpointDiff(cwd, hash, opts),
  refreshStatus: (cwd) => refreshGitStatus(cwd),
  resolveCwd: (snapshot) => snapshot.metadata.workspacePath ?? getWorkspace(),
  resolveTaskSessionCwd: async () => null,
  fetchSnapshot: async () => undefined, // 由 DesktopPiClient 注入自有快照通道
  saveHash: saveRunHash,
  loadHash: loadRunHash,
  push: pushRunCheckpoint,
  turnStatus: (sessionId, cwd, turnId) =>
    fetchTurnEditStatus(sessionId, cwd, turnId),
  editsSummary: async (sessionId, cwd, turnId) => {
    const status = await fetchTurnEditStatus(sessionId, cwd, turnId);
    return editsSummaryOf(status.edits);
  },
  recheckShared: async (sessionId, cwd, turnId, sinceMs) => {
    const status = await fetchTurnEditStatus(sessionId, cwd, turnId, sinceMs);
    // 查询失败（queryFailed）不据此把整轮翻 shared：非 shared 下未归属 bash 改动本就已进
    // unattributedPaths 禁用整轮撤销，真并发由成功返回的 shared 负责判定。
    return status.shared === true && !status.queryFailed;
  },
});

/**
 * 触发本轮的 user 消息的渲染列表下标；转录里没有 user 消息（罕见）返回 null
 * （卡片兜底渲染在列表末尾，与旧链路 anchorIndex=null 同语义）。
 */
export const renderedIndexOfLastUser = (
  messages: readonly PiAgentMessage[],
): number | null => {
  let last = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "user") last = i;
  }
  return renderedIndexOfUserAt(messages, last);
};

/**
 * 渲染列表里第 targetIndex 条消息的下标（投影前缀口径，与 UI 同一投影函数）。
 * targetIndex 非法或不是 user 行返回 null。检查点 anchor 的唯一换算出口：
 * begin（旧行为）与 settle（重算）共用，保证两端口径一致。
 */
export const renderedIndexOfUserAt = (
  messages: readonly PiAgentMessage[],
  targetIndex: number,
): number | null => {
  if (targetIndex < 0 || targetIndex >= messages.length) return null;
  if (messages[targetIndex]?.role !== "user") return null;
  const projected = projectPiThreadMessages({
    messages: messages.slice(0, targetIndex + 1),
    toolExecutions: {},
    runStatus: "idle",
    hostUiRequests: [],
  });
  return projected.length - 1;
};

/** 转录行 __seq（sidecar 快照透传；在飞行没有） */
const seqOfMessage = (message: PiAgentMessage): number | undefined => {
  const seq = (message as { __seq?: unknown }).__seq;
  return typeof seq === "number" ? seq : undefined;
};

const maxTranscriptSeq = (messages: readonly PiAgentMessage[]): number | null => {
  let max: number | null = null;
  for (const message of messages) {
    const seq = seqOfMessage(message);
    if (seq !== undefined && (max === null || seq > max)) max = seq;
  }
  return max;
};

/**
 * settle 时重算本轮触发 user 行的锚点。begin 的 anchor 在 agent_start 算，而
 * agent_start 早于本轮 user 行落盘（core 先 emit agent_start 再 message_end→
 * persist），begin 快照可能缺触发行、锚到上一轮。settle 时转录必已含触发行：
 *  1. begin 快照末条就是本轮 user 行（已落盘带 seq）→ 按 seq 精确重定位，
 *     compaction/model-change 分隔线插入导致的下标漂移也一并修正；
 *  2. 否则触发行在 begin 之后才落盘 → 取 baseline 之后**第一条** user 行
 *     （steer/并入注入行晚于触发行落盘，不会抢锚）；
 *  3. 兜底：触发行是隐藏行（goal 续跑的内部注入，快照按前缀过滤）时 1/2 都
 *     找不到——整段 goal 在渲染列表里同属一个轮，锚 = 最后一条可见 user 行。
 * 定位不到（快照里没有任何 user 行）返回 null，调用方回落 begin 值。
 */
const resolveTurnAnchor = (
  messages: readonly PiAgentMessage[],
  run: { triggerSeq: number | null; baselineLastSeq: number | null },
): { anchorIndex: number; anchorMessageId: string | undefined } | null => {
  let target = -1;
  if (run.triggerSeq !== null) {
    target = messages.findIndex(
      (message) => message.role === "user" && seqOfMessage(message) === run.triggerSeq,
    );
  }
  const baseline = run.baselineLastSeq;
  if (target < 0 && baseline !== null) {
    target = messages.findIndex((message) => {
      if (message.role !== "user") return false;
      const seq = seqOfMessage(message);
      return seq !== undefined && seq > baseline;
    });
  }
  if (target < 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") {
        target = i;
        break;
      }
    }
  }
  if (target < 0) return null;
  const anchorIndex = renderedIndexOfUserAt(messages, target);
  if (anchorIndex === null) return null;
  const seq = seqOfMessage(messages[target]);
  return {
    anchorIndex,
    anchorMessageId: seq !== undefined ? `pi-msg:${seq}` : undefined,
  };
};

/** 一轮的检查点在飞台账：promise 由 begin 同步登记（去重与 settle 等待都靠它） */
type RunCp = {
  promise: Promise<string | null>;
  /** 快照拉到后才回填；settle 在 promise 落定后读取，必已就绪 */
  cwd: string;
  anchor: number | null;
  /**
   * begin 快照末条是本轮 user 行时记录的转录 seq：该行就是触发行（user 行落盘
   * 后、assistant 响应前不会有别的行），settle 可按它精确重定位。
   */
  triggerSeq: number | null;
  /** begin 快照里已落盘的最大转录 seq：触发行晚于 begin 落盘时，settle 取
   *  baseline 之后第一条 user 行定位触发行。 */
  baselineLastSeq: number | null;
  /** 触发本轮的 prompt requestId（条目所有权层查询键；可为 null——老调用方） */
  turnId: string | null;
  /** 本轮开始时间（begin 时刻）：settle 尾检用它识别整段落在本轮期间的
   *  跨进程短命轮次，而不是只看 settle 起点。 */
  startedAt: number;
};

/**
 * 当前渲染轮的检查点基线：同一渲染轮的续段（goal 续跑等触发行被隐藏的形态）
 * 复用首段基线做 diff，卡片内容相对本轮起点累计；新渲染轮（可见 user 行开轮）
 * 覆写基线。
 *
 * 为什么在 settle 比对而不是 begin：agent_start 时"goal 续跑"与"委派 resume"
 * 的快照形态完全一致（两者的触发 user 行都还没落盘），begin 无法区分；settle
 * 时转录已完备——锚点解析落在本轮触发行上，与上一段锚 id 相同即同渲染轮。
 */
type TurnBase = {
  /** 首段 run 的影子仓库快照 hash：同轮续段 diff 的基线（累计口径） */
  hash: string;
  cwd: string;
  /** 渲染轮触发 user 行的稳定 id（pi-msg:<seq>）；settle 解析后回写 */
  anchorMessageId?: string;
  /** 渲染轮起点：跨进程短命轮次的归属区间从这里算（续段沿用首段） */
  startedAt: number;
  /** 同轮各续段累计的归属路径（shared 作用域用；非 shared 不筛） */
  ownPaths?: string[];
  /** 同一渲染轮已结算各段的 prompt requestId（所有权记录按各段 turnId 分桶存储） */
  turnIds?: string[];
};

/** agent_start → 打快照 / agent_end → diff+落卡（全局观察者，缺口2） */
export class TurnCheckpointTracker {
  private readonly runs = new Map<string, RunCp>();
  /** 当前渲染轮基线（见 TurnBase）：同轮续段累计 diff，新轮覆写 */
  private readonly turnBase = new Map<string, TurnBase>();
  private readonly deps: TurnCheckpointDeps;

  constructor(depsOverride?: Partial<TurnCheckpointDeps>) {
    this.deps = { ...defaultTurnCheckpointDeps(), ...depsOverride };
  }

  /** turn 真正开始（旧链路 start chunk 同机）：影子仓库快照，失败绝不阻断对话 */
  begin(sessionId: string, turnId: string | null = null): void {
    // 同 run 重复 agent_start（重试重放/合帧）不重打——新快照会漏掉
    // 「首次 agent_start → 重复帧」之间的改动
    if (this.runs.has(sessionId)) return;
    // 两段赋值：promise 的 async 链内要回填 entry.cwd/anchor（链体只会在
    // 赋值完成后才真正执行，同步块内无观察窗口）
    const entry: RunCp = {
      cwd: "",
      anchor: null,
      triggerSeq: null,
      baselineLastSeq: null,
      turnId,
      startedAt: this.deps.now(),
      promise: Promise.resolve(null),
    };
    entry.promise = (async () => {
      const snapshot = await this.deps.fetchSnapshot(sessionId);
      if (!snapshot) return null;
      const cwd = this.deps.resolveCwd(snapshot);
      if (!cwd) return null;
      entry.cwd = cwd;
      entry.anchor = renderedIndexOfLastUser(snapshot.messages);
      // 触发行识别 + baseline：agent_start 时本轮 user 行要么已落盘（=快照
      // 末条，带 seq），要么还没落盘（baseline 之后才出现）。settle 据此重算。
      const last = snapshot.messages.at(-1);
      const lastSeq = last && last.role === "user" ? seqOfMessage(last) : undefined;
      entry.triggerSeq = typeof lastSeq === "number" ? lastSeq : null;
      entry.baselineLastSeq = maxTranscriptSeq(snapshot.messages);
      // 桥上残留（上次刷新未结算）作废：agent_start 是新 run，复用会把
      // 上轮基线算进本轮 diff
      this.deps.saveHash(sessionId, null);
      const hash = await this.deps
        .create(cwd, `agent:${sessionId}:${this.deps.now()}`)
        .catch((err) => {
          console.warn("[checkpoint] create failed", String(err));
          return null;
        });
      if (hash) {
        this.deps.saveHash(sessionId, {
          cwd,
          hash,
          anchorIndex: entry.anchor,
          ...(entry.triggerSeq !== null
            ? { anchorMessageId: `pi-msg:${entry.triggerSeq}` }
            : {}),
          ...(turnId ? { turnId } : {}),
        });
      }
      return hash;
    })();
    this.runs.set(sessionId, entry);
    // run 一律留到 settle：begin 时 workspacePath 可能尚未绑定（任务目录会话
    // 的首轮），cwd 拿不到不代表 settle 拿不到——settle 会按结算刻快照补解析
    // （见 settle 开头）；解析不了时 settle 自行干净退出，不留垃圾条目。
  }

  /** run 结束（含 aborted/error：半途改动也需要 keep/revert 出口）：
   *  diff 快照→当前，有改动才落检查点条目；fire-and-forget */
  settle(sessionId: string): void {
    const run = this.runs.get(sessionId);
    this.runs.delete(sessionId);
    // 复用路径（刷新重挂）先读后清；同步清桥对齐旧链路 settleCheckpoint 的结算刻
    const persisted = run ? null : this.deps.loadHash(sessionId);
    this.deps.saveHash(sessionId, null);
    if (!run && !persisted) return;
    // 供 async 闭包消费（TS 跨闭包不收窄，先落本地量）
    const reuse = run ? null : persisted;
    /** 刷新/重启后补结算：错过本轮 start/end，after 快照不可信（可能含停机期间
     *  别的会话写入）——只信 ownership 的逐文件记录，卡片降级。 */
    const isReattach = !run;
    void (async () => {
      let hash: string | null;
      let cwd: string;
      let anchor: number | null;
      let anchorMessageId: string | undefined;
      let turnId: string | null;
      /** 同渲染轮此前续段已上报的归属路径（shared 作用域累计用） */
      let cumulativePaths: string[] = [];
      /** 同一渲染轮此前各续段的 requestId（多段 goal 续跑各自的 ownership 分桶） */
      let priorTurnIds: string[] = [];
      /** 本段对应的渲染轮基线（结算末尾回写 ownPaths，供后续续段累计） */
      let turnBaseForSettle: TurnBase | undefined;
      /** 本轮 turn 起点（续段沿用首段）：settle 尾检的租约区间从这里算，
       *  覆盖整段落在本轮期间的跨进程短命轮次 */
      let turnStartedAt = 0;
      if (run) {
        hash = await run.promise;
        cwd = run.cwd;
        anchor = run.anchor;
        turnId = run.turnId;
        turnStartedAt = run.startedAt;
        // settle 无条件补拉快照：begin 时 workspacePath 可能尚未绑定（任务目录
        // 会话的首轮，metadata 在转录落盘后才写），run.cwd 为空会让 ownership
        // 查询拿不到 cwd、整条结算链静默断掉（检查点卡与产物卡都没有条目）。
        // 这里按结算刻快照补解析 cwd；锚点重算吃同一份快照，不多拉一次。
        const fresh = await this.deps
          .fetchSnapshot(sessionId)
          .catch(() => undefined);
        if (!cwd && fresh) {
          const resolvedCwd = this.deps.resolveCwd(fresh);
          if (resolvedCwd) cwd = resolvedCwd;
        }
        if (!cwd) {
          // 任务目录兜底：无目录会话的 manifest cwd = sidecar taskSessionCwd，
          // 快照 metadata 不镜像它（见 resolveTaskSessionCwd 注释）。
          const taskDir = await this.deps.resolveTaskSessionCwd?.(sessionId);
          if (taskDir) cwd = taskDir;
        }
        // 锚点重算：begin 的 anchor 在 agent_start 算，可能早于本轮 user 行
        // 落盘而锚到上一轮。settle 时转录必已含触发行，按 begin 记录的
        // triggerSeq / baseline 重定位；定位不到（快照失败等）回落 begin 值。
        if (cwd) {
          const resolved = fresh ? resolveTurnAnchor(fresh.messages, run) : null;
          if (resolved) {
            anchor = resolved.anchorIndex;
            anchorMessageId = resolved.anchorMessageId;
          } else if (run.triggerSeq !== null) {
            anchorMessageId = `pi-msg:${run.triggerSeq}`;
          }
          // 同渲染轮续段（goal 续跑等触发行隐藏的形态）：解析出的锚 id 与
          // 上一段相同 → diff 复用上一段基线，卡片内容相对本轮起点累计，
          // 不再"后段覆盖前段、内容丢失"；新渲染轮（委派 resume / 溢出恢复
          // 以可见 user 行开轮）→ 覆写基线，各轮各卡。
          const base = this.turnBase.get(sessionId);
          const sameTurn =
            resolved?.anchorMessageId !== undefined &&
            base !== undefined &&
            base.cwd === cwd &&
            base.anchorMessageId === resolved.anchorMessageId;
          if (sameTurn && base) {
            hash = base.hash;
            // 同轮续段：shared 作用域要累计前序段的归属路径，否则卡片只显示
            // 最后一段编辑的文件（diff 本身是累计口径）
            cumulativePaths = base.ownPaths ?? [];
            priorTurnIds = base.turnIds ?? [];
            turnStartedAt = base.startedAt;
            turnBaseForSettle = base;
          } else if (resolved && hash) {
            const created: TurnBase = {
              hash,
              cwd,
              ...(anchorMessageId ? { anchorMessageId } : {}),
              startedAt: run.startedAt,
            };
            this.turnBase.set(sessionId, created);
            turnBaseForSettle = created;
          }
        }
      } else if (reuse) {
        hash = reuse.hash;
        cwd = reuse.cwd;
        anchor = reuse.anchorIndex ?? null;
        anchorMessageId = reuse.anchorMessageId ?? undefined;
        turnId = reuse.turnId ?? null;
      } else {
        return;
      }
      // 条目所有权层：本轮结构化编辑（逐文件精确回滚依据）+ shared（同工作区并发）。
      // 同渲染轮多段续跑（goal 续跑等）在 sidecar 里按各自的 requestId 分桶，
      // 必须把此前各段的 turnId 一起查并合并，否则后段结算会丢掉前段的编辑证据。
      const allTurnIds = mergeTurnIds(priorTurnIds, [turnId]);
      const ownership = this.deps.turnStatus
        ? await mergeOwnershipForTurns(
            (sid, dir, id) => this.deps.turnStatus?.(sid, dir, id),
            sessionId,
            cwd,
            allTurnIds,
          )
        : null;
      let shared = ownership?.shared === true;
      const ownPrimaryPaths = ownership
        ? [
            ...new Set(
              [...ownership.edits.values()]
                .filter((edit) => isPrimaryTurnEdit(edit, cwd))
                .map((edit) => edit.rel),
            ),
          ]
        : [];
      // shared 作用域 = 同渲染轮各续段归属路径的并集（非 shared 不筛 diff）
      let scopedPaths = shared
        ? [...new Set([...cumulativePaths, ...ownPrimaryPaths])]
        : [];
      // shared 卡片只列证据路径；非 shared 在无 diff 兜底时退到本轮 write/edit 证据
      const evidencePaths = shared ? scopedPaths : ownPrimaryPaths;
      /** 无影子 diff 可统计时的所有权层聚合兜底（跨全部段 turnId 累加） */
      const fallbackSummary = async (): Promise<{
        files: number;
        added: number;
        removed: number;
      } | null> => {
        if (allTurnIds.length === 0) {
          return this.deps
            .editsSummary(sessionId, cwd, turnId)
            .catch(() => null);
        }
        const summaries = await Promise.all(
          allTurnIds.map((id) =>
            this.deps.editsSummary(sessionId, cwd, id).catch(() => null),
          ),
        );
        let files = 0;
        let added = 0;
        let removed = 0;
        for (const s of summaries) {
          if (!s) continue;
          files += s.files;
          added += s.added;
          removed += s.removed;
        }
        return files > 0 ? { files, added, removed } : null;
      };

      // 影子快照失败（非 git 主目录等）：没有 git diff 基准（无审查/整轮撤销）。
      // 仅主根编辑不落卡——非 git 目录没有 git 改动可看，交付物由产物卡照常
      // 展示（条目缺失时它自己有回退，见 artifact-card；“父目录聚合多个 git
      // 仓库”的布局同样只出产物卡）。仅附加根（项目虚拟目录）的逐文件回滚只有
      // 这里能承载：有非主根编辑时仍落空 hash 卡，只保留逐文件回滚。
      const hasExternalEdits = ownership
        ? [...ownership.edits.values()].some(
            (edit) => !isPrimaryTurnEdit(edit, cwd),
          )
        : false;
      if (!hash) {
        // 无 cwd 的会话不落卡（卡片依赖 cwd 打开/定位文件）。留痕：排查「这轮
        // 为什么没有检查点卡」时的唯一线索（快照失败原因见 git.ts 的归一日志）
        if (!cwd || !hasExternalEdits) {
          console.debug(
            "[checkpoint] no snapshot; skip card",
            sessionId,
            cwd || "(no cwd)",
          );
          return;
        }
        const ext = await fallbackSummary();
        if (!ext) return;
        this.deps.push(
          sessionId,
          { anchorIndex: anchor, anchorMessageId },
          {
            cwd,
            hash: "",
            files: ext.files,
            added: ext.added,
            removed: ext.removed,
            turnId,
            ...(allTurnIds.length > 1 ? { turnIds: allTurnIds } : {}),
            // v2：证据清单即使为空也显式写（读侧不再用 undefined 回退全仓）。
            paths: evidencePaths,
            diffPaths: [],
            unattributedPaths: [],
            version: 2,
            ...(isReattach ? { degraded: true } : {}),
            ...(shared ? { shared: true } : {}),
          },
        );
        return;
      }
      // 共享快照 + 本会话主根没有编辑证据：没有可归因的文件。宁可不显示，
      // 也不把全仓 diff 里别人的改动当成自己的；附加根编辑仍可聚合。
      if (shared && scopedPaths.length === 0) {
        const ext = await fallbackSummary();
        if (!ext) return;
        this.deps.push(
          sessionId,
          { anchorIndex: anchor, anchorMessageId },
          {
            cwd,
            hash: "",
            files: ext.files,
            added: ext.added,
            removed: ext.removed,
            turnId,
            ...(allTurnIds.length > 1 ? { turnIds: allTurnIds } : {}),
            paths: [],
            diffPaths: [],
            unattributedPaths: [],
            version: 2,
            ...(isReattach ? { degraded: true } : {}),
            shared: true,
          },
        );
        return;
      }
      // 刷新重挂：无法证明 after 快照里没有停机期间别的会话写入，直接降级。
      // 只信 ownership 的逐文件记录（write/edit before/after），不做 shadow diff。
      if (isReattach) {
        const ext = await fallbackSummary();
        if (!ext) return;
        this.deps.push(
          sessionId,
          { anchorIndex: anchor, anchorMessageId },
          {
            cwd,
            hash,
            files: ext.files,
            added: ext.added,
            removed: ext.removed,
            turnId,
            ...(allTurnIds.length > 1 ? { turnIds: allTurnIds } : {}),
            paths: evidencePaths,
            diffPaths: [],
            unattributedPaths: [],
            version: 2,
            degraded: true,
            ...(shared ? { shared: true } : {}),
          },
        );
        return;
      }
      this.deps.refreshStatus(cwd);
      // v2：结算刻再打一个 after 快照，读取一律 base → after。
      // 不能再用「base → 当前工作区」：旧卡会把之后同工作区其它会话的改动
      // 也算进这一轮，展开内容还会随时间漂移。
      const afterHash = await this.deps
        .create(cwd, `settle:${sessionId}:${this.deps.now()}`)
        .catch((err) => {
          console.warn("[checkpoint] settle snapshot failed", String(err));
          return null;
        });
      // 共享轮次把 diff 限定到本会话编辑过的路径：卡片内容只碰自己的文件；
      // 非共享轮次保留整仓 diff（bash/脚本兜底），snapshot=true 在结算刻
      // 存档整轮 patch——后续展开列表不再覆盖它。
      let d = await this.deps
        .diff(cwd, hash, {
          ...(shared ? { paths: scopedPaths } : { snapshot: true }),
          ...(afterHash ? { toHash: afterHash } : {}),
        })
        .catch((err) => {
          // 结算失败不弹窗打断对话，但必须留痕：静默吞错会让"卡去哪了"无从排查
          console.warn("[checkpoint] settle diff failed", String(err));
          return null;
        });
      // settle 尾检：turnStatus 查询之后、diff 完成之前，另一个会话/实例
      // 可能已经开跑（尤其跨进程租约覆盖的窗口）。此时整仓 diff 不可归因，
      // 重取本会话证据作用域的 diff 并按 shared 落卡；没有证据就不出卡。
      if (!shared && turnId && this.deps.recheckShared) {
        const nowShared = await this.deps
          .recheckShared(sessionId, cwd, turnId, turnStartedAt)
          .catch(() => true);
        if (nowShared) {
          shared = true;
          scopedPaths = [
            ...new Set([...cumulativePaths, ...ownPrimaryPaths]),
          ];
          ownPrimaryPaths.splice(0, ownPrimaryPaths.length, ...scopedPaths);
          const scoped = await this.deps
            .diff(cwd, hash, {
              paths: scopedPaths,
              ...(afterHash ? { toHash: afterHash } : {}),
            })
            .catch(() => null);
          if (!scoped || scoped.files.length === 0) {
            const ext = await fallbackSummary();
            if (!ext) return;
            this.deps.push(
              sessionId,
              { anchorIndex: anchor, anchorMessageId },
              {
                cwd,
                hash,
                ...(afterHash ? { afterHash } : {}),
                files: ext.files,
                added: ext.added,
                removed: ext.removed,
                turnId,
                ...(allTurnIds.length > 1 ? { turnIds: allTurnIds } : {}),
                paths: [],
                diffPaths: [],
                unattributedPaths: [],
                version: 2,
                degraded: true,
                shared: true,
              },
            );
            return;
          }
          d = scoped;
        }
      }
      // 回写本渲染轮的归属路径与段 turnIds：后续续段（含转 shared）累计本段
      // 已确认的归属与所有权记录桶。
      if (turnBaseForSettle) {
        turnBaseForSettle.ownPaths = shared
          ? [...scopedPaths]
          : [...ownPrimaryPaths];
        turnBaseForSettle.turnIds = allTurnIds;
      }
      // cwd 没有任何改动时，仍可能只改了项目附加根：向条目所有权层取一次
      // 外部编辑聚合。没有外部编辑才真正跳过（避免每轮都出空卡）。
      let files = 0;
      let added = 0;
      let removed = 0;
      let diffPaths: string[] = [];
      let unattributedPaths: string[] = [];
      // v2 归属口径（主流快照结算：Cursor/Cline/Claude Code 同思路）：
      // - 非 shared：以「本轮开始快照 → 结束快照」的工作区 diff 为准。不管文件是
      //   write/edit 直接写的，还是 bash/脚手架/脚本新建或 `git mv` 重命名的，
      //   都计入本轮改动并在卡片展示；bash/脚本部分记入 unattributedPaths，
      //   仅用于禁用「整轮撤销」（避免把用户/脚本改动一锅端），不再隐藏文件。
      // - shared（真并发会话）：整仓 diff 无法区分作者，只保留本会话 write/edit
      //   证据路径，并禁用整轮撤销。
      const displayPaths = shared
        ? [...scopedPaths]
        : (d?.files ?? [])
            .map((f) => f.path)
            .filter((p): p is string => typeof p === "string" && p.length > 0);
      if (d && d.files.length > 0) {
        diffPaths = settlePathList(d.files);
        const displaySet = new Set(displayPaths);
        const visible = shared
          ? d.files.filter(
              (f) => typeof f.path === "string" && displaySet.has(f.path),
            )
          : d.files;
        files = visible.length;
        for (const f of visible) {
          added += f.added;
          removed += f.removed;
        }
        if (!shared) {
          const editEvidence = new Set(ownPrimaryPaths);
          unattributedPaths = d.files
            .map((f) => f.path)
            .filter(
              (p): p is string =>
                typeof p === "string" && p.length > 0 && !editEvidence.has(p),
            );
        }
      } else {
        const ext = await fallbackSummary();
        if (!ext) return;
        files = ext.files;
        added = ext.added;
        removed = ext.removed;
      }
      this.deps.push(
        sessionId,
        { anchorIndex: anchor, anchorMessageId },
        {
          cwd,
          hash,
          ...(afterHash ? { afterHash } : {}),
          files,
          added,
          removed,
          turnId,
          ...(allTurnIds.length > 1 ? { turnIds: allTurnIds } : {}),
          // v2 归属清单即使为空也显式写；读侧不再用 undefined 回退全仓。
          paths: displayPaths,
          ...(diffPaths.length > 0 ? { diffPaths } : {}),
          ...(unattributedPaths.length > 0
            ? { unattributedPaths }
            : {}),
          ...(!afterHash || d === null || d.truncated ? { degraded: true } : {}),
          ...(shared ? { shared: true } : {}),
          version: 2,
        },
      );
    })().catch(() => {});
  }

  /**
   * **会话删除**清理（仅 deletion；sidecar 换代不要调）：丢掉渲染轮基线（其
   * 引用的影子快照随会话作废），并把该会话已结算的检查点卡从内存与持久层
   * 一并清掉——卡片属于会话历史，会话行删了不能留（localStorage 不随标签页
   * 销毁，必须显式清）。可选观察面——测试假件只实现 begin/settle 时不受影响。
   */
  forgetSession(sessionId: string): void {
    this.turnBase.delete(sessionId);
    clearRunCheckpointsForSession(sessionId);
    // 轮尾截图台账与检查点卡同寿命（卡片按检查点条目锚定，台账本身只存 ref）
    clearTurnShotsForSession(sessionId);
  }
}

/** DesktopPiClient 构造注入面（测试换记录型假件） */
export type TurnCheckpointObserver = Pick<
  TurnCheckpointTracker,
  "begin" | "settle"
> & { forgetSession?(sessionId: string): void };
