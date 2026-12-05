/**
 * 「文件树 / 文件预览右栏」当前浏览的项目根记忆。
 *
 * 多根项目里用户在树顶切到附加根（B）后，点开文件会把面板切到文件预览，
 * 文件树组件随之卸载；没有记忆时再切回「文件树」标签会重置回会话主目录（A），
 * 体验上像选择被吞掉。这里按会话根目录记忆最后一次显式选择，组件重挂载时
 * 优先恢复；选择本身仍由 fetchProjectDirs 返回的 roots 校验，根被删/改后
 * 自动回落。
 *
 * 键用会话线程 id（mainThreadId；草稿/无线程时回退会话根 cwd）：同一会话的
 * 文件树标签与文件预览右栏共用，不能串到同项目下的另一个会话。纯内存即可
 * ——这是标签切换级的记忆，不承诺跨应用重启恢复。
 */

const MAX_ENTRIES = 200;
const selectedBySession = new Map<string, string>();

export function getSelectedFileTreeRoot(sessionKey: string | null | undefined): string | null {
  if (!sessionKey) return null;
  const stored = selectedBySession.get(sessionKey);
  if (!stored) return null;
  // 读取也刷新 LRU 顺序
  selectedBySession.delete(sessionKey);
  selectedBySession.set(sessionKey, stored);
  return stored;
}

export function setSelectedFileTreeRoot(
  sessionKey: string | null | undefined,
  root: string,
): void {
  if (!sessionKey || !root) return;
  // 轻量 LRU：读取时刷新顺序，超过上限淘汰最旧会话
  selectedBySession.delete(sessionKey);
  selectedBySession.set(sessionKey, root);
  if (selectedBySession.size <= MAX_ENTRIES) return;
  const oldest = selectedBySession.keys().next().value;
  if (oldest !== undefined) selectedBySession.delete(oldest);
}
