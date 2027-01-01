/**
 * Shell 操作策略：把 bash 命令分成“查看 / 验证 / 命令自身写 / 手工改 / 动态”。
 *
 * 目的不是禁 bash，而是保证：
 * - Plan / Goal 协商期只放行查看和验证；
 * - Agent 正常轮不允许用 shell 手写项目文件，手工编辑必须走 write/edit，
 *   这样逐文件 checkpoint/diff 才成立；
 * - formatter / codegen / 测试 / 构建等“命令本身负责写”的操作保留。
 *
 * 语法解析用 tree-sitter-bash；策略、命令白名单与错误处理由 Kova 自己维护。
 * 解析器不可用时退回保守扫描器：仍能识别 sed -i/重定向/heredoc 等高信号形态，
 * 其余归 dynamic，不静默放行。
 */
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { Language, Parser, type Node as SyntaxNode } from "web-tree-sitter";
import bashGrammarPath from "tree-sitter-bash/tree-sitter-bash.wasm" with { type: "file" };
import treeSitterWasmPath from "web-tree-sitter/web-tree-sitter.wasm" with { type: "file" };
import { logErr } from "../log";
import {
  classifyShellRule,
  type ShellArg,
} from "./shell-policy-rules";

export type ShellOperationClass =
  | "inspect"
  | "verify"
  | "managed-write"
  | "inline-edit"
  | "dynamic";

export type ShellPolicyContext = {
  cwd?: string;
  /** 项目根：主工作区 + 项目附加根 */
  roots?: readonly string[];
  /** 允许写临时产物的目录；落到这里不按项目手写处理 */
  tempRoots?: readonly string[];
};

const RANK: Record<ShellOperationClass, number> = {
  inspect: 0,
  verify: 1,
  "managed-write": 2,
  dynamic: 3,
  "inline-edit": 4,
};

let parser: Parser | null = null;
let initPromise: Promise<void> | undefined;

/** 启动闸门内调一次；失败只记日志，分类退回保守扫描器。 */
export function initShellPolicy(): Promise<void> {
  initPromise ??= (async () => {
    try {
      const runtime = readFileSync(treeSitterWasmPath);
      await Parser.init({ wasmBinary: runtime } as never);
      const language = await Language.load(readFileSync(bashGrammarPath));
      const next = new Parser();
      next.setLanguage(language);
      parser = next;
    } catch (err) {
      logErr(
        "shell-policy: parser init failed, using conservative fallback:",
        err instanceof Error ? err.message : String(err),
      );
      parser = null;
    }
    if (!parser && process.env.PI_SHELL_POLICY_SELFTEST === "1") {
      throw new Error("shell-policy: parser unavailable (WASM asset missing)");
    }
  })();
  return initPromise;
}

/** 测试辅助：清空解析器与初始化缓存 */
export function resetShellPolicyForTest(): void {
  parser = null;
  initPromise = undefined;
}

function worse(a: ShellOperationClass, b: ShellOperationClass): ShellOperationClass {
  return RANK[a] >= RANK[b] ? a : b;
}

/** 命令分类（同步）：parser 就绪时走语法树，否则退回快扫。 */
export function classifyShellCommand(
  command: string,
  context: ShellPolicyContext = {},
): ShellOperationClass {
  const text = command.trim();
  if (!text) return "dynamic";
  if (!parser) return classifyFallback(text, context);
  try {
    const tree = parser.parse(text);
    if (!tree) return classifyFallback(text, context);
    try {
      // 本次分类独享可变副本：&& 链上的字面量 cd 会改写副本的 cwd，
      // 调用方的 context 与递归子调用（bash -c / pnpm exec 的子 shell）互不泄漏
      return classifyNode(tree.rootNode, { ...context });
    } finally {
      tree.delete();
    }
  } catch (err) {
    logErr(
      "shell-policy: parse failed, using conservative fallback:",
      err instanceof Error ? err.message : String(err),
    );
    return classifyFallback(text, context);
  }
}

/**
 * 从 managed-write bash 命令中提取「明确的目标文件参数」（窄版进检查点专用）。
 * 用 tree-sitter AST 解析（绝不手写正则切 shell 引号/转义），以下任一不满足即返回 []：
 * - parser 不可用；含重定向、管道、`;`/`&&`/`||` 拼接、后台 `&`、多语句；
 * - 存在环境变量赋值前缀、命令替换 / 变量展开 / 花括号展开 / 波浪号 `~` / 反斜杠转义混淆；
 * - 提取出的参数含通配符 `*?[`、`.`、`..`、绝对路径、目录参数、非普通文件扩展名（prettier/eslint）等。
 * 路径解析与越界过滤由调用方按 cwd 处理（这里只返回去转义后的原始文件参数列表）。
 */
