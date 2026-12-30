/**
 * 远程项目工具实现：bash/read/write/edit/task_output/task_stop 的 SSH 版。
 *
 * 返回信封与 Rust 宿主 tool_exec.rs 同形（hostToolCall 消费方零改动）：
 * `{ output, truncated?, exitCode?, totalLines?, base64?, mimeType?, bytes? }`。
 * bash 永远不因非零退出码抛错（退出码进信封，命令失败是结果不是异常）；
 * 连接/认证失败抛 RemoteSshError（对模型呈现为工具错误）。
 *
 * 与本地宿主的有意差异（v1 降级，见 docs/remote-ssh-projects.md）：
 * - 不维护 read-state 去重台账（重复全文 read 的 Wasted call 提示不生效）；
 * - 检查点由调用方（hostTool 分流处）跳过；
 * - 密钥注入/访问加速环境不生效（那些是 Rust 侧注入的本地派生 env）。
 */
import { extname, isAbsolute, posix } from "node:path";
import type { RemoteTarget } from "../../types";
import { quotePosixShellArg, REMOTE_OUTPUT_CAP_BYTES } from "./ssh-exec";
import { remoteExec, remoteExecBash, startRemoteBash } from "./exec";
import { applyBatchEdits, applyEditMatch, editMatchedNote } from "pi-edit-match";

/** 与 Rust 信封对齐的结果形状（见 hostdb.ts hostToolCall 泛型） */
export type RemoteToolResult = {
  output: string;
  truncated?: boolean;
  exitCode?: number | null;
  /** 输出是否为空（不含截断提示）：包层的「exit 1 且无输出不算失败」判据 */
  noOutput?: boolean;
  totalLines?: number;
  base64?: string;
  mimeType?: string;
  bytes?: number;
};

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const READ_MAX_BYTES = 2 * 1024 * 1024;

/** 相对路径按会话远端 cwd 解析（对齐本地 resolveToolPath 语义；~ 交给远端 shell） */
export function resolveRemotePath(cwd: string, filePath: string): string {
  const p = filePath.trim();
  if (!p) throw new Error("file_path is required");
  if (isAbsolute(p) || p.startsWith("~")) return p;
  return posix.normalize(posix.join(cwd.replaceAll("\\", "/"), p));
}

/** 写入根收敛：远端只允许写会话工作目录内（bash 的越界由审批门管） */
export function assertWriteInRoot(cwd: string, absPath: string): void {
  const root = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
  const target = absPath.replaceAll("\\", "/").replace(/\/+$/, "");
  if (target === root) return;
  if (!target.startsWith(`${root}/`)) {
    throw new Error(
      `写入被拒绝：远程会话只允许写工作目录（${root}）内的文件，目标 ${absPath} 越界`,
    );
  }
}

/* ------------------------------ 后台任务表 ------------------------------ */

type RemoteBgTask = {
  id: number;
  owner: string;
  /** 停止句柄（CLI 子进程或 ssh2 通道，见 exec.ts startRemoteBash） */
  stop: () => void;
  chunks: string[];
  bytes: number;
  truncated: boolean;
  done: boolean;
  exitCode: number | null;
};

/** 全局任务表（对齐 Rust 宿主的 owner 语义：task_output/task_stop 只认本线程） */
const bgTasks = new Map<number, RemoteBgTask>();
let nextBgTaskId = 1;
const BG_OUTPUT_CAP = 256 * 1024;
const REMOTE_TASK_OUTPUT_WAIT_MAX_MS = 30_000;

function evictDoneBgTasks(): void {
  if (bgTasks.size <= 32) return;
  for (const [id, task] of bgTasks) {
    if (task.done && bgTasks.size > 32) bgTasks.delete(id);
  }
}

/* ------------------------------ 各工具实现 ------------------------------ */

