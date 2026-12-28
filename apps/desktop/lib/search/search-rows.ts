/**
 * 结果 → 渲染序列（纯函数，面向 ChatGPT/Codex 风格的搜索弹窗）。
 *
 * 保留原有全部搜索域：全部 / 会话 / 内容 / 产物 / 资料库 / 项目，外加「操作」：
 * - 命令模式（`>` 前缀）或「操作」页签：只出匹配的操作项；
 * - 空查询 + 全部页签：「快捷操作」（新聊天 / 打开文件夹）+「聊天」（最近会话）；
 * - 有查询：严格按当前页签过滤域，「全部」页每域配额截断。
 */
import {
  ALL_LIMITS,
  LIBRARY_OWNER_KEY,
  type SearchDefaultData,
  type SearchHit,
  type SearchResultSet,
  type SearchRow,
  type SearchScope,
  type ActionCommand,
} from "./search-models";

export type BuildRowsInput = {
  isAction: boolean;
  trimmed: string;
  scope: SearchScope;
  actions: ActionCommand[];
  result: SearchResultSet;
  fallback: SearchDefaultData;
};

export function buildSearchRows(input: BuildRowsInput): SearchRow[] {
  const rows: SearchRow[] = [];
  let selectableIndex = 0;

  const pushHit = (hit: SearchHit) => {
    rows.push({ type: "hit", hit, selectableIndex });
    selectableIndex += 1;
  };
  const pushGroup = (
    label: string,
    hits: SearchHit[],
    action?: "clear-history",
  ) => {
    if (hits.length === 0) return;
    rows.push({ type: "label", label, action });
    for (const hit of hits) pushHit(hit);
  };
  /** `all` 页按配额截断；单域页签全量 */
  const cut = <T,>(list: T[], limit: number): T[] =>
    input.scope === "all" ? list.slice(0, limit) : list;

  const { result, fallback, scope, trimmed, isAction } = input;

  if (isAction || scope === "actions") {
    pushGroup("操作", input.actions.map((hit) => ({ kind: "action" as const, hit })));
    return rows;
  }

  if (!trimmed) {
    if (scope === "all") {
      pushGroup(
        "快捷操作",
        input.actions.slice(0, ALL_LIMITS.quickActions).map((hit) => ({
          kind: "action" as const,
          hit,
        })),
      );
      pushGroup(
        "聊天",
        fallback.sessions
          .slice(0, ALL_LIMITS.sessions)
          .map((hit) => ({ kind: "session" as const, hit })),
      );
    } else if (scope === "conversations") {
      pushGroup(
        "最近会话",
        fallback.sessions.map((hit) => ({ kind: "session" as const, hit })),
      );
    } else if (scope === "artifacts" || scope === "library") {
      const arts =
        scope === "library"
          ? fallback.artifacts.filter((a) => a.sessionId === LIBRARY_OWNER_KEY)
          : fallback.artifacts;
      pushGroup(
        scope === "library" ? "资料库文件" : "最近产物",
        arts.map((hit) => ({ kind: "artifact" as const, hit })),
      );
    }
    return rows;
  }

  // 有查询：严格按 scope 过滤域（保留原有「会话 / 内容 / 产物 / 资料库 / 项目」语义）
  if (scope === "all") {
    pushGroup(
      "快捷操作",
      input.actions.slice(0, 2).map((hit) => ({ kind: "action" as const, hit })),
    );
  }

  pushGroup(
    "会话",
    scope === "conversations" || scope === "all"
      ? cut(result.sessions, ALL_LIMITS.sessions).map((hit) => ({
          kind: "session" as const,
          hit,
        }))
      : [],
  );
  pushGroup(
    "消息内容",
    scope === "content" || scope === "all"
      ? cut(result.messages, ALL_LIMITS.messages).map((hit) => ({
          kind: "message" as const,
          hit,
        }))
      : [],
  );
  const libraryOnly = scope === "library";
  const artifacts =
    scope === "library" || scope === "artifacts" || scope === "all"
      ? (
          libraryOnly
            ? result.artifacts.filter((h) => h.sessionId === LIBRARY_OWNER_KEY)
            : cut(result.artifacts, ALL_LIMITS.artifacts)
        ).map((hit) => ({ kind: "artifact" as const, hit }))
      : [];
  pushGroup(libraryOnly ? "资料库文件" : "产物文件", artifacts);

  const project: SearchHit[] = [];
  if (scope === "project" || scope === "all") {
    for (const hit of cut(result.project.files, ALL_LIMITS.projectFiles)) {
      project.push({ kind: "projectFile", hit });
    }
    for (const hit of cut(result.project.contents, ALL_LIMITS.projectContents)) {
      project.push({ kind: "projectContent", hit });
    }
  }
  pushGroup("项目", project);

  return rows;
}
