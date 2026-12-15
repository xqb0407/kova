/**
 * todo-stale 能力：连续 N 个回合没有写过任务清单时，提醒模型更新计划——
 * 长会话里计划漂移（做完不勾、用户插话不重排）会让清单从导航仪退化成噪声。
 *
 * 语义（配合 TodoWrite 全量替换）：
 * - 阈值默认 10 回合，可经能力参数 todo-stale-reminder.threshold 覆盖；
 * - 不再要求「有 in_progress 任务」：会话在跑就算回合——用户插话改需求时，
 *   计划同样会过期；
 * - 成功的 TodoWrite 重置写入计数；TodoRead 是只读、失败写入说明模型还没把
 *   清单改对，两者都不重置；
 * - 计数按会话累计，不按请求：普通对话里一个用户请求就是一个回合，按请求
 *   计数等于每次请求都从零开始，阈值永远够不着（提醒就成了哑的）；
 * - 只在「有清单」的会话里计数：没建过计划的普通问答/单文件任务不该每 10 个
 *   回合吃一条「清单没更新」——有清单却长期不更新才是真漂移；
 * - 只在能写清单的档位（agent/goal）计数与提醒：ask/plan 的工具表是只读
 *   子集，提醒到了也执行不了；
 * - 提醒在「下一次请求」开头送达：回合收尾只记账，攒够阈值才置待发标记，
 *   下一次装配回合时由 reminder 贡献者投出（走哨兵前缀的消息，UI 投影
 *   按前缀隐藏，不进用户气泡）；
 * - 已知窄窗口：提醒在回合装配时就被消费，若用户恰在这之后、请求发出之前
 *   按了 Stop，这条提醒会连同本轮一起丢掉，要再等一个阈值才重来（提醒本身
 *   是软兜底，这个代价可以接受）；
 * - 提醒附当前清单，模型不用先 TodoRead；
 * - 任何检测/回调失败都 fail open。
 */
import { logAt, logErr } from "../../../log";
import type { AfterToolCallContext } from "@earendil-works/pi-agent-core";
import { getTodoState } from "../../../todo/todo-store";
import { TODO_WRITE_TOOL_NAME, type Task } from "../../../todo/todo-state";
import type { Capability, TurnEndInfo, TurnSnapshot } from "../contracts";
import { readCapabilityParams } from "../settings";

const DEFAULT_THRESHOLD = 10;

/** 同一会话内只投一次（提醒位重置后要再等一个阈值） */
const REMINDER_KEY = "todo-stale-reminder";

function readThreshold(): number {
  const value = readCapabilityParams("todo-stale-reminder").threshold;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_THRESHOLD;
}

/**
 * 提醒正文：附当前清单（模型不用先 TodoRead 才知道计划长什么样）。
 * 调用方保证清单非空——没有清单就没有「清单过期」这回事（见交付点）。
 */
function reminderText(tasks: readonly Task[]): string {
  const list = tasks
    .map((task) => `- [${task.status}][${task.priority}] ${task.subject}`)
    .join("\n");
  return [
    "Your task list has not been updated for a while.",
    "",
    "Current list:",
    list,
    "",
    "If it still matches the work, update it now: mark finished work completed and add anything new you took on.",
    "If it no longer matches the work, clear it. If it is irrelevant to what you are doing, ignore this reminder.",
  ].join("\n");
}

/**
 * 只有能写清单的档位才计数/提醒：ask/plan 的工具表是只读子集（没有
 * TodoWrite），提醒到了也执行不了——纯噪音，还可能诱导模型去调一个不存在
 * 的工具。
 */
function canWriteTodo(snapshot: TurnSnapshot): boolean {
  return snapshot.mode === "agent" || snapshot.mode === "goal";
}

type StaleState = {
  /** 距上次成功写入清单过了多少回合 */
  turnsSinceWrite: number;
  /** 距上次送达提醒过了多少回合（提醒位） */
  turnsSinceReminder: number;
  /** 攒够阈值后的待发提醒：下一次回合装配时投出 */
  pendingNudge: boolean;
};