async function remoteBash(
  target: RemoteTarget,
  cwd: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  owner: string,
): Promise<RemoteToolResult> {
  const command = String(params.command ?? "").trim();
  if (!command) throw new Error("command is required");

  if (params.runInBackground !== true) {
    const timeoutMs = Math.min(Math.max(Number(params.timeout) || 120_000, 1_000), 600_000);
    // stderr 经脚本的 exec 2>&1 并入 stdout（按真实先后交错，排查构建日志必需）；
    // bash 语义：命令失败（含 cd 失败）是结果不是异常——exitCode 进信封
    const result = await remoteExecBash(target, command, cwd, {
      timeoutMs,
      signal,
    });
    const output = result.truncated
      ? `${result.stdout}\n…[output truncated at ${Math.round(REMOTE_OUTPUT_CAP_BYTES / 1024)}KB]`
      : result.stdout;
    return {
      output,
      exitCode: result.exitCode,
      truncated: result.truncated || undefined,
      // 与本地宿主同口径：远端 git diff --quiet / grep 无匹配也会 exit 1，
      // 包层靠这个判据豁免（否则远端这类命令会被当失败）
      noOutput: result.stdout.trim().length === 0,
    };
  }

  // 后台：CLI 子进程 / ssh2 通道统一句柄，输出进内存（tail 256KB 语义对齐 Rust）
  evictDoneBgTasks();
  const id = nextBgTaskId++;
  const task: RemoteBgTask = {
    id,
    owner,
    stop: () => {},
    chunks: [],
    bytes: 0,
    truncated: false,
    done: false,
    exitCode: null,
  };
  bgTasks.set(id, task);
  const handle = startRemoteBash(target, command, cwd, (chunk) => {
    if (task.done) return;
    task.bytes += chunk.length;
    if (task.bytes >= BG_OUTPUT_CAP) task.truncated = true;
    task.chunks.push(chunk);
  });
  task.stop = handle.stop;
  void handle.whenDone.then((code) => {
    task.done = true;
    task.exitCode = code ?? 0;
  });
  return {
    output: `Background task started (taskId: ${id}). Use task_output to read collected output; task_stop to kill.`,
    exitCode: null,
  };
}

async function remoteTaskOutput(
  params: Record<string, unknown>,
  owner: string,
  signal?: AbortSignal,
): Promise<RemoteToolResult> {
  const taskId = Number(params.taskId);
  const task = bgTasks.get(taskId);
  if (!task || task.owner !== owner) {
    throw new Error(`task not found: ${taskId}`);
  }
  const rawWait = Number(params.waitMs);
  const waitMs = Number.isFinite(rawWait)
    ? Math.max(0, Math.min(Math.trunc(rawWait), REMOTE_TASK_OUTPUT_WAIT_MAX_MS))
    : 0;
  if (waitMs > 0 && !task.done) {
    const deadline = Date.now() + waitMs;
    while (!task.done && bgTasks.get(taskId) === task && !signal?.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(50, remaining)));
    }
  }
  const body = task.chunks.join("");
  const tail = body.length > BG_OUTPUT_CAP ? body.slice(body.length - BG_OUTPUT_CAP) : body;
  return {
    output:
      (task.truncated ? "…[earlier output truncated]\n" : "") +
      (tail || (task.done ? "(no output)" : "(no output yet)")) +
      (task.done
        ? `\n[task finished with exit code ${task.exitCode}]`
        : "\n[task still running]"),
    truncated: task.truncated || undefined,
    exitCode: task.done ? task.exitCode : null,
  };
}

function remoteTaskStop(params: Record<string, unknown>, owner: string): RemoteToolResult {
  const taskId = Number(params.taskId);
  const task = bgTasks.get(taskId);
  if (!task || task.owner !== owner) {
    throw new Error(`task not found: ${taskId}`);
  }
  if (!task.done) {
    // 杀本地 ssh：通道关闭 → 远端命令树收 SIGHUP。2s 后强杀兜忽略 TERM 的进程
    task.stop();
    return { output: `Task ${taskId} kill signal sent (process tree terminating).` };
  }
  return { output: `Task ${taskId} already finished (exit ${task.exitCode}).` };
}

