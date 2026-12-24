/**
 * Shell 策略规则表：按命令声明「只读/验证/自身写/动态」的数据驱动分类。
 *
 * 从 shell-policy.ts 的命令分支抽出，目标是把「同名命令 + 具体参数」的判定
 * 收敛成表驱动白名单：
 * - 只放行能静态确认无写入、无外部命令执行的形态；
 * - 解析不到的字面量/展开/通配符按要求保守回落 dynamic，不猜测；
 * - 参数形态按该命令自身的语法判（短选项簇、带值选项、`--`、位置参数）。
 *
 * 这里只处理不递归调用的命令；find -exec / xargs / shell wrapper 的内层命令
 * 由 shell-policy.ts 重新分类。所有判定都是纯函数，便于直接单测。
 */
import type { ShellOperationClass } from "./shell-policy";

/** 单个 AST 参数节点归一后的策略输入（保留引号/展开/通配符信息） */
export type ShellArg = {
  /** 原始文本（含引号） */
  raw: string;
  /** unquote 后的 token 值（与旧 classifyCommand 的 args[] 一致） */
  value: string;
  quoted: boolean;
  /** 含变量展开/命令替换/花括号等运行时才确定的写法：不能当字面量 */
  dynamic: boolean;
  /** 未引用通配符（* ? [）：shell 会按 cwd 展开成任意词（可能含选项形态） */
  hasUnquotedGlob: boolean;
};

/** 递归/重解析调用（xargs、find -exec、包装器）拿不到 AST 时按已分词的字面量处理 */
export function syntheticLiteralShellArg(value: string): ShellArg {
  return {
    raw: value,
    value,
    quoted: true,
    dynamic: false,
    hasUnquotedGlob: false,
  };
}

function anyDynamicOrGlob(infos: readonly ShellArg[] | undefined): boolean {
  return Boolean(infos?.some((arg) => arg.dynamic || arg.hasUnquotedGlob));
}

