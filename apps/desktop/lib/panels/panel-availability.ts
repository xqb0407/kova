"use client";

/**
 * Agent 面板此刻能否显示（只有对话页挂得出来）。
 *
 * base.tsx 的 panelGate 控制面板可见性：进收件箱/自动化/设置/资料库/搜索页时
 * 面板被收起，`agent-panel:open` 事件也会被丢弃。面板外的入口（典型是 Markdown
 * 链接点击）不能只判断「有没有当前会话 id」——会话指针在离开对话页后并不会清空，
 * 照旧往桶里塞标签的结果是：面板不展开、系统浏览器也没被唤起，用户只看到点了
 * 没反应。
 *
 * 这里只登记「对话页且未被菜单/搜索占位」这一前置条件（panelGate 去掉
 * threadHasContent 那段）：空会话仍算可开，点击时派发的 agent-panel:open 会把
 * panelRequestedEmpty 打开、面板随即出现。
 */
let openable = false;

export function setAgentPanelOpenable(next: boolean): void {
  openable = next;
}

export function isAgentPanelOpenable(): boolean {
  return openable;
}
