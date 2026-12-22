/**
 * 已安装编辑器探测与启动（项目 ⋯ / 会话 ⋯ / 文件树 / 文件预览的「打开方式」）。
 *
 * 边界与成熟项目同款：
 * - 候选是显式定义表，运行时只用 existsSync/PATH 判断是否安装；不做 /Applications
 *   全量扫描，避免把不确定的第三方应用塞进菜单；
 * - 不调用 app.getFileIcon（macOS 图标服务曾触发原生断言崩主进程，见
 *   apps/desktop/components/files/file-manager-icon.tsx 的注释）；
 * - 图标按成熟项目的动态口径运行时提取（.icns / sips / NSWorkspace），不随包内置
 *   品牌资产；提取失败只回退渲染层通用图标，不影响打开方式功能；
 * - renderer 只传 editor id，绝不传命令或可执行路径；路径校验在 fs-cmds 的信任根闸门里完成。
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import {
  readFile as readFileAsync,
  readdir as readdirAsync,
  stat as statAsync,
} from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, win32 } from "node:path";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { logWarn } from "./logging";

const execFileAsync = promisify(execFile);
const EDITOR_ICON_SIZE = 32;

export type EditorKind = "editor" | "terminal";

export interface EditorApp {
  id: string;
  name: string;
  kind: EditorKind;
  /** 运行时提取的 32px PNG data URL；没有则渲染层回退通用图标 */
  iconDataUrl?: string;
}

export interface EditorSpec extends EditorApp {
  /** mac 为 .app bundle；Windows/Linux 为可执行文件候选 */
  appPaths: string[];
  /** CLI 命令名（VS Code / Zed / JetBrains 等）；没有则为 null */
  command: string | null;
  /** Windows 可执行文件名（Code.exe 等）：注册表发现按它拼路径 */
  exeNames?: string[];
  /** Windows JetBrains 按版本目录安装：扫 <root>/<prefix*>\/bin/<exe> */
  versioned?: {
    roots: string[];
    dirPrefix: string;
    executables: string[];
    /** 前缀重叠的产品（如 IDEA 与 IDEA CE）排除项，避免同一目录命中两次 */
    excludePrefixes?: string[];
  };
}

export interface EditorDetectOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  home?: string;
  exists?: (path: string) => boolean;
  readdir?: (path: string) => string[];
}

export interface ResolvedEditor {
  spec: EditorSpec;
  executable: string;
  via: "app" | "command" | "versioned";
}

/** 多语言短错误码：由 fs-cmds 转成 FsError，渲染层统一走 fsErrorText */
export class EditorError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "EditorError";
  }
}

/* ------------------------------ 平台定义表 ------------------------------ */

function macApp(
  id: string,
  name: string,
  appPath: string,
  command: string | null = null,
  kind: EditorKind = "editor",
  extraAppPaths: string[] = [],
): EditorSpec {
  return {
    id,
    name,
    kind,
    command,
    appPaths: [appPath, ...extraAppPaths],
  };
}