/** 命令级规则入口：返回 undefined 表示该命令不由本表处理（回落 shell-policy 原有分支） */
export function classifyShellRule(
  name: string,
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass | undefined {
  switch (name) {
    case "sed":
      return classifySed(args, infos);
    case "awk":
    case "gawk":
      return classifyAwk(args, infos);
    case "git":
      return classifyGit(args, infos);
    case "tar":
      return classifyTar(args, infos);
    case "unzip":
      return classifyUnzip(args, infos);
    case "curl":
      return classifyCurl(args, infos);
    case "wget":
      return classifyWget(args, infos);
    case "rg":
      return classifyRg(args, infos);
    default:
      return undefined;
  }
}

/* --------------------------------- sed --------------------------------- */

const SED_WRITE_EXEC_RE = /(?:^|[;\n\s]|\d|\/)[wWe]\s+\S/;
/** 命令行上的 w/W/e 命令（含地址前缀）：不依赖 -i，也不要求后面有参数（`e` 可单独执行） */
const SED_COMMAND_WRITE_EXEC_RE = /(?:^|[;\n])\s*(?:\d+(?:,\d+)?)?\s*[wWe](?:\s|$)/;
/** GNU sed s 命令 flag 里的 e/w/W 同样会执行命令/写文件 */
const SED_SUBST_FLAG_DANGER = new Set(["e", "E", "w", "W"]);
const SED_SUBST_FLAG_OK = new Set(["g", "p", "i", "I", "m", "M"]);
/** 允许的反斜杠转义（External 同款保守集合；正则元字符 + 分隔符/反向引用） */
const SED_ESCAPABLE = new Set([
  "/",
  "\\",
  "&",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  ".",
  "^",
  "$",
  "*",
  "+",
  "?",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "|",
]);
const SED_PRINT_SCRIPT_RE =
  /^(?:(?:\d+|\d+,\d+)?p)(?:;(?:\d+|\d+,\d+)?p)*;?$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isSedInPlace(arg: string): boolean {
  return (
    arg === "--in-place" ||
    arg.startsWith("--in-place=") ||
    /^-[a-zA-Z]*i/.test(arg)
  );
}

function isSedFileScriptFlag(arg: string): boolean {
  return (
    /^-[a-zA-Z]*f/.test(arg) ||
    arg === "--file" ||
    arg.startsWith("--file=")
  );
}

type SedSubstVerdict = "ok" | "danger" | "invalid";

/**
 * s 命令完整白名单：仅 `/` 分隔符、图案/替换只允许保守转义集合；
 * flags 只接受 g/p/i/I/m/M 与单个 1-9（不含 e/w/W）。
 */
function sedSubstitutionVerdict(script: string): SedSubstVerdict {
  if (!script.startsWith("s/")) return "invalid";
  let index = 2;
  const readPart = (forbidSemicolon: boolean): string | null => {
    let out = "";
    while (index < script.length) {
      const ch = script[index]!;
      if (ch === "/") return out;
      if (ch === "\\") {
        const next = script[index + 1];
        if (next === undefined || !SED_ESCAPABLE.has(next)) return null;
        out += ch + next;
        index += 2;
        continue;
      }
      if (forbidSemicolon && ch === ";") return null;
      if (CONTROL_CHAR_RE.test(ch)) return null;
      out += ch;
      index += 1;
    }
    return null;
  };
  const pattern = readPart(false);
  if (pattern === null || pattern.length === 0) return "invalid";
  index += 1; // skip delimiter after pattern
  const replacement = readPart(true);
  if (replacement === null) return "invalid";
  index += 1; // skip delimiter after replacement
  const flags = script.slice(index);
  let digitSeen = false;
  for (const ch of flags) {
    if (SED_SUBST_FLAG_DANGER.has(ch)) return "danger";
    if (SED_SUBST_FLAG_OK.has(ch)) continue;
    if (/^[1-9]$/.test(ch)) {
      if (digitSeen) return "invalid";
      digitSeen = true;
      continue;
    }
    return "invalid";
  }
  return "ok";
}

function sedScriptVerdict(
  script: string,
  state: { quiet: boolean; zeroSep: boolean; hasFiles: boolean },
): "inspect" | "danger" | "invalid" {
  if (CONTROL_CHAR_RE.test(script)) {
    return SED_WRITE_EXEC_RE.test(script) || SED_COMMAND_WRITE_EXEC_RE.test(script)
      ? "danger"
      : "invalid";
  }
  // 打印脚本：必须 -n，仅 p / Np / N,Mp，分号连接；可带输入文件
  if (state.quiet && SED_PRINT_SCRIPT_RE.test(script)) return "inspect";
  // 替换脚本：不接受 quiet / -z / 文件参数（只处理 stdin）
  if (!state.quiet && !state.zeroSep && !state.hasFiles) {
    const verdict = sedSubstitutionVerdict(script);
    if (verdict === "ok") return "inspect";
    if (verdict === "danger") return "danger";
  }
  if (SED_WRITE_EXEC_RE.test(script) || SED_COMMAND_WRITE_EXEC_RE.test(script)) {
    return "danger";
  }
  return "invalid";
}

function classifySed(
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass {
  if (args.some(isSedInPlace)) return "inline-edit";
  if (args.some(isSedFileScriptFlag)) return "dynamic";
  if (infos?.some((arg) => arg.dynamic)) return "dynamic";

  let quiet = false;
  let zeroSep = false;
  let script: string | undefined;
  let optionsEnded = false;
  let hasFiles = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (script === undefined) {
      if (!optionsEnded && arg === "--") {
        optionsEnded = true;
        continue;
      }
      if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
        if (arg === "-n" || arg === "--quiet" || arg === "--silent") {
          quiet = true;
          continue;
        }
        if (arg === "-E" || arg === "-r" || arg === "--regexp-extended") {
          continue;
        }
        if (arg === "--posix") continue;
        if (arg === "-z" || arg === "--zero-terminated") {
          zeroSep = true;
          continue;
        }
        if (arg.length > 2 && /^-[nErz]+$/.test(arg)) {
          for (const ch of arg.slice(1)) {
            if (ch === "n") quiet = true;
            if (ch === "z") zeroSep = true;
          }
          continue;
        }
        // -e/--expression、-f/--file 与任何未知选项：不在保守白名单内
        return "dynamic";
      }
      if (arg === "-") return "dynamic";
      script = arg;
      continue;
    }
    // 脚本之后的 option 形参数（单个 "-" 表示 stdin 除外）语义不可控
    if (arg.startsWith("-") && arg !== "-") return "dynamic";
    hasFiles = true;
  }

  if (script === undefined) return "dynamic";
  if (infos?.some((arg) => arg.hasUnquotedGlob)) return "dynamic";

  const verdict = sedScriptVerdict(script, { quiet, zeroSep, hasFiles });
  if (verdict === "inspect") return "inspect";
  if (verdict === "danger") return "inline-edit";
  return "dynamic";
}

