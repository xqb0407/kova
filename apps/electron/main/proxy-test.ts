/**
 * 设置页「测试连接」：向代理发一条 HTTP CONNECT 探针。
 *
 * 只验证代理端口/握手可用（目标 host 走 CONNECT 隧道，不真正发业务请求），
 * 不做 DNS/证书校验——避免把目标站点的可达性误报成代理故障。
 *
 * 不用 `http.request({ method: "CONNECT" })`：Bun 1.3.x 的 node:http 兼容层
 * 会把它当 fetch 请求处理并抛 `fetch() URL is invalid`。直接用 TCP/TLS 套接字
 * 写 CONNECT，跨 Bun 版本行为一致。
 */
import net from "node:net";
import tls from "node:tls";
import {
  normalizeNetworkProxyUrl,
  type NetworkProxyTestResult,
} from "pi-protocol";
import { resolveSystemProxyUrl } from "./system-proxy";

const TEST_HOST = "example.com";
const TEST_PORT = 443;
const TIMEOUT_MS = 6_000;
/** 代理必须在握手阶段只回一小段状态行；异常长响应直接判失败 */
const MAX_RESPONSE_BYTES = 8 * 1024;

export async function testProxyConnection(
  rawUrl?: string,
): Promise<NetworkProxyTestResult> {
  let proxy: string | null;
  if (rawUrl?.trim()) {
    proxy = normalizeNetworkProxyUrl(rawUrl);
    if (!proxy) {
      return {
        ok: false,
        proxy: null,
        error: "invalid proxy URL",
        latencyMs: 0,
      };
    }
  } else {
    proxy = await resolveSystemProxyUrl();
    if (!proxy) return { ok: true, proxy: null, latencyMs: 0 };
  }

  const url = new URL(proxy);
  const started = Date.now();
  return new Promise<NetworkProxyTestResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let socket: net.Socket | null = null;
    const finish = (result: Omit<NetworkProxyTestResult, "latencyMs" | "proxy">) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket?.destroy();
      resolve({ ...result, proxy, latencyMs: Date.now() - started });
    };

    try {
      const secure = url.protocol === "https:";
      const port = Number(url.port || (secure ? 443 : 80));
      // URL.hostname 对 IPv6 返回 "[::1]"；connect 的 host 不能带方括号
      const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
      const sendProbe = () => {
        socket?.write(
          `CONNECT ${TEST_HOST}:${TEST_PORT} HTTP/1.1\r\n` +
            `Host: ${TEST_HOST}:${TEST_PORT}\r\n\r\n`,
        );
      };

      if (secure) {
        const tlsSocket = tls.connect({ host, port, servername: host });
        socket = tlsSocket;
        tlsSocket.once("secureConnect", sendProbe);
      } else {
        const tcpSocket = net.connect({ host, port });
        socket = tcpSocket;
        tcpSocket.once("connect", sendProbe);
      }

      socket.setTimeout(TIMEOUT_MS);
      timer = setTimeout(
        () => finish({ ok: false, error: "timeout" }),
        TIMEOUT_MS,
      );
      timer.unref?.();

      let buffer = "";
      socket.on("timeout", () => finish({ ok: false, error: "timeout" }));
      socket.on("error", (err) => finish({ ok: false, error: err.message }));
      socket.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(buffer);
        if (match) {
          const statusCode = Number(match[1]);
          finish({ ok: statusCode === 200, statusCode });
          return;
        }
        if (buffer.length > MAX_RESPONSE_BYTES) {
          finish({ ok: false, error: "invalid proxy response" });
        }
      });
    } catch (err) {
      finish({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
