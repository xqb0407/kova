/**
 * pi-protocol：sidecar ⇄ desktop 线协议的单一契约源。
 * 设计文档见 plans/session-context-design.md（§1 契约层、§9 兼容性铁律）。
 * 铁律：协议只增不改；schema 一律 loose（未知字段透传保留）；
 * 出帧 dev/test parse-throw、prod 记 report 放行；入帧同款策略。
 */
export * from "./worktrees";
export * from "./teams";
export * from "./queue";
export * from "./prompt-attachments";
export * from "./steer";
export * from "./stamp";
export * from "./transcript";
export * from "./notifications";
export * from "./subagent-settings";
export * from "./run-state";
export * from "./network-proxy";
export * from "./interactions";
export * from "./inbox";
export * from "./inbox-connectors";
export * from "./mcp";
export * from "./stt";
export * from "./errors";
export * from "./payloads";
export * from "./timeouts";
export * from "./validate";