async function remoteRead(
  target: RemoteTarget,
  cwd: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<RemoteToolResult> {
  const filePath = String(params.file_path ?? "").trim();
  if (!filePath) throw new Error("file_path is required");
  const abs = resolveRemotePath(cwd, filePath);
  const mime = IMAGE_MIME[extname(abs).toLowerCase()];
  if (mime) {
    // 图片：base64 直读（≤2MiB），信封形状与 Rust read 一致
    // base64 -w 0 是 GNU；busybox/macOS 用 openssl base64 -A 兜底
    const { stdout } = await remoteExec(
      target,
      `base64 -w 0 ${quotePosixShellArg(abs)} 2>/dev/null || openssl base64 -A -in ${quotePosixShellArg(abs)}`,
      { cwd, signal, maxOutputBytes: Math.ceil((IMAGE_MAX_BYTES * 4) / 3) + 64 },
    );
    const b64 = stdout.replace(/\s+/g, "");
    if (!b64) throw new Error(`cannot read image: ${abs}`);
    const bytes = Math.floor((b64.length * 3) / 4);
    if (bytes > IMAGE_MAX_BYTES) {
      throw new Error(`image too large (${Math.round(bytes / 1024)}KB > 2MiB); downscale first`);
    }
    return { output: `[image: ${abs}]`, base64: b64, mimeType: mime, bytes };
  }

  // 文本：行数先探（截断标志用），sed 窗口只取 offset/limit 段——任意大小的
  // 文件都能分页读（对齐本地 Rust read 语义；窗口超长行由输出上限截断兜底）。
  // offset/limit 取整：模型传 2.5 这类小数会让 sed '2.5,10p' 直接语法报错
  const offset = Math.max(1, Math.floor(Number(params.offset) || 1));
  const limit = Math.max(1, Math.min(Math.floor(Number(params.limit) || 2000), 2000));
  const stat = await remoteExec(target, `wc -l < ${quotePosixShellArg(abs)}`, {
    cwd,
    signal,
    timeoutMs: 30_000,
  });
  const totalLines = Number(stat.stdout.trim().split(/\s+/).pop()) || 0;
  const endLine = offset + limit - 1;
  const { stdout } = await remoteExec(
    target,
    `sed -n '${offset},${endLine}p' ${quotePosixShellArg(abs)} | cat -n`,
    { cwd, signal },
  );
  // sed -n X,Yp | cat -n 的行号从 1 重数：改回绝对行号（cat -n 风格宽列）
  const width = Math.max(6, String(Math.max(totalLines, endLine)).length);
  const body = stdout
    .replace(/\n$/, "")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const m = /^\s*(\d+)\t(.*)$/.exec(line);
      if (!m) return line;
      return `${String(Number(m[1]) + offset - 1).padStart(width, " ")}\t${m[2]}`;
    })
    .join("\n");
  return {
    output: body || "(empty file)",
    totalLines,
    truncated: offset + limit - 1 < totalLines || undefined,
  };
}

/**
 * 远程写回命令（write/edit 共用）：常规文件走「同目录临时文件 + mv」原子替换，
 * SSH 连接在写入途中断开时，远端目标要么是完整的旧内容、要么是完整的新内容，
 * 不会停在半截；chmod 还原原文件权限（cat > 新建文件拿到的是 umask 默认值，
 * 会丢可执行位）。以下情形退回原地 cat >（与改动前逐字同语义）：
 * - 目标是符号链接：写到链接指向的文件；
 * - 目标不是普通文件（目录、FIFO、socket、设备）：mv 会把它整个换成普通文件；
 * - 目标有多个硬链接：mv 会让其它链接停在旧内容；
 * - 临时文件建不出来（目录不可写但文件可写、文件名放不下 .tmp- 后缀）：重定向
 *   由 shell 在启动 cat 之前完成，失败时 stdin 一个字节都没被读，可以安全重放。
 *
 * 临时文件写到一半失败（磁盘满等）则删掉临时文件并非零退出——stdin 已被消费，
 * 不能重放，但目标分毫未动。
 *
 * POSIX 假设与既有 cat/wc/mkdir 命令一致；stat 的 GNU(-c)/BSD(-f) 两种写法兜底。
 * 导出仅为单测：用本机 sh -c 实跑这条命令验证 shell 语义。
 */
