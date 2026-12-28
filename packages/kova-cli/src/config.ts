/**
 * `kova provider/model/token`：无桌面的服务端配置入口。
 *
 * 云端机器通常没有 Electron，不能依赖桌面设置页配置模型与凭据。provider/model
 * 命令通过本地 stdio worker 的同一套管理协议读写数据目录；token 命令直接管理
 * `<data-dir>/server/token`。
 *
 * 安全约定：
 * - API Key 只从环境变量读取（`--api-key-env`），不出现在命令行参数/history 里；
 * - 列表输出只显示是否已配置，不打印密钥；
 * - `token show` 默认只打印指纹，`--reveal` 才输出完整 token。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { KovaClient, StdioTransport, type JsonFrame } from "kova-client";
import { resolveWorkerCommand } from "./worker";

const CONFIG_USAGE = `Kova 服务端配置（无桌面）

Usage:
  kova provider list [--data-dir <dir>] [--json]
  kova provider add --name <name> --base-url <url> --model <id> [options]
  kova provider remove <providerId> [--data-dir <dir>]
  kova model list [--data-dir <dir>] [--all] [--json]
  kova model set <provider>/<modelId> [--data-dir <dir>]
  kova token show [--data-dir <dir>] [--reveal] [--json]
  kova token rotate [--data-dir <dir>] [--json]

provider add options:
  --id <id>                 指定 provider id（默认由 name 生成 custom-*）
  --api <api>               接口形态（默认 openai-chat）
  --model <id>              模型 id，可重复
  --auto-discover           开启自动发现（可零手写模型）
  --api-key-env <ENV>       从环境变量读取 API Key（推荐）
  --header KEY=VALUE        自定义请求头，可重复

通用：
  --data-dir <dir>          数据目录（默认 KOVA_STANDALONE_DATA_DIR / KOVA_DATA_DIR /
                            ~/.kova/standalone）
  --json                    输出单行 JSON（便于脚本）

注意：修改 token 后需要重启正在运行的 kova serve 才会生效。
`;

type Common = {
  dataDir: string;
  json: boolean;
};

type ProviderAddOptions = Common & {
  id?: string;
  name: string;
  baseUrl: string;
  api: string;
  models: string[];
  autoDiscover: boolean;
  apiKeyEnv?: string;
  headers: Record<string, string>;
};

function usage(): void {
  process.stdout.write(CONFIG_USAGE);
}

function readValue(args: string[], index: number, name: string): { value: string; next: number } {
  const arg = args[index]!;
  const eq = `${name}=`;
  if (arg.startsWith(eq)) {
    const value = arg.slice(eq.length);
    if (!value) throw new Error(`${name} requires a non-empty value`);
    return { value, next: index + 1 };
  }
  const next = args[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return { value: next, next: index + 2 };
}

function resolveDataDir(explicit: string | undefined): string {
  const raw =
    explicit?.trim() ||
    process.env.KOVA_STANDALONE_DATA_DIR?.trim() ||
    process.env.KOVA_DATA_DIR?.trim() ||
    join(homedir(), ".kova", "standalone");
  return resolve(raw);
}

function tokenFile(dataDir: string): string {
  return join(dataDir, "server", "token");
}

function fingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function withClient<T>(dataDir: string, fn: (client: KovaClient) => Promise<T>): Promise<T> {
  const worker = resolveWorkerCommand();
  const client = new KovaClient({
    transport: new StdioTransport({
      command: worker.command,
      args: worker.argsPrefix,
      dataDir,
      cwd: process.cwd(),
      env: { ...process.env, KOVA_SKIP_SHARED_CREDENTIALS: "1" },
      ...(process.env.KOVA_CLI_DEBUG === "1"
        ? { onStderr: (chunk: string) => process.stderr.write(chunk) }
        : {}),
    }),
    defaultTimeoutMs: 120_000,
  });
  try {
    await client.start();
    return await fn(client);
  } finally {
    // start() 在 hello 握手失败时也会留下 worker 子进程，必须一并关闭。
    await client.close().catch(() => undefined);
  }
}

function providerIdOf(frame: JsonFrame): string {
  const id = typeof frame.provider === "string" ? frame.provider : "";
  if (!id) throw new Error("provider command returned no provider id");
  return id;
}

async function providerList(common: Common): Promise<number> {
  const frame = await withClient(common.dataDir, (client) =>
    client.request({ type: "list_custom_providers" }),
  );
  const providers = Array.isArray(frame.providers)
    ? (frame.providers as Array<Record<string, unknown>>)
    : [];
  if (common.json) {
    printJson({ providers });
    return 0;
  }
  if (providers.length === 0) {
    process.stdout.write("没有自定义 provider。\n");
    return 0;
  }
  for (const row of providers) {
    const models = Array.isArray(row.models) ? row.models.length : 0;
    const id = String(row.providerId ?? row.id ?? "");
    const name = String(row.name ?? "");
    const api = String(row.api ?? "");
    const baseUrl = String(row.baseUrl ?? "");
    const key = row.hasApiKey === true ? "key=yes" : "key=no";
    const enabled = row.enabled === false ? "disabled" : "enabled";
    process.stdout.write(`${id}\t${name}\t${api}\t${baseUrl}\t${models} model(s)\t${key}\t${enabled}\n`);
  }
  return 0;
}

function parseHeaders(values: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const raw of values) {
    const index = raw.indexOf("=");
    if (index <= 0 || index === raw.length - 1) {
      throw new Error(`--header must be KEY=VALUE (received: ${raw})`);
    }
    headers[raw.slice(0, index).trim()] = raw.slice(index + 1).trim();
  }
  return headers;
}

function parseProviderAdd(args: string[]): ProviderAddOptions {
  let dataDir: string | undefined;
  let json = false;
  let id: string | undefined;
  let name = "";
  let baseUrl = "";
  let api = "openai-chat";
  const models: string[] = [];
  let autoDiscover = false;
  let apiKeyEnv: string | undefined;
  const headerValues: string[] = [];

  for (let i = 0; i < args.length; ) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    }
    if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const { value, next } = readValue(args, i, "--data-dir");
      dataDir = value;
      i = next;
      continue;
    }
    if (arg === "--json") {
      json = true;
      i += 1;
      continue;
    }
    if (arg === "--id" || arg.startsWith("--id=")) {
      const { value, next } = readValue(args, i, "--id");
      id = value.trim();
      i = next;
      continue;
    }
    if (arg === "--name" || arg.startsWith("--name=")) {
      const { value, next } = readValue(args, i, "--name");
      name = value.trim();
      i = next;
      continue;
    }
    if (arg === "--base-url" || arg.startsWith("--base-url=")) {
      const { value, next } = readValue(args, i, "--base-url");
      baseUrl = value.trim();
      i = next;
      continue;
    }
    if (arg === "--api" || arg.startsWith("--api=")) {
      const { value, next } = readValue(args, i, "--api");
      api = value.trim();
      i = next;
      continue;
    }
    if (arg === "--model" || arg.startsWith("--model=")) {
      const { value, next } = readValue(args, i, "--model");
      models.push(value.trim());
      i = next;
      continue;
    }
    if (arg === "--auto-discover") {
      autoDiscover = true;
      i += 1;
      continue;
    }
    if (arg === "--api-key-env" || arg.startsWith("--api-key-env=")) {
      const { value, next } = readValue(args, i, "--api-key-env");
      apiKeyEnv = value.trim();
      i = next;
      continue;
    }
    if (arg === "--header" || arg.startsWith("--header=")) {
      const { value, next } = readValue(args, i, "--header");
      headerValues.push(value);
      i = next;
      continue;
    }
    throw new Error(`provider add: unknown option: ${arg}`);
  }

  if (!name) throw new Error("provider add requires --name");
  if (!baseUrl) throw new Error("provider add requires --base-url");
  if (models.length === 0 && !autoDiscover) {
    throw new Error("provider add requires at least one --model (or --auto-discover)");
  }
  return {
    dataDir: resolveDataDir(dataDir),
    json,
    ...(id ? { id } : {}),
    name,
    baseUrl,
    api,
    models,
    autoDiscover,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    headers: parseHeaders(headerValues),
  };
}

async function providerAdd(options: ProviderAddOptions): Promise<number> {
  let apiKey: string | undefined;
  if (options.apiKeyEnv) {
    const value = process.env[options.apiKeyEnv]?.trim();
    if (!value) {
      throw new Error(`environment variable ${options.apiKeyEnv} is empty or not set`);
    }
    apiKey = value;
  }
  const frame = await withClient(options.dataDir, (client) =>
    client.request({
      type: "add_custom_provider",
      name: options.name,
      baseUrl: options.baseUrl,
      api: options.api,
      models: options.models.map((id) => ({ id })),
      ...(options.id ? { providerId: options.id } : {}),
      ...(options.autoDiscover ? { autoDiscover: true } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(Object.keys(options.headers).length > 0 ? { headers: options.headers } : {}),
    }),
  );
  const id = providerIdOf(frame);
  if (options.json) {
    printJson({ provider: id, name: options.name, baseUrl: options.baseUrl, api: options.api });
  } else {
    process.stdout.write(`${id}\n`);
  }
  return 0;
}

function commonFromArgs(args: string[], allowAll = false): { common: Common; all: boolean; rest: string[] } {
  let dataDir: string | undefined;
  let json = false;
  let all = false;
  const rest: string[] = [];
  for (let i = 0; i < args.length; ) {
    const arg = args[i]!;
    if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const { value, next } = readValue(args, i, "--data-dir");
      dataDir = value;
      i = next;
      continue;
    }
    if (arg === "--json") {
      json = true;
      i += 1;
      continue;
    }
    if (allowAll && arg === "--all") {
      all = true;
      i += 1;
      continue;
    }
    rest.push(arg);
    i += 1;
  }
  return { common: { dataDir: resolveDataDir(dataDir), json }, all, rest };
}

async function providerRemove(args: string[]): Promise<number> {
  const { common, rest } = commonFromArgs(args);
  const id = rest[0]?.trim();
  if (!id || rest.length > 1) throw new Error("provider remove requires exactly one provider id");
  const frame = await withClient(common.dataDir, (client) =>
    client.request({ type: "delete_custom_provider", provider: id }),
  );
  if (common.json) printJson(frame);
  else process.stdout.write(`removed ${id}\n`);
  return 0;
}

async function modelList(args: string[]): Promise<number> {
  const { common, all, rest } = commonFromArgs(args, true);
  if (rest.length > 0) throw new Error(`model list: unknown option: ${rest[0]}`);
  const frame = await withClient(common.dataDir, (client) =>
    client.request({ type: "list_models", authedOnly: !all }),
  );
  const models = Array.isArray(frame.models)
    ? (frame.models as Array<Record<string, unknown>>)
    : [];
  if (common.json) {
    printJson({ models, providers: frame.providers ?? [] });
    return 0;
  }
  if (models.length === 0) {
    process.stdout.write("没有可用模型（先配置 provider 凭据）。\n");
    return 0;
  }
  const rows = models
    .filter((row) => all || row.authed === true)
    .map((row) => ({
      key: `${String(row.provider ?? "")}/${String(row.id ?? "")}`,
      name: String(row.name ?? ""),
      reasoning: row.reasoning === true ? "reasoning" : "",
      authed: row.authed === true ? "authed" : "",
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
  for (const row of rows) {
    process.stdout.write(`${row.key}\t${row.name}\t${row.reasoning}\t${row.authed}\n`);
  }
  return 0;
}

async function modelSet(args: string[]): Promise<number> {
  const { common, rest } = commonFromArgs(args);
  const target = rest[0]?.trim();
  if (!target || rest.length > 1) throw new Error("model set requires <provider>/<modelId>");
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) {
    throw new Error("model set requires <provider>/<modelId>");
  }
  const provider = target.slice(0, slash);
  const modelId = target.slice(slash + 1);
  const frame = await withClient(common.dataDir, (client) =>
    client.request({
      type: "set_model",
      provider,
      modelId,
      rememberAsLastUsed: true,
    }),
  );
  if (common.json) printJson(frame);
  else process.stdout.write(`default model: ${provider}/${modelId}\n`);
  return 0;
}

function readToken(dataDir: string): string {
  const file = tokenFile(dataDir);
  if (!existsSync(file)) {
    throw new Error(`no server token at ${file}; run "kova token rotate --data-dir ${dataDir}"`);
  }
  const value = readFileSync(file, "utf8").trim();
  if (!value) throw new Error(`server token file is empty: ${file}`);
  return value;
}

function tokenShow(args: string[]): number {
  let dataDir: string | undefined;
  let json = false;
  let reveal = false;
  for (let i = 0; i < args.length; ) {
    const arg = args[i]!;
    if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const { value, next } = readValue(args, i, "--data-dir");
      dataDir = value;
      i = next;
      continue;
    }
    if (arg === "--json") {
      json = true;
      i += 1;
      continue;
    }
    if (arg === "--reveal") {
      reveal = true;
      i += 1;
      continue;
    }
    throw new Error(`token show: unknown option: ${arg}`);
  }
  const dir = resolveDataDir(dataDir);
  const token = readToken(dir);
  const fp = fingerprint(token);
  if (json) {
    printJson({
      tokenFile: tokenFile(dir),
      fingerprint: fp,
      ...(reveal ? { token } : {}),
    });
    return 0;
  }
  if (reveal) {
    process.stderr.write("warning: printing the full server token\n");
    process.stdout.write(`${token}\n`);
  } else {
    process.stdout.write(`${fp}\n`);
  }
  return 0;
}

/** 清理崩溃残留的 token 临时文件（只清超过宽限期的，避免误删并发写入）。 */
const STALE_TOKEN_TEMP_MS = 60_000;
function cleanupStaleTokenTemps(file: string): void {
  const dir = dirname(file);
  const prefix = `${basename(file)}.tmp-`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs < STALE_TOKEN_TEMP_MS) continue;
      unlinkSync(path);
    } catch {
      /* 临时文件可能已被并发清理 */
    }
  }
}

