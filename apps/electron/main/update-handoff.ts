/**
 * macOS 站内更新的交接等待。
 *
 * `autoInstallOnAppQuit=false` 时，electron-updater 的 quitAndInstall 不会立刻
 * 把包交给 Squirrel：它先把本地代理地址喂给原生 updater，Squirrel 取完 zip
 * 还要解包并校验 designated requirement，通过后才 emit `update-downloaded`；
 * electron-updater 收到该事件才调原生 quitAndInstall 拉起 ShipIt。
 * 这一段耗时随包体增长（262MB 包实测约 2s，慢盘更久），固定 1s 强退会抢在
 * 交接完成前把应用退掉：ShipIt 没启动、应用静默关闭、更新不生效。
 *
 * 这里只负责「等」：返回 downloaded（Squirrel 校验通过）/ quit（应用已被
 * 别的路径退出）/ timeout（交给调用方报错回退，不再盲退）。
 */

type Listener = () => void;

/** EventEmitter 的最小接口：原生 autoUpdater 与 Electron app 都满足 */
export interface HandoffEmitter {
  once(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
}

export type HandoffResult = "downloaded" | "quit" | "timeout";

export function waitForSquirrelHandoff(
  nativeUpdater: HandoffEmitter,
  appEvents: HandoffEmitter,
  timeoutMs: number,
): Promise<HandoffResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: HandoffResult) => {
      if (settled) return;
      settled = true;
      nativeUpdater.removeListener("update-downloaded", onDownloaded);
      appEvents.removeListener("before-quit", onQuit);
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const onDownloaded = () => finish("downloaded");
    // 用户自己退出、或某条路径已经触发原生 quitAndInstall 时，同样放行
    const onQuit = () => finish("quit");
    nativeUpdater.once("update-downloaded", onDownloaded);
    appEvents.once("before-quit", onQuit);
    timer = setTimeout(() => finish("timeout"), timeoutMs);
  });
}