/* --------------------------------- awk --------------------------------- */

function isAwkInplace(args: readonly string[]): boolean {
  return args.some((arg, index) => {
    if (arg === "-i" || arg === "--include") return args[index + 1] === "inplace";
    if (arg === "--include=inplace") return true;
    if (arg.startsWith("-i")) return arg.slice(2) === "inplace";
    return false;
  });
}

/** gawk 的 -i/--include/-l/--load：代码/共享库来自磁盘，内容不可见 */
function isAwkCodeLoading(args: readonly string[]): boolean {
  return args.some((arg, index) => {
    if (arg === "-i" || arg === "--include") return args[index + 1] !== "inplace";
    if (arg === "--include=inplace") return false;
    if (arg.startsWith("-i")) return arg.slice(2) !== "inplace";
    if (arg === "-l" || arg === "--load") return true;
    if (arg.startsWith("--include=") || arg.startsWith("--load=")) return true;
    // 组合短选项里的 l（-lfoo 形式）
    return /^-[a-zA-Z]*l/.test(arg);
  });
}

function isAwkFileScriptFlag(arg: string): boolean {
  return (
    /^-[a-zA-Z]*f/.test(arg) ||
    arg === "--file" ||
    arg.startsWith("--file=")
  );
}

function classifyAwk(
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass {
  const script = args.join(" ");
  if (/\bsystem\s*\(|\b(?:print|printf)\b[^;\n]*>/.test(script)) {
    return "inline-edit";
  }
  // `-i inplace` 是唯一安全的 -i 用法；其余 -i/--include/-l/--load
  // 都会从磁盘加载可执行代码，内容不可见。
  if (isAwkInplace(args)) return "inline-edit";
  if (isAwkCodeLoading(args)) return "dynamic";
  // "cmd" | getline、|& 协进程、print | "cmd" 都是真执行外部命令。
  if (/["']\s*\|&?\s*|\|\s*&?\s*(?:["']|getline)/.test(script)) return "dynamic";
  // -f 的脚本文件与 stdin 程序都不可见，无法静态判断。
  if (args.some(isAwkFileScriptFlag)) return "dynamic";
  if (!args.some((arg) => !arg.startsWith("-"))) return "dynamic";
  // 参数里有运行时展开/未引用 glob：可能被注入脚本或选项，不能当只读
  if (anyDynamicOrGlob(infos)) return "dynamic";
  return "inspect";
}

/* --------------------------------- git --------------------------------- */

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--attr-source",
]);

const GIT_INSPECT_SUBS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "grep",
  "describe",
  "shortlog",
]);

const GIT_REMOTE_WRITES = new Set([
  "add",
  "remove",
  "rm",
  "rename",
  "set-url",
  "set-head",
  "set-branches",
  "prune",
  "update",
]);

const GIT_BRANCH_LIST_FLAGS = new Set(["-l", "--list", "--show-current"]);
const GIT_BRANCH_WRITE_FLAGS = new Set([
  "-u",
  "-d",
  "-D",
  "-m",
  "-M",
  "-c",
  "-C",
  "--unset-upstream",
  "--delete",
  "--move",
  "--copy",
  "--create-reflog",
]);