function macSpecs(home: string): EditorSpec[] {
  const userApp = (bundleName: string) => join(home, "Applications", bundleName);
  const specs: EditorSpec[] = [
    macApp("vscode", "VS Code", "/Applications/Visual Studio Code.app", "code"),
    macApp(
      "vscode-insiders",
      "VS Code Insiders",
      "/Applications/Visual Studio Code - Insiders.app",
      "code-insiders",
    ),
    macApp("cursor", "Cursor", "/Applications/Cursor.app", "cursor"),
    macApp("trae", "Trae", "/Applications/Trae.app", null, "editor", [
      "/Applications/Trae CN.app",
    ]),
    macApp("qoder", "Qoder", "/Applications/Qoder.app", null, "editor", [
      "/Applications/Qoder CN.app",
    ]),
    macApp("codebuddy", "CodeBuddy", "/Applications/CodeBuddy.app", null),
    macApp("zed", "Zed", "/Applications/Zed.app", "zed"),
    macApp("sublime", "Sublime Text", "/Applications/Sublime Text.app", "subl"),
    macApp("idea", "IntelliJ IDEA", "/Applications/IntelliJ IDEA.app", "idea"),
    macApp("idea-ce", "IntelliJ IDEA CE", "/Applications/IntelliJ IDEA CE.app", "idea"),
    macApp("webstorm", "WebStorm", "/Applications/WebStorm.app", "webstorm"),
    macApp("pycharm", "PyCharm", "/Applications/PyCharm.app", "pycharm"),
    macApp("goland", "GoLand", "/Applications/GoLand.app", "goland"),
    macApp("phpstorm", "PhpStorm", "/Applications/PhpStorm.app", "phpstorm"),
    macApp("rider", "Rider", "/Applications/Rider.app", "rider"),
    macApp("clion", "CLion", "/Applications/CLion.app", "clion"),
    macApp("rubymine", "RubyMine", "/Applications/RubyMine.app", "rubymine"),
    macApp("datagrip", "DataGrip", "/Applications/DataGrip.app", "datagrip"),
    macApp(
      "terminal",
      "Terminal",
      "/System/Applications/Utilities/Terminal.app",
      null,
      "terminal",
    ),
    macApp("iterm", "iTerm", "/Applications/iTerm.app", null, "terminal"),
    macApp("ghostty", "Ghostty", "/Applications/Ghostty.app", "ghostty", "terminal"),
    macApp("warp", "Warp", "/Applications/Warp.app", null, "terminal"),
    // 第三方文件管理器（成熟项目同款扩展位）：安装后才会出现
    macApp("qspace", "QSpace", "/Applications/QSpace.app"),
    macApp("qspace-pro", "QSpace Pro", "/Applications/QSpace Pro.app"),
  ];
  // 每家 app 再补一份 ~/Applications 安装位置（成熟项目同款候选口径）
  return specs.map((spec) => ({
    ...spec,
    appPaths: spec.appPaths.flatMap((appPath) => [
      appPath,
      userApp(basename(appPath)),
    ]),
  }));
}

function programFilesRoots(env: Record<string, string | undefined>): string[] {
  const systemDrive = env.SystemDrive || "C:";
  return [
    ...new Set(
      [
        env.ProgramFiles,
        env["ProgramFiles(x86)"],
        `${systemDrive}\\Program Files`,
        `${systemDrive}\\Program Files (x86)`,
      ].filter((root): root is string => Boolean(root)),
    ),
  ];
}

