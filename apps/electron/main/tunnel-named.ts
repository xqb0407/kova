/**
 * Cloudflare 命名隧道（自定义固定域名）纯函数与本地回源中继工具：
 * - Tunnel Token 解析（Cloudflare 标准 token = base64(JSON {a, t, s})）
 * - 自定义域名清洗与校验（拒绝端口、路径、通配符、trycloudflare 后缀）
 * - 本地 config.yml 生成（指向 Kova 当前真实网关端口或本地回源中继端口）
 * - 日志脱敏（token 明文/base64/去填充形式一律打码）
 *
 * 为什么两种入口（本地 config.yml + 本地回源中继）并存：
 * cloudflared 源码 connection/control.go 中，若隧道在 Cloudflare 后台被标记为
 * 「远端管理」（TunnelIsRemotelyManaged，新建 Tunnel 默认如此），cloudflared 只采信
 * 后台 Public Hostname 的 Service，本地 config.yml 的 ingress 不会推送上去。
 * 因此本地 config.yml 对「本地管理」隧道直接兜底；对「远端管理」隧道，
 * 用户在后台把 Service 填成 Kova 的固定回源中继端口（如 http://127.0.0.1:18787），
 * 之后 Kova 网关端口怎么变都由中继转发，永不 502。
 */
import net from "node:net";

export interface ParsedTunnelToken {
  tunnelId: string;
  accountTag: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUICK_HOST_SUFFIX = ".trycloudflare.com";

/** 解析 Cloudflare Tunnel Token，失败抛出面向用户的中文说明 */
export function parseTunnelToken(rawToken: string): ParsedTunnelToken {
  const token = (rawToken ?? "").trim().replace(/\s+/g, "");
  if (!token) {
    throw new Error("Tunnel Token 不能为空：请在 Cloudflare Zero Trust → Tunnels 中复制隧道 Token");
  }
  // 兼容 base64 与 base64url 两种编码，补齐 padding
  let normalized = token.replace(/-/g, "+").replace(/_/g, "/");
  while (normalized.length % 4 !== 0) normalized += "=";
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    throw new Error("Tunnel Token 格式不正确：不是有效的 Base64 字符串，请完整粘贴后台复制的 Token");
  }
  let parsed: unknown;
  try {
    const text = Buffer.from(normalized, "base64").toString("utf8");
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Tunnel Token 解析失败：请确认粘贴的是 Cloudflare 隧道的 Token（不是 API Token）");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Tunnel Token 解析失败：内容不是有效的隧道凭据 JSON");
  }
  const obj = parsed as Record<string, unknown>;
  const tunnelId = typeof obj.t === "string" ? obj.t.trim() : "";
  if (!UUID_RE.test(tunnelId)) {
    throw new Error("Tunnel Token 缺少有效的隧道 ID（t 字段不是 UUID），请重新复制完整 Token");
  }
  if (typeof obj.s !== "string" || obj.s.length === 0) {
    throw new Error("Tunnel Token 缺少隧道密钥（s 字段为空），请重新复制完整 Token");
  }
  const accountTag = typeof obj.a === "string" ? obj.a : "";
  return { tunnelId: tunnelId.toLowerCase(), accountTag };
}

