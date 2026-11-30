/**
 * Jira adapter：JQL 拉「指派给我且未完成」的 Issue。
 *
 * - Cloud：邮箱 + API Token（Basic），优先新版 /rest/api/3/search/jql，
 *   404/410 时回退 /rest/api/2/search；
 * - Server/DC：Personal Access Token（Bearer），直接用 v2 search。
 * - 只读；不做状态流转/评论。
 */
import type { InboxExternalDetail } from "pi-protocol";
import { isClosedExternalStatus } from "pi-protocol";
import type { ExternalNotification } from "../types";
import type {
  ConnectorAdapter,
  ConnectorFetchContext,
  ConnectorSource,
  ConnectorTestResult,
} from "../types";
import {
  assertOk,
  ConnectorError,
  errorSnippet,
  parseJson,
} from "../errors";
import {
  clampMultiline,
  clampText,
  hostOf,
  isoOrUndefined,
  normalizeBaseUrl,
  summaryLine,
} from "../normalize";

const LABEL = "Jira";
const DEFAULT_JQL =
  "assignee = currentUser() AND resolution = Unresolved AND statusCategory != Done ORDER BY updated DESC";
const FIELDS = [
  "summary",
  "status",
  "priority",
  "issuetype",
  "project",
  "created",
  "updated",
].join(",");
const MAX_RESULTS = 50;
const MAX_PAGES = 2;

type JiraIssue = {
  key?: string;
  fields?: {
    summary?: string;
    status?: {
      name?: string;
      statusCategory?: { key?: string; name?: string };
    };
    priority?: { name?: string };
    issuetype?: { name?: string };
    project?: { key?: string; name?: string };
    created?: string;
    updated?: string;
  };
};

type JiraSearchV2 = {
  issues?: JiraIssue[];
  total?: number;
  startAt?: number;
  maxResults?: number;
};

type JiraSearchV3 = {
  issues?: JiraIssue[];
  nextPageToken?: string;
};

type JiraMyself = {
  displayName?: string;
  emailAddress?: string;
};

type JiraAuthMode = "cloud" | "server";

function baseOf(config: { baseUrl?: string }): string {
  const raw = (config.baseUrl ?? "").trim();
  if (!raw) {
    throw new ConnectorError("config", `${LABEL}：请填写站点地址`);
  }
  return normalizeBaseUrl(raw, "", LABEL);
}

function authModeOf(ctx: ConnectorFetchContext): JiraAuthMode {
  if (ctx.config.authMode === "cloud" || ctx.config.authMode === "server") {
    return ctx.config.authMode;
  }
  try {
    return new URL(baseOf(ctx.config)).host.endsWith(".atlassian.net")
      ? "cloud"
      : "server";
  } catch {
    return "cloud";
  }
}

function authHeader(ctx: ConnectorFetchContext): string {
  const mode = authModeOf(ctx);
  if (mode === "server") return `Bearer ${ctx.token}`;
  const email = (ctx.config.account ?? "").trim();
  if (!email) {
    throw new ConnectorError(
      "config",
      `${LABEL} Cloud：请填写登录邮箱（Server/DC 请切换认证方式）`,
    );
  }
  return `Basic ${Buffer.from(`${email}:${ctx.token}`).toString("base64")}`;
}

function headers(ctx: ConnectorFetchContext): Record<string, string> {
  return {
    Accept: "application/json",
    Authorization: authHeader(ctx),
    "User-Agent": "Kova-Inbox",
  };
}

function jqlOf(ctx: ConnectorFetchContext): string {
  const custom = (ctx.config.jql ?? "").trim();
  return custom || DEFAULT_JQL;
}

