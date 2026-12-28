/**
 * Kova Agent Protocol 对外契约的版本与能力声明。
 *
 * v1 使用现有 pi-harness NDJSON 帧；`hello` 命令做版本/能力握手，
 * `packages/kova-client` 在 start() 时校验主版本并读取 capabilities。
 * 加性字段/能力不升主版本；破坏性变更才递增 KOVA_AGENT_PROTOCOL_VERSION。
 */
export const KOVA_AGENT_PROTOCOL_VERSION = 1 as const;

export const KOVA_AGENT_CAPABILITIES = {
  sessions: true,
  streaming: true,
  permissions: true,
  questions: true,
  attachments: true,
  history: true,
  pending: true,
  resume: true,
  fork: true,
  models: true,
  modes: true,
  steer: true,
} as const;

export type KovaAgentCapabilities = typeof KOVA_AGENT_CAPABILITIES;

export type HelloRequest = {
  protocolVersion?: number;
  clientInfo?: { name?: string; version?: string };
  capabilities?: Record<string, unknown>;
};

export type HelloResponse = {
  type: "hello";
  protocolVersion: number;
  serverInfo: { name: string; version: string };
  capabilities: KovaAgentCapabilities;
};