function windowsSpecs(env: Record<string, string | undefined>): EditorSpec[] {
  const pf = programFilesRoots(env);
  const localPrograms = env.LOCALAPPDATA
    ? win32.join(env.LOCALAPPDATA, "Programs")
    : "";
  const app = (
    id: string,
    name: string,
    exeNames: string[],
    command: string | null = null,
    kind: EditorKind = "editor",
  ): EditorSpec => ({
    id,
    name,
    kind,
    command,
    // appPaths 是完整路径；exeNames 只留文件名，供注册表按安装目录拼接
    exeNames: [...new Set(exeNames.map((item) => win32.basename(item)).filter(Boolean))],
    appPaths: exeNames,
  });
  const windowsLocal = (...segments: string[]) =>
    localPrograms ? win32.join(localPrograms, ...segments) : "";
  const windowsProgram = (...segments: string[]) =>
    pf.map((root) => win32.join(root, ...segments)).filter(Boolean);
  const jetbrains = (
    id: string,
    name: string,
    dirPrefix: string,
    exeNames: string[],
    command: string,
    excludePrefixes: string[] = [],
  ): EditorSpec => ({
    id,
    name,
    kind: "editor",
    command,
    exeNames,
    appPaths: [],
    versioned: {
      // 只扫标准安装目录；Toolbox 是 <product>/ch-0/<build>/bin 的嵌套结构，
      // 不能复用这一层扫描，避免把目录误当版本号（Toolbox 用户请走 PATH 命令）
      roots: windowsProgram("JetBrains"),
      dirPrefix,
      executables: exeNames,
      excludePrefixes,
    },
  });

  const specs: EditorSpec[] = [
    app("vscode", "VS Code", [
      windowsLocal("Microsoft VS Code", "Code.exe"),
      ...windowsProgram("Microsoft VS Code", "Code.exe"),
    ], "code"),
    app("vscode-insiders", "VS Code Insiders", [
      windowsLocal("Microsoft VS Code Insiders", "Code - Insiders.exe"),
      ...windowsProgram("Microsoft VS Code Insiders", "Code - Insiders.exe"),
    ], "code-insiders"),
    app("cursor", "Cursor", [
      windowsLocal("cursor", "Cursor.exe"),
      windowsLocal("Cursor", "Cursor.exe"),
      ...windowsProgram("Cursor", "Cursor.exe"),
    ], "cursor"),
    app("trae", "Trae", [
      // 官方安装器落地的可执行文件名是 "Trae CN.exe"（含空格），不是 Trae.exe
      windowsLocal("Trae CN", "Trae CN.exe"),
      windowsLocal("Trae", "Trae CN.exe"),
      windowsLocal("Trae CN", "Trae.exe"),
      windowsLocal("Trae", "Trae.exe"),
      ...windowsProgram("Trae CN", "Trae CN.exe"),
      ...windowsProgram("Trae", "Trae.exe"),
    ]),
    app("zed", "Zed", [
      windowsLocal("Zed", "zed.exe"),
      ...windowsProgram("Zed", "zed.exe"),
    ], "zed"),
    app("sublime", "Sublime Text", [
      ...windowsProgram("Sublime Text", "sublime_text.exe"),
    ], "subl"),
    jetbrains(
      "idea",
      "IntelliJ IDEA",
      "IntelliJ IDEA",
      ["idea64.exe", "idea.exe"],
      "idea",
      ["IntelliJ IDEA CE"],
    ),
    jetbrains(
      "idea-ce",
      "IntelliJ IDEA CE",
      "IntelliJ IDEA CE",
      ["idea64.exe", "idea.exe"],
      "idea",
    ),
    jetbrains(
      "webstorm",
      "WebStorm",
      "WebStorm",
      ["webstorm64.exe", "webstorm.exe"],
      "webstorm",
    ),
    jetbrains(
      "pycharm",
      "PyCharm",
      "PyCharm",
      ["pycharm64.exe", "pycharm.exe"],
      "pycharm",
    ),
    jetbrains(
      "goland",
      "GoLand",
      "GoLand",
      ["goland64.exe", "goland.exe"],
      "goland",
    ),
    jetbrains(
      "phpstorm",
      "PhpStorm",
      "PhpStorm",
      ["phpstorm64.exe", "phpstorm.exe"],
      "phpstorm",
    ),
    jetbrains("rider", "Rider", "Rider", ["rider64.exe", "rider.exe"], "rider"),
    jetbrains("clion", "CLion", "CLion", ["clion64.exe", "clion.exe"], "clion"),
    jetbrains(
      "rubymine",
      "RubyMine",
      "RubyMine",
      ["rubymine64.exe", "rubymine.exe"],
      "rubymine",
    ),
    jetbrains(
      "datagrip",
      "DataGrip",
      "DataGrip",
      ["datagrip64.exe", "datagrip.exe"],
      "datagrip",
    ),
    app(
      "windows-terminal",
      "Windows Terminal",
      [
        env.LOCALAPPDATA
          ? win32.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe")
          : "",
      ],
      "wt",
      "terminal",
    ),
  ];
  return withWindowsRegistryPaths(specs);
}

/* ------------------------- Windows 注册表发现 ------------------------- */

/** Uninstall 里的产品名 → 编辑器 id；匹配时按别名长度降序，避免 IDEA CE 被 IDEA 抢走 */
const WINDOWS_REGISTRY_ALIASES: { id: string; alias: string }[] = [
  { id: "vscode-insiders", alias: "visual studio code insiders" },
  { id: "vscode", alias: "visual studio code" },
  { id: "idea-ce", alias: "intellij idea community edition" },
  { id: "idea-ce", alias: "intellij idea ce" },
  { id: "idea", alias: "intellij idea" },
  { id: "webstorm", alias: "webstorm" },
  { id: "pycharm", alias: "pycharm" },
  { id: "goland", alias: "goland" },
  { id: "phpstorm", alias: "phpstorm" },
  { id: "rubymine", alias: "rubymine" },
  { id: "datagrip", alias: "datagrip" },
  { id: "clion", alias: "clion" },
  { id: "rider", alias: "rider" },
  { id: "sublime", alias: "sublime text" },
  { id: "cursor", alias: "cursor" },
  { id: "trae", alias: "trae" },
  { id: "zed", alias: "zed" },
  { id: "qoder", alias: "qoder" },
  { id: "codebuddy", alias: "codebuddy" },
];

/** 解析 `reg query ... /s` 的值行：键路径 + 值名 + 值 */
function parseRegRows(text: string): { key: string; name: string; value: string }[] {
  const rows: { key: string; name: string; value: string }[] = [];
  let key = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    if (/^HKEY_/i.test(line)) {
      key = line.trim();
      continue;
    }
    const match = line.match(/^\s+(.+?)\s{2,}(REG_[A-Z_]+)\s*(.*)$/);
    if (!match) continue;
    rows.push({ key, name: match[1].trim(), value: match[3].trim() });
  }
  return rows;
}

