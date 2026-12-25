/**
 * pi-harness 公共入口（库形态）。
 *
 * 只导出稳定的运行时 API 与数据目录解析工具，不产生任何进程副作用：
 * - `runHarness()`：启动 Agent 运行时（host / standalone / serve / ACP 由参数或 env 推导）；
 * - `resolveStandalonePaths()`：standalone 数据目录解析与隔离；
 * - `startAgentGateway()` / `startServeMode()`：无 Electron 的 NDJSON-over-WS 服务（嵌入/测试用）；
 * - `HarnessOptions` / `HarnessMode`：嵌入或测试场景的类型契约。
 *
 * 可执行进程入口是 `./main.ts`（`void runHarness()`），桌面侧薄壳
 * `apps/sidecar/pi-agent/src/index.ts` import `pi-harness/main`。
 */
export { runHarness } from "./run";
export type { HarnessMode, HarnessOptions } from "./run";
export {
  applyStandalonePaths,
  ensureStandalonePaths,
  resolveStandalonePaths,
  type HarnessPaths,
} from "./paths";
export {
  startAgentGateway,
  type AgentGateway,
  type AgentGatewayInfo,
  type AgentGatewayOptions,
} from "./server/gateway";
export {
  isServeMode,
  resolveServeOptions,
  startServeMode,
  type ServeCliOptions,
  type ServeHandle,
} from "./server/serve";
