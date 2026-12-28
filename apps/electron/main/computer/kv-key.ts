/**
 * 电脑控制开关在 SQLite kv 里的键 + 「**渲染层**通用 kv_set 不许写它」的守卫。
 *
 * 只挡渲染层（store.ts 的 kv_set 命令）：主进程与 harness 读的是同一行
 * `pi.computer`（harness 侧常量见 packages/pi-harness/src/tools/computer-config.ts），
 * 而 sidecar 的 host_query kv_set（data.ts）是唯一合法写入口——`set_computer`
 * → `applyComputerConfig` → `kvSet` 走的就是它，不能一并拦（拦了开关永远落不了库）。
 */
export const COMPUTER_KV_KEY = "pi.computer";
/** 命名隧道 Token 密文键：必须由 tunnel.ts 经 encrypt() 写入，禁止通用 kv_set 直写覆盖 */
export const TUNNEL_TOKEN_ENC_KV_KEY = "tunnel.named.tokenEnc";

/**
 * 渲染层的通用 `kv_set` **不许**写的键。
 *
 * `pi.computer` 每次动作都移动用户的真实光标，开关只能经设置页 → sidecar
 * `set_computer` 写入；`tunnel.named.tokenEnc` 是加密凭据，通用 kv_set 直写会绕过加密
 * 破坏凭据（配合恶意写入还可能把外部 token 注入隧道子进程）。
 */
export function assertRendererWritableKvKey(key: string): void {
  if (key === COMPUTER_KV_KEY || key === TUNNEL_TOKEN_ENC_KV_KEY) {
    throw new Error(
      `kv-key-protected: ${key} 不允许用通用 kv_set 写入，请使用对应的设置命令`,
    );
  }
}