export function extractBashManagedWriteTargetsAst(
  command: string,
): { verb: string; targets: string[] } | null {
  const text = command.trim();
  if (!text || !parser) return null;
  let tree;
  try {
    tree = parser.parse(text);
    if (!tree) return null;
    const root = tree.rootNode;
    const tokens = root.children.filter((c) => c.type !== "comment");
    // 严格单条 command（排除匿名 `&` / `;` / 重定向节点、多语句等）
    if (root.type !== "program" || tokens.length !== 1 || tokens[0]!.type !== "command") {
      return null;
    }
    const cmdNode = tokens[0]!;
    if (cmdNode.children.some((ch) => ch.type === "variable_assignment")) return null;
    const nameNode = cmdNode.childForFieldName("name");
    if (!nameNode || nameNode.type !== "command_name") return null;
    const rawNameText = nameNode.text;
    if (/[\\$`~]/.test(rawNameText)) return null;
    const verb = unquote(rawNameText).trim();
    if (verb !== "prettier" && verb !== "eslint" && verb !== "touch" && verb !== "rm" && verb !== "mv" && verb !== "cp") {
      return null;
    }

    const args: string[] = [];
    for (const argNode of cmdNode.childrenForFieldName("argument")) {
      const info = shellArgInfo(argNode);
      // dynamic（$ 展开、命令替换、拼接）或花括号/波浪号/反斜杠 → 一律不提取
      if (info.dynamic || argNode.type === "concatenation") return null;
      const raw = argNode.text;
      if (/[{}~]/.test(raw) || (!info.quoted && /\\/.test(raw))) return null;
      args.push(info.value);
    }

    // 各命令「带值选项」（短/长形式）：遇到时必须连同后一个参数一起跳过，
    // 避免 `prettier --write --config .prettierrc a.ts` 把 `.prettierrc` 当目标文件。
    const VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
      prettier: new Set(["--config", "-c", "--config-precedence", "--editorconfig", "--ignore-path", "--plugin", "--parser", "--print-width", "--tab-width", "--use-tabs=false", "--end-of-line"]),
      eslint: new Set(["--rule", "--rulesdir", "--config", "-c", "--resolve-plugins-relative-to", "--ignore-path", "--parser", "--parser-options", "--format", "-f", "--stdin-filename"]),
      touch: new Set(["-d", "--date", "-r", "--reference", "-t"]),
      rm: new Set(["--one-file-system", "--preserve-root", "--interactive"]),
      mv: new Set(["-t", "--target-directory", "-S", "--suffix"]),
      cp: new Set(["-t", "--target-directory", "-S", "--suffix"]),
    };
    const valueFlags = VALUE_FLAGS[verb]!;
    const positionals: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === "--") {
        for (let j = i + 1; j < args.length; j += 1) positionals.push(args[j]!);
        break;
      }
      if (a.startsWith("-") && a !== "-") {
        // 跳过带值 flag 的值；含 `=` 的 --flag=value 自成一体无需额外跳下一个
        if (valueFlags.has(a)) i += 1;
        continue;
      }
      positionals.push(a);
    }

    // 语义级提取
    if (verb === "prettier") {
      if (!args.includes("--write") && !args.includes("-w")) return null;
    } else if (verb === "eslint") {
      if (!args.includes("--fix")) return null;
    }
    let targets: string[] = [];
    if (verb === "prettier" || verb === "eslint" || verb === "touch" || verb === "rm") {
      targets = positionals;
    } else {
      // mv / cp：仅支持明确的「一源一目标」两参数形式；多源/目录拷贝超出窄版范围
      if (positionals.length !== 2) return null;
      targets = positionals; // mv/cp 都返回 [源, 目标]，由调用方校验同根并对 cp 取目标
    }

    if (targets.length === 0 || targets.length > 100) return null;
    for (const t of targets) {
      if (!t || t === "." || t === ".." || t.includes("*") || t.includes("?") || t.includes("[") || t.includes("\0")) return null;
      if ((verb === "prettier" || verb === "eslint") && !t.split("/").pop()!.includes(".")) return null;
    }
    return { verb, targets };
  } catch {
    return null;
  } finally {
    tree?.delete();
  }
}

/* ------------------------------- AST 遍历 ------------------------------- */

/** 免审批专用：纯本地只读文件查看命令（不含网络请求、分页器、提权、解释器、管道工具）。 */
const AUTO_APPROVE_SIMPLE_READONLY = new Set([
  "ls",
  "cat",
  "head",
  "wc",
  "pwd",
  "which",
  "stat",
  "file",
  "du",
  "df",
]);

const AUTO_APPROVE_GREP = new Set(["grep", "egrep", "fgrep"]);

const AUTO_APPROVE_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "describe",
]);

/**
 * Bash 免审批窄白名单（与 plan 模式的 inspect 分类刻意分离）：
 * plan 的 inspect 允许 curl GET、sudo ls 等「不改本地盘但影响外部状态」的命令；
 * 免审批跳过的是用户确认本身，标准必须严格得多——只放行**单条本地纯只读命令**。
 *
 * 强制约束（任一不满足即 false，交回常规审批流程）：
 * - tree-sitter parser 必须可用（不依赖 fallback 快扫）；
 * - AST 顶层只允许单个 `command`：天然排除 `|` 管道、`>`/`<` 重定向、`;`/`&&`/`||`
 *   拼接、后台 `&`、子 shell、`$(...)` 命令替换与多语句；
 * - 命令名必须是字面量（无变量展开）；不允许 `FOO=bar cmd` 赋值前缀（挡 PAGER=/GIT_PAGER= 注入）；
 * - 所有参数不得含运行时展开（`$` / 反引号）；命令专属 flag 黑名单兜底。
 */
export function isAutoApprovableBashCommand(command: string): boolean {
  const text = command.trim();
  if (!text || !parser) return false;
  const tree = parser.parse(text);
  if (!tree) return false;
  try {
    const root = tree.rootNode;
    // 严格只认一个 command 子节点：root 的任何匿名操作符节点（如尾部的 `&` 后台符、
    // `;`、`>` 重定向）都不能有——用 children（含匿名节点）而非 namedChildren 判断。
    const tokens = root.children.filter((c) => c.type !== "comment");
    if (root.type !== "program" || tokens.length !== 1 || tokens[0]!.type !== "command") {
      return false;
    }
    const cmdNode = tokens[0]!;
    // 不允许名称为非 command_name 字段（如变量赋值 variable_assignment 混在 command 节点里）
    if (cmdNode.children.some((child) => child.type === "variable_assignment")) {
      return false;
    }
    const nameNode = cmdNode.childForFieldName("name");
    if (!nameNode || nameNode.type !== "command_name") return false;
    const nameRaw = nameNode.text;
    if (/[$`\\]/.test(nameRaw)) return false;
    const rawName = nameRaw.replace(/^["']|["']$/g, "");
    if (!rawName || rawName.includes("/") || rawName.includes(" ")) return false;
    // 排除 pwd/stat 之外可能被 alias/function 覆盖？非交互 bash 默认不展开 alias，环境 profile
    // 函数理论上存在，但对 ls/cat/git 等内建查看风险极低（与 plan 放行同源假设）。

    const args: string[] = [];
    for (const argNode of cmdNode.childrenForFieldName("argument")) {
      // number 节点（如 `head -n 20` 的 `20`）是纯字面量；word 拒绝含反斜杠转义与 `$`/反引号
      // 的形态（避免 `f\print` 之类的转义混淆）；string/raw_string 拒绝内部含展开的形态。
      if (argNode.type === "number") {
        args.push(argNode.text);
        continue;
      }
      if (argNode.type === "word") {
        if (/[\\$`]/.test(argNode.text)) return false;
        args.push(argNode.text);
        continue;
      }
      if (argNode.type === "string" || argNode.type === "raw_string") {
        const info = shellArgInfo(argNode);
        if (info.dynamic) return false;
        args.push(info.value);
        continue;
      }
      // 其它一切节点类型（expansion / concatenation / 命令替换等）一律不放行
      return false;
    }
    return autoApproveReadonlyCommandArgs(rawName, args);
  } catch {
    return false;
  } finally {
    tree.delete();
  }
}

function autoApproveReadonlyCommandArgs(name: string, args: readonly string[]): boolean {
  const hasArg = (pred: (a: string) => boolean) => args.some(pred);

  if (AUTO_APPROVE_SIMPLE_READONLY.has(name) || AUTO_APPROVE_GREP.has(name)) {
    // file -C 会编译 magic 并在当前目录生成 magic.mgc（写盘）；其余常用 flag 均无写盘。
    if (name === "file" && hasArg((a) => a === "-C")) return false;
    return true;
  }
  if (name === "tail") {
    // tail -f / --follow / --pid 会阻塞挂起；其余（tail -n 20 file）纯只读
    return !hasArg((a) =>
      a === "-f" ||
      a === "--follow" ||
      a === "--retry" ||
      a === "--pid" ||
      /^-[^-]*f/.test(a) ||
      a.startsWith("--follow=") ||
      a.startsWith("--pid="),
    );
  }
  if (name === "rg") {
    // 必须显式 --no-config：否则用户级 ~/.ripgreprc 或 RIPGREP_CONFIG_PATH 里配置的
    // `--pre` 预处理器会执行任意外部命令！
    if (!args.includes("--no-config")) return false;
    return !hasArg(
      (a) =>
        a === "--pre" ||
        a.startsWith("--pre=") ||
        a === "--pre-glob" ||
        a.startsWith("--pre-glob=") ||
        a === "-z" ||
        a === "--search-zip" ||
        a === "--hostname-bin",
    );
  }
  if (name === "git") {
    // 全局选项只允许显式 --no-pager；拒绝 -C / -c / --git-dir / --work-tree / --exec-path 等
    //（防止跨目录读或改配置执行 fsmonitor 等外部程序）。
    let index = 0;
    while (index < args.length && args[index]!.startsWith("-")) {
      if (args[index] !== "--no-pager") return false;
      index += 1;
    }
    const sub = args[index];
    if (!sub || !AUTO_APPROVE_GIT_SUBCOMMANDS.has(sub)) return false;
    const rest = args.slice(index + 1);
    // 拒绝一切会写文件或调用外部 pager/diff 工具的参数
    return !hasArg(
      (a) =>
        a === "-c" ||
        a.startsWith("--output") ||
        a === "--ext-diff" ||
        a.startsWith("--ext-diff=") ||
        a === "--textconv" ||
        a.startsWith("--textconv=") ||
        a === "--paginate" ||
        a === "--pager" ||
        a.startsWith("--pager=") ||
        a === "-O" ||
        a.startsWith("--open-files-in-pager") ||
        /^-[A-Za-z]*O/.test(a),
    );
  }
  return false;
}

function classifyNode(node: SyntaxNode, context: ShellPolicyContext): ShellOperationClass {
  switch (node.type) {
    case "program":
      return mergeChildren(node, context);
    case "command":
      return classifyCommandNode(node, context);
    case "redirected_statement": {
      const body = node.childForFieldName("body");
      const beforeCwd = context.cwd;
      let out: ShellOperationClass = body ? classifyNode(body, context) : "inspect";
      const afterCwd = context.cwd;
      // redirect 绑定的是 body 的最后一条命令，按它的真实落点解析：
      // - body 是 `&&` 链：redirect 挂在链尾（cd /tmp && cat > x 的 x 在 cd
      //   成功后打开）→ 用传播后的 afterCwd；
      // - body 是单条命令：redirect 在该命令执行前打开（cd /tmp > log 的 log
      //   落在原目录）→ 用 beforeCwd；
      // - `||` 链右侧条件执行，落点不确定 → 保守用 beforeCwd。
      const bodyIsAndList =
        body?.type === "list" && !body.children.some((child) => child.type === "||");
      context.cwd = bodyIsAndList ? afterCwd : beforeCwd;
      for (const redirect of node.childrenForFieldName("redirect")) {
        out = worse(out, classifyRedirect(redirect, context));
      }
      context.cwd = afterCwd;
      return out;
    }
    case "file_redirect":
      return classifyRedirect(node, context);
    case "heredoc_redirect":
    case "herestring_redirect":
      return mergeChildren(node, context, "inspect");
    case "pipeline":
      return mergeChildren(node, context);
    case "list":
      return classifyList(node, context);
    case "command_substitution":
    case "process_substitution": {
      const inner = mergeChildren(node, context, "inspect");
      return inner === "inline-edit" ? inner : worse(inner, "dynamic");
    }
    case "subshell":
    case "compound_statement":
    case "for_statement":
    case "c_for_statement":
    case "while_statement":
    case "if_statement":
    case "case_statement":
    case "function_definition": {
      const inner = mergeChildren(node, context, "inspect");
      return inner === "inline-edit" ? inner : worse(inner, "dynamic");
    }
    case "variable_assignment":
      // 赋值本身不写盘，但右侧可能是 $(sed -i ...) / $(touch ...)。
      return mergeChildren(node, context, "inspect");
    case "expansion":
    case "simple_expansion":
    case "arithmetic_expansion":
      return "inspect";
    case "comment":
      return "inspect";
    default:
      return mergeChildren(node, context, "inspect");
  }
}

function mergeChildren(
  node: SyntaxNode,
  context: ShellPolicyContext,
  initial: ShellOperationClass = "inspect",
): ShellOperationClass {
  let out = initial;
  for (const child of node.namedChildren) {
    if (child.type === "comment") continue;
    // cd 只在 && 链上传播（classifyList）；其余兄弟（`;`/换行/pipeline/子 shell
    // 边界）一律用进来的 cwd，子树的改动即弃——宁严勿松的保守口径
    const savedCwd = context.cwd;
    const childCls = classifyNode(child, context);
    context.cwd = savedCwd;
    out = worse(out, childCls);
    // inline-edit 已经是最坏分类，后面不可能再升级，提前收工。
    if (out === "inline-edit") return out;
  }
  return out;
}

/** tree-sitter-bash 的 list 是二元 `left op right`，op 只有 `&&`/`||`（grammar.js）。
 *  `&&` 左侧必然执行成功后右侧才跑，字面量 cd 的 cwd 改动传播给右侧是安全的；
 *  `||` 两侧都是条件执行，两边都用进来的 cwd、改动不外泄。`;`/换行不构成 list，
 *  走 mergeChildren 的"兄弟即弃"口径。 */
function classifyList(node: SyntaxNode, context: ShellPolicyContext): ShellOperationClass {
  const [left, right] = node.namedChildren;
  if (!left || !right) return mergeChildren(node, context);
  const isOr = node.children.some((child) => child.type === "||");
  if (isOr) {
    const savedCwd = context.cwd;
    const leftCls = classifyNode(left, context);
    context.cwd = savedCwd;
    const rightCls = classifyNode(right, context);
    context.cwd = savedCwd;
    return worse(leftCls, rightCls);
  }
  const leftCls = classifyNode(left, context);
  const rightCls = classifyNode(right, context);
  return worse(leftCls, rightCls);
}

/** 参数节点里的展开/命令替换：运行时才知道值，不能当字面量放行 */
const EXPANSION_NODE_TYPES = new Set([
  "simple_expansion",
  "expansion",
  "command_substitution",
  "process_substitution",
  "arithmetic_expansion",
]);

function nodeContainsExpansion(node: SyntaxNode): boolean {
  if (EXPANSION_NODE_TYPES.has(node.type)) return true;
  if (node.type === "raw_string") return false;
  for (const child of node.namedChildren) {
    if (nodeContainsExpansion(child)) return true;
  }
  return false;
}

function rawHasUnescapedChar(raw: string, chars: ReadonlySet<string>): boolean {
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (ch === "\\") {
      index += 1;
      continue;
    }
    if (chars.has(ch)) return true;
  }
  return false;
}

/** 单个参数节点的策略投影（保留引号、运行时展开与未引用通配符信息） */
function shellArgInfo(node: SyntaxNode): ShellArg {
  const raw = node.text;
  const quoted = node.type === "string" || node.type === "raw_string";
  let dynamic: boolean;
  if (node.type === "raw_string") {
    dynamic = false;
  } else if (node.type === "string") {
    dynamic = nodeContainsExpansion(node);
  } else if (node.type === "word") {
    dynamic = rawHasUnescapedChar(raw, new Set(["$", "`"]));
  } else {
    // concatenation（含花括号展开/引号拼接）、simple_expansion、命令替换等
    dynamic = true;
  }
  const hasUnquotedGlob =
    !quoted && !dynamic && node.type === "word"
      ? rawHasUnescapedChar(raw, new Set(["*", "?", "["]))
      : false;
  return {
    raw,
    value: unquote(raw).trim(),
    quoted,
    dynamic,
    hasUnquotedGlob,
  };
}

function classifyCommandNode(
  node: SyntaxNode,
  context: ShellPolicyContext,
): ShellOperationClass {
  const nameNode = node.childForFieldName("name");
  const name = nameNode ? unquote(nameNode.text).trim() : "";
  if (!name) return "dynamic";
  const entries: Array<{ value: string; info: ShellArg }> = [];
  for (const argNode of node.childrenForFieldName("argument")) {
    const info = shellArgInfo(argNode);
    if (!info.value) continue;
    entries.push({ value: info.value, info });
  }
  const args = entries.map((entry) => entry.value);
  const argInfos = entries.map((entry) => entry.info);
  let out = classifyCommand(name, args, context, argInfos);
  // 参数、重定向、引号里的 $(...) 都可能藏写入；逐个 named child 走一遍。
  // 这里只遍历 children，不会再进 command 自己，因此不会递归成环。
  for (const child of node.namedChildren) {
    out = worse(out, classifyNode(child, context));
    if (out === "inline-edit") return out;
  }
  // 字面量 cd 才跟踪 cwd：&& 右侧的 redirect 才能按真实落点解析
  // （cd /tmp && cat > x）。展开类参数内容不可见不跟踪；find -exec / xargs 的
  // 内层命令走 classifyCommand，不经这里，不会误更新。
  if (name === "cd" && args.length === 1) {
    const next = literalCdTarget(node, context);
    if (next) context.cwd = next;
  }
  return out;
}

/** cd 的唯一参数是否为纯字面路径；是则返回按当前 cwd 解析后的绝对路径。 */
function literalCdTarget(node: SyntaxNode, context: ShellPolicyContext): string | null {
  const argNodes = node.childrenForFieldName("argument");
  const argNode = argNodes[argNodes.length - 1];
  if (!argNode) return null;
  // word = 裸路径；string/raw_string = 引号路径。concatenation/expansion 一律拒绝。
  if (argNode.type !== "word" && argNode.type !== "string" && argNode.type !== "raw_string") {
    return null;
  }
  const dest = unquote(argNode.text).trim();
  // 任何可能带展开的写法（$ ` * ? [ { ~）不跟踪；`-`/选项形态语义不确定
  if (!dest || dest === "-" || dest.startsWith("-") || /[$`*?[{~]/.test(dest)) return null;
  try {
    return isAbsolute(dest) ? resolve(dest) : resolve(context.cwd ?? process.cwd(), dest);
  } catch {
    return null;
  }
}

function classifyRedirect(
  node: SyntaxNode,
  context: ShellPolicyContext,
): ShellOperationClass {
  if (node.type === "heredoc_redirect" || node.type === "herestring_redirect") {
    return mergeChildren(node, context, "inspect");
  }
  if (node.type !== "file_redirect") return mergeChildren(node, context, "inspect");
  const text = unquote(node.text).trim();
  const destNode = node.childForFieldName("destination");
  const dest = destNode ? unquote(destNode.text).trim() : "";
  // 输入重定向（< file）不写盘；2>&1 这类 fd 复制也不是文件写入。
  if (!text.includes(">")) return "inspect";
  if (!dest || dest.startsWith("&")) return "inspect";
  // fd 复制必须按 destination 节点类型判：tree-sitter 把 `2>&1` 的 `&`
  // 归入运算符，destination 只剩数字 "1"（word 节点才算文件路径）。
  // 只看 startsWith("&") 会把 `ls ... 2>&1` 误判成写项目内文件 /1。
  if (destNode?.type === "number" || /^\d+$/.test(dest)) return "inspect";
  if (dest === "/dev/null" || dest === "/dev/stdout" || dest === "/dev/stderr") {
    return "inspect";
  }
  const target = resolveTarget(dest, context);
  if (!target) return "dynamic";
  // 项目根优先于临时根：测试/任务工作区本身可能就在 /tmp 下。
  if (isProjectTarget(target, context)) return "inline-edit";
  if (isTempTarget(target, context)) return "inspect";
  return "managed-write";
}

/* ------------------------------ 命令分类 ------------------------------ */

function classifyCommand(
  rawName: string,
  args: string[],
  context: ShellPolicyContext,
  infos?: readonly ShellArg[],
): ShellOperationClass {
  const name = basename(rawName);
  if (!name) return "dynamic";
  const argHasDynamicShape = Boolean(
    infos?.some((arg) => arg.dynamic || arg.hasUnquotedGlob),
  );

  // 包装器：继续看内部真正执行的命令。
  if (isShellWrapper(name)) {
    const idx = args.findIndex(
      (arg) => arg === "-c" || arg === "--command" || /^-[a-zA-Z]*c$/.test(arg),
    );
    if (idx >= 0 && args[idx + 1]) {
      // -c 的脚本参数若不是字面量（变量/命令替换），内容不可见
      if (infos?.[idx + 1]?.dynamic) return "dynamic";
      return classifyShellCommand(args[idx + 1], context);
    }
    return "dynamic";
  }
  if (name === "command") {
    // `command -v git` 只是查找；`command git ...` 才继续分类内部命令。
    if (args.some((arg) => arg === "-v" || arg === "-V")) return "inspect";
    // command 的 -p 不取值（用默认 PATH 查找），不能按通用 wrapper 的带值 flag 跳过下一个 token
    const rest = args.filter((arg) => arg !== "-p" && arg !== "--");
    if (!rest.length) return "inspect";
    if (argHasDynamicShape) return "dynamic";
    return classifyShellCommand(rest.join(" "), context);
  }
  if (name === "env" || name === "builtin" || name === "nohup" || name === "exec") {
    if (argHasDynamicShape) return "dynamic";
    const rest = stripWrapperOptions(args);
    return rest.length ? classifyShellCommand(rest.join(" "), context) : "dynamic";
  }
  if (name === "sudo" || name === "doas") {
    if (argHasDynamicShape) return "dynamic";
    const rest = stripWrapperOptions(args);
    return rest.length ? classifyShellCommand(rest.join(" "), context) : "dynamic";
  }
  if (name === "xargs") {
    // xargs 后面的真正命令才决定它会不会手写文件。
    const rest = stripWrapperOptions(args, new Set(["-I", "-L", "-n", "-P", "-s", "-E"]));
    if (!rest.length) return "dynamic";
    const inner = classifyCommand(rest[0]!, rest.slice(1), context);
    // 内层 dynamic/inline-edit 不能被降级成 managed-write
    return worse(inner, "managed-write");
  }
  if (name === "npx" || name === "pnpx" || name === "bunx") {
    if (argHasDynamicShape) return "dynamic";
    const rest = stripWrapperOptions(args, new Set(["--package", "-p"]));
    return rest.length ? classifyShellCommand(rest.join(" "), context) : "dynamic";
  }

  const ruled = classifyShellRule(name, args, infos);
  if (ruled) return ruled;

  switch (name) {
    case "perl": {
      if (args.some(isPerlInPlace)) return "inline-edit";
      if (args.some((arg) => /^-[a-zA-Z]*[eE]$/.test(arg))) {
        return args.some((arg) =>
          /\b(?:open|system|unlink|rename|mkdir|chmod)\b/.test(arg),
        )
          ? "inline-edit"
          : "dynamic";
      }
      // 只有版本/帮助可静态确认为只读；脚本文件或从 stdin 读程序都不可见。
      return args.some((arg) => arg === "--version" || arg === "-v" || arg === "-h")
        ? "inspect"
        : "dynamic";
    }
    case "tee":
    case "patch":
    case "dd":
    case "truncate":
      return "inline-edit";
    case "find": {
      const execClass = classifyFindExecs(args, context);
      if (execClass) return execClass;
      // -delete 删除文件；-fprint/-fprint0/-fprintf/-fls 把结果写入指定文件（不是 stdout），
      // 都是真实写盘，不属于只读查看。
      const writesFile = args.some((arg) =>
        ["-delete", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(arg),
      );
      return writesFile ? "managed-write" : "inspect";
    }
    case "cp":
    case "mv":
    case "rm":
    case "rmdir":
    case "mkdir":
    case "touch":
    case "ln":
    case "install":
    case "rsync":
    case "chmod":
    case "chown":
    case "chgrp":
      return "managed-write";
    case "pnpm":
    case "npm":
    case "yarn":
    case "bun":
      return classifyPackageManager(name, args, context);
    case "cargo":
      return classifyCargo(args);
    case "go":
      return classifyGo(args);
    case "pip":
    case "pip3":
    case "poetry":
    case "uv":
      return args.some((arg) => /^(?:install|add|remove|uninstall|update|sync|lock)$/.test(arg))
        ? "managed-write"
        : "verify";
    case "deno":
      return args.some((arg) => /^(?:install|add|remove|uninstall|update)$/.test(arg))
        ? "managed-write"
        : "verify";
    case "prettier":
      return args.some((arg) => arg === "-w" || arg === "--write")
        ? "managed-write"
        : "verify";
    case "eslint":
      return args.some((arg) => arg === "--fix" || arg === "--fix-dry-run")
        ? "managed-write"
        : "verify";
    case "tsc":
    case "vitest":
    case "jest":
    case "pytest":
    case "mocha":
    case "playwright":
      return args.some((arg) => /^(?:-u|--updateSnapshot|--update-snapshots)$/.test(arg))
        ? "managed-write"
        : "verify";
    case "test":
    case "[":
    case "[[":
      return "verify";
    case "make":
    case "cmake":
    case "ninja":
    case "gradle":
    case "mvn":
      return "verify";
    case "python":
    case "python3":
    case "node":
    case "nodejs":
    case "ruby":
    case "php":
      // 解释器脚本可能写任意文件；具体写什么无法静态判断。
      return "dynamic";
    case "source":
    case ".":
    case "eval":
      return "dynamic";
    case "kill":
    case "pkill":
      // 进程控制是副作用，不是只读：Plan 拒绝，Agent 走审批
      return "dynamic";
    case "cat":
    case "head":
    case "tail":
    case "less":
    case "more":
    case "grep":
    case "egrep":
    case "fgrep":
    case "ag":
    case "ack":
    case "ls":
    case "stat":
    case "file":
    case "wc":
    case "du":
    case "df":
    case "pwd":
    case "which":
    case "type":
    case "echo":
    case "printf":
    case "true":
    case "false":
    case "sleep":
    case "date":
    case "uname":
    case "whoami":
    case "id":
    case "cd":
    case "export":
    case "unset":
    case "set":
    case "read":
    case "open":
    case "xdg-open":
      return "inspect";
    case "docker":
    case "podman":
    case "kubectl":
    case "helm":
      return "managed-write";
    case "sips": {
      // -g/--getProperty 读属性；-s/--out/-Z/-r/-c 都是命令自身写
      const reads = args.some((arg) => arg === "-g" || arg === "--getProperty");
      const writes = args.some((arg) =>
        /^(?:--out|-s|-Z|-r|--resample|-c|--crop)/.test(arg),
      );
      return reads && !writes ? "inspect" : "managed-write";
    }
    case "convert":
    case "magick":
    case "zip":
      return "managed-write";
    default:
      return "dynamic";
  }
}

/** package.json script 名的可静态分类集合；`pnpm run X` 与裸的 `pnpm X` 同判
 *  （pnpm/yarn/bun 会把未知裸子命令当 script 执行）。 */
const PM_VERIFY_SCRIPT =
  /^(?:test(?::.*)?|check(?::.*)?|lint(?!:fix)(?::.*)?|typecheck|type-check|build(?:.*)?|verify|ci)$/;
const PM_FORMAT_SCRIPT = /^(?:format|fix|lint:fix|fmt)$/;

function classifyPackageManager(
  name: string,
  args: string[],
  context: ShellPolicyContext,
): ShellOperationClass {
  const { sub, rest } = firstSubcommand(
    args,
    new Set([
      "--filter",
      "--prefix",
      "-C",
      "--dir",
      "--workspace",
      "--reporter",
      "--registry",
      "--cache-dir",
    ]),
  );
  if (sub === "test") {
    // vitest/jest 的快照更新会写测试文件，借 test 通道也要拦
    return rest.some((arg) =>
      /^(?:-u|-U|--update|--update-snapshots|--updateSnapshot)$/.test(arg),
    )
      ? "managed-write"
      : "verify";
  }
  // npm ci 是清空重装，必须在裸子命令正则之前截住（正则里的 ci 只该管 script 名）
  if (sub === "ci") return "managed-write";
  if (sub === "run") {
    // 跳过脚本前的 flag（pnpm run --silent build / npm run --if-present test）
    const script = rest.find((arg) => !arg.startsWith("-")) ?? "";
    if (PM_VERIFY_SCRIPT.test(script)) return "verify";
    if (PM_FORMAT_SCRIPT.test(script)) return "managed-write";
    return "dynamic";
  }
  if (sub === "exec" || sub === "dlx" || sub === "x") {
    const inner = rest.filter((arg) => arg !== "--");
    return inner.length ? classifyShellCommand(inner.join(" "), context) : "dynamic";
  }
  if (["add", "install", "i", "remove", "uninstall", "update", "up", "link", "patch", "publish", "dedupe", "prune"].includes(sub)) {
    return "managed-write";
  }
  if (PM_VERIFY_SCRIPT.test(sub)) return "verify";
  if (PM_FORMAT_SCRIPT.test(sub)) return "managed-write";
  if (sub === "") {
    return "managed-write";
  }
  return "dynamic";
}

/** 跳过前置选项（含带值选项），取第一个非选项 token 作为子命令。 */
function firstSubcommand(
  args: string[],
  valueFlags: ReadonlySet<string>,
): { sub: string; rest: string[] } {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") continue;
    if (arg.startsWith("-")) {
      if (valueFlags.has(arg)) index += 1;
      continue;
    }
    return { sub: arg, rest: args.slice(index + 1) };
  }
  return { sub: "", rest: [] };
}

function classifyCargo(args: string[]): ShellOperationClass {
  const sub = args[0] ?? "";
  if (["test", "check", "clippy", "build", "bench", "doc", "metadata", "tree"].includes(sub)) {
    return "verify";
  }
  if (["add", "remove", "install", "uninstall", "publish", "fmt", "fix", "update", "clean"].includes(sub)) {
    return "managed-write";
  }
  return "dynamic";
}

function classifyGo(args: string[]): ShellOperationClass {
  const sub = args[0] ?? "";
  if (["test", "vet", "build", "list", "version", "env", "doc"].includes(sub)) {
    return "verify";
  }
  if (["get", "install", "fmt", "generate", "clean", "mod"].includes(sub)) {
    return "managed-write";
  }
  return "dynamic";
}

/* ------------------------------ 基础工具 ------------------------------ */

function unquote(value: string): string {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1);
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1);
  }
  return text;
}

function isPerlInPlace(arg: string): boolean {
  return arg === "--in-place" || /^-[a-zA-Z]*i/.test(arg);
}

/** 逐个分类 find 的每一段 -exec/-execdir/-ok/-okdir；没有 exec 时返回 undefined。
 *  只看第一段会漏掉后面的 `-exec sed -i`（前面若是 rm/cat，整条会被当成
 *  managed-write 放行）。 */
function classifyFindExecs(
  args: string[],
  context: ShellPolicyContext,
): ShellOperationClass | undefined {
  let hasExec = false;
  let out: ShellOperationClass = "inspect";
  for (let index = 0; index < args.length; index += 1) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[index]!)) continue;
    hasExec = true;
    const command: string[] = [];
    let cursor = index + 1;
    while (
      cursor < args.length &&
      args[cursor] !== "\\;" &&
      args[cursor] !== ";" &&
      args[cursor] !== "+"
    ) {
      command.push(args[cursor]!);
      cursor += 1;
    }
    if (command.length) {
      out = worse(out, classifyCommand(command[0]!, command.slice(1), context));
      if (out === "inline-edit") return out;
    }
    index = cursor;
  }
  // 内层 dynamic/inline-edit 不能被降级成 managed-write
  return hasExec ? worse(out, "managed-write") : undefined;
}

function isShellWrapper(name: string): boolean {
  return ["bash", "sh", "zsh", "dash", "ksh", "fish"].includes(name);
}

function stripWrapperOptions(
  args: string[],
  extraValueFlags?: ReadonlySet<string>,
): string[] {
  let index = 0;
  // 选项与带值选项：只处理常见短选项，遇到第一个非选项即命令起点。
  const valueFlags = new Set([
    "-u",
    "-g",
    "-p",
    "-C",
    "-D",
    "-h",
    "-r",
    "-t",
    "-U",
    ...(extraValueFlags ?? []),
  ]);
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (!arg.startsWith("-")) {
      // env VAR=value cmd：跳过赋值，继续找真正的命令。
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        index += 1;
        continue;
      }
      break;
    }
    if (valueFlags.has(arg)) index += 2;
    else index += 1;
  }
  return args.slice(index);
}

function resolveTarget(dest: string, context: ShellPolicyContext): string | null {
  try {
    return isAbsolute(dest) ? resolve(dest) : resolve(context.cwd ?? process.cwd(), dest);
  } catch {
    return null;
  }
}

function isTempTarget(target: string, context: ShellPolicyContext): boolean {
  const roots = [...(context.tempRoots ?? []), tmpdir(), "/tmp", "/var/tmp"];
  return roots.some((root) => {
    try {
      const rel = relative(resolve(root), target);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    } catch {
      return false;
    }
  });
}

function isProjectTarget(target: string, context: ShellPolicyContext): boolean {
  const roots = context.roots?.length ? context.roots : context.cwd ? [context.cwd] : [];
  return roots.some((root) => {
    try {
      const rel = relative(resolve(root), target);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    } catch {
      return false;
    }
  });
}

/* --------------------------- 保守 fallback --------------------------- */

/** 解析器不可用时的快扫：宁严勿松，动态结构一律 dynamic。 */
function classifyFallback(command: string, context: ShellPolicyContext): ShellOperationClass {
  const text = command.trim();
  if (!text) return "dynamic";
  const dynamic = /\$\(|`|[<>]\(|\$'|\beval\b|\bsource\b|(?:^|\s)\.\s/.test(text);
  if (/\bsed\b[^|;&\n]*(?:^|\s)(?:-[a-zA-Z]*i|--in-place)\b/.test(text)) return "inline-edit";
  if (/\bperl\b[^|;&\n]*(?:^|\s)-[a-zA-Z]*i\b/.test(text)) return "inline-edit";
  if (/\b(?:tee|truncate|patch)\b/.test(text)) return "inline-edit";
  if (/(^|[^>])>{1,2}\s*(?!\/dev\/(?:null|stdout|stderr))[^\s&|]/.test(text) || /<<[^\s]*\s*>/.test(text)) {
    return "inline-edit";
  }
  if (dynamic) return "dynamic";
  // fallback 不认识完整参数语义：高信号危险/写入参数先拦，再放保守只读形态
  if (/\bsed\b/.test(text)) {
    if (/\bsed\s+-n\s+['"]?\d+(?:,\d+)?p(?:;\d+(?:,\d+)?p)*;?['"]?(?:\s|$)/.test(text)) {
      return "inspect";
    }
    if (/\bsed\b[^|;&\n]*(?:^|\s)[wWe]\s+\S/.test(text)) return "inline-edit";
    return "dynamic";
  }
  if (
    /\brg\b[^|;&\n]*(?:^|\s)(?:--pre(?:=|\s|$)|--pre-glob|--search-zip|--hostname-bin\b)/.test(
      text,
    )
  ) {
    return "dynamic";
  }
  if (
    /\bgit\b[^|;&\n]*(?:^|\s)(?:-c\s|--config-env|--output(?:=|\s|$)|--ext-diff\b|--textconv\b)/.test(
      text,
    )
  ) {
    return "dynamic";
  }
  if (/\bfind\b[^|;&\n]*-(?:exec|execdir|delete|ok|okdir)\b/.test(text)) return "managed-write";
  if (/\b(?:cp|mv|rm|rmdir|mkdir|touch|ln|install|rsync|chmod|chown|chgrp)\b/.test(text)) {
    return "managed-write";
  }
  if (/\b(?:prettier|eslint)\b[^|;&\n]*(?:--write|-w|--fix)\b/.test(text)) return "managed-write";
  if (/\b(?:pnpm|npm|yarn|bun|cargo|go|pip|poetry|uv)\b[^|;&\n]*(?:test|check|lint|typecheck|build)\b/.test(text)) {
    return "verify";
  }
  if (/\b(?:cat|head|tail|grep|rg|ls|echo|printf|git\s+(?:status|diff|log|show))\b/.test(text)) {
    return "inspect";
  }
  return "dynamic";
}