function tokenRotate(args: string[]): number {
  let dataDir: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; ) {
    const arg = args[i]!;
    if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const { value, next } = readValue(args, i, "--data-dir");
      dataDir = value;
      i = next;
      continue;
    }
    if (arg === "--json") {
      json = true;
      i += 1;
      continue;
    }
    throw new Error(`token rotate: unknown option: ${arg}`);
  }
  const dir = resolveDataDir(dataDir);
  const file = tokenFile(dir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirname(file), 0o700);
  } catch {
    /* Windows chmod 语义有限 */
  }
  const token = randomBytes(32).toString("hex");
  // 原子替换：先写同目录临时文件再 rename，进程中断不会留下空/半截 token
  // 文件（token 是手写；rename 原子覆盖目标）。
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, `${token}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* Windows chmod 语义有限 */
    }
    renameSync(tmp, file);
    cleanupStaleTokenTemps(file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 临时文件可能尚未创建 */
    }
    throw err;
  }
  const fp = fingerprint(token);
  if (json) {
    printJson({ tokenFile: file, fingerprint: fp });
  } else {
    process.stdout.write(`${fp}\n`);
    process.stderr.write("token 已更新；正在运行的 kova serve 需要重启后生效\n");
  }
  return 0;
}

export async function runConfigCommand(argv: string[]): Promise<number> {
  const [group, sub, ...rest] = argv;
  if (group === "-h" || group === "--help" || group === "help") {
    usage();
    return 0;
  }
  if (group === "provider") {
    if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
      usage();
      return sub ? 0 : 1;
    }
    if (sub === "list") {
      const { common, rest: extra } = commonFromArgs(rest);
      if (extra.length > 0) throw new Error(`provider list: unknown option: ${extra[0]}`);
      return providerList(common);
    }
    if (sub === "add") {
      return providerAdd(parseProviderAdd(rest));
    }
    if (sub === "remove") {
      return providerRemove(rest);
    }
    throw new Error(`unknown provider command: ${sub}`);
  }
  if (group === "model") {
    if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
      usage();
      return sub ? 0 : 1;
    }
    if (sub === "list") return modelList(rest);
    if (sub === "set") return modelSet(rest);
    throw new Error(`unknown model command: ${sub}`);
  }
  if (group === "token") {
    if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
      usage();
      return sub ? 0 : 1;
    }
    if (sub === "show") return tokenShow(rest);
    if (sub === "rotate") return tokenRotate(rest);
    throw new Error(`unknown token command: ${sub}`);
  }
  usage();
  return 1;
}