/** 状态表上限：按会话累计，条目多了丢最旧的（会话驱逐时另有 disposeSession）。 */
const MAX_TRACKED_SESSIONS = 64;

export function todoStaleReminderCapability(): Capability {
  const states = new Map<string, StaleState>();

  function stateFor(snapshot: TurnSnapshot): StaleState {
    // 键只到会话：回合（请求）级别的键会让计数每次请求归零；线程级也不合适
    // ——刷新后 run 会改绑到新 threadId（rebindRunThread），按线程记等于
    // 刷新一次就从头数，漂移兜底永远攒不满。
    const key = snapshot.sessionId;
    let state = states.get(key);
    if (!state) {
      while (states.size >= MAX_TRACKED_SESSIONS) {
        const oldest = states.keys().next().value;
        if (oldest === undefined) break;
        states.delete(oldest);
      }
      state = { turnsSinceWrite: 0, turnsSinceReminder: 0, pendingNudge: false };
      states.set(key, state);
    }
    return state;
  }

  return {
    id: "todo-stale-reminder",
    title: "Nudge the model to update a stale task list",
    defaultEnabled: true,
    disposeSession(sessionId) {
      states.delete(sessionId);
    },
    install(host) {
      host.onToolAfter((context: AfterToolCallContext, snapshot: TurnSnapshot) => {
        try {
          // 只有成功的写入才算「计划已更新」：TodoRead 是只读，
          // 失败写入说明模型还没把清单改对，两者都不该清掉计数。
          if (
            context.toolCall.name !== TODO_WRITE_TOOL_NAME ||
            context.isError
          ) {
            return undefined;
          }
          stateFor(snapshot).turnsSinceWrite = 0;
        } catch (error) {
          logErr("capability:todo-stale-reminder: observe failed:", error);
        }
        return undefined;
      }, 200);

      host.onTurnEnd((info: TurnEndInfo, snapshot: TurnSnapshot) => {
        try {
          if (info.stopRequested) return;
          // 只读档位的回合不算漂移（模型那档也写不了清单）
          if (!canWriteTodo(snapshot)) return;
          const state = stateFor(snapshot);
          // 没有任何清单的会话不计数：普通问答不该每 10 个回合吃一条
          // 「清单没更新」。真正的漂移信号是「有清单却长期不更新」。
          if (getTodoState(snapshot.threadId).tasks.length === 0) {
            state.turnsSinceWrite = 0;
            state.turnsSinceReminder = 0;
            state.pendingNudge = false;
            return;
          }
          state.turnsSinceWrite += 1;
          state.turnsSinceReminder += 1;
          const threshold = readThreshold();
          if (state.turnsSinceWrite < threshold) return;
          if (state.turnsSinceReminder < threshold) return;
          // 只记账不投递：投递点在回合装配（下一个请求开头），那里才有
          // 「藏起来的消息」通道——轮末排队的那份会随轮末丢弃。
          state.pendingNudge = true;
          logAt(
            "event",
            `todo-stale-reminder: ${state.turnsSinceWrite} turns without a todo write in ${snapshot.sessionId}`,
          );
        } catch (error) {
          logErr("capability:todo-stale-reminder: turn:end failed:", error);
        }
      }, 200);

      // 投递点：下一次请求装配回合时把待发提醒投出去。投出即清待发标记并
      // 重置提醒位——提醒本身也是噪声，要再等一个阈值才可能再提醒。
      host.reminder((snapshot: TurnSnapshot) => {
        try {
          // 待发提醒等到能写清单的档位再投（ask/plan 档投了也执行不了）
          if (!canWriteTodo(snapshot)) return undefined;
          const state = stateFor(snapshot);
          if (!state.pendingNudge) return undefined;
          state.pendingNudge = false;
          state.turnsSinceReminder = 0;
          const tasks = getTodoState(snapshot.threadId).tasks;
          // 清单已经被清空（模型主动收工）：没有可更新的计划，别再提
          if (tasks.length === 0) return undefined;
          return { text: reminderText(tasks), key: REMINDER_KEY };
        } catch (error) {
          logErr("capability:todo-stale-reminder: reminder failed:", error);
          return undefined;
        }
      });
    },
  };
}