/** 会对只读子命令产生写入/执行副作用的参数（在 `--` 之前的选项区） */
function gitEffectfulFlag(mode: "diff" | "grep", args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "--output" ||
      arg.startsWith("--output=") ||
      arg === "--ext-diff" ||
      arg === "--textconv" ||
      arg.startsWith("--textconv=")
    ) {
      return true;
    }
    if (mode === "grep") {
      if (
        arg === "-O" ||
        arg === "--open-files-in-pager" ||
        arg.startsWith("--open-files-in-pager=") ||
        /^-[A-Za-z]*O/.test(arg)
      ) {
        return true;
      }
    }
  }
  return false;
}

function classifyGit(
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass {
  if (args.some((arg) => arg === "--version")) return "inspect";
  const literal = !anyDynamicOrGlob(infos);

  // 全局选项区：-c / --config-env 可借配置执行外部命令（如 core.fsmonitor）；
  // --exec-path 改变 git 自带子命令的位置。其余值选项跳过其值。
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (
      arg === "-c" ||
      (arg.startsWith("-c") && arg.length > 2) ||
      arg === "--config-env" ||
      arg.startsWith("--config-env=") ||
      arg === "--exec-path" ||
      arg.startsWith("--exec-path=")
    ) {
      return "dynamic";
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      index += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  const sub = args[index] ?? "";
  const rest = args.slice(index + 1);

  if (GIT_INSPECT_SUBS.has(sub)) {
    const mode = sub === "grep" ? "grep" : "diff";
    if (gitEffectfulFlag(mode, rest)) return "dynamic";
    return literal ? "inspect" : "dynamic";
  }

  if (sub === "branch") {
    if (rest.some((arg) => arg === "--edit-description")) return "dynamic";
    if (
      rest.some(
        (arg) =>
          GIT_BRANCH_WRITE_FLAGS.has(arg) ||
          arg.startsWith("--set-upstream-to="),
      ) ||
      rest.includes("--set-upstream-to")
    ) {
      return "managed-write";
    }
    const hasList = rest.some((arg) => GIT_BRANCH_LIST_FLAGS.has(arg));
    const positional = rest.some((arg) => !arg.startsWith("-"));
    if (!positional || hasList) return literal ? "inspect" : "dynamic";
    return "managed-write";
  }

  if (sub === "remote") {
    const first = rest.find((arg) => !arg.startsWith("-")) ?? "";
    if (GIT_REMOTE_WRITES.has(first)) return "managed-write";
    return literal ? "inspect" : "dynamic";
  }

  if (sub === "stash") {
    const first = rest.find((arg) => !arg.startsWith("-")) ?? "";
    if (first === "list" || first === "show" || first === "log") {
      if (first !== "list" && gitEffectfulFlag("diff", rest)) return "dynamic";
      return literal ? "inspect" : "dynamic";
    }
    return "managed-write";
  }

  if (sub === "tag") {
    if (rest.some((arg) => arg === "-v" || arg === "--verify")) return "dynamic";
    const hasList = rest.some((arg) => arg === "-l" || arg === "--list");
    const positional = rest.some((arg) => !arg.startsWith("-"));
    if (!positional || hasList) return literal ? "inspect" : "dynamic";
    return "managed-write";
  }

  if (sub === "submodule") {
    const first = rest.find((arg) => !arg.startsWith("-")) ?? "";
    if (first === "foreach") return "dynamic";
    if (
      first === "" ||
      first === "status" ||
      first === "summary" ||
      first === "diff"
    ) {
      return literal ? "inspect" : "dynamic";
    }
    return "managed-write";
  }

  if (sub === "config") {
    const inspectResult = (): ShellOperationClass => {
      if (gitEffectfulFlag("diff", rest)) return "dynamic";
      return literal ? "inspect" : "dynamic";
    };
    if (
      rest.some((arg) =>
        /^(?:--get|--get-all|--get-regexp|--list|-l)$/.test(arg),
      )
    ) {
      return inspectResult();
    }
    const positional = rest.filter((arg) => !arg.startsWith("-"));
    const writes = rest.some((arg) =>
      /^(?:--unset|--unset-all|--remove-section|--rename-section|--add|--replace-all|--edit|-e)$/.test(
        arg,
      ),
    );
    if (!writes && positional.length <= 1) return inspectResult();
    return "managed-write";
  }

  if (sub === "apply" || sub === "am") {
    const verify = rest.some((arg) => /^(?:--check|--stat)$/.test(arg));
    if (verify) return literal ? "verify" : "dynamic";
    return "inline-edit";
  }

  if (
    [
      "add",
      "commit",
      "checkout",
      "switch",
      "restore",
      "reset",
      "clean",
      "merge",
      "rebase",
      "cherry-pick",
      "push",
      "pull",
      "fetch",
      "clone",
      "init",
      "rm",
      "mv",
    ].includes(sub)
  ) {
    return "managed-write";
  }
  return "dynamic";
}

/* --------------------------------- tar --------------------------------- */

const TAR_LONG_NO_VALUE = new Set([
  "--list",
  "--verbose",
  "--force-local",
  "--wildcards",
  "--no-wildcards",
  "--wildcards-match-slash",
  "--no-wildcards-match-slash",
  "--anchored",
  "--no-anchored",
  "--ignore-case",
  "--no-recursion",
  "--numeric-owner",
  "--exclude-vcs",
  "--exclude-backups",
  "--exclude-caches",
  "--totals",
  "--show-omitted-dirs",
  "--version",
]);
const TAR_LONG_VALUE = new Set(["--file", "--exclude"]);
const TAR_LONG_COMPRESS = new Set([
  "--gzip",
  "--gunzip",
  "--ungzip",
  "--bzip2",
  "--xz",
  "--lzma",
  "--zstd",
]);
const TAR_LONG_WRITE = new Set([
  "--extract",
  "--get",
  "--create",
  "--append",
  "--update",
  "--delete",
  "--diff",
  "--compare",
  "--catenate",
  "--concatenate",
  "--remove-files",
]);
const TAR_OLD_WRITE_LETTERS = new Set(["c", "x", "r", "u", "d", "A"]);

function tarShortLetters(
  letters: string,
  onF: (rest: string) => void,
): { list: boolean; write: boolean; dangerous: boolean } {
  let list = false;
  let write = false;
  let dangerous = false;
  for (let index = 0; index < letters.length; index += 1) {
    const ch = letters[index]!;
    if (ch === "t") list = true;
    else if (ch === "v" || ch === "z" || ch === "j" || ch === "J") continue;
    else if (ch === "f") {
      onF(letters.slice(index + 1));
      return { list, write, dangerous };
    } else if (TAR_OLD_WRITE_LETTERS.has(ch)) write = true;
    else dangerous = true;
  }
  return { list, write, dangerous };
}

function classifyTar(
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass {
  if (args.length === 0) return "managed-write";
  let index = 0;
  let list = false;
  let writeOp = false;
  let dangerous = false;
  let hasF = false;
  let archive: string | undefined;
  let archiveExpected = false;
  let forceLocal = false;
  const positionals: string[] = [];
  const setArchive = (value: string): void => {
    archive = value;
  };

  // 老式无短横线用法：tar tzf x.tar / tar tf a.tar（f 后紧跟剩余字符则作为归档名）
  const first = args[0]!;
  if (!first.startsWith("-") && /^[A-Za-z]+$/.test(first)) {
    index = 1;
    const parsed = tarShortLetters(first, (rest) => {
      hasF = true;
      if (rest) archive = rest;
      else archiveExpected = true;
    });
    // f 在簇中但后面还有字母时，tarShortLetters 已把剩余当归档名提前返回；
    // hasF 由回调置位，这里补记 list/write/dangerous。
    list = parsed.list;
    writeOp = parsed.write;
    dangerous = parsed.dangerous;
  }

  while (index < args.length) {
    const arg = args[index]!;
    if (archiveExpected) {
      setArchive(arg);
      archiveExpected = false;
      index += 1;
      continue;
    }
    if (arg === "--") {
      index += 1;
      while (index < args.length) positionals.push(args[index++]!);
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      const value = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (name === "--list") list = true;
      else if (TAR_LONG_NO_VALUE.has(name)) {
        if (name === "--force-local") forceLocal = true;
      } else if (TAR_LONG_COMPRESS.has(name)) {
        // 固定解压器（gzip/bzip2/xz/zstd 等）只读压缩流
      } else if (TAR_LONG_VALUE.has(name)) {
        if (name === "--file") {
          hasF = true;
          if (value !== undefined) archive = value;
          else archiveExpected = true;
        } else if (value === undefined) {
          // --exclude 消耗下一个值
          index += 1;
        }
      } else if (TAR_LONG_WRITE.has(name)) {
        writeOp = true;
      } else {
        // --use-compress-program / --checkpoint-action / --to-command /
        // --info-script / --files-from / --directory 等一律不静态放行
        dangerous = true;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      const parsed = tarShortLetters(arg.slice(1), (rest) => {
        hasF = true;
        if (rest) archive = rest;
        else archiveExpected = true;
      });
      list = list || parsed.list;
      writeOp = writeOp || parsed.write;
      dangerous = dangerous || parsed.dangerous;
      index += 1;
      continue;
    }
    if (hasF && archive === undefined) archive = arg;
    else positionals.push(arg);
    index += 1;
  }

  if (dangerous || archiveExpected) return "dynamic";
  if (writeOp) return "managed-write";
  if (!list) return "managed-write";
  if (!hasF || archive === undefined) return "dynamic";
  if (anyDynamicOrGlob(infos)) return "dynamic";
  if (archive !== "-" && archive.includes(":") && !forceLocal) {
    // GNU tar 的 host:path 远程归档会触发 rsh/ssh；必须显式 --force-local
    return "dynamic";
  }
  return "inspect";
}

/* -------------------------------- unzip -------------------------------- */

const UNZIP_ZIPINFO_FLAGS = new Set(["1", "2", "s", "m", "l", "v", "h", "t"]);
/** 提取/覆盖/写回时间戳等写类选项（出现即按命令自身写处理） */
const UNZIP_WRITE_FLAGS = new Set([
  "d",
  "x",
  "o",
  "n",
  "f",
  "u",
  "T",
  "X",
  "K",
  "a",
  "L",
  "j",
]);

function classifyUnzip(
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass {
  if (args.length === 0) return "managed-write";
  const dynamicArgs = anyDynamicOrGlob(infos);

  // `unzip -Z`（必须为首参数）等同 zipinfo：只允许列表/信息类 flag
  if (args[0] === "-Z") {
    if (dynamicArgs) return "dynamic";
    for (let index = 1; index < args.length; index += 1) {
      const arg = args[index]!;
      if (!arg.startsWith("-")) continue;
      if (arg === "-" || arg === "--" || arg.startsWith("--")) return "dynamic";
      for (const ch of arg.slice(1)) {
        if (!UNZIP_ZIPINFO_FLAGS.has(ch)) return "dynamic";
      }
    }
    return "inspect";
  }

  let list = false;
  let writeFlag = false;
  let unknown = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-" || arg === "--" || arg.startsWith("--")) {
      unknown = true;
      break;
    }
    if (!arg.startsWith("-")) continue;
    for (let pos = 1; pos < arg.length; pos += 1) {
      const ch = arg[pos]!;
      if (ch === "l" || ch === "v" || ch === "t" || ch === "p") {
        list = true;
      } else if (ch === "q" || ch === "C") {
        // 静默/区分大小写匹配：不改行为性质
      } else if (ch === "O" || ch === "I") {
        // 字符集参数：紧贴剩余字符或吃下一个 token
        if (pos === arg.length - 1) {
          if (index + 1 >= args.length) {
            unknown = true;
            break;
          }
          index += 1;
        }
        break;
      } else if (UNZIP_WRITE_FLAGS.has(ch)) {
        writeFlag = true;
      } else {
        unknown = true;
        break;
      }
    }
    if (unknown) break;
  }

  if (unknown || dynamicArgs) return "dynamic";
  if (writeFlag) return "managed-write";
  if (list) return "inspect";
  // 没有列表/输出到 stdout 的形态 = 解压落盘（旧行为）
  return "managed-write";
}

/* ----------------------------- curl / wget ----------------------------- */

const CURL_SHORT_VALUE_FLAGS = new Set([
  "A",
  "b",
  "C",
  "c",
  "D",
  "d",
  "E",
  "e",
  "F",
  "H",
  "m",
  "o",
  "Q",
  "r",
  "T",
  "U",
  "u",
  "w",
  "x",
  "X",
  "Y",
  "y",
  "z",
  "P",
  "t",
]);

function isCurlMutatingLong(name: string): boolean {
  return (
    name === "--json" ||
    name === "--form" ||
    name === "--form-string" ||
    name === "--upload-file" ||
    name === "--quote" ||
    name === "--mail-from" ||
    name === "--mail-rcpt" ||
    /^--data(?:-raw|-binary|-urlencode|-ascii)?$/.test(name)
  );
}

function classifyCurl(
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass {
  let out = false;
  let mutating = false;
  let dynamic = false;
  let index = 0;

  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
      const takeValue = (): string | undefined => {
        if (inlineValue !== undefined) return inlineValue;
        if (index + 1 < args.length) {
          index += 1;
          return args[index] ?? "";
        }
        return undefined;
      };
      if (isCurlMutatingLong(name)) {
        mutating = true;
        // 值 token 可能以 - 开头，消耗掉避免误判成 flag（同时不采集其内容）
        takeValue();
      } else if (name === "--request") {
        const method = takeValue() ?? "";
        if (!/^(?:GET|HEAD)$/i.test(method)) mutating = true;
      } else if (
        name === "--output" ||
        name === "--output-document" ||
        name === "--dump-header" ||
        name === "--cookie-jar" ||
        name === "--trace" ||
        name === "--trace-ascii" ||
        name === "--stderr"
      ) {
        const value = takeValue();
        if (
          (name === "--output" || name === "--output-document") &&
          value === "-"
        ) {
          // 显式输出到 stdout，不落文件
        } else {
          out = true;
        }
      } else if (name === "--remote-name" || name === "--remote-name-all") {
        // -O 按远端文件名落盘到当前目录
        out = true;
      } else if (name === "--config") {
        dynamic = true;
        takeValue();
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let pos = 1; pos < arg.length; pos += 1) {
        const ch = arg[pos]!;
        if (ch === "d" || ch === "F" || ch === "T" || ch === "Q") {
          mutating = true;
          if (pos === arg.length - 1 && index + 1 < args.length) index += 1;
          break;
        }
        if (ch === "K") {
          dynamic = true;
          if (pos === arg.length - 1 && index + 1 < args.length) index += 1;
          break;
        }
        if (ch === "X") {
          let method = arg.slice(pos + 1);
          if (!method && index + 1 < args.length) {
            index += 1;
            method = args[index] ?? "";
          }
          if (!/^(?:GET|HEAD)$/i.test(method)) mutating = true;
          break;
        }
        if (ch === "o" || ch === "D" || ch === "c") {
          let value = arg.slice(pos + 1);
          if (!value && index + 1 < args.length) {
            index += 1;
            value = args[index] ?? "";
          }
          if (ch === "o" && value === "-") {
            // -o - 输出到 stdout
          } else {
            out = true;
          }
          break;
        }
        if (ch === "O") {
          out = true;
          continue;
        }
        if (CURL_SHORT_VALUE_FLAGS.has(ch)) {
          if (pos === arg.length - 1 && index + 1 < args.length) index += 1;
          break;
        }
      }
      index += 1;
      continue;
    }
    index += 1;
  }

  if (mutating || dynamic) return "dynamic";
  if (anyDynamicOrGlob(infos)) return "dynamic";
  return out ? "managed-write" : "inspect";
}

const WGET_SHORT_VALUE_FLAGS = new Set([
  "A",
  "B",
  "D",
  "I",
  "R",
  "U",
  "X",
  "a",
  "i",
  "l",
  "O",
  "o",
  "P",
  "Q",
  "t",
  "T",
  "w",
  "e",
]);

function classifyWget(
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass {
  let stdoutDoc = false;
  let writes = false;
  let mutating = false;
  let dynamic = false;
  let spider = false;
  let index = 0;

  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
      const takeValue = (): string | undefined => {
        if (inlineValue !== undefined) return inlineValue;
        if (index + 1 < args.length) {
          index += 1;
          return args[index] ?? "";
        }
        return undefined;
      };
      if (
        name === "--post-data" ||
        name === "--post-file" ||
        name === "--body-data" ||
        name === "--body-file"
      ) {
        mutating = true;
        takeValue();
      } else if (name === "--method") {
        const method = takeValue() ?? "";
        if (!/^(?:GET|HEAD)$/i.test(method)) mutating = true;
      } else if (name === "--execute") {
        dynamic = true;
        takeValue();
      } else if (name === "--output-document") {
        const value = takeValue();
        if (value === "-") stdoutDoc = true;
        else writes = true;
      } else if (
        name === "--output-file" ||
        name === "--append-output" ||
        name === "--directory-prefix"
      ) {
        writes = true;
        takeValue();
      } else if (name === "--spider") {
        spider = true;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let pos = 1; pos < arg.length; pos += 1) {
        const ch = arg[pos]!;
        if (ch === "O") {
          let value = arg.slice(pos + 1);
          if (!value && index + 1 < args.length) {
            index += 1;
            value = args[index] ?? "";
          }
          if (value === "-") stdoutDoc = true;
          else writes = true;
          break;
        }
        if (ch === "o" || ch === "a" || ch === "P") {
          writes = true;
          if (pos === arg.length - 1 && index + 1 < args.length) index += 1;
          break;
        }
        if (ch === "e") {
          dynamic = true;
          if (pos === arg.length - 1 && index + 1 < args.length) index += 1;
          break;
        }
        if (WGET_SHORT_VALUE_FLAGS.has(ch)) {
          if (pos === arg.length - 1 && index + 1 < args.length) index += 1;
          break;
        }
      }
      index += 1;
      continue;
    }
    index += 1;
  }

  if (mutating || dynamic) return "dynamic";
  if (anyDynamicOrGlob(infos)) return "dynamic";
  if (writes) return "managed-write";
  if (spider) return "inspect";
  if (stdoutDoc) return "inspect";
  // wget 默认把下载内容落盘（当前目录），不是只读
  return "managed-write";
}

/* --------------------------------- rg ---------------------------------- */

const RG_SHORT_VALUE_FLAGS = new Set([
  "e",
  "f",
  "t",
  "T",
  "g",
  "A",
  "B",
  "C",
  "m",
  "M",
  "j",
  "E",
  "r",
]);

function rgHasShortFlag(arg: string, wanted: string): boolean {
  if (!arg.startsWith("-") || arg.startsWith("--")) return false;
  for (let pos = 1; pos < arg.length; pos += 1) {
    const ch = arg[pos]!;
    if (ch === wanted) return true;
    if (RG_SHORT_VALUE_FLAGS.has(ch)) return false;
  }
  return false;
}

function classifyRg(
  args: readonly string[],
  infos: readonly ShellArg[] | undefined,
): ShellOperationClass {
  if (anyDynamicOrGlob(infos)) return "dynamic";
  for (const arg of args) {
    if (
      arg === "--pre" ||
      arg.startsWith("--pre=") ||
      arg === "--pre-glob" ||
      arg.startsWith("--pre-glob=") ||
      arg === "--hostname-bin" ||
      arg.startsWith("--hostname-bin=") ||
      arg === "--search-zip"
    ) {
      return "dynamic";
    }
    if (rgHasShortFlag(arg, "z")) return "dynamic";
  }
  return "inspect";
}
