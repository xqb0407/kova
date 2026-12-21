/**
 * Agent Teams 脚本化模型 E2E（独立进程，不进 bun test 套件）。
 *
 * 与 e2e-behavior/session-control.ts 同款骨架：mock.module 替换模型目录，
 * 按真实上下文动态产出 tool call，驱动**真实** agent 循环、工具执行、
 * resolveSession/dispatchPrompt 与 session-control 桥。
 *
 * Worktree 边界的处理：initStorage（local hostdb）不支持受管 worktree RPC，
 * 这里用 setTransport 包一层 localDispatch，只拦截四个 worktree kind——
 * prepare 用真 git（/usr/bin/git）建真 worktree + 分支，commit/fail/lease
 * 按宿主语义的测试版实现。合并/提交（accept/merge）不经宿主，直接跑真 git。
 *
 * 链路：父轮 1 delegate(2 任务) → 子会话各跑一轮报告 → 父轮 2 wait →
 * 父轮 3 accept → 父轮 4 merge → 父轮 5 汇总。
 *
 * 运行：bun run e2e-behavior/agent-teams.ts
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "bun:test";
import type { Api, AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai";

// 卡死看门狗：脚本消费错位时强制退出并保留现场
setTimeout(() => {
  console.error("WATCHDOG TIMEOUT: agent-teams harness hung");
  process.exit(2);
}, 180_000).unref?.();

/* ---------------------------- 真正的 git ---------------------------- */

const GIT = process.env.KOVA_TEST_GIT?.trim() || "/usr/bin/git";

