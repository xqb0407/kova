/**
 * 电脑控制开关在 SQLite kv 里的键 + 「渲染层通用 kv_set 不许写它」的守卫。
 *
 * 独立成无依赖模块的原因有两个：
 * 1. store.ts / data.ts 的 kv_set 都要校验，而它们处在依赖环的中间
 *    （store → data → computer/config → store），引这里不会成环；
 * 2. 键名只能有一份：主进程与 harness 读的是同一行 `pi.computer`
 *    （harness 侧常量见 packages/pi-harness/src/tools/computer-config.ts）。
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
