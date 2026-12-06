#!/usr/bin/env node
/**
 * 包边界审计：Agent 运行时（packages/pi-harness）与桌面壳之间的依赖只能单向。
 *
 * 背景：sidecar 的实现已抽成 packages/pi-harness，apps/sidecar/pi-agent 只剩
 * 薄入口。这样运行时才能脱离 Electron 单独跑（standalone / 以后的云端、TUI）。
 * 边界一旦被一条相对导入凿穿，就会悄悄退回「实现和产品功能混在一起」。
 *
 * 规则：
 *   1. packages/pi-harness/src 不得依赖 apps/*、electron、react/react-dom、next；
 *      相对导入不得越出 packages/pi-harness（依赖别处只经 workspace 包名）。
 *      package.json 的 dependencies 同样不得出现上述包。
 *   2. 应用薄壳 apps/sidecar/pi-agent/src 只能依赖 pi-harness（经 package exports）
 *      与 Node 内置模块——不得相对导入，也不得深链 pi-harness/src 内部文件。
 *   3. 其余位置（apps/*、packages/*、scripts/）不得深链 packages/pi-harness/ 内部
 *      文件，也不得导入 apps/sidecar/pi-agent 的源码。桌面宿主与 sidecar 之间
 *      只有「子进程 + 协议」这一条通道。
 *
 * 用法：
 *   node scripts/check-boundaries.mjs          # 校验，违规非零退出
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = "packages/pi-harness";
const SHELL = "apps/sidecar/pi-agent";
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;
const SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  "dist",
  "out",
  "build",
  "coverage",
  ".turbo",
  "binaries",
]);
/** 运行时绝不能沾的桌面/渲染层包 */
const FORBIDDEN_HARNESS_DEPS = ["electron", "react", "react-dom", "next"];

const toPosix = (p) => p.split(sep).join("/");
const rel = (abs) => toPosix(relative(ROOT, abs));

function* walk(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (SOURCE_EXT.test(name)) yield full;
  }
}

/** 去掉注释；字符串内容脱敏（保留引号），但 from / import( / require( 后面的
 *  模块说明符除外——import 语句本身就在字符串里。这样注释示例与提示词文本里
 *  长得像 import 的内容不会误报，真实依赖照常匹配。 */
function stripComments(src) {
  let out = "";
  let i = 0;
  // 引号前最近的非空白文本是否以 import( / require( / from / 裸 import 结尾
  const keepsSpecifier = () => {
    const tail = out.replace(/\s+$/, "");
    return (
      tail.endsWith("from") ||
      tail.endsWith("import(") ||
      tail.endsWith("require(") ||
      // 副作用导入 import "electron"：没有 from，也不能漏
      /(?:^|[^\w$])import$/.test(tail)
    );
  };
  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const keep = keepsSpecifier();
      out += c;
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") i++;
        if (i < src.length) {
          if (keep) out += src[i];
          i++;
        }
      }
      if (i < src.length) {
        out += c;
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const SPEC =
  /(?:^|[^\w$])(?:import|export)\s*(?:type\s+)?(?:[\w$*{}\s,]*?\s*from\s*)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|\brequire\(\s*["']([^"']+)["']\s*\)/g;

/** 取一个源文件里的全部模块说明符（静态 import/export from、动态 import、require） */
function specifiersOf(file) {
  const code = stripComments(readFileSync(file, "utf8"));
  const out = [];
  for (const m of code.matchAll(SPEC)) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (spec) out.push(spec);
  }
  return out;
}

/** 相对导入解析后的仓库相对路径（不带扩展名归一化，仅用于判断落在哪个目录下） */
function resolveRelative(fromFile, spec) {
  // 以「文件所在目录」为基解析相对说明符
  return toPosix(relative(ROOT, resolve(dirname(fromFile), spec)));
}

const violations = [];

// ---- 规则 1：运行时包自包含 ----
for (const file of walk(join(ROOT, HARNESS, "src"))) {
  for (const spec of specifiersOf(file)) {
    const where = rel(file);
    if (spec.startsWith(".")) {
      const target = resolveRelative(file, spec);
      // 相对导入的落点必须仍在包内：爬出仓库根（../..）与平跳进仓库内其他
      // 目录（../../apps/…、../pi-protocol/…）都是越界，后者只看「是否出仓」
      // 会漏掉。包外依赖只能走 workspace 包名。
      if (!target.startsWith(`${HARNESS}/`)) {
        violations.push(`${where} → ${spec}（相对导入越出 ${HARNESS}）`);
      }
      continue;
    }
    const bare = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
    if (
      FORBIDDEN_HARNESS_DEPS.includes(bare) ||
      spec.startsWith("apps/") ||
      spec.startsWith("@kova/desktop") ||
      spec.includes("/apps/electron/") ||
      spec.includes("/apps/desktop/")
    ) {
      violations.push(`${where} → ${spec}（运行时不得依赖桌面壳/渲染层）`);
    }
  }
}
const harnessPkg = JSON.parse(
  readFileSync(join(ROOT, HARNESS, "package.json"), "utf8"),
);
for (const name of Object.keys(harnessPkg.dependencies ?? {})) {
  if (FORBIDDEN_HARNESS_DEPS.includes(name)) {
    violations.push(`${HARNESS}/package.json → dependencies.${name}（运行时不得依赖桌面壳/渲染层）`);
  }
}

// ---- 规则 2：应用薄壳只依赖 pi-harness ----
for (const file of walk(join(ROOT, SHELL, "src"))) {
  for (const spec of specifiersOf(file)) {
    if (spec === "pi-harness" || spec.startsWith("pi-harness/") || isBuiltin(spec)) {
      continue;
    }
    const why = spec.startsWith(".")
      ? "薄入口不得相对导入"
      : "薄入口只能依赖 pi-harness";
    violations.push(`${rel(file)} → ${spec}（${why}）`);
  }
}
const shellPkg = JSON.parse(readFileSync(join(ROOT, SHELL, "package.json"), "utf8"));
for (const name of Object.keys(shellPkg.dependencies ?? {})) {
  if (name !== "pi-harness") {
    violations.push(`${SHELL}/package.json → dependencies.${name}（薄入口只能依赖 pi-harness）`);
  }
}

// ---- 规则 3：别处不得深链运行时内部 / 导入薄壳源码 ----
const outsiders = ["apps", "packages", "scripts"];
for (const top of outsiders) {
  for (const file of walk(join(ROOT, top))) {
    const where = rel(file);
    if (where.startsWith(`${HARNESS}/`) || where.startsWith(`${SHELL}/`)) continue;
    for (const spec of specifiersOf(file)) {
      if (spec.startsWith(".")) {
        const target = resolveRelative(file, spec);
        if (target.startsWith(`${HARNESS}/`)) {
          violations.push(`${where} → ${spec}（深链 ${HARNESS} 内部文件，请走 pi-harness 公共导出）`);
        }
        continue;
      }
      if (spec.startsWith(SHELL) || spec.startsWith("pi-harness/src/")) {
        violations.push(`${where} → ${spec}（宿主与 sidecar 之间只经子进程 + 协议）`);
      }
    }
  }
}

if (violations.length === 0) {
  console.log(`✓ 包边界干净：${HARNESS} 自包含，${SHELL} 只依赖 pi-harness，无深链`);
  process.exit(0);
}

console.error(`✗ 包边界违规 ${violations.length} 处：`);
for (const line of violations) console.error(`  ${line}`);
process.exit(1);