function git(cwd: string, args: string[]): string {
  return execFileSync(GIT, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

/* ---------------------------- 临时工作区 ---------------------------- */

const tmp = mkdtempSync(join(tmpdir(), "kova-e2e-agent-teams-"));
const ws = join(tmp, "ws");
mkdirSync(ws, { recursive: true });
process.env.PI_TEAMS_DIR = join(tmp, "teams");

git(ws, ["init", "-b", "main"]);
git(ws, ["config", "user.email", "team-e2e@kova.local"]);
git(ws, ["config", "user.name", "Kova Team E2E"]);
import { writeFileSync } from "node:fs";
writeFileSync(join(ws, "README.md"), "# team e2e\n");
git(ws, ["add", "-A"]);
git(ws, ["commit", "-m", "init"]);
const baseCommit = git(ws, ["rev-parse", "HEAD"]);

/* ---------------------------- 脚本化模型层 ---------------------------- */

const model = {
  id: "scripted",
  name: "scripted",
  api: "openai-completions",
  provider: "e2e",
  baseUrl: "",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
} as unknown as Model<Api>;

type ScriptedTurn = {
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  text?: string;
};

function usage() {
  return {
    input: 10,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 30,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function partialOf(): AssistantMessage {
  return {
    role: "assistant",
    stopReason: "pending",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: usage(),
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part as { type?: string; text?: unknown }))
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function lastUserText(messages: readonly Record<string, unknown>[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return contentText(message.content);
  }
  return "";
}

function toolResults(messages: readonly Record<string, unknown>[]): Array<{ toolName: string; text: string }> {
  return messages
    .filter((message) => message.role === "toolResult")
    .map((message) => ({ toolName: String(message.toolName ?? ""), text: contentText(message.content) }));
}

const MEMBER_REPORTS: Record<string, string> = {
  alpha: "alpha report: task A done, changed src/a.ts, tests pass",
  beta: "beta report: task B done, changed src/b.ts, tests pass",
};

function turnFor(messages: readonly Record<string, unknown>[]): ScriptedTurn {
  const user = lastUserText(messages);
  const results = toolResults(messages);
  // 子会话（teammate）：任务书带 kova-team-brief → 先写一个文件（真实改动，
  // 供 accept 提交 + merge 真合并），再回确定性报告。
  if (user.includes("kova-team-brief")) {
    const member = /member="([a-z]+)"/.exec(user)?.[1] ?? "alpha";
    if (!results.some((item) => item.toolName === "write")) {
      return {
        toolCalls: [
          {
            id: `m-write-${member}`,
            name: "write",
            arguments: { file_path: `${member}.txt`, content: `${member} did the work\n` },
          },
        ],
      };
    }
    return { text: MEMBER_REPORTS[member] ?? "done" };
  }
  if (process.env.E2E_TEAMS_DEBUG === "1") {
    console.error(
      `[e2e-teams] turnFor roles=${messages.map((m) => `${m.role}:${m.toolName ?? ""}:${contentText(m.content).slice(0, 60)}`).join(" | ")}`,
    );
  }
  const lastTeam = [...results].reverse().find((item) => item.toolName === "team");  if (!lastTeam) {
    // 父轮 1：delegate 两个任务
    return {
      toolCalls: [
        {
          id: "team-delegate",
          name: "team",
          arguments: {
            action: "delegate",
            goal: "parallel e2e work",
            tasks: [
              { subject: "task A", name: "alpha" },
              { subject: "task B", name: "beta" },
            ],
          },
        },
      ],
    };
  }
  const last = (() => {
    try {
      return JSON.parse(lastTeam.text ?? "{}") as Record<string, unknown>;
    } catch {
      // team 工具报错（文本不是 JSON）：给一句终态文本让脚本干净收尾
      console.error(`[e2e-teams] TEAM TOOL ERROR: ${String(lastTeam.text).slice(0, 300)}`);
      return { __error: String(lastTeam.text) } as Record<string, unknown>;
    }
  })();
  console.error(
    `[e2e-teams] team result keys=${Object.keys(last).join(",")} status=${String(last.status ?? "-")} members=${
      Array.isArray(last.members)
        ? (last.members as Array<{ status?: string }>).map((m) => m.status).join("/")
        : "-"
    }`,
  );
  if (last.__error) return { text: "team failed" };
  // delegate：有 teamId + members，但没有 status；wait：有 teamId + status + members。
  // 两者现在都带 teamId（团队卡按 teamId 对齐 live 状态），不能再只看 teamId。
  if (last.teamId && Array.isArray(last.members) && !("status" in last)) {
    return {
      toolCalls: [{ id: "team-wait", name: "team", arguments: { action: "wait", timeoutMs: 60_000 } }],
    };
  }
  if (Array.isArray(last.members) && !("accepted" in last)) {
    const states = (last.members as Array<{ status?: string }>).map((m) => m.status ?? "");
    const allDone = states.length > 0 && states.every((s) => s === "completed" || s === "failed");
    if (!allDone) {
      return {
        toolCalls: [{ id: "team-wait-again", name: "team", arguments: { action: "wait", timeoutMs: 60_000 } }],
      };
    }
    return { toolCalls: [{ id: "team-accept", name: "team", arguments: { action: "accept" } }] };
  }
  if (Array.isArray(last.accepted)) {
    return { toolCalls: [{ id: "team-merge", name: "team", arguments: { action: "merge" } }] };
  }
  if (last.status === "merged") {
    return { text: "team all merged" };
  }
  return { text: "parent done" };
}

function scriptedStream(turn: ScriptedTurn): AssistantMessageEventStream {
  console.error(
    `[e2e-teams] turn tools=${turn.toolCalls?.map((call) => call.name).join(",") ?? "-"} text=${turn.text?.slice(0, 60) ?? "-"}`,
  );
  const stream = new AssistantMessageEventStream();
  const partial = partialOf();
  const content: AssistantMessage["content"] = [];
  let index = 0;
  const push = stream.push.bind(stream);
  queueMicrotask(() => {
    try {
      push({ type: "start", partial });
      if (turn.text) {
        const textBlock = { type: "text" as const, text: turn.text };
        partial.content = [...partial.content, textBlock];
        push({ type: "text_start", contentIndex: index, partial });
        push({ type: "text_delta", contentIndex: index, delta: turn.text, partial });
        push({ type: "text_end", contentIndex: index, content: turn.text, partial });
        content.push(textBlock);
        index += 1;
      }
      for (const call of turn.toolCalls ?? []) {
        const toolCall: ToolCall = {
          type: "toolCall",
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        };
        partial.content = [...partial.content, toolCall];
        push({ type: "toolcall_start", contentIndex: index, partial });
        push({
          type: "toolcall_delta",
          contentIndex: index,
          delta: JSON.stringify(call.arguments),
          partial,
        });
        push({ type: "toolcall_end", contentIndex: index, toolCall, partial });
        content.push(toolCall);
        index += 1;
      }
      push({
        type: "done",
        reason: turn.toolCalls?.length ? "toolUse" : "stop",
        message: {
          ...partial,
          content,
          stopReason: turn.toolCalls?.length ? "toolUse" : "stop",
          usage: usage(),
        } as unknown as AssistantMessage,
      } as never);
    } catch (error) {
      push({
        type: "error",
        reason: "error",
        error: { ...partialOf(), stopReason: "error", errorMessage: String(error) },
      } as never);
    }
  });
  return stream;
}

const fakeCatalog = {
  getAvailable: async () => [model],
  getModel: () => model,
  getModels: () => [model],
  streamSimple: (_m: unknown, ctx?: { messages?: Record<string, unknown>[] }) => {
    const messages = ctx?.messages ?? [];
    // 标题生成是 1 条消息的旁路请求：不消费调度脚本。
    if (messages.length <= 1) {
      return scriptedStream({ text: "(title)" });
    }
    try {
      return scriptedStream(turnFor(messages));
    } catch (error) {
      return scriptedStream({ text: `SCRIPT ERROR: ${String(error)}` });
    }
  },
  completeSimple: async () => {
    return {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "SUMMARY" }],
      usage: usage(),
      timestamp: Date.now(),
    } as unknown as AssistantMessage;
  },
};

const fakeCatalogProxy = new Proxy(fakeCatalog, {
  get(target, prop) {
    if (prop in target) return target[prop as keyof typeof target];
    return () => undefined;
  },
});

import * as catalogOriginal from "../src/model/catalog";
import * as catalogShimOriginal from "../src/model/model-catalog";

const overrideNamespace = (target: Record<string, unknown>) => ({
  ...target,
  getModels: () => fakeCatalogProxy,
  defaultModel: async () => model,
});

mock.module("../src/model/catalog", () => overrideNamespace(catalogOriginal as never));
mock.module("../src/model/model-catalog", () => overrideNamespace(catalogShimOriginal as never));

/* ------------------------- 真实运行时装配 ------------------------- */

const { initStorage } = await import("../src/storage/storage");
initStorage(join(tmp, "state.db"), join(tmp, "sessions"));

// 项目必须在 initProjects()（initCapabilities 内）之前落库：项目表是启动时
// 一次性加载的缓存，后写库不会刷新。
const { projectSave } = await import("../src/storage/hostdb");
await projectSave({
  id: "p-e2e",
  displayName: "E2E",
  folders: [{ path: ws, isPrimary: true }],
});
const { initProjects } = await import("../src/agent/projects");
await initProjects();

// worktree RPC 拦截：local hostdb 不支持受管 worktree；包一层 localDispatch，
// 只把四个 worktree kind 换成真 git 实现（等价宿主行为的测试版）。
const { getTransport, setTransport } = await import("../src/storage/hostdb/transport");
type RpcOptions = Parameters<NonNullable<ReturnType<typeof getTransport>>>[2];
const localDispatch = getTransport()!;

type WorktreeRecord = {
  id: string;
  repoRoot: string;
  path: string;
  base: string;
  baseCommit: string;
  branch: string;
};
const recordsBySession = new Map<string, WorktreeRecord>();
const recordsById = new Map<string, WorktreeRecord>();
const sessionsByRequest = new Map<string, string>();
const worktreeRoot = join(tmp, "worktrees");
let wtSeq = 0;

function slug(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || `wt${++wtSeq}`;
}

const teamsTransport = async (
  kind: string,
  params: Record<string, unknown>,
  opts?: RpcOptions,
): Promise<unknown> => {
  if (kind === "worktree_session_lease") return undefined;
  if (kind === "worktree_session_fail") return undefined;
  if (kind === "worktree_session_commit") {
    const record = recordsBySession.get(String(params.sessionId ?? ""));
    if (!record) throw new Error("worktree session binding not found");
    return { worktree: { ...record, status: "active" as const } };
  }
  if (kind === "worktree_session_prepare") {
    const request = params.request as {
      requestId: string;
      repoRoot?: string;
      base?: string;
      name?: string;
    };
    if (!request?.requestId || !request.repoRoot) throw new Error("worktree requestId/repoRoot required");
    const existing = sessionsByRequest.get(request.requestId);
    if (existing) {
      const record = recordsBySession.get(existing)!;
      return { sessionId: existing, existing: true, projectId: undefined, worktree: { ...record, status: "active" as const }, warnings: [] };
    }
    const baseCommit = git(request.repoRoot, ["rev-parse", request.base || "HEAD"]);
    const name = slug(request.name ?? `wt${++wtSeq}`);
    const path = join(worktreeRoot, name);
    const branch = `kova/team/${name.replace(/^team-/, "")}`;
    mkdirSync(worktreeRoot, { recursive: true });
    git(request.repoRoot, ["worktree", "add", "-b", branch, path, baseCommit]);
    const record: WorktreeRecord = {
      id: `wt-${name}`,
      repoRoot: request.repoRoot,
      path,
      base: request.base || "HEAD",
      baseCommit,
      branch,
    };
    const sessionId = `${name}-${Math.random().toString(36).slice(2, 10)}`;
    recordsBySession.set(sessionId, record);
    recordsById.set(record.id, record);
    sessionsByRequest.set(request.requestId, sessionId);
    return { sessionId, existing: false, projectId: undefined, worktree: { ...record, status: "active" as const }, warnings: [] };
  }
  // local hostdb 拒绝带 worktreeId 的 session_insert（生产里这是宿主验证过的
  // 合法绑定）：测试桩剥掉该字段落行，绑定关系记在内存映射里
  if (kind === "session_insert" && params.worktreeId) {
    const result = await localDispatch(kind, { ...params, worktreeId: undefined }, opts);
    const record = recordsById.get(String(params.worktreeId));
    if (record) recordsBySession.set(String(params.sessionId), record);
    return result;
  }
  // session_get 要带回 worktree 绑定（prompt-pipeline 每轮校验 active）：
  // local hostdb 没有注册表，测试桩按内存映射补齐
  if (kind === "session_get") {
    const row = (await localDispatch(kind, params, opts)) as Record<string, unknown> | null;
    const record = row ? recordsBySession.get(String(params.sessionId ?? "")) : undefined;
    if (row && record) {
      return {
        ...row,
        worktreeId: record.id,
        projectId: row.projectId ?? "p-e2e",
        worktree: { ...record, status: "active" as const },
      };
    }
    return row;
  }
  return localDispatch(kind, params, opts);
};
setTransport(teamsTransport as never);

const { dispatchPrompt } = await import("../src/protocol/protocol");
const { findRunBySession } = await import("../src/sessions/sessions");
const { sessionList } = await import("../src/storage/hostdb");
const { initCapabilities } = await import("../src/agent/assembly");
const { installLocalHost } = await import("../src/local-host");
await initCapabilities();
installLocalHost();

/* ---------------------------- 断言骨架 ---------------------------- */

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) {
    failures += 1;
    if (detail !== undefined) console.log(`  detail: ${JSON.stringify(detail)?.slice(0, 800)}`);
  }
}