export function mapJiraIssue(
  raw: unknown,
  base: string,
): ExternalNotification | null {
  if (!raw || typeof raw !== "object") return null;
  const issue = raw as JiraIssue;
  const issueKey = clampText(issue.key, 80);
  if (!issueKey) return null;
  const fields = issue.fields ?? {};
  const projectKey = clampText(
    fields.project?.key ?? fields.project?.name,
    120,
  );
  const status = clampText(fields.status?.name, 60);
  const priorityName = clampText(fields.priority?.name, 40);
  // 「指派给你」只代表事件来源，不能说明事情还没完：状态分类 Done（如
  // 已完成/已关闭）不再占待关注。statusCategory 与语言无关，优先用它；
  // 旧实例缺这个嵌套字段时回落到状态名关键词。
  const closed =
    fields.status?.statusCategory?.key?.toLowerCase() === "done" ||
    isClosedExternalStatus(status);
  return {
    idKey: `${hostOf(base)}/${issueKey}`,
    key: issueKey,
    type: "ticket",
    title:
      clampText(fields.summary, 160) ??
      `${LABEL} ${issueKey}`,
    summary: summaryLine("指派给你", projectKey, status, priorityName),
    url: `${base}/browse/${encodeURIComponent(issueKey)}`,
    status,
    sourceName: projectKey,
    createdAt: isoOrUndefined(fields.created ?? fields.updated),
    requiresAction: !closed,
    priority: jiraPriority(priorityName),
    reason: "assigned",
  };
}

function jiraPriority(name: string | undefined): 1 | 2 | 3 {
  const value = (name ?? "").toLowerCase();
  if (
    value === "highest" ||
    value === "blocker" ||
    value === "critical" ||
    value === "high"
  ) {
    return 1;
  }
  if (value === "low" || value === "lowest" || value === "trivial") return 3;
  return 2;
}

function v3Url(base: string, jql: string, nextPageToken?: string): string {
  const params = new URLSearchParams({
    jql,
    maxResults: String(MAX_RESULTS),
    fields: FIELDS,
  });
  if (nextPageToken) params.set("nextPageToken", nextPageToken);
  return `${base}/rest/api/3/search/jql?${params.toString()}`;
}

function v2Url(base: string, jql: string, startAt: number): string {
  const params = new URLSearchParams({
    jql,
    startAt: String(startAt),
    maxResults: String(MAX_RESULTS),
    fields: FIELDS,
  });
  return `${base}/rest/api/2/search?${params.toString()}`;
}

async function fetchV3Page(
  ctx: ConnectorFetchContext,
  base: string,
  jql: string,
  nextPageToken?: string,
): Promise<{ rows: JiraIssue[]; nextPageToken?: string; notFound: boolean }> {
  const res = await ctx.http({
    url: v3Url(base, jql, nextPageToken),
    headers: headers(ctx),
    timeoutMs: 15_000,
  });
  if (res.status === 404 || res.status === 410) {
    return { rows: [], notFound: true };
  }
  assertOk(res, {
    label: LABEL,
    authHint:
      "邮箱或 API Token 不正确；Server/DC 请把认证方式切换为 Personal Access Token",
    configHint: "Jira 地址不可用，请检查站点地址",
  });
  const parsed = parseJson<JiraSearchV3>(res, LABEL);
  return {
    rows: Array.isArray(parsed.issues) ? parsed.issues : [],
    nextPageToken:
      typeof parsed.nextPageToken === "string" && parsed.nextPageToken
        ? parsed.nextPageToken
        : undefined,
    notFound: false,
  };
}

async function fetchV2Page(
  ctx: ConnectorFetchContext,
  base: string,
  jql: string,
  startAt: number,
): Promise<{ rows: JiraIssue[]; complete: boolean }> {
  const res = await ctx.http({
    url: v2Url(base, jql, startAt),
    headers: headers(ctx),
    timeoutMs: 15_000,
  });
  assertOk(res, {
    label: LABEL,
    authHint:
      "邮箱或 API Token 不正确；Server/DC 请把认证方式切换为 Personal Access Token",
    configHint: "Jira 地址不可用，请检查站点地址",
  });
  const parsed = parseJson<JiraSearchV2>(res, LABEL);
  const rows = Array.isArray(parsed.issues) ? parsed.issues : [];
  const total = Number(parsed.total);
  const from = Number(parsed.startAt);
  return {
    rows,
    complete:
      Number.isFinite(total) && Number.isFinite(from)
        ? from + rows.length >= total
        : rows.length < MAX_RESULTS,
  };
}

