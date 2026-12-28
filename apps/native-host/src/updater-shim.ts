/**
 * electron-updater 占位实现：原生宿主后端不执行 Electron 安装包的应用内自更新。
 * native-host 构建时 app.isPackaged=false，update.ts 会提前拒绝升级；这里兜底
 * 防止任何动态 require("electron-updater") 在原生后端里触发副作用。
 */
import { EventEmitter } from "node:events";

class NullAutoUpdater extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  logger = null;
  async checkForUpdates(): Promise<null> {
    throw new Error("native host 不支持 Electron 包内自更新");
  }
  async downloadUpdate(): Promise<never> {
    throw new Error("native host 不支持 Electron 包内自更新");
  }
  quitAndInstall(): never {
    throw new Error("native host 不支持 Electron 包内自更新");
  }
  cancelDownload(): void {}
  setFeedURL(): void {
    throw new Error("native host 不支持 Electron 包内自更新");
  }
}

export const autoUpdater = new NullAutoUpdater();
export default { autoUpdater };