async function captureStdout(run: () => Promise<void>): Promise<Record<string, unknown>[]> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await run();
  } finally {
    (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = original as unknown as (
      chunk: unknown,
    ) => boolean;
  }
  return chunks.map((line) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      return {};
    }
  });
}

function parentToolTexts(run: { agent: { state: { messages: unknown[] } } }, toolName: string): string[] {
  return (run.agent.state.messages as Array<{ role?: string; toolName?: string; content?: unknown }>)
    .filter((message) => message.role === "toolResult" && message.toolName === toolName)
    .map((message) => contentText(message.content));
}

/* ------------------------------- 主链路 ------------------------------- */

const { readTeam } = await import("../src/teams/store");
const { teamsForSession } = await import("../src/teams/control");

const preRun = await (async () => {
  const { resolveSession } = await import("../src/sessions/sessions");
  // 项目行已在 initCapabilities 之前落库（见上），这里直接带 projectId 建会话
  const run = await resolveSession("th-teams", undefined, ws, undefined, "p-e2e");
  run.approvalLevel = "auto";
  run.cacheWarmer = undefined;
  return run;
})();

check("team tool is registered for the leader", preRun.subagentTools.some((t) => t.name === "team"), preRun.subagentTools.map((t) => t.name));

const frames = await captureStdout(async () => {
  await dispatchPrompt("e2e-teams-parent", {
    type: "prompt",
    text: "把这个任务拆给多个 agent 并行做：A、B 两件事",
    threadId: "th-teams",
    cwd: ws,
  });
});

