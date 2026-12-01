"use client";

/**
 * 自定义斜杠命令的图标目录（lucide）。
 *
 * 这里只放轻量 manifest（key / lucide 动态图标名 / 文案），不 import 任何
 * 图标组件；设置页和输入框斜杠菜单按需走 lucide 的 DynamicIcon 懒加载。
 * 前 20 个常用图标有 i18n 名称，其余用 lucide 名作为 tooltip。
 */
import type { IconName } from "lucide-react/dynamic";

export type CommandIconChoice = {
  /** 写进命令 frontmatter 的稳定 key */
  key: string;
  /** lucide DynamicIcon 的 kebab-case 图标名 */
  name: IconName;
  /** 英文回退名（没有 labelKey 时使用） */
  label: string;
  labelKey?: string;
};

export const COMMAND_ICON_CHOICES: readonly CommandIconChoice[] = [
  {
    key: "zap",
    name: "zap",
    labelKey: "settings.commands.iconNames.zap",
    label: "Zap",
  },
  {
    key: "bookopen",
    name: "book-open",
    labelKey: "settings.commands.iconNames.bookopen",
    label: "Book Open",
  },
  {
    key: "globe",
    name: "globe",
    labelKey: "settings.commands.iconNames.globe",
    label: "Globe",
  },
  {
    key: "target",
    name: "target",
    labelKey: "settings.commands.iconNames.target",
    label: "Target",
  },
  {
    key: "listtodo",
    name: "list-todo",
    labelKey: "settings.commands.iconNames.listtodo",
    label: "List Todo",
  },
  {
    key: "squareterminal",
    name: "square-terminal",
    labelKey: "settings.commands.iconNames.squareterminal",
    label: "Square Terminal",
  },
  {
    key: "gitgraph",
    name: "git-graph",
    labelKey: "settings.commands.iconNames.gitgraph",
    label: "Git Graph",
  },
  {
    key: "activity",
    name: "activity",
    labelKey: "settings.commands.iconNames.activity",
    label: "Activity",
  },
  {
    key: "sparkles",
    name: "sparkles",
    labelKey: "settings.commands.iconNames.sparkles",
    label: "Sparkles",
  },
  {
    key: "bot",
    name: "bot",
    labelKey: "settings.commands.iconNames.bot",
    label: "Bot",
  },
  {
    key: "rocket",
    name: "rocket",
    labelKey: "settings.commands.iconNames.rocket",
    label: "Rocket",
  },
  {
    key: "flame",
    name: "flame",
    labelKey: "settings.commands.iconNames.flame",
    label: "Flame",
  },
  {
    key: "code",
    name: "code",
    labelKey: "settings.commands.iconNames.code",
    label: "Code",
  },
  {
    key: "brain",
    name: "brain",
    labelKey: "settings.commands.iconNames.brain",
    label: "Brain",
  },
  {
    key: "compass",
    name: "compass",
    labelKey: "settings.commands.iconNames.compass",
    label: "Compass",
  },
  {
    key: "wrench",
    name: "wrench",
    labelKey: "settings.commands.iconNames.wrench",
    label: "Wrench",
  },
  {
    key: "search",
    name: "search",
    labelKey: "settings.commands.iconNames.search",
    label: "Search",
  },
  {
    key: "lightbulb",
    name: "lightbulb",
    labelKey: "settings.commands.iconNames.lightbulb",
    label: "Lightbulb",
  },
  {
    key: "message",
    name: "message-square",
    labelKey: "settings.commands.iconNames.message",
    label: "Message Square",
  },
  {
    key: "shield",
    name: "shield",
    labelKey: "settings.commands.iconNames.shield",
    label: "Shield",
  },
  {
    key: "airplay",
    name: "airplay",
    label: "Airplay",
  },
  {
    key: "alarmclock",
    name: "alarm-clock",
    label: "Alarm Clock",
  },
  {
    key: "archive",
    name: "archive",
    label: "Archive",
  },
  {
    key: "arrowdown",
    name: "arrow-down",
    label: "Arrow Down",
  },
  {
    key: "arrowleft",
    name: "arrow-left",
    label: "Arrow Left",
  },
  {
    key: "arrowright",
    name: "arrow-right",
    label: "Arrow Right",
  },
  {
    key: "arrowup",
    name: "arrow-up",
    label: "Arrow Up",
  },
  {
    key: "arrowupright",
    name: "arrow-up-right",
    label: "Arrow Up Right",
  },
  {
    key: "asterisk",
    name: "asterisk",
    label: "Asterisk",
  },
  {
    key: "award",
    name: "award",
    label: "Award",
  },
  {
    key: "badgecheck",
    name: "badge-check",
    label: "Badge Check",
  },
  {
    key: "badgeinfo",
    name: "badge-info",
    label: "Badge Info",
  },
  {
    key: "ban",
    name: "ban",
    label: "Ban",
  },
  {
    key: "battery",
    name: "battery",
    label: "Battery",
  },
  {
    key: "bell",
    name: "bell",
    label: "Bell",
  },
  {
    key: "bellring",
    name: "bell-ring",
    label: "Bell Ring",
  },
  {
    key: "blocks",
    name: "blocks",
    label: "Blocks",
  },
  {
    key: "bluetooth",
    name: "bluetooth",
    label: "Bluetooth",
  },
  {
    key: "book",
    name: "book",
    label: "Book",
  },
  {
    key: "bookmark",
    name: "bookmark",
    label: "Bookmark",
  },
  {
    key: "box",
    name: "box",
    label: "Box",
  },
  {
    key: "briefcase",
    name: "briefcase",
    label: "Briefcase",
  },
  {
    key: "bug",
    name: "bug",
    label: "Bug",
  },
  {
    key: "calendar",
    name: "calendar",
    label: "Calendar",
  },
  {
    key: "calendarclock",
    name: "calendar-clock",
    label: "Calendar Clock",
  },
  {
    key: "camera",
    name: "camera",
    label: "Camera",
  },
  {
    key: "chartline",
    name: "chart-line",
    label: "Chart Line",
  },
  {
    key: "check",
    name: "check",
    label: "Check",
  },
  {
    key: "checkcheck",
    name: "check-check",
    label: "Check Check",
  },
  {
    key: "chevronright",
    name: "chevron-right",
    label: "Chevron Right",
  },
  {
    key: "circle",
    name: "circle",
    label: "Circle",
  },
  {
    key: "circlecheck",
    name: "circle-check",
    label: "Circle Check",
  },
  {
    key: "circledashed",
    name: "circle-dashed",
    label: "Circle Dashed",
  },
  {
    key: "circledot",
    name: "circle-dot",
    label: "Circle Dot",
  },
  {
    key: "clipboard",
    name: "clipboard",
    label: "Clipboard",
  },
  {
    key: "clipboardcheck",
    name: "clipboard-check",
    label: "Clipboard Check",
  },
  {
    key: "clipboardlist",
    name: "clipboard-list",
    label: "Clipboard List",
  },
  {
    key: "clock",
    name: "clock",
    label: "Clock",
  },
  {
    key: "cloud",
    name: "cloud",
    label: "Cloud",
  },
  {
    key: "clouddownload",
    name: "cloud-download",
    label: "Cloud Download",
  },
  {
    key: "cloudupload",
    name: "cloud-upload",
    label: "Cloud Upload",
  },
  {
    key: "codexml",
    name: "code-xml",
    label: "Code Xml",
  },
  {
    key: "cog",
    name: "cog",
    label: "Cog",
  },
  {
    key: "command",
    name: "command",
    label: "Command",
  },
  {
    key: "copy",
    name: "copy",
    label: "Copy",
  },
  {
    key: "cpu",
    name: "cpu",
    label: "Cpu",
  },
  {
    key: "creditcard",
    name: "credit-card",
    label: "Credit Card",
  },
  {
    key: "crown",
    name: "crown",
    label: "Crown",
  },
  {
    key: "database",
    name: "database",
    label: "Database",
  },
  {
    key: "diamond",
    name: "diamond",
    label: "Diamond",
  },
  {
    key: "dices",
    name: "dices",
    label: "Dices",
  },
  {
    key: "download",
    name: "download",
    label: "Download",
  },
  {
    key: "eye",
    name: "eye",
    label: "Eye",
  },
  {
    key: "eyeoff",
    name: "eye-off",
    label: "Eye Off",
  },
  {
    key: "feather",
    name: "feather",
    label: "Feather",
  },
  {
    key: "file",
    name: "file",
    label: "File",
  },
  {
    key: "filecode",
    name: "file-code",
    label: "File Code",
  },
  {
    key: "filetext",
    name: "file-text",
    label: "File Text",
  },
  {
    key: "film",
    name: "film",
    label: "Film",
  },
  {
    key: "flag",
    name: "flag",
    label: "Flag",
  },
  {
    key: "flaskconical",
    name: "flask-conical",
    label: "Flask Conical",
  },
  {
    key: "folder",
    name: "folder",
    label: "Folder",
  },
  {
    key: "folderopen",
    name: "folder-open",
    label: "Folder Open",
  },
  {
    key: "foldertree",
    name: "folder-tree",
    label: "Folder Tree",
  },
  {
    key: "gauge",
    name: "gauge",
    label: "Gauge",
  },
  {
    key: "gem",
    name: "gem",
    label: "Gem",
  },
  {
    key: "gift",
    name: "gift",
    label: "Gift",
  },
  {
    key: "gitbranch",
    name: "git-branch",
    label: "Git Branch",
  },
  {
    key: "gitmerge",
    name: "git-merge",
    label: "Git Merge",
  },
  {
    key: "graduationcap",
    name: "graduation-cap",
    label: "Graduation Cap",
  },
  {
    key: "grid3x3",
    name: "grid-3x3",
    label: "Grid3x3",
  },
  {
    key: "hammer",
    name: "hammer",
    label: "Hammer",
  },
  {
    key: "hand",
    name: "hand",
    label: "Hand",
  },
  {
    key: "hash",
    name: "hash",
    label: "Hash",
  },
  {
    key: "heart",
    name: "heart",
    label: "Heart",
  },
  {
    key: "image",
    name: "image",
    label: "Image",
  },
  {
    key: "inbox",
    name: "inbox",
    label: "Inbox",
  },
  {
    key: "infinity",
    name: "infinity",
    label: "Infinity",
  },
  {
    key: "key",
    name: "key",
    label: "Key",
  },
  {
    key: "keyboard",
    name: "keyboard",
    label: "Keyboard",
  },
  {
    key: "languages",
    name: "languages",
    label: "Languages",
  },
  {
    key: "laptop",
    name: "laptop",
    label: "Laptop",
  },
  {
    key: "layoutdashboard",
    name: "layout-dashboard",
    label: "Layout Dashboard",
  },
  {
    key: "library",
    name: "library",
    label: "Library",
  },
  {
    key: "link",
    name: "link",
    label: "Link",
  },
  {
    key: "list",
    name: "list",
    label: "List",
  },
  {
    key: "listchecks",
    name: "list-checks",
    label: "List Checks",
  },
  {
    key: "lock",
    name: "lock",
    label: "Lock",
  },
  {
    key: "mail",
    name: "mail",
    label: "Mail",
  },
  {
    key: "map",
    name: "map",
    label: "Map",
  },
  {
    key: "mappin",
    name: "map-pin",
    label: "Map Pin",
  },
  {
    key: "medal",
    name: "medal",
    label: "Medal",
  },
  {
    key: "messagecircle",
    name: "message-circle",
    label: "Message Circle",
  },
  {
    key: "mic",
    name: "mic",
    label: "Mic",
  },
  {
    key: "monitor",
    name: "monitor",
    label: "Monitor",
  },
  {
    key: "moon",
    name: "moon",
    label: "Moon",
  },
  {
    key: "music",
    name: "music",
    label: "Music",
  },
  {
    key: "network",
    name: "network",
    label: "Network",
  },
  {
    key: "notebookpen",
    name: "notebook-pen",
    label: "Notebook Pen",
  },
  {
    key: "package",
    name: "package",
    label: "Package",
  },
  {
    key: "palette",
    name: "palette",
    label: "Palette",
  },
  {
    key: "paneltop",
    name: "panel-top",
    label: "Panel Top",
  },
  {
    key: "paperclip",
    name: "paperclip",
    label: "Paperclip",
  },
  {
    key: "penline",
    name: "pen-line",
    label: "Pen Line",
  },
  {
    key: "pencil",
    name: "pencil",
    label: "Pencil",
  },
  {
    key: "pin",
    name: "pin",
    label: "Pin",
  },
  {
    key: "plane",
    name: "plane",
    label: "Plane",
  },
  {
    key: "play",
    name: "play",
    label: "Play",
  },
  {
    key: "plug",
    name: "plug",
    label: "Plug",
  },
  {
    key: "plus",
    name: "plus",
    label: "Plus",
  },
  {
    key: "puzzle",
    name: "puzzle",
    label: "Puzzle",
  },
  {
    key: "quote",
    name: "quote",
    label: "Quote",
  },
  {
    key: "radar",
    name: "radar",
    label: "Radar",
  },
  {
    key: "refreshcw",
    name: "refresh-cw",
    label: "Refresh Cw",
  },
  {
    key: "ruler",
    name: "ruler",
    label: "Ruler",
  },
  {
    key: "save",
    name: "save",
    label: "Save",
  },
  {
    key: "scale",
    name: "scale",
    label: "Scale",
  },
  {
    key: "scan",
    name: "scan",
    label: "Scan",
  },
  {
    key: "scissors",
    name: "scissors",
    label: "Scissors",
  },
  {
    key: "send",
    name: "send",
    label: "Send",
  },
  {
    key: "server",
    name: "server",
    label: "Server",
  },
  {
    key: "settings",
    name: "settings",
    label: "Settings",
  },
  {
    key: "shieldcheck",
    name: "shield-check",
    label: "Shield Check",
  },
  {
    key: "shoppingbag",
    name: "shopping-bag",
    label: "Shopping Bag",
  },
  {
    key: "star",
    name: "star",
    label: "Star",
  },
  {
    key: "stickynote",
    name: "sticky-note",
    label: "Sticky Note",
  },
  {
    key: "sun",
    name: "sun",
    label: "Sun",
  },
  {
    key: "tag",
    name: "tag",
    label: "Tag",
  },
  {
    key: "terminal",
    name: "terminal",
    label: "Terminal",
  },
  {
    key: "testtube",
    name: "test-tube",
    label: "Test Tube",
  },
  {
    key: "timer",
    name: "timer",
    label: "Timer",
  },
  {
    key: "toolbox",
    name: "toolbox",
    label: "Toolbox",
  },
  {
    key: "trendingup",
    name: "trending-up",
    label: "Trending Up",
  },
  {
    key: "trophy",
    name: "trophy",
    label: "Trophy",
  },
  {
    key: "truck",
    name: "truck",
    label: "Truck",
  },
  {
    key: "upload",
    name: "upload",
    label: "Upload",
  },
  {
    key: "user",
    name: "user",
    label: "User",
  },
  {
    key: "users",
    name: "users",
    label: "Users",
  },
  {
    key: "variable",
    name: "variable",
    label: "Variable",
  },
  {
    key: "wand",
    name: "wand",
    label: "Wand",
  },
  {
    key: "wandsparkles",
    name: "wand-sparkles",
    label: "Wand Sparkles",
  },
  {
    key: "webhook",
    name: "webhook",
    label: "Webhook",
  },
  {
    key: "zoomin",
    name: "zoom-in",
    label: "Zoom In",
  },
  {
    key: "circlealert",
    name: "circle-alert",
    label: "Circle Alert",
  },
  {
    key: "trianglealert",
    name: "triangle-alert",
    label: "Triangle Alert",
  },
  {
    key: "chartcolumn",
    name: "chart-column",
    label: "Chart Column",
  },
  {
    key: "chartpie",
    name: "chart-pie",
    label: "Chart Pie",
  },
  {
    key: "chartnoaxescolumn",
    name: "chart-no-axes-column",
    label: "Chart No Axes Column",
  },
  {
    key: "table2",
    name: "table-2",
    label: "Table2",
  },
  {
    key: "sheet",
    name: "sheet",
    label: "Sheet",
  },
  {
    key: "presentation",
    name: "presentation",
    label: "Presentation",
  },
  {
    key: "projector",
    name: "projector",
    label: "Projector",
  },
  {
    key: "radio",
    name: "radio",
    label: "Radio",
  },
  {
    key: "wifi",
    name: "wifi",
    label: "Wifi",
  },
  {
    key: "wifioff",
    name: "wifi-off",
    label: "Wifi Off",
  },
  {
    key: "batterycharging",
    name: "battery-charging",
    label: "Battery Charging",
  },
  {
    key: "sunrise",
    name: "sunrise",
    label: "Sunrise",
  },
  {
    key: "sunset",
    name: "sunset",
    label: "Sunset",
  },
  {
    key: "thumbsup",
    name: "thumbs-up",
    label: "Thumbs Up",
  },
  {
    key: "hearthandshake",
    name: "heart-handshake",
    label: "Heart Handshake",
  },
  {
    key: "handshake",
    name: "handshake",
    label: "Handshake",
  },
  {
    key: "rss",
    name: "rss",
    label: "Rss",
  },
  {
    key: "archiverestore",
    name: "archive-restore",
    label: "Archive Restore",
  },
  {
    key: "arrowupfromline",
    name: "arrow-up-from-line",
    label: "Arrow Up From Line",
  },
  {
    key: "arrowdowntoline",
    name: "arrow-down-to-line",
    label: "Arrow Down To Line",
  },
  {
    key: "listfilter",
    name: "list-filter",
    label: "List Filter",
  },
  {
    key: "gitpullrequest",
    name: "git-pull-request",
    label: "Git Pull Request",
  },
  {
    key: "gitfork",
    name: "git-fork",
    label: "Git Fork",
  },
  {
    key: "square",
    name: "square",
    label: "Square",
  },
  {
    key: "layers",
    name: "layers",
    label: "Layers",
  },
  {
    key: "draftingcompass",
    name: "drafting-compass",
    label: "Drafting Compass",
  },
  {
    key: "microscope",
    name: "microscope",
    label: "Microscope",
  },
  {
    key: "atom",
    name: "atom",
    label: "Atom",
  },
  {
    key: "orbit",
    name: "orbit",
    label: "Orbit",
  },
  {
    key: "satellite",
    name: "satellite",
    label: "Satellite",
  },
  {
    key: "signal",
    name: "signal",
    label: "Signal",
  },
  {
    key: "circlegauge",
    name: "circle-gauge",
    label: "Circle Gauge",
  },
  {
    key: "audiowaveform",
    name: "audio-waveform",
    label: "Audio Waveform",
  },
  {
    key: "video",
    name: "video",
    label: "Video",
  },
  {
    key: "headphones",
    name: "headphones",
    label: "Headphones",
  },
  {
    key: "speaker",
    name: "speaker",
    label: "Speaker",
  },
  {
    key: "volume2",
    name: "volume-2",
    label: "Volume2",
  },
  {
    key: "imageoff",
    name: "image-off",
    label: "Image Off",
  },
  {
    key: "paintbrush",
    name: "paintbrush",
    label: "Paintbrush",
  },
  {
    key: "brush",
    name: "brush",
    label: "Brush",
  },
  {
    key: "eraser",
    name: "eraser",
    label: "Eraser",
  },
  {
    key: "pipette",
    name: "pipette",
    label: "Pipette",
  },
  {
    key: "swatchbook",
    name: "swatch-book",
    label: "Swatch Book",
  },
  {
    key: "type",
    name: "type",
    label: "Type",
  },
  {
    key: "bold",
    name: "bold",
    label: "Bold",
  },
  {
    key: "italic",
    name: "italic",
    label: "Italic",
  },
  {
    key: "underline",
    name: "underline",
    label: "Underline",
  },
];

export const DEFAULT_COMMAND_ICON_KEY = "zap";

export const COMMAND_ICON_BY_KEY: Record<string, CommandIconChoice> =
  Object.fromEntries(COMMAND_ICON_CHOICES.map((choice) => [choice.key, choice]));
