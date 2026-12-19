/**
 * 电脑控制开关在 SQLite kv 里的键 + 「**渲染层**通用 kv_set 不许写它」的守卫。
 *
 * 只挡渲染层（store.ts 的 kv_set 命令）：主进程与 harness 读的是同一行
 * `pi.computer`（harness 侧常量见 packages/pi-harness/src/tools/computer-config.ts），
 * 而 sidecar 的 host_query kv_set（data.ts）是唯一合法写入口——`set_computer`
 * → `applyComputerConfig` → `kvSet` 走的就是它，不能一并拦（拦了开关永远落不了库）。
 */
export const COMPUTER_KV_KEY = "pi.computer";

/**
 * 渲染层的通用 `kv_set` **不许**写这个键。
 *
 * 每次动作都移动用户的真实光标，所以开关只能经设置页 → sidecar `set_computer`
 * 写入。渲染层若能用通用 kv_set 直写：一是绕开设置页那一道（任何能拿到
 * kovaHost 的渲染面都能把电脑控制打开），二是 sidecar 的内存镜像不会跟着
 * 刷新，主进程与 harness 的判断就此分裂（一个放行、一个连工具都没注册）。
 */
export function assertRendererWritableKvKey(key: string): void {
  if (key === COMPUTER_KV_KEY) {
    throw new Error(
      "kv-key-protected: pi.computer 只能经设置页（set_computer）写入，不能用通用 kv_set",
    );
  }
}
