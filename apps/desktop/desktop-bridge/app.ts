/** 桌面桥 · 应用信息：getVersion/getName（主进程 app 元信息）。 */
import { invokeBridge } from "./_host";

export async function getVersion(): Promise<string> {
  return invokeBridge<string>("bridge_app_version");
}

export async function getName(): Promise<string> {
  return invokeBridge<string>("bridge_app_name");
}

export async function getAppWindow(): Promise<{ width: number; height: number }> {
  return invokeBridge("bridge_app_window_size");
}

/** 运行时版本（关于页"Electron 版本"行）：主进程读 process.versions.electron */
export async function getRuntimeVersion(): Promise<string> {
  return invokeBridge<string>("bridge_runtime_version");
}

/** 退出应用（Windows 自绘标题栏「文件 → 退出」）：走主进程 app.quit，
 *  不是关窗——Windows 关窗只收进托盘 */
export async function quitApp(): Promise<void> {
  await invokeBridge("app_quit");
}

/** 标题栏「编辑」菜单：主进程 webContents 的原生编辑动作 */
export type EditAction = "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll";

export async function editCommand(action: EditAction): Promise<void> {
  await invokeBridge("app_edit", { action });
}