async function fetchIssues(
  ctx: ConnectorFetchContext,
): Promise<{ items: ExternalNotification[]; complete: boolean }> {
  const base = baseOf(ctx.config);
  const jql = jqlOf(ctx);
  const items: ExternalNotification[] = [];
  const seen = new Set<string>();
  let complete = true;

  if (authModeOf(ctx) === "cloud") {
    let nextPageToken: string | undefined;
    let useV2 = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await fetchV3Page(ctx, base, jql, nextPageToken);
      if (result.notFound) {
        useV2 = true;
        break;
      }
      for (const row of result.rows) {
        const item = mapJiraIssue(row, base);
        if (item && !seen.has(item.idKey ?? item.title)) {
          seen.add(item.idKey ?? item.title);
          items.push(item);
        }
      }
      if (!result.nextPageToken) {
        complete = true;
        break;
      }
      nextPageToken = result.nextPageToken;
      if (page === MAX_PAGES - 1) complete = false;
    }
    if (!useV2) return { items, complete };
    // v3 不存在：从头走 v2，避免只拿到半页
    items.length = 0;
    seen.clear();
  }

  let startAt = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await fetchV2Page(ctx, base, jql, startAt);
    for (const row of result.rows) {
      const item = mapJiraIssue(row, base);
      if (item && !seen.has(item.idKey ?? item.title)) {
        seen.add(item.idKey ?? item.title);
        items.push(item);
      }
    }
    if (result.complete) {
      complete = true;
      break;
    }
    startAt += result.rows.length;
    if (page === MAX_PAGES - 1) complete = false;
    if (result.rows.length === 0) break;
  }
  return { items, complete };
}

type JiraIssueDetail = {
  fields?: {
    summary?: string;
    description?: unknown;
    status?: {
      name?: string;
      statusCategory?: { key?: string; name?: string };
    };
    assignee?: { displayName?: string };
    reporter?: { displayName?: string };
    labels?: string[];
    updated?: string;
  };
};

type JiraComment = {
  id?: string;
  body?: unknown;
  author?: { displayName?: string };
  created?: string;
};

type JiraCommentPage = {
  comments?: JiraComment[];
  total?: number;
};

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|tiff?|avif|heic)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|m4v|mov|webm|ogv|avi|mkv|wmv|flv)$/i;
/** 只把已知附件扩展名当嵌入目标：避免 "Hello! world.com!" 被误判成附件。 */
const ATTACHMENT_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|tiff?|avif|heic|mp4|m4v|mov|webm|ogv|avi|mkv|wmv|flv|pdf|txt|log|csv|json|zip|gz|tgz|tar|rar|7z|docx?|xlsx?|pptx?|md|patch|diff|ya?ml)$/i;

/** 图片/视频在收件箱里无法渲染，直接丢弃（只留文件名纯属噪音）；其余附件保留占位。 */
function mediaPlaceholder(name: string): string {
  const file = name.trim();
  if (VIDEO_EXT_RE.test(file) || IMAGE_EXT_RE.test(file)) return "";
  return file ? `[附件] ${file}` : "";
}

/** 嵌入目标是附件名或远程 URL；URL 只取最后一段做展示名。 */
function mediaName(target: string): string {
  const value = target.trim();
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const last = new URL(value).pathname.split("/").filter(Boolean).pop() ?? "";
    return decodeURIComponent(last) || value;
  } catch {
    return value;
  }
}

