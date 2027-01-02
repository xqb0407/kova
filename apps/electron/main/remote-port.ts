/**
 * 远程网关端口配置（固定端口 / 随机端口）的纯函数。
 *
 * 约定：
 * - `mode="random"`（缺省）：每次启动传 0 由系统分配空闲端口，实际端口以 status().port 为准
 *   （dev 与正式版默认互不冲突）；
 * - `mode="fixed"`：监听固定端口（缺省 8787，便于记住地址/手动隧道/防火墙放行）；
 * - 显式 `port` 参数只作单次启动覆盖（e2e 脚本用），不写入 kv。
 *
 * 读取 kv 由调用方负责（见 remote.ts），这里只做归一化与判定，便于单测。
 */

export const DEFAULT_REMOTE_PORT = 8787;
export const DEFAULT_REMOTE_PORT_MODE: RemotePortMode = "random";
/** 持久化 key：端口模式（fixed | random），缺省 random */
export const REMOTE_PORT_MODE_KEY = "remote.port.mode";
/** 持久化 key：固定端口号（字符串），随机模式下保留供切回固定时回填 */
export const REMOTE_PORT_KEY = "remote.port";

export type RemotePortMode = "fixed" | "random";

export type RemotePortConfig = {
  mode: RemotePortMode;
  /** 固定模式下的端口；随机模式也保留上一次的固定端口配置 */
  port: number;
};

/** 校验用户输入 / 命令参数里的端口号：1–65535 的整数（0 保留给随机模式） */
export function parseRemotePortInput(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error(`端口不合法：${String(value)}（需为 1–65535 的整数）`);
  }
  const raw = typeof value === "string" ? value.trim() : value;
  if (raw === "") {
    throw new Error("端口不能为空，请填写 1–65535 的整数");
  }
  const validShape =
    typeof raw === "number"
      ? Number.isInteger(raw)
      : /^\d+$/.test(raw);
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!validShape || n < 1 || n > 65535) {
    throw new Error(`端口不合法：${String(value)}（需为 1–65535 的整数）`);
  }
  return n;
}

/**
 * 显式端口参数（`pi_remote_start` 的 port）：null/undefined = 用保存的配置；
 * 0 / "0" = 本次启动由系统随机分配；其余必须通过 parseRemotePortInput 校验。
 * 空串、布尔等非法类型不得被当作 0 误判成随机端口。
 */
export function parseExplicitListenPort(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number" || typeof raw === "string") {
    const trimmed = typeof raw === "string" ? raw.trim() : raw;
    if (trimmed === 0 || trimmed === "0") return 0;
  }
  return parseRemotePortInput(raw);
}

export function parseRemotePortModeInput(value: unknown): RemotePortMode {
  if (value === "fixed" || value === "random") return value;
  throw new Error(`端口模式不合法：${String(value)}（可选 fixed / random）`);
}

/** 从 kv 原始值归一化配置：缺失/非法模式回落到 random，非法端口回落到 8787 */
export function normalizeStoredPortConfig(raw: {
  mode?: string | null;
  port?: string | null;
}): RemotePortConfig {
  const mode: RemotePortMode = raw.mode === "fixed" ? "fixed" : "random";
  const portRaw = (raw.port ?? "").trim();
  const parsed = /^\d+$/.test(portRaw) ? Number(portRaw) : Number.NaN;
  const port =
    Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535
      ? parsed
      : DEFAULT_REMOTE_PORT;
  return { mode, port };
}

/** 实际传给网关 listen 的端口：随机模式传 0（由系统分配），固定模式传配置端口 */
export function resolveListenPort(config: RemotePortConfig): number {
  return config.mode === "random" ? 0 : config.port;
}

/**
 * 运行中的网关是否需要为了新配置重启：
 * - 未运行（actualPort=null）：不需要，只保存配置；
 * - 切到随机：仅当之前不是随机才重启（重新摇一次端口；重复保存不打断连接）；
 * - 固定：当前实际监听端口已是目标端口时无需重启（例如随机分到的端口正好被定为固定端口）。
 */
export function needsGatewayRestart(
  prev: RemotePortConfig,
  next: RemotePortConfig,
  currentActualPort: number | null,
): boolean {
  if (currentActualPort === null) return false;
  if (next.mode === "random") return prev.mode !== "random";
  return currentActualPort !== next.port;
}

/** 把 pi-gateway 的绑定错误翻译成可操作的中文提示（其他错误原样返回） */
export function formatGatewayBindError(message: string, port: number): string {
  if (/EADDRINUSE/i.test(message)) {
    return `远程网关端口 ${port} 已被占用，请换一个端口或改用随机端口`;
  }
  if (/EACCES/i.test(message) || /permission denied/i.test(message)) {
    return `没有权限监听端口 ${port}，请改用 1024 以上的端口`;
  }
  return message;
}
