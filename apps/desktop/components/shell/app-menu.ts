import type { ShortcutActionId } from "@/lib/shortcuts";

/** 标题栏菜单。可改绑的动作存绑定 id，原生编辑动作存平台键帽。 */

export type AppActionId =
  | "newThread"
  | "search"
  | "settings"
  | "quit"
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "selectAll"
  | "inbox"
  | "automation"
  | "connector"
  | "files"
  | "usage"
  | "remote"
  | "toggleSidebar"
  | "issues"
  | "devTools"
  | "resourceManager"
  | "checkUpdate"
  | "changelog"
  | "about";

export type AppMenuItem = {
  kind: "item";
  id: AppActionId;
  labelKey: string;
  shortcut?: string;
  binding?: ShortcutActionId;
};

/** 分隔线用字面量，便于 map 时直接判等 */
export type AppMenuEntry = AppMenuItem | "separator";

export type AppMenu = {
  id: string;
  labelKey: string;
  entries: AppMenuEntry[];
};

const item = (
  id: AppActionId,
  labelKey: string,
  shortcut?: string,
): AppMenuItem => ({ kind: "item", id, labelKey, shortcut });

export const APP_MENUS: AppMenu[] = [
  {
    id: "file",
    labelKey: "chat.menu.file",
    entries: [
      { ...item("settings", "chat.menu.settings"), binding: "openSettings" },
      "separator",
      item("quit", "chat.menu.quit"),
    ],
  },
  {
    id: "edit",
    labelKey: "chat.menu.edit",
    entries: [
      item("undo", "chat.menu.undo", "Ctrl+Z"),
      item("redo", "chat.menu.redo", "Ctrl+Shift+Z"),
      "separator",
      item("cut", "chat.menu.cut", "Ctrl+X"),
      item("copy", "chat.menu.copy", "Ctrl+C"),
      item("paste", "chat.menu.paste", "Ctrl+V"),
      "separator",
      item("selectAll", "chat.menu.selectAll", "Ctrl+A"),
    ],
  },
  {
    id: "view",
    labelKey: "chat.menu.view",
    entries: [
      item("connector", "chat.sidebar.connector"),
      item("files", "chat.sidebar.library"),
      "separator",
      item("usage", "chat.sidebar.usageStats"),
      item("remote", "chat.sidebar.remote"),
      "separator",
      // 文案随侧栏开合在渲染时替换成「展开/收起侧边栏」
      item("toggleSidebar", "chat.menu.toggleSidebar"),
    ],
  },
  {
    id: "session",
    labelKey: "chat.menu.session",
    entries: [
      { ...item("newThread", "chat.sidebar.newChat"), binding: "newThread" },
      { ...item("search", "chat.menu.search"), binding: "toggleSearch" },
      "separator",
      item("inbox", "inbox.sidebar"),
      item("automation", "chat.sidebar.automation"),
    ],
  },
  {
    id: "help",
    labelKey: "chat.menu.help",
    entries: [
      item("issues", "chat.header.githubIssues"),
      "separator",
      // 开发工具入口常驻帮助菜单：不必再绕「设置 → 关于」才能开 DevTools
      item("devTools", "chat.menu.devTools"),
      item("resourceManager", "chat.menu.resourceManager"),
      "separator",
      item("checkUpdate", "chat.menu.checkUpdate"),
      item("changelog", "chat.menu.changelog"),
      item("about", "chat.menu.about"),
    ],
  },
];