const teamTexts = parentToolTexts(preRun, "team");
check("leader called the team tool 4 times (delegate/wait/accept/merge)", teamTexts.length === 4, teamTexts.map((t) => t.slice(0, 80)));

const delegateResult = (() => {
  try {
    return JSON.parse(teamTexts[0] ?? "{}") as {
      teamId?: string;
      members?: Array<{ name: string; sessionId: string; branch?: string; status: string }>;
    };
  } catch {
    return {};
  }
})();
const teamId = delegateResult.teamId ?? "";
check("delegate returned two members", delegateResult.members?.length === 2, delegateResult);
check(
  "members are running with branches",
  delegateResult.members?.every((m) => m.status === "running" && m.branch?.startsWith("kova/team/")) === true,
  delegateResult.members,
);

const team = teamId ? readTeam(teamId) : null;
check("team asset on disk with two members/tasks", Boolean(team?.members.length === 2 && team?.tasks.length === 2), team?.members);
check(
  "worktrees really exist with the branches",
  team?.members.every((m) => existsSync(join(m.worktreePath, ".git")) === true) === true,
  team?.members.map((m) => m.worktreePath),
);

// 子会话：真实存在的独立会话（delegated），cwd = worktree，工具表收窄
const rows = await sessionList();
const childRuns = (delegateResult.members ?? []).map((m) => findRunBySession(m.sessionId)?.run);
check("each member resolves to a live run", childRuns.every((r) => Boolean(r)), childRuns.length);
check(
  "member sessions run in their worktrees",
  childRuns.every((r) => r?.cwd?.startsWith(worktreeRoot) === true),
  childRuns.map((r) => r?.cwd),
);
check("member sessions are controlDepth=1 (no nested teams)", childRuns.every((r) => r?.controlDepth === 1), childRuns.map((r) => r?.controlDepth));
check(
  "member toolsets have no team/session tools (Task subagents allowed in their worktree)",
  childRuns.every(
    (r) =>
      !(r?.agent.state.tools ?? []).some(
        (t) => t.name === "team" || t.name.startsWith("session_"),
      ),
  ),
  childRuns.map((r) => (r?.agent.state.tools ?? []).map((t) => t.name).join(",")),
);
check(
  "member toolsets include team_board/team_peer/team_task",
  childRuns.every((r) => {
    const names = new Set((r?.agent.state.tools ?? []).map((t) => t.name));
    return names.has("team_board") && names.has("team_peer") && names.has("team_task");
  }),
  childRuns.map((r) => (r?.agent.state.tools ?? []).map((t) => t.name).join(",")),
);