/**
 * Server/DC 的 description/comment 是 wiki markup：`!file.mp4|width=672!`
 * 这类附件嵌入不是 Markdown，直接渲染会露出原始 `!...!` 语法。收件箱只读、
 * 也拿不到带鉴权的附件内容：图片/视频渲染不出来，直接丢弃；其它附件保留
 * 纯文本占位（带文件名便于对照原 issue）。
 */
export function jiraWikiMediaToText(value: string): string {
  return value
    // 媒体嵌入：!file.png! / !file.mp4|width=672,alt="..."! / !https://...!
    // 排除 markdown 图片语法 ![alt](url)，避免把它的起始 ! 当成嵌入
    .replace(/(?<!\\)!([^!\n[]+?)!/g, (match, raw: string) => {
      const [target = "", ...params] = raw.split("|");
      const name = target.trim();
      if (!name) return match;
      // 只认「带参数 / URL / 已知附件扩展名」的目标，否则正文里的
      // "Wow! Great!"、域名 "world.com" 这类成对感叹号会被误当成附件嵌入
      const looksLikeFile =
        params.length > 0 || ATTACHMENT_EXT_RE.test(name);
      if (!looksLikeFile && !/^https?:\/\//i.test(name)) return match;
      return mediaPlaceholder(mediaName(name));
    })
    // 附件链接：[^file.pdf]
    .replace(/\[\^([^\]\n]+)\]/g, (_match, raw: string) =>
      mediaPlaceholder(mediaName(raw)),
    )
    // 媒体占位被丢弃后会留下空行/行尾空格，顺手收敛掉
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n");
}

/** Jira Cloud v3 的富文本是 ADF；把常见节点转成可读 Markdown/纯文本。 */
function adfNode(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as {
    type?: string;
    text?: string;
    content?: unknown[];
    attrs?: Record<string, unknown>;
  };
  const children = Array.isArray(n.content)
    ? n.content.map(adfNode).join("")
    : "";
  switch (n.type) {
    case "text":
      return n.text ?? "";
    case "hardBreak":
      return "\n";
    case "paragraph":
      return `${children}\n\n`;
    case "heading":
      return `## ${children.trim()}\n\n`;
    case "bulletList":
      return `${(n.content ?? [])
        .map((item) => `- ${adfNode(item).trim()}`)
        .join("\n")}\n\n`;
    case "orderedList":
      return `${(n.content ?? [])
        .map((item, index) => `${index + 1}. ${adfNode(item).trim()}`)
        .join("\n")}\n\n`;
    case "listItem":
      return children;
    case "codeBlock":
      return `\`\`\`\n${children.trim()}\n\`\`\`\n\n`;
    case "blockquote":
      return `> ${children.trim().replace(/\n/g, "\n> ")}\n\n`;
    case "mention":
      return `@${String(n.attrs?.text ?? "")}`;
    case "inlineCard":
      return String(n.attrs?.url ?? "");
    case "mediaSingle":
    case "mediaGroup":
      return children;
    case "media": {
      // 附件型 media 只有 id/collection，没有文件名；外链才有 url。
      // 图片/视频渲染不出来，连占位一起丢掉，避免正文被文件名噪音刷屏
      const file = mediaName(
        typeof n.attrs?.url === "string" ? n.attrs.url : "",
      );
      const placeholder = mediaPlaceholder(file);
      return placeholder ? `${placeholder}\n` : "";
    }
    case "rule":
      return "---\n\n";
    default:
      return children;
  }
}

function jiraRichText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return jiraWikiMediaToText(value).trim() || undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const text = adfNode(value).trim();
  return text || undefined;
}