export type WindowsRegistrySnapshot = {
  /** App Paths：exe 小写名 → 登记的全路径 */
  appPaths: Map<string, string>;
  /** Uninstall 项：DisplayName + InstallLocation */
  installs: { name: string; location: string }[];
};

let windowsRegistryCache: WindowsRegistrySnapshot | null = null;
let windowsRegistryWarm: Promise<void> | null = null;

/** 注册表查询根。WOW6432Node 是 32 位安装器的独立视图，64 位进程按常规路径查不到。 */
const WINDOWS_REGISTRY_ROOTS = {
  appPaths: [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  ],
  uninstall: [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ],
};

/**
 * reg.exe 通过管道输出时用系统 OEM 代码页（简体中文为 cp936），不是 UTF-8。
 * 先按 UTF-8 严格解码，失败再按 GBK 兜底——否则含中文的安装目录会变成乱码，
 * 拼出的路径必然不存在。
 */
function decodeRegOutput(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buffer);
    } catch {
      return buffer.toString("utf8");
    }
  }
}

/**
 * 注册表快照（同步读缓存）。未预热时返回空快照，调用方退回固定候选路径。
 *
 * 这里刻意不做系统调用：菜单请求走同步链路，一旦在请求里跑 reg.exe 会把主进程
 * 阻塞到秒级（Uninstall 递归导出）。读取交给 warmWindowsRegistrySnapshot 在启动后异步完成。
 */
export function windowsRegistrySnapshot(): WindowsRegistrySnapshot {
  return windowsRegistryCache ?? { appPaths: new Map(), installs: [] };
}

/**
 * 异步预热注册表快照：App Paths（exe → 全路径）与 Uninstall 的 InstallLocation。
 *
 * 为什么需要：固定候选只覆盖 `%LOCALAPPDATA%\Programs` 与 `Program Files`，
 * 装在 `D:\devTools\Trae CN` 这类自定义目录的编辑器会被漏掉。注册表是系统自己记的
 * 安装信息，仍按产品白名单匹配，不做磁盘扫描。读不到就留空快照，退回固定候选。
 */
export function warmWindowsRegistrySnapshot(): Promise<void> {
  if (windowsRegistryWarm) return windowsRegistryWarm;
  windowsRegistryWarm = (async () => {
    const snapshot: WindowsRegistrySnapshot = { appPaths: new Map(), installs: [] };
    if (process.platform !== "win32") {
      windowsRegistryCache = snapshot;
      return;
    }
    const query = async (key: string): Promise<string> => {
      try {
        const result = await execFileAsync("reg.exe", ["query", key, "/s"], {
          encoding: "buffer",
          timeout: 4000,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
        });
        return decodeRegOutput(result.stdout as unknown as Buffer);
      } catch {
        return "";
      }
    };
    for (const root of WINDOWS_REGISTRY_ROOTS.appPaths) {
      for (const row of parseRegRows(await query(root))) {
        // 默认值名随系统语言变化（英文 (Default)、中文 (默认)），只能按括号包裹判断
        if (!/^\(.+\)$/.test(row.name) || !row.value) continue;
        const exe = row.key.split("\\").pop()?.toLowerCase();
        if (exe) snapshot.appPaths.set(exe, row.value.replace(/^"|"$/g, ""));
      }
    }
    for (const root of WINDOWS_REGISTRY_ROOTS.uninstall) {
      const entries = new Map<string, { name: string; location: string }>();
      for (const row of parseRegRows(await query(root))) {
        const entry = entries.get(row.key) ?? { name: "", location: "" };
        const field = row.name.toLowerCase();
        if (field === "displayname") entry.name = row.value;
        if (field === "installlocation") {
          entry.location = row.value.replace(/^"|"$/g, "").replace(/\\+$/, "");
        }
        entries.set(row.key, entry);
      }
      for (const entry of entries.values()) {
        if (entry.name && entry.location) snapshot.installs.push(entry);
      }
    }
    windowsRegistryCache = snapshot;
  })().catch(() => {
    // 注册表读不到不影响固定候选，留空快照即可
    windowsRegistryCache = { appPaths: new Map(), installs: [] };
  });
  return windowsRegistryWarm;
}