/** 清洗并校验自定义域名，返回小写纯主机名（不含协议、端口、路径） */
export function normalizeHostname(raw: string): string {
  let h = (raw ?? "").trim().toLowerCase();
  if (!h) throw new Error("固定域名不能为空，例如 kova.example.com");
  h = h.replace(/^https?:\/\//, "");
  // 允许用户粘贴带一个结尾斜杠的完整 URL（如 https://kova.example.com/）
  if (h.endsWith("/") && h.indexOf("/") === h.length - 1) {
    h = h.slice(0, -1);
  }
  if (h.includes("/")) {
    throw new Error("固定域名只能填写域名本身（如 kova.example.com），不能包含路径");
  }
  if (h.includes(":")) {
    throw new Error("固定域名不能包含端口（如 :8787），Cloudflare 统一走 443 标准 HTTPS");
  }
  if (/\s/.test(h)) {
    throw new Error("固定域名不能包含空格或不可见字符");
  }
  if (h.startsWith("*.") || h.includes("*")) {
    throw new Error("暂不支持通配符域名（*.example.com），请填写具体的固定子域名");
  }
  if (h.endsWith(QUICK_HOST_SUFFIX)) {
    throw new Error("这是快速隧道临时域名，不能作为自定义固定域名填写");
  }
  if (h.length > 253 || !h.includes(".")) {
    throw new Error("固定域名格式不正确：请填写完整域名（如 kova.example.com）");
  }
  const labels = h.split(".");
  const labelRe = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  for (const label of labels) {
    if (!labelRe.test(label)) {
      throw new Error(`固定域名包含不合法的段「${label}」：每段只能含字母、数字、短横线，且不能以短横线开头或结尾`);
    }
  }
  const tld = labels[labels.length - 1] ?? "";
  if (!/^[a-z]{2,63}$/.test(tld)) {
    throw new Error("固定域名的顶级后缀不合法（应为由字母组成的正常域名后缀，如 .com / .cn / .dev）");
  }
  return h;
}

/** 校验本地端口号（1–65535） */
export function assertValidPort(port: unknown, label = "端口"): number {
  const n = typeof port === "number" ? port : Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${label}不合法：${String(port)}`);
  }
  return n;
}

/**
 * 生成命名隧道本地 config.yml。
 * 字符串值统一 JSON.stringify（双引号带转义是合法 YAML 标量），杜绝 YAML 注入。
 */
export function buildNamedTunnelConfig(opts: {
  tunnelId: string;
  hostname: string;
  servicePort: number;
}): string {
  const tunnelId = opts.tunnelId.trim().toLowerCase();
  if (!UUID_RE.test(tunnelId)) throw new Error("tunnelId 不是合法 UUID");
  const hostname = normalizeHostname(opts.hostname);
  const servicePort = assertValidPort(opts.servicePort, "回源端口");
  return [
    `tunnel: ${JSON.stringify(tunnelId)}`,
    "ingress:",
    `  - hostname: ${JSON.stringify(hostname)}`,
    `    service: ${JSON.stringify(`http://127.0.0.1:${servicePort}`)}`,
    '  - service: "http_status:404"',
    "",
  ].join("\n");
}

/** 日志/错误脱敏：抹掉 Tunnel Token 原文、去填充形式及 token= 参数值 */
export function redactTunnelLog(text: string, token?: string | null): string {
  let out = text ?? "";
  const t = (token ?? "").trim();
  if (t.length >= 8) {
    for (const variant of new Set([t, t.replace(/=+$/, "")])) {
      if (variant.length >= 8) out = out.split(variant).join("[REDACTED]");
    }
  }
  out = out.replace(/(token["'\s:=]+)([A-Za-z0-9+/_-]{20,}={0,2})/gi, "$1[REDACTED]");
  return out;
}

/** 选择本地回源中继端口：首选端口不可用则向后顺延（最多 32 个候选） */
export function pickRelayPort(preferred: number, isAvailable: (port: number) => boolean): number {
  const base = assertValidPort(preferred, "本地中继端口");
  for (let i = 0; i < 32; i++) {
    const candidate = base + i;
    if (candidate > 65535) break;
    if (isAvailable(candidate)) return candidate;
  }
  throw new Error(`本地回源中继端口 ${base}–${base + 31} 均被占用，请释放端口后重试`);
}

export interface LoopbackRelay {
  port: number;
  close: () => void;
}

/**
 * 启动一个只监听 127.0.0.1 的 TCP 回源中继：把固定中继端口的连接原样管道转发
 * 到当前网关端口（裸 TCP 双向转发天然支持 HTTP 与 WebSocket 升级长连接）。
 * 网关端口未就绪时立即回 502 并关闭连接，不挂死。
 */
export function startLoopbackRelay(preferredPort: number, getGatewayPort: () => number | null): Promise<LoopbackRelay> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>();
    const track = (s: net.Socket) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    };
    const tryListen = (candidates: number[], index: number) => {
      const port = candidates[index];
      if (port === undefined) {
        reject(new Error("本地回源中继端口均被占用"));
        return;
      }
      const server = net.createServer({ allowHalfOpen: true }, (client) => {
        track(client);
        client.on("error", () => client.destroy());
        const gatewayPort = getGatewayPort();
        if (gatewayPort === null) {
          client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nKova gateway is not running");
          return;
        }
        const upstream = net.connect(gatewayPort, "127.0.0.1");
        track(upstream);
        // 半关闭语义：一端发完请求（'end'）只关闭对端的写侧（end），让对端把剩余响应缓冲完整发完；
        // pipe 默认 end:true 会处理 write 侧收尾，真正断开（'close'）时才双向 destroy 兜底。
        // 切勿在一端 close 时立即 destroy 另一端，否则未 flush 完的 HTTP 响应会被截断。
        upstream.on("connect", () => {
          client.pipe(upstream, { end: true });
          upstream.pipe(client, { end: true });
        });
        upstream.on("error", () => {
          client.destroy();
          upstream.destroy();
        });
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
      });
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeAllListeners("listening");
        if ((err.code === "EADDRINUSE" || err.code === "EACCES") && index + 1 < candidates.length) {
          tryListen(candidates, index + 1);
        } else {
          reject(err);
        }
      };
      server.once("error", onError);
      server.once("listening", () => {
        server.removeListener("error", onError);
        server.on("error", () => undefined);
        const addr = server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : port;
        resolve({
          port: boundPort,
          close: () => {
            for (const s of sockets) {
              try {
                s.destroy();
              } catch {
                /* ignore */
              }
            }
            sockets.clear();
            try {
              server.close();
            } catch {
              /* ignore */
            }
          },
        });
      });
      server.listen(port, "127.0.0.1");
    };
    const base = assertValidPort(preferredPort, "本地中继端口");
    tryListen(Array.from({ length: 32 }, (_, i) => base + i).filter((p) => p <= 65535), 0);
  });
}

export const DEFAULT_RELAY_PORT = 18787;