export function remoteWriteCommand(abs: string): string {
  const file = quotePosixShellArg(abs);
  const mode = `$(stat -c %a ${file} 2>/dev/null || stat -f %Lp ${file} 2>/dev/null || true)`;
  const links = `$(stat -c %h ${file} 2>/dev/null || stat -f %l ${file} 2>/dev/null || echo 1)`;
  return (
    `m=${mode}; n=${links}; ` +
    `if [ -h ${file} ] || [ "$n" -gt 1 ] 2>/dev/null || { [ -e ${file} ] && [ ! -f ${file} ]; }; then ` +
    `cat > ${file}; else ` +
    `t=${file}.tmp-$$ && cat > "$t" && { [ -z "$m" ] || chmod "$m" "$t"; } && mv -f "$t" ${file} ` +
    `|| { [ -e "$t" ] && { rm -f "$t"; exit 1; }; cat > ${file}; }; fi`
  );
}

async function remoteWrite(
  target: RemoteTarget,
  cwd: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<RemoteToolResult> {
  const filePath = String(params.file_path ?? "").trim();
  const content = String(params.content ?? "");
  if (!filePath) throw new Error("file_path is required");
  const abs = resolveRemotePath(cwd, filePath);
  assertWriteInRoot(cwd, abs);
  const append = params.mode === "append";
  const dir = posix.dirname(abs.replaceAll("\\", "/"));
  await remoteExec(target, `mkdir -p ${quotePosixShellArg(dir)}`, {
    cwd,
    signal,
    timeoutMs: 30_000,
  });
  await remoteExec(
    target,
    append ? `cat >> ${quotePosixShellArg(abs)}` : remoteWriteCommand(abs),
    { cwd, signal, stdin: content, timeoutMs: 60_000 },
  );
  return {
    output: `File ${append ? "appended" : "written"}: ${abs} (${Buffer.byteLength(content, "utf8")} bytes)`,
  };
}

async function remoteEdit(
  target: RemoteTarget,
  cwd: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<RemoteToolResult> {
  const filePath = String(params.file_path ?? "").trim();
  if (!filePath) throw new Error("file_path is required");
  // 归一（与本地两处执行点同语义，见 normalizeEditMembers 注释）：sidecar 侧
  // prepareEditArguments 已规范成 edits[]，这里再兜底旧形态
  const { members, replaceAll } = normalizeEditMembers(params);
  if (members.length === 0) {
    throw new Error("edit input is invalid: provide edits[] (oldText/newText) or legacy old_string/new_string");
  }
  if (replaceAll && members.length > 1) {
    throw new Error("replace_all applies to single-edit calls only; batch edits must each match uniquely");
  }
  const abs = resolveRemotePath(cwd, filePath);
  assertWriteInRoot(cwd, abs);
  // 读全文 → 本侧替换 → 写回（语义与本地 edit 一致：降级匹配 + 唯一性）。
  // 上限内必须整读整写：默认 512KB 输出上限会把中等文件截断，写回即丢数据
  const stat = await remoteExec(target, `wc -c < ${quotePosixShellArg(abs)}`, {
    cwd,
    signal,
    timeoutMs: 30_000,
  });
  const totalBytes = Number(stat.stdout.trim().split(/\s+/).pop()) || 0;
  if (totalBytes > READ_MAX_BYTES) {
    throw new Error(
      `file too large for edit (${Math.round(totalBytes / 1024)}KB > 2MiB); split the change or use bash + sed`,
    );
  }
  const { stdout } = await remoteExec(target, `cat ${quotePosixShellArg(abs)}`, {
    cwd,
    signal,
    maxOutputBytes: READ_MAX_BYTES,
  });
  const content = stdout;
  // 单成员走原单条管线（文案逐字节不变）；多成员走批量管线——读全文一次、
  // 整批原子替换、写回一次，与本地 edit 同款原子语义。宽策略命中后的
  // 自愈提示更重要——模型需要知道实际写入与其输入有差异
  if (members.length === 1) {
    const { oldText: oldString, newText: newString } = members[0]!;
    const applied = applyEditMatch({ content, filePath: abs, oldString, newString, replaceAll });
    if (!applied.ok) throw new Error(applied.error);
    const { updated, count, strategy } = applied;
    await remoteExec(target, remoteWriteCommand(abs), {
      cwd,
      signal,
      stdin: updated,
      timeoutMs: 60_000,
    });
    return {
      output: `File edited: ${abs} (${count} replacement${count > 1 ? "s" : ""})${editMatchedNote(strategy)}`,
    };
  }
  const applied = applyBatchEdits({ content, filePath: abs, edits: members });
  if (!applied.ok) throw new Error(applied.error);
  await remoteExec(target, remoteWriteCommand(abs), {
    cwd,
    signal,
    stdin: applied.updated,
    timeoutMs: 60_000,
  });
  const note = applied.notes.length > 0 ? ` (${applied.notes.join("; ")})` : "";
  return {
    output: `File edited: ${abs} (${applied.count} block${applied.count > 1 ? "s" : ""} replaced)${note}`,
  };
}

/** edit 参数归一：sidecar 的 prepareEditArguments 已把模型参数规范成 edits[]，
 *  这里兜底旧形态。三处执行点共用同一份归一语义（同步纪律；与
 *  apps/electron/main/tool-exec.ts、local-host/tool-exec.ts 的同名函数逐字一致）。 */
function normalizeEditMembers(params: Record<string, unknown>): {
  members: Array<{ oldText: string; newText: string }>;
  replaceAll: boolean;
} {
  const asMember = (value: unknown): { oldText: string; newText: string } | null => {
    if (!value || typeof value !== "object") return null;
    const v = value as Record<string, unknown>;
    const oldText =
      typeof v.oldText === "string" ? v.oldText : typeof v.old_string === "string" ? v.old_string : null;
    const newText =
      typeof v.newText === "string" ? v.newText : typeof v.new_string === "string" ? v.new_string : null;
    return oldText !== null && newText !== null ? { oldText, newText } : null;
  };
  let members: Array<{ oldText: string; newText: string }> = [];
  if (Array.isArray(params.edits)) {
    members = (params.edits as unknown[]).map(asMember).filter((m): m is { oldText: string; newText: string } => m !== null);
  } else {
    const single = asMember(params.edits);
    if (single) members = [single];
  }
  if (members.length === 0) {
    const legacy = asMember({ old_string: params.old_string, new_string: params.new_string });
    if (legacy) members = [legacy];
  }
  return { members, replaceAll: params.replace_all === true };
}

/* ------------------------------ 分发入口 ------------------------------ */

/** hostTool.execute 的远程分支：与 hostToolCall 同签名（name/cwd/params/signal/owner） */
export async function remoteToolCall(
  name: string,
  cwd: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  owner: string,
  target: RemoteTarget,
): Promise<RemoteToolResult> {
  switch (name) {
    case "bash":
      return remoteBash(target, cwd, params, signal, owner);
    case "read":
      return remoteRead(target, cwd, params, signal);
    case "write":
      return remoteWrite(target, cwd, params, signal);
    case "edit":
      return remoteEdit(target, cwd, params, signal);
    case "task_output":
      return remoteTaskOutput(params, owner, signal);
    case "task_stop":
      return remoteTaskStop(params, owner);
    default:
      throw new Error(`remote execution not supported for tool: ${name}`);
  }
}

/** 远程 glob/grep 共用的文件列举（M3 搜索改道用；返回相对 cwd 的 posix 路径） */
export async function remoteListFiles(
  target: RemoteTarget,
  cwd: string,
  base: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const result = await remoteExec(
    target,
    // 排除 node_modules/.git 与「隐藏目录之下」的文件；隐藏文件本身保留
    //（与本地 walkFiles 语义一致：跳隐藏目录、不跳隐藏文件）
    `find ${quotePosixShellArg(base)} -type f ` +
      `-not -path '*/node_modules/*' -not -path '*/.git/*' -not -path '*/.*/*' ` +
      `2>/dev/null | head -c ${4 * 1024 * 1024}`,
    { cwd, signal, timeoutMs: 60_000 },
  );
  const prefix = cwd.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((abs) => (abs.startsWith(prefix) ? abs.slice(prefix.length) : abs));
}