/** 把注册表发现的路径并进 Windows 候选（自定义安装目录、App Paths 登记） */
export function mergeWindowsRegistryPaths(
  specs: EditorSpec[],
  snapshot: WindowsRegistrySnapshot,
): EditorSpec[] {
  if (snapshot.appPaths.size === 0 && snapshot.installs.length === 0) return specs;
  const aliases = [...WINDOWS_REGISTRY_ALIASES].sort((a, b) => b.alias.length - a.alias.length);
  for (const spec of specs) {
    const exeNames = spec.exeNames ?? [];
    if (exeNames.length === 0) continue;
    const extra: string[] = [];
    for (const exe of exeNames) {
      const hit = snapshot.appPaths.get(exe.toLowerCase());
      if (hit) extra.push(hit);
    }
    for (const install of snapshot.installs) {
      const alias = aliases.find((entry) => install.name.toLowerCase().includes(entry.alias));
      if (!alias || alias.id !== spec.id) continue;
      for (const exe of exeNames) {
        extra.push(win32.join(install.location, exe));
        // JetBrains 的标准安装把可执行文件放在 bin/ 下
        extra.push(win32.join(install.location, "bin", exe));
      }
    }
    if (extra.length > 0) {
      spec.appPaths = [...new Set([...spec.appPaths, ...extra])].filter(Boolean);
    }
  }
  return specs;
}

function withWindowsRegistryPaths(specs: EditorSpec[]): EditorSpec[] {
  return mergeWindowsRegistryPaths(specs, windowsRegistrySnapshot());
}

function linuxSpecs(): EditorSpec[] {
  const command = (id: string, name: string, cmd: string): EditorSpec => ({
    id,
    name,
    kind: "editor",
    command: cmd,
    appPaths: [],
  });
  return [
    command("vscode", "VS Code", "code"),
    command("vscode-insiders", "VS Code Insiders", "code-insiders"),
    command("cursor", "Cursor", "cursor"),
    command("zed", "Zed", "zed"),
    command("sublime", "Sublime Text", "subl"),
    command("idea", "IntelliJ IDEA", "idea"),
    command("webstorm", "WebStorm", "webstorm"),
    command("pycharm", "PyCharm", "pycharm"),
    command("goland", "GoLand", "goland"),
    command("phpstorm", "PhpStorm", "phpstorm"),
    command("rider", "Rider", "rider"),
    command("clion", "CLion", "clion"),
    command("rubymine", "RubyMine", "rubymine"),
    command("datagrip", "DataGrip", "datagrip"),
  ];
}

function specsFor(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  home: string = homedir(),
): EditorSpec[] {
  if (platform === "darwin") return macSpecs(home);
  if (platform === "win32") return windowsSpecs(env);
  return linuxSpecs();
}

/* ------------------------------ 安装探测 ------------------------------ */