async function fetchJiraDetail(
  ctx: ConnectorFetchContext,
  input: { key: string },
): Promise<InboxExternalDetail> {
  const issueKey = input.key.trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(issueKey)) {
    throw new ConnectorError("config", `${LABEL}：无法解析 Issue 编号`);
  }
  const base = baseOf(ctx.config);
  const requestHeaders = headers(ctx);

  const issueRes = await ctx.http({
    url: `${base}/rest/api/2/issue/${encodeURIComponent(issueKey)}?fields=summary,description,status,assignee,reporter,labels,updated`,
    headers: requestHeaders,
    timeoutMs: 15_000,
  });
  assertOk(issueRes, {
    label: LABEL,
    authHint:
      "邮箱或 API Token 不正确；Server/DC 请把认证方式切换为 Personal Access Token",
    configHint: "Jira 地址不可用，请检查站点地址",
    notFoundHint: "Issue 不存在或无权访问（可能已被删除，或 JQL 已失效）",
  });
  const issue = parseJson<JiraIssueDetail>(issueRes, LABEL);
  const fields = issue.fields ?? {};

  let comments: JiraComment[] = [];
  let commentTotal = 0;
  try {
    const commentsRes = await ctx.http({
      url: `${base}/rest/api/2/issue/${encodeURIComponent(issueKey)}/comment?maxResults=30&orderBy=created`,
      headers: requestHeaders,
      timeoutMs: 15_000,
    });
    assertOk(commentsRes, { label: LABEL });
    const page = parseJson<JiraCommentPage>(commentsRes, LABEL);
    comments = Array.isArray(page.comments) ? page.comments : [];
    commentTotal = Number(page.total ?? comments.length);
  } catch {
    comments = [];
  }

  const body = clampMultiline(
    jiraRichText(fields.description),
    20_000,
  );
  return {
    ...(clampText(fields.summary, 300)
      ? { title: clampText(fields.summary, 300) }
      : {}),
    ...(body ? { body } : {}),
    ...(fields.status?.name ? { state: fields.status.name } : {}),
    ...(fields.reporter?.displayName
      ? { author: fields.reporter.displayName }
      : {}),
    ...(fields.assignee?.displayName
      ? { assignee: fields.assignee.displayName }
      : {}),
    ...(Array.isArray(fields.labels) && fields.labels.length
      ? {
          labels: fields.labels
            .map((label) => clampText(label, 60))
            .filter((label): label is string => Boolean(label))
            .slice(0, 10),
        }
      : {}),
    url: `${base}/browse/${encodeURIComponent(issueKey)}`,
    ...(isoOrUndefined(fields.updated)
      ? { updatedAt: isoOrUndefined(fields.updated) }
      : {}),
    comments: comments.slice(0, 30).map((comment, index) => ({
      id: String(comment.id ?? index),
      ...(comment.author?.displayName
        ? { author: comment.author.displayName }
        : {}),
      body: clampMultiline(jiraRichText(comment.body), 6_000) ?? "",
      ...(isoOrUndefined(comment.created)
        ? { createdAt: isoOrUndefined(comment.created) }
        : {}),
    })),
    ...(commentTotal > 30 || (body && body.length >= 20_000)
      ? { truncated: true }
      : {}),
  };
}

/** 纯文本 → 最简 ADF（段落 + hardBreak）；评论只支持基础文本，够用即可。 */
function textToAdf(text: string): unknown {
  const content = text
    .split(/\n{2,}/)
    .map((block) => {
      const inline: unknown[] = [];
      block.split("\n").forEach((line, index) => {
        if (index > 0) inline.push({ type: "hardBreak" });
        if (line) inline.push({ type: "text", text: line });
      });
      return inline.length > 0
        ? { type: "paragraph", content: inline }
        : null;
    })
    .filter(Boolean);
  return { type: "doc", version: 1, content };
}

