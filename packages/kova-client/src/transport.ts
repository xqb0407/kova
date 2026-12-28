/**
 * SDK transport 接口：只负责把 NDJSON 行在客户端与 runtime 之间搬运。
 * 所有业务语义（会话、事件、审批、重连对账）由 KovaClient 与 runtime 负责。
 */
export type TransportStatus = {
  connected: boolean;
  /** 最近一次错误（如断线重连中）；连接正常时缺省 */
  error?: string;
};

export interface ClientTransport {
  /** 订阅 runtime → 客户端的 NDJSON 行（已去掉握手帧） */
  onLine(handler: (line: string) => void): () => void;
  /** 连接/子进程断开时通知（用于让在飞请求失败） */
  onClose(handler: (reason?: string) => void): () => void;
  /** 连接状态变化（WS 重连等） */
  onStatus?(handler: (status: TransportStatus) => void): () => void;
  /** 建立连接并完成就绪/鉴权 */
  start(): Promise<void>;
  /** 发送一条 NDJSON 帧（含换行由 transport 负责） */
  send(line: string): void;
  /**
   * 取消尚未发出的排队帧（按 request id）。请求超时后调用，避免重连时把
   * 已超时的非幂等命令补发到 runtime；已发出的帧无法撤回。
   */
  cancelQueued?(id: string): boolean;
  /** 关闭连接/子进程 */
  close(): Promise<void>;
}
