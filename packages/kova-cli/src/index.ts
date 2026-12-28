#!/usr/bin/env bun
/**
 * Kova 统一命令行入口：
 *   kova app-server --stdio       无宿主 NDJSON Agent 服务（stdio）
 *   kova serve [options]          常驻 WebSocket/HTTP Agent 服务
 *   kova --web [options]          启动 serve 并打开现有远程网页（--no-open 不开浏览器）
 *   kova -p "..." [--output-format text|json|stream-json]
 *                                 一次性无头执行
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runConfigCommand } from "./config";
import { parseHeadlessArgs, runHeadless } from "./headless";
import { runWebMode, runWorkerInherit } from "./worker";

declare const KOVA_APP_VERSION: string | undefined;

const USAGE = `Kova CLI — 独立 Agent 运行时

Usage:
  kova app-server --stdio [options]        Run the Agent protocol over stdin/stdout NDJSON
  kova serve [options]                     Run the standalone WebSocket/HTTP service
  kova --web [--no-open] [options]         Start serve and open the remote web UI
  kova provider list|add|remove [options]  Configure model providers without the desktop app
  kova model list|set [options]            List or select the default model
  kova token show|rotate [options]         Inspect or rotate the server token
  kova -p, --prompt <text> [options]       One-shot headless prompt
  kova --help | --version

Headless options:
  --output-format <fmt>      text | json | stream-json（默认 text）
  --data-dir <dir>           standalone 数据目录（默认 ~/.kova/standalone）
  --cwd <dir>                会话工作目录（默认当前目录）
  --model <provider>/<id>    为新会话指定模型（缺省用数据目录/环境默认模型）
  --resume <sessionId>       继续已有会话（冷恢复同一会话历史）
  --continue                 继续最近更新的会话
  --approval-level <level>   ask | workspace-write | auto-edit | auto | review（默认 workspace-write）
  --always-approve           自动批准工具审批（并在提问时选择推荐项）

Serve options:
  --host <host>             默认 127.0.0.1
  --port <port>             默认 8787；0 自动选端口
  --token <token>           WS 鉴权 token（未指定时自动生成到 <data-dir>/server/token）
  --web-dir <dir>           托管现有静态网页产物
  --public-url <url>        反向代理后的对外地址（配对链接用）
  --allow-admin             放行模型/凭据等管理命令（默认白名单只放会话/聊天类）

Examples:
  kova app-server --stdio --data-dir ~/.kova/standalone
  kova serve --port 8787 --web-dir apps/electron/renderer-out
  kova --web --no-open --data-dir /tmp/kova-data
  kova -p "总结 README" --output-format stream-json
  kova -p "继续刚才的任务" --continue
  kova -p "接着改这个会话" --resume <sessionId>
`;

function resolveVersion(): string {
  const fromEnv = process.env.KOVA_VERSION?.trim();
  if (fromEnv) return fromEnv;
  if (typeof KOVA_APP_VERSION === "string" && KOVA_APP_VERSION.trim()) {
    return KOVA_APP_VERSION.trim();
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = resolve(here, "../../../apps/electron/package.json");
    if (existsSync(pkgPath)) {
      const doc = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof doc.version === "string" && doc.version.trim()) return doc.version.trim();
    }
  } catch {
    /* 源码布局不同或打包环境：回落 dev 版本 */
  }
  return "0.0.0-dev";
}

async function main(argv: string[]): Promise<number> {
  const first = argv[0];
  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    process.stdout.write(USAGE);
    return first === undefined ? 1 : 0;
  }
  if (first === "-v" || first === "--version") {
    process.stdout.write(`${resolveVersion()}\n`);
    return 0;
  }
  if (first === "provider" || first === "model" || first === "token") {
    return runConfigCommand(argv);
  }
  if (first === "app-server") {
    const rest = argv.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      process.stdout.write(USAGE);
      return 0;
    }
    return runWorkerInherit(["--standalone", ...rest.filter((arg) => arg !== "--stdio")]);
  }
  if (first === "serve") {
    const rest = argv.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      process.stdout.write(USAGE);
      return 0;
    }
    return runWorkerInherit(["--serve", ...rest]);
  }
  if (first === "web" || first === "--web") {
    const rest = argv.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      process.stdout.write(USAGE);
      return 0;
    }
    return runWebMode(rest);
  }
  // headless 允许选项位于 -p 之前/之后（如 `kova --output-format json -p "..."`）
  const isHeadless = argv.some(
    (arg) => arg === "-p" || arg === "--prompt" || arg.startsWith("--prompt="),
  );
  if (isHeadless) {
    const parsed = parseHeadlessArgs(argv);
    if (parsed.kind === "help") {
      process.stdout.write(USAGE);
      return 0;
    }
    return runHeadless(parsed.options);
  }
  process.stderr.write(`kova: unknown command: ${first}\n\n${USAGE}`);
  return 1;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`kova: ${message}\n`);
    process.exitCode = 1;
  });