async function postJiraComment(
  ctx: ConnectorFetchContext,
  input: { key: string; body: string },
): Promise<void> {
  const issueKey = input.key.trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(issueKey)) {
    throw new ConnectorError("config", `${LABEL}：无法解析 Issue 编号`);
  }
  const base = baseOf(ctx.config);
  const cloud = authModeOf(ctx) === "cloud";
  const url = cloud
    ? `${base}/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`
    : `${base}/rest/api/2/issue/${encodeURIComponent(issueKey)}/comment`;
  const res = await ctx.http({
    url,
    method: "POST",
    headers: {
      ...headers(ctx),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(
      cloud ? { body: textToAdf(input.body) } : { body: input.body },
    ),
    timeoutMs: 20_000,
  });
  assertOk(res, {
    label: LABEL,
    authHint: "Token 需要写评论权限",
    configHint: "Jira 地址不可用，请检查站点地址",
    notFoundHint: "Issue 不存在或无权评论",
  });
}

export const jiraAdapter: ConnectorAdapter = {
  provider: "jira",
  label: LABEL,

  async fetch(ctx) {
    const result = await fetchIssues(ctx);
    return { items: result.items, complete: result.complete };
  },

  detail(ctx, input) {
    return fetchJiraDetail(ctx, input);
  },

  postComment(ctx, input) {
    return postJiraComment(ctx, input);
  },

  async test(ctx): Promise<ConnectorTestResult> {
    const base = baseOf(ctx.config);
    const res = await ctx.http({
      url: `${base}/rest/api/2/myself`,
      headers: headers(ctx),
      timeoutMs: 15_000,
    });
    assertOk(res, {
      label: LABEL,
      authHint:
        "邮箱或 API Token 不正确；Server/DC 请把认证方式切换为 Personal Access Token",
      configHint: "Jira 地址不可用，请检查站点地址",
    });
    const me = parseJson<JiraMyself>(res, LABEL);
    let itemCount: number | undefined;
    try {
      const result = await fetchIssues(ctx);
      itemCount = result.items.length;
    } catch (error) {
      // 账号能登录但 JQL/搜索接口失败：把原因带出来，测试连接不能只报“成功”
      throw error instanceof ConnectorError
        ? error
        : new ConnectorError(
            "http",
            `${LABEL}：搜索接口失败：${errorSnippet(String(error))}`,
          );
    }
    return {
      accountName: clampText(me.displayName ?? me.emailAddress, 80),
      itemCount,
    };
  },

  async listSources(ctx): Promise<ConnectorSource[]> {
    const base = baseOf(ctx.config);
    // Cloud 走 v3 search（分页形状）；Server/DC 无该端点，回退 v2 全量数组。
    // id=项目 key，与 issue 条目的 sourceName（project.key）同口径。
    if (authModeOf(ctx) === "server") {
      const res = await ctx.http({
        url: `${base}/rest/api/2/project`,
        headers: headers(ctx),
        timeoutMs: 15_000,
      });
      assertOk(res, {
        label: LABEL,
        authHint: "Personal Access Token 无效或权限不足",
        configHint: "Jira 地址不可用，请检查站点地址",
      });
      const parsed = parseJson<unknown>(res, LABEL);
      if (!Array.isArray(parsed)) return [];
      const out: ConnectorSource[] = [];
      for (const row of parsed as Array<{ key?: string; name?: string }>) {
        const id = clampText(row.key, 120);
        if (!id) continue;
        const label = clampText(row.name, 120);
        out.push({ id, ...(label && label !== id ? { label } : {}) });
      }
      return out;
    }
    const res = await ctx.http({
      url: `${base}/rest/api/3/project/search?maxResults=100`,
      headers: headers(ctx),
      timeoutMs: 15_000,
    });
    assertOk(res, {
      label: LABEL,
      authHint: "邮箱或 API Token 不正确",
      configHint: "Jira 地址不可用，请检查站点地址",
    });
    const parsed = parseJson<{ values?: Array<{ key?: string; name?: string }> }>(res, LABEL);
    const out: ConnectorSource[] = [];
    for (const row of parsed.values ?? []) {
      const id = clampText(row.key, 120);
      if (!id) continue;
      const label = clampText(row.name, 120);
      out.push({ id, ...(label && label !== id ? { label } : {}) });
    }
    return out;
  },
};