// 团队资产收敛：成员完成、任务完成、报告落盘
const settled = readTeam(teamId);
check(
  "members settled to completed with reports",
  settled?.members.every((m) => m.status === "completed" && (m.report?.length ?? 0) > 0) === true,
  settled?.members.map((m) => [m.name, m.status]),
);
check(
  "tasks completed with results",
  settled?.tasks.every((t) => t.status === "completed" && t.result) === true,
  settled?.tasks.map((t) => [t.id, t.status]),
);

const acceptResult = (() => {
  try {
    return JSON.parse(teamTexts[2] ?? "{}") as {
      accepted?: Array<{ member: string; commit?: string; hadChanges: boolean }>;
    };
  } catch {
    return {};
  }
})();
check("accept produced commits on member branches", acceptResult.accepted?.every((a) => Boolean(a.commit)) === true, acceptResult.accepted);

const mergeResult = (() => {
  try {
    return JSON.parse(teamTexts[3] ?? "{}") as {
      status?: string;
      targetBranch?: string;
      merged?: Array<{ member: string; commit?: string }>;
    };
  } catch {
    return {};
  }
})();
check("merge succeeded into main", mergeResult.status === "merged" && mergeResult.targetBranch === "main", mergeResult);
check("merge recorded two merge commits", mergeResult.merged?.length === 2, mergeResult.merged);

// 主仓库真的拿到了两个成员的改动：merge commit 数 + 成员写出的文件落盘
const mergedLog = git(ws, ["log", "--merges", "--oneline"]);
check("main repo log contains two merge commits", mergedLog.split("\n").filter(Boolean).length === 2, mergedLog);
check(
  "member-written files landed on main",
  existsSync(join(ws, "alpha.txt")) && existsSync(join(ws, "beta.txt")),
  undefined,
);
const memberCommits = acceptResult.accepted ?? [];
check(
  "accept recorded a commit per member",
  memberCommits.length === 2 && memberCommits.every((a) => Boolean(a.commit) && a.hadChanges),
  memberCommits,
);
check("main workspace is clean after merge", git(ws, ["status", "--porcelain"]) === "", undefined);

// team_changed 广播：面板数据源
const teamChangedFrames = frames.filter((f) => f.type === "team_changed");
check("team_changed frames were broadcast", teamChangedFrames.length >= 4, teamChangedFrames.length);

// 会话归档语义：成员会话 kind=delegated
const childRows = (delegateResult.members ?? []).map((m) => rows.find((r) => r.id === m.sessionId));
check("member sessions indexed with cwd in worktree root", childRows.every((r) => r?.cwd?.startsWith(worktreeRoot) === true), childRows.map((r) => r?.cwd));

// teamsForSession 能找到该会话的团队（面板快照数据源）
const leadTeams = teamsForSession(preRun.sessionId);
check("leader session lists its team", leadTeams.some((t) => t.teamId === teamId), leadTeams.map((t) => t.teamId));

const keep = process.env.KEEP === "1";
console.log(
  `\n${failures === 0 ? "ALL PASS" : `${failures} FAILURES`}${keep ? ` (tmp kept: ${tmp})` : ""}`,
);
if (!keep) {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