/** PATH 扫描：Windows 额外匹配 .exe/.cmd/.bat shim（VS Code 常见） */
export function findCommandPath(
  command: string,
  platform: NodeJS.Platform,
  pathEnv: string,
  exists: (path: string) => boolean,
): string | null {
  const names =
    platform === "win32"
      ? [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`]
      : [command];
  const sep = platform === "win32" ? ";" : ":";
  for (const dir of (pathEnv ?? "").split(sep).filter(Boolean)) {
    for (const name of names) {
      const candidate = platform === "win32" ? win32.join(dir, name) : join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** 按候选路径 → Windows 版本目录 → PATH 的顺序解析出可执行文件 */
export function resolveEditorExecutable(
  spec: EditorSpec,
  options: EditorDetectOptions = {},
): ResolvedEditor | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const readdir = options.readdir ?? ((path: string) => readdirSync(path));

  for (const appPath of spec.appPaths) {
    if (appPath && exists(appPath)) return { spec, executable: appPath, via: "app" };
  }

  if (spec.versioned) {
    const { roots, dirPrefix, executables, excludePrefixes = [] } = spec.versioned;
    for (const root of roots) {
      let entries: string[];
      try {
        entries = readdir(root);
      } catch {
        continue;
      }
      const matches = entries
        .filter((entry) => entry.toLowerCase().startsWith(dirPrefix.toLowerCase()))
        .filter(
          (entry) =>
            !excludePrefixes.some((prefix) =>
              entry.toLowerCase().startsWith(prefix.toLowerCase()),
            ),
        )
        .sort((left, right) => right.localeCompare(left, "en", { numeric: true }));
      for (const entry of matches) {
        for (const exe of executables) {
          const candidate =
            platform === "win32"
              ? win32.join(root, entry, "bin", exe)
              : join(root, entry, "bin", exe);
          if (exists(candidate)) return { spec, executable: candidate, via: "versioned" };
        }
      }
    }
  }

  if (spec.command) {
    const cli = findCommandPath(spec.command, platform, env.PATH ?? "", exists);
    if (cli) return { spec, executable: cli, via: "command" };
  }

  return null;
}

interface DetectedEditor {
  spec: EditorSpec;
  resolved: ResolvedEditor;
}

function detectEditorSpecs(options: EditorDetectOptions = {}): DetectedEditor[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const detected: DetectedEditor[] = [];
  for (const spec of specsFor(platform, env, options.home ?? homedir())) {
    const resolved = resolveEditorExecutable(spec, { ...options, platform, env });
    if (resolved) detected.push({ spec, resolved });
  }
  return detected;
}

/** 已安装的编辑器列表（只返回 id/name/kind；同步版，供测试/内部使用） */
export function detectEditors(options: EditorDetectOptions = {}): EditorApp[] {
  return detectEditorSpecs(options).map(({ spec }) => ({
    id: spec.id,
    name: spec.name,
    kind: spec.kind,
  }));
}

/**
 * 已安装编辑器 + 运行时图标（成熟项目同款：读 .app 的 .icns / sips / NSWorkspace）。
 * 图标首轮并发提取并缓存；失败返回 undefined，渲染层回退通用图标。
 */
export async function listEditors(
  options: EditorDetectOptions = {},
): Promise<EditorApp[]> {
  const detected = detectEditorSpecs(options);
  return Promise.all(
    detected.map(async ({ spec, resolved }) => {
      // app / versioned 都是应用二进制；command 是 PATH 里的 CLI shim，不做图标
      const appPath = resolved.via === "command" ? undefined : resolved.executable;
      const iconDataUrl = appPath
        ? await waitWithDeadline(
            getEditorIconDataUrl(appPath).catch(() => null),
            ICON_WAIT_MS,
          )
        : null;
      return {
        id: spec.id,
        name: spec.name,
        kind: spec.kind,
        ...(iconDataUrl ? { iconDataUrl } : {}),
      };
    }),
  );
}

/* ------------------------------ 图标（运行时提取） ------------------------------ */

/** 图标提取等待上限：超过就先返回通用图标，不让菜单一直停在“检测中” */
const ICON_WAIT_MS = 1500;
/** 失败负缓存：避免每次打开菜单都重跑 plutil/sips/osascript 的完整超时链 */
const ICON_FAILURE_TTL_MS = 60_000;

interface IconCacheEntry {
  promise: Promise<string | null>;
  failedAt?: number;
}

const iconCache = new Map<string, IconCacheEntry>();

async function waitWithDeadline<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function getEditorIconDataUrl(appPath: string): Promise<string | null> {
  const cached = iconCache.get(appPath);
  if (cached) {
    if (!cached.failedAt || Date.now() - cached.failedAt < ICON_FAILURE_TTL_MS) {
      return cached.promise;
    }
    iconCache.delete(appPath);
  }
  const entry: IconCacheEntry = { promise: extractEditorIconDataUrl(appPath) };
  iconCache.set(appPath, entry);
  void entry.promise.then((icon) => {
    // 失败先做短 TTL 负缓存，过期后下次打开菜单再试一次
    if (!icon && iconCache.get(appPath) === entry) entry.failedAt = Date.now();
  });
  return entry.promise;
}

async function pngDataUrl(png: Buffer): Promise<string | null> {
  try {
    // 测试进程只导入纯函数（不加载 Electron）；真正取图标时才动态加载
    const { nativeImage } = await import("electron");
    const image = nativeImage.createFromBuffer(png);
    if (image.isEmpty()) return null;
    const resized = image.resize({ width: EDITOR_ICON_SIZE, height: EDITOR_ICON_SIZE });
    // 部分系统应用的 AppIcon.icns 只是全透明占位（真图在 Assets.car），
    // 全透明时按“没有图标”处理，交给 NSWorkspace 兜底
    const bitmap = resized.toBitmap();
    let visible = false;
    for (let index = 3; index < bitmap.length; index += 4) {
      if (bitmap[index] !== 0) {
        visible = true;
        break;
      }
    }
    if (!visible) return null;
    return `data:image/png;base64,${resized.toPNG().toString("base64")}`;
  } catch {
    return null;
  }
}

/** 从 icns 里挑最大的内嵌 PNG（现代 .icns 的 ic07/ic08/ic09/ic10 都是 PNG chunk） */
export function extractPngFromIcns(buffer: Buffer): Buffer | null {
  if (buffer.length < 8 || buffer.toString("ascii", 0, 4) !== "icns") return null;
  let offset = 8;
  let best: Buffer | null = null;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > buffer.length) break;
    const data = buffer.subarray(offset + 8, offset + length);
    if (
      data.length >= 8 &&
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47
    ) {
      if (!best || data.length > best.length) best = data;
    }
    offset += length;
  }
  return best;
}

async function readBundleIconNames(appPath: string): Promise<string[]> {
  const infoPlist = join(appPath, "Contents", "Info.plist");
  try {
    const { stdout } = await execFileAsync("plutil", ["-convert", "json", "-o", "-", infoPlist], {
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    const doc = JSON.parse(stdout) as Record<string, unknown>;
    const primary = (doc.CFBundleIcons as Record<string, unknown> | undefined)
      ?.CFBundlePrimaryIcon as Record<string, unknown> | undefined;
    const names = [
      doc.CFBundleIconFile,
      ...(Array.isArray(doc.CFBundleIconFiles) ? doc.CFBundleIconFiles : []),
      ...(Array.isArray(primary?.CFBundleIconFiles) ? primary.CFBundleIconFiles : []),
      primary?.CFBundleIconName,
      doc.CFBundleIconName,
    ].filter((name): name is string => typeof name === "string" && name.trim().length > 0);
    if (names.length > 0) return names;
  } catch {
    /* plutil 读不到就退到 Resources 里扫 .icns */
  }
  try {
    const resources = join(appPath, "Contents", "Resources");
    return (await readdirAsync(resources))
      .filter((name) => name.toLowerCase().endsWith(".icns"))
      .slice(0, 4);
  } catch {
    return [];
  }
}

async function resolveBundleIconPath(
  appPath: string,
  iconName: string,
): Promise<string | null> {
  const resources = join(appPath, "Contents", "Resources");
  const candidates = iconName.toLowerCase().endsWith(".icns")
    ? [iconName]
    : [iconName, `${iconName}.icns`];
  for (const name of candidates) {
    const candidate = join(resources, name);
    try {
      if ((await statAsync(candidate)).isFile()) return candidate;
    } catch {
      /* next */
    }
  }
  return null;
}

async function icnsToPng(icnsPath: string): Promise<Buffer | null> {
  // 绝大多数现代 .icns 直接带 PNG chunk，纯 JS 解析即可，不用起子进程
  try {
    const png = extractPngFromIcns(await readFileAsync(icnsPath));
    if (png) return png;
  } catch {
    /* fall through */
  }
  // 老格式（RLE）用系统 sips 转一次；临时文件随后清掉
  const tempPng = join(tmpdir(), `kova-editor-icon-${randomUUID()}.png`);
  try {
    await execFileAsync(
      "sips",
      ["-s", "format", "png", "-Z", String(EDITOR_ICON_SIZE), icnsPath, "--out", tempPng],
      { timeout: 3000 },
    );
    return await readFileAsync(tempPng);
  } catch {
    return null;
  } finally {
    try {
      rmSync(tempPng, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/** NSWorkspace 能读 Assets.car 等 .icns 之外的图标资源；只在 .icns 路径失败时兜底 */
const MAC_WORKSPACE_ICON_SCRIPT = `
ObjC.import('AppKit');
function run(argv) {
  var size = ${EDITOR_ICON_SIZE};
  var icon = $.NSWorkspace.sharedWorkspace.iconForFile(argv[0]);
  var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, size, size, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
  icon.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, size, size), $.NSZeroRect, $.NSCompositingOperationCopy, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  var png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  return ObjC.unwrap(png.base64EncodedStringWithOptions(0));
}`;

async function macWorkspaceIcon(appPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", MAC_WORKSPACE_ICON_SCRIPT, appPath],
      { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 },
    );
    const base64 = stdout.trim();
    if (!base64) return null;
    return pngDataUrl(Buffer.from(base64, "base64"));
  } catch {
    return null;
  }
}

async function darwinIcon(appPath: string): Promise<string | null> {
  const iconNames = await readBundleIconNames(appPath);
  for (const iconName of iconNames) {
    const iconPath = await resolveBundleIconPath(appPath, iconName);
    if (!iconPath) continue;
    const png = await icnsToPng(iconPath);
    const dataUrl = png ? await pngDataUrl(png) : null;
    if (dataUrl) return dataUrl;
  }
  return macWorkspaceIcon(appPath);
}

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function windowsIcon(appPath: string): Promise<string | null> {
  if (!appPath.toLowerCase().endsWith(".exe")) return null;
  const tempPng = join(tmpdir(), `kova-editor-icon-${randomUUID()}.png`);
  const script = [
    "Add-Type -AssemblyName System.Drawing;",
    `$icon=[System.Drawing.Icon]::ExtractAssociatedIcon(${psQuote(appPath)});`,
    `if ($icon) { $icon.ToBitmap().Save(${psQuote(tempPng)}, [System.Drawing.Imaging.ImageFormat]::Png) }`,
  ].join(" ");
  try {
    await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 5000, windowsHide: true },
    );
    return pngDataUrl(await readFileAsync(tempPng));
  } catch {
    return null;
  } finally {
    try {
      rmSync(tempPng, { force: true });
    } catch {
      /* ignore */
    }
  }
}

async function extractEditorIconDataUrl(appPath: string): Promise<string | null> {
  if (process.platform === "darwin") return darwinIcon(appPath);
  if (process.platform === "win32") return windowsIcon(appPath);
  return null;
}

/* ------------------------------ 启动 ------------------------------ */

function spawnDetached(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(file, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    }, 1500);
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.unref();
      resolve();
    });
  });
}

/**
 * 用指定编辑器打开文件/目录。只接受本模块定义表里的 id。
 * 终端类应用收到文件时打开其父目录（Terminal 不接受文件路径）。
 */
export async function launchEditor(
  editorId: string,
  target: string,
  pathKind: "file" | "directory",
): Promise<void> {
  const platform = process.platform;
  const spec = specsFor(platform, process.env).find((entry) => entry.id === editorId);
  if (!spec) throw new EditorError("unknown-editor");
  const resolved = resolveEditorExecutable(spec, { platform });
  if (!resolved) throw new EditorError("editor-not-installed");

  const launchTarget = spec.kind === "terminal" && pathKind === "file" ? dirname(target) : target;

  try {
    if (platform === "darwin") {
      // mac 优先 CLI：`code <path>` / `zed <path>` / `idea <path>`；失败回退 open -a
      const cli = spec.command
        ? findCommandPath(spec.command, platform, process.env.PATH ?? "", existsSync)
        : null;
      if (cli) {
        try {
          await spawnDetached(cli, [launchTarget]);
          return;
        } catch (error) {
          logWarn(`[editors] CLI 启动失败，回退 open -a：${cli} ${String(error)}`);
        }
      }
      // CLI 失败时 resolved.executable 可能是 CLI shim 本身；回退必须用 .app bundle，
      // 否则 `open -a /path/to/code` 必然失败
      const appPath =
        spec.appPaths.find((candidate) => candidate && existsSync(candidate)) ??
        (resolved.via === "app" ? resolved.executable : null);
      if (!appPath) throw new EditorError("editor-not-installed");
      await spawnDetached("/usr/bin/open", ["-a", appPath, launchTarget]);
      return;
    }

    if (platform === "win32") {
      const args =
        spec.kind === "terminal" && spec.command === "wt"
          ? ["-d", launchTarget]
          : [launchTarget];
      // PATH 里命中的往往是 code.cmd 这类 shim：直接 spawn 会 EINVAL，交给 cmd.exe 执行
      if (/\.(cmd|bat)$/i.test(resolved.executable)) {
        await spawnDetached(process.env.ComSpec || "cmd.exe", [
          "/d",
          "/s",
          "/c",
          resolved.executable,
          ...args,
        ]);
        return;
      }
      await spawnDetached(resolved.executable, args);
      return;
    }

    await spawnDetached(resolved.executable, [launchTarget]);
  } catch (error) {
    logWarn(`[editors] 打开失败：${editorId} ${target} ${String(error)}`);
    throw new EditorError("open-failed");
  }
}

/** 注册渲染层命令：editors_list（editors_open 在 fs-cmds 里做路径校验后调用 launchEditor） */
export function setupEditorsCommands(
  register: (name: string, fn: (args: any, ctx: any) => any) => void,
): void {
  // 启动后台预热注册表快照：菜单请求只读缓存，避免在用户点击路径上同步跑 reg.exe
  void warmWindowsRegistrySnapshot();
  register("editors_list", async () => ({ editors: await listEditors() }));
}
