/**
 * 电脑控制 M2：输入注入（**只有前台档**）。
 *
 * 为什么这一版没有"零焦点"档：方案 §4.1 的语义/窗口消息档要靠原生 helper
 * （UIA pattern、PostMessage、CGEventPostToPid）才能实现，helper 尚未落地。
 * 剩下的只有前台档（移动系统光标 + 抢前台），所以本文件**只做前台档**，
 * 且由 `computer.foreground` 单独开关授权——没开就直接报 `foreground_required`，
 * 绝不静默降级成"看起来没动鼠标"。
 *
 * 平台：**只有 Windows**（PowerShell：user32 SetCursorPos/mouse_event + SendKeys +
 * 剪贴板粘贴）。macOS 的动作注入要等原生 helper（窗口全局边界 + 前台校验），
 * 现在整条拒绝并回 `computer-action-unsupported`——不做"点偏了还报成功"的假实现。
 * 工具契约（动作数组形状）两端一致，macOS 接上 helper 后只需补这一个分支。
 *
 * 纪律：主进程不许 spawnSync（历史事故：PowerShell 冷启动会把整个应用冻住），
 * 一律异步 spawn + 硬超时；脚本经 `-EncodedCommand`（Base64 UTF-16LE）传入，
 * 绕开引号转义与执行策略限制，也避免 Windows 侧脚本文件的 BOM 坑。
 */
import { spawn } from "node:child_process";

/** 单次调用最多几个动作：多动作只为"中间不需要观察"的连贯输入，不是批处理通道 */
export const MAX_ACTIONS = 8;
/** 单次键入上限：超过这个量该走 observe → 分段输入，否则脚本会卡在剪贴板里 */
export const MAX_TYPE_CHARS = 2000;
/** 单次组合键上限：SendKeys 串没有长度护栏，模型可以一次塞几千个键 */
export const MAX_KEYS = 4;
const SCRIPT_TIMEOUT_MS = 20_000;

export type CuAction =
  | {
      action: "click";
      /** 帧图像素坐标（与 computer_observe 返回的 image.width/height 同一坐标系） */
      x: number;
      y: number;
      frameWidth: number;
      frameHeight: number;
      button: "left" | "right" | "middle";
      count: number;
    }
  | { action: "typeText"; text: string }
  | { action: "keypress"; keys: string[] }
  | { action: "scroll"; dy: number };

export type CuActionStep = {
  action: string;
  /** 人读的一句话回执（写审计与工具结果共用） */
  detail: string;
};

export type CuActOutcome = {
  outcome: "worked" | "didnt" | "unknown";
  policy: "foreground";
  steps: CuActionStep[];
  elapsedMs: number;
  /** 成功执行了几个动作：中断时靠它区分"一个都没发"和"发了前 N 个" */
  completed: number;
  /** 中断原因（脚本回执里的失败文案）；worked 时缺省 */
  error?: string;
};

function num(v: unknown, def: number | null = null): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : def;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * 归一动作数组：形状不对直接抛（不猜、不丢动作）。
 *
 * `frameWidth/frameHeight` 是模型上一次 `computer_observe` 拿到的图像尺寸——
 * 坐标反算必须用**同一帧**的尺寸，拿当前窗口尺寸凑会在窗口刚改过大小时偏掉。
 */
export function normalizeActions(raw: unknown): CuAction[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("computer_act requires a non-empty actions array");
  }
  if (raw.length > MAX_ACTIONS) {
    throw new Error(`too many actions in one call (max ${MAX_ACTIONS})`);
  }
  return raw.map((item, index) => {
    const a = (item ?? {}) as Record<string, unknown>;
    const kind = str(a.action).trim();
    const where = `actions[${index}]`;
    switch (kind) {
      case "click": {
        const x = num(a.x);
        const y = num(a.y);
        const frameWidth = num(a.frameWidth);
        const frameHeight = num(a.frameHeight);
        if (x === null || y === null || frameWidth === null || frameHeight === null) {
          throw new Error(`${where}.click requires x, y, frameWidth, frameHeight`);
        }
        if (frameWidth <= 0 || frameHeight <= 0) {
          throw new Error(`${where}.click has a non-positive frame size`);
        }
        const button = str(a.button) || "left";
        if (button !== "left" && button !== "right" && button !== "middle") {
          throw new Error(`${where}.click button must be left | right | middle`);
        }
        const count = Math.trunc(num(a.count, 1) ?? 1);
        return {
          action: "click",
          x: Math.max(0, Math.min(frameWidth - 1, x)),
          y: Math.max(0, Math.min(frameHeight - 1, y)),
          frameWidth,
          frameHeight,
          button,
          count: Math.max(1, Math.min(3, count)),
        };
      }
      case "typeText": {
        const text = str(a.text);
        if (!text) throw new Error(`${where}.typeText requires non-empty text`);
        if (text.length > MAX_TYPE_CHARS) {
          throw new Error(
            `${where}.typeText is too long (${text.length} chars, max ${MAX_TYPE_CHARS}); split it`,
          );
        }
        return { action: "typeText", text };
      }
      case "keypress": {
        const keys = Array.isArray(a.keys) ? a.keys.map((k) => String(k).trim()).filter(Boolean) : [];
        if (keys.length === 0) throw new Error(`${where}.keypress requires keys, e.g. ["Control","C"]`);
        if (keys.length > MAX_KEYS) {
          throw new Error(
            `${where}.keypress has too many keys (${keys.length}, max ${MAX_KEYS}); split it into several calls`,
          );
        }
        return { action: "keypress", keys };
      }
      case "scroll": {
        const dy = num(a.dy);
        if (dy === null || dy === 0) throw new Error(`${where}.scroll requires a non-zero dy`);
        return { action: "scroll", dy: Math.max(-5, Math.min(5, Math.trunc(dy))) };
      }
      default:
        throw new Error(
          `${where}.action "${kind || "(empty)"}" is not supported. Supported: click, typeText, keypress, scroll`,
        );
    }
  });
}

/** rootId = `window:<id>:0` —— Windows 上 `<id>` 就是 HWND（见 roots.ts 注释） */
export function parseRootHwnd(rootId: string): number | null {
  const m = /^window:(\d+):/.exec(rootId.trim());
  if (!m) return null;
  const hwnd = Number(m[1]);
  return Number.isFinite(hwnd) && hwnd > 0 ? hwnd : null;
}

/**
 * 帧像素坐标 → 屏幕坐标（纯函数，便于单测）。
 * `rect` 是窗口内容区（DWM 扩展边界，不含阴影），`frame` 是抓图尺寸；
 * 两者宽高比不一致说明抓图被等比缩放过，按各自轴分别换算而不是用统一 scale。
 */
export function frameToScreen(
  point: { x: number; y: number },
  frame: { width: number; height: number },
  rect: { left: number; top: number; width: number; height: number },
): { x: number; y: number } {
  const sx = frame.width > 0 ? frame.width / rect.width : 1;
  const sy = frame.height > 0 ? frame.height / rect.height : 1;
  return {
    x: Math.round(rect.left + point.x / sx),
    y: Math.round(rect.top + point.y / sy),
  };
}

/** 修饰键 → SendKeys 前缀/包裹语法（Windows） */
const SENDKEYS_MODIFIERS: Record<string, string> = {
  control: "^",
  ctrl: "^",
  shift: "+",
  alt: "%",
};

/**
 * 具名键 → SendKeys 记号。
 * `win` 不在表里：SendKeys 表达不了 Win 键（旧实现把它翻成 `^{ESC}`，而那段
 * token 随后会被逐字符转义成 `{^}{ESC}`，于是 `["Win","r"]` 实际打出字面 `^`
 * + Esc + r，永远开不了运行框）。宁可直接报错，也不发一串错键。
 */
const SENDKEYS_KEYS: Record<string, string> = {
  enter: "{ENTER}",
  return: "{ENTER}",
  tab: "{TAB}",
  escape: "{ESC}",
  esc: "{ESC}",
  backspace: "{BACKSPACE}",
  delete: "{DELETE}",
  del: "{DELETE}",
  insert: "{INSERT}",
  home: "{HOME}",
  end: "{END}",
  pageup: "{PGUP}",
  pagedown: "{PGDN}",
  up: "{UP}",
  down: "{DOWN}",
  left: "{LEFT}",
  right: "{RIGHT}",
  space: " ",
};

/** SendKeys 里必须包 `{}` 才能按字面发送的字符（含 `{`/`}`/`[`/`]`） */
const SENDKEYS_LITERAL_SPECIALS = new Set(["+", "^", "%", "~", "(", ")", "{", "}", "[", "]"]);

/** F1–F24：SendKeys 支持但太长，没必要逐条列 */
const SENDKEYS_FUNCTION_KEY = /^f([1-9]|1[0-9]|2[0-4])$/;

/**
 * `["Control","Shift","S"]` → `"^+s"`（纯函数，便于单测）。
 * 规则与 SendKeys 一致：修饰键在前、可多个；主键取最后一个非修饰键。
 *
 * 不认识的多字符键**直接报错**，不再 `{X}` 原样拼进去：模型/注入给一个带花括号
 * 的字符串就能改掉 SendKeys 的语义（`{` 不转义时甚至让整批语法失败，前面的
 * 动作却已经执行）。只在白名单内映射，词汇表外的键让模型改写。
 */
export function keysToSendKeys(keys: readonly string[]): string {
  let prefix = "";
  const parts: string[] = [];
  for (const raw of keys) {
    const key = raw.trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    const mod = SENDKEYS_MODIFIERS[lower];
    if (mod) {
      if (!prefix.includes(mod)) prefix += mod;
      continue;
    }
    if (lower === "win" || lower === "meta" || lower === "super" || lower === "cmd") {
      throw new Error(
        "keypress: Win/Meta is not supported (SendKeys cannot express it); use Control/Escape or a menu instead",
      );
    }
    const named = SENDKEYS_KEYS[lower];
    if (named) {
      parts.push(named);
      continue;
    }
    if (SENDKEYS_FUNCTION_KEY.test(lower)) {
      parts.push(`{${lower.toUpperCase()}}`);
      continue;
    }
    if (key.length === 1) {
      // 单字符一律小写：SendKeys 里大写字母等价于「按住 Shift 打这个字母」，
      // 直接把 "C" 拼进 "^C" 会发成 Ctrl+Shift+C（复制变复制格式）。
      // 需要大写就显式写 ["Shift","a"]。
      const ch = key.toLowerCase();
      parts.push(SENDKEYS_LITERAL_SPECIALS.has(ch) ? `{${ch}}` : ch);
      continue;
    }
    throw new Error(
      `keypress: unknown key "${key}"; use one character, F1-F24, or one of: ` +
        `${[...Object.keys(SENDKEYS_KEYS), "Control", "Shift", "Alt"].join(", ")}`,
    );
  }
  if (parts.length === 0) throw new Error(`keypress needs a non-modifier key: ${keys.join("+")}`);
  return `${prefix}${parts.join("")}`;
}

/* ------------------------------ Windows ------------------------------ */

const WINDOWS_SCRIPT = `param()
$ErrorActionPreference = 'Stop'
# 不关进度流：PowerShell 会把 progress 记成 CLIXML 写进 stderr，错误文案会被
# "<Objs … CLIXML>" 之类的噪音糊住（实测：window-not-found 被整段 XML 包住）
$ProgressPreference = 'SilentlyContinue'
# 失败回执要说明"做到哪一步了"，所以这三个变量必须在 try 之前初始化（catch 里要用）
$steps = @()
$actionIndex = -1
$lastScreen = $null
try {
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class KovaCu {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public MOUSEINPUT mi; }
  public struct POINT { public int X; public int Y; }
  // 绝对坐标移动：SendInput + VIRTUALDESK 由系统在虚拟桌面空间里换算，
  // 跨显示器不同缩放时比 SetCursorPos 的坐标空间稳定得多（实测 SetCursorPos
  // 在这台机器上会把 (x,y) 落到另一个点）。失败再回退 SetCursorPos。
  public static bool MoveTo(int x, int y) {
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
    int vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    if (vw <= 1 || vh <= 1) return SetCursorPos(x, y);
    INPUT[] inp = new INPUT[1];
    inp[0].type = 0;
    inp[0].mi.dx = (int)Math.Round((x - vx) * 65535.0 / (vw - 1));
    inp[0].mi.dy = (int)Math.Round((y - vy) * 65535.0 / (vh - 1));
    inp[0].mi.dwFlags = 0x0001 | 0x4000 | 0x8000; // MOVE | VIRTUALDESK | ABSOLUTE
    if (SendInput(1, inp, System.Runtime.InteropServices.Marshal.SizeOf(typeof(INPUT))) > 0) return true;
    return SetCursorPos(x, y);
  }
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
'@

# 坐标空间统一：**整个脚本都用 DPI-unaware 的虚拟化坐标**。
# per-monitor-v2 下窗口边界给的是物理像素，而副屏上 SetCursorPos 的入参按逻辑
# 像素解释，两者不一致会点到别处（实测偏 7~330px，跨屏时更夸张）。线程级设成
# unaware 后 GetWindowRect / DwmGetWindowAttribute / GetCursorPos / 光标移动
# 全部落在同一个虚拟化空间里，换算才是自洽的。代价是拿不到物理像素级定位，
# 对"点 UI 元素"没有影响。
try { [void][KovaCu]::SetThreadDpiAwarenessContext([IntPtr](-1)) } catch { }

$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PAYLOAD__')) | ConvertFrom-Json
$hwnd = [IntPtr][long]$p.hwnd
if (-not [KovaCu]::IsWindow($hwnd)) { throw 'window-not-found: the target window has closed' }
if ([KovaCu]::IsIconic($hwnd)) { [void][KovaCu]::ShowWindow($hwnd, 9) }
[void][KovaCu]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 200

# 前台校验：Windows 会**静默拒绝**后台进程抢前台（SetForegroundWindow 返回
# false 而不报错）。不校验就接着 SendKeys/SetCursorPos，输入会落进用户当前
# 那个窗口（实测：键进了 IDE，而不是目标窗口）。所以这里补救一轮，仍不是
# 前台就整批放弃——宁可不做，也不能打到别的窗口上。
if ([KovaCu]::GetForegroundWindow() -ne $hwnd) {
  # 补救 A：敲一下 Alt。前台锁的条件之一是"调用方最近有输入事件"，
  # 空敲 Alt 正好满足它，且不改变任何应用状态（AutoHotkey 的老办法）。
  [KovaCu]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  [KovaCu]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  [void][KovaCu]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 200
}
if ([KovaCu]::GetForegroundWindow() -ne $hwnd) {
  # 补救 B：把本线程的输入队列挂到目标窗口所属线程上再置前
  $owner = [uint32]0
  $tidTarget = [KovaCu]::GetWindowThreadProcessId($hwnd, [ref]$owner)
  $tidSelf = [KovaCu]::GetCurrentThreadId()
  [void][KovaCu]::AttachThreadInput($tidSelf, $tidTarget, $true)
  [void][KovaCu]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 250
  [void][KovaCu]::AttachThreadInput($tidSelf, $tidTarget, $false)
}
if ([KovaCu]::GetForegroundWindow() -ne $hwnd) {
  throw 'foreground-refused: the system refused to bring the target window to the front, so nothing was clicked or typed'
}

$rect = New-Object KovaCu+RECT
$hr = [KovaCu]::DwmGetWindowAttribute($hwnd, 9, [ref]$rect, 16)
if ($hr -ne 0 -or ($rect.Right - $rect.Left) -le 0) {
  [void][KovaCu]::GetWindowRect($hwnd, [ref]$rect)
}
$rectW = [int]($rect.Right - $rect.Left)
$rectH = [int]($rect.Bottom - $rect.Top)
if ($rectW -le 0 -or $rectH -le 0) { throw 'window rect is empty (window may be minimized)' }

# 每个动作前都重新确认"前台仍是目标窗口"。别省这道：一次落偏的点击就会把焦点
# 交给别的窗口，紧跟着的 SendKeys/粘贴会直接打进那个窗口（实测事故）。
function Assert-Foreground {
  if ([KovaCu]::GetForegroundWindow() -ne $hwnd) {
    throw 'foreground-lost: another window took focus during the sequence, so the remaining actions were not sent'
  }
}

# 剪贴板快照：typeText 要用粘贴才能稳定输入中文/emoji，但**不能**因此清掉用户
# 剪贴板里的图片和文件。Get-Clipboard -Raw 只拿得到文本，用它恢复等于把图片/
# 文件剪贴板清空——所以按类型分别快照与还原。
# 另外剪贴板是全局资源，别的进程可能正持有它（实测 GetText 会抛
# "Requested Clipboard operation did not succeed"），每次操作都要重试；
# 快照失败就直接放弃这次 typeText，否则会把用户的剪贴板清掉。
function Set-ClipboardText([string]$text) {
  for ($i = 0; $i -lt 6; $i++) {
    try { [System.Windows.Forms.Clipboard]::SetText($text); return } catch { Start-Sleep -Milliseconds 100 }
  }
  throw 'clipboard-busy: another app is holding the clipboard, so nothing was typed'
}

function Save-Clipboard {
  for ($i = 0; $i -lt 6; $i++) {
    try {
      if ([System.Windows.Forms.Clipboard]::ContainsText()) {
        return @{ kind = 'text'; text = [System.Windows.Forms.Clipboard]::GetText() }
      }
      if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
        return @{ kind = 'files'; files = [System.Windows.Forms.Clipboard]::GetFileDropList() }
      }
      if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
        return @{ kind = 'image'; image = [System.Windows.Forms.Clipboard]::GetImage() }
      }
      return @{ kind = 'none' }
    } catch { Start-Sleep -Milliseconds 100 }
  }
  throw 'clipboard-busy: could not snapshot the clipboard, so nothing was typed'
}

function Restore-Clipboard($snap) {
  for ($i = 0; $i -lt 6; $i++) {
    try {
      switch ($snap.kind) {
        'text' { [System.Windows.Forms.Clipboard]::SetText($snap.text) }
        'files' { [System.Windows.Forms.Clipboard]::SetFileDropList($snap.files) }
        'image' { [System.Windows.Forms.Clipboard]::SetImage($snap.image) }
        default { [System.Windows.Forms.Clipboard]::Clear() }
      }
      return $true
    } catch { Start-Sleep -Milliseconds 100 }
  }
  return $false
}

# 把光标挪到目标点（与边界同一坐标空间，见上面的 DPI 说明）。
# 不做"按误差再补一发"的迭代补偿：跨显示器缩放时误差不是常数，补偿会把光标
# 甩到另一块屏上（实测从偏 7px 变成偏 330px）。宁可让下面的回读校验拒绝。
function Move-Pointer([int]$tx, [int]$ty) {
  [void][KovaCu]::MoveTo($tx, $ty)
  Start-Sleep -Milliseconds 50
}

# 逐个动作执行，并记下当前下标：中途失败时 catch 要回传"前几个已经做了"。
for ($i = 0; $i -lt $p.actions.Count; $i++) {
  $a = $p.actions[$i]
  $actionIndex = $i
  Assert-Foreground
  switch ($a.action) {
    'click' {
      $sx = [int][Math]::Round($rect.Left + ([double]$a.x) * ($rectW / [double]$a.frameW))
      $sy = [int][Math]::Round($rect.Top + ([double]$a.y) * ($rectH / [double]$a.frameH))
      Move-Pointer $sx $sy
      # 光标回读校验：混合 DPI 的多显示器上，坐标空间可能就是不一致。不校验就
      # 按下去，点会落在别的窗口上并抢走焦点——那种"看起来成功"的误操作比失败
      # 糟得多，所以宁可拒绝。
      $cp = New-Object KovaCu+POINT
      if ([KovaCu]::GetCursorPos([ref]$cp)) {
        if ([Math]::Abs($cp.X - $sx) -gt 3 -or [Math]::Abs($cp.Y - $sy) -gt 3) {
          throw "cursor-mismatch: pointer landed at $($cp.X),$($cp.Y) instead of $sx,$sy (mixed-DPI desktop); nothing was clicked"
        }
      }
      $lastScreen = @{ x = $sx; y = $sy }
      $down = 0x0002; $up = 0x0004
      if ($a.button -eq 'right') { $down = 0x0008; $up = 0x0010 }
      if ($a.button -eq 'middle') { $down = 0x0020; $up = 0x0040 }
      for ($c = 0; $c -lt [int]$a.count; $c++) {
        [KovaCu]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
        [KovaCu]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 40
      }
      # 点完再看一眼：点在别的窗口上会把焦点带走，后面绝不能再发键
      Start-Sleep -Milliseconds 120
      Assert-Foreground
      $steps += "click $($a.x),$($a.y) -> screen $sx,$sy"
    }
    'typeText' {
      $snap = Save-Clipboard
      Set-ClipboardText $a.text
      Start-Sleep -Milliseconds 60
      [System.Windows.Forms.SendKeys]::SendWait('^v')
      Start-Sleep -Milliseconds 120
      $back = Restore-Clipboard $snap
      if ($back) {
        $steps += "typeText $($a.text.Length) chars (clipboard paste, previous $($snap.kind) restored)"
      } else {
        $steps += "typeText $($a.text.Length) chars (clipboard paste; previous clipboard could not be restored)"
      }
    }
    'keypress' {
      [System.Windows.Forms.SendKeys]::SendWait($a.sendKeys)
      Start-Sleep -Milliseconds 80
      $steps += "keypress $($a.sendKeys)"
    }
    'scroll' {
      # Wheel 消息投给**光标下**的窗口，不是前台窗口。滚动前必须把光标挪进目标
      # 矩形，否则滚的是用户上一次停光标那个窗口（实测会滚走用户的编辑器）。
      # 之前点过就用落点，否则用窗口中心；两者都要回读校验。
      if ($null -eq $lastScreen) {
        $cx = [int](($rect.Left + $rect.Right) / 2)
        $cy = [int](($rect.Top + $rect.Bottom) / 2)
        Move-Pointer $cx $cy
        $cp = New-Object KovaCu+POINT
        if ([KovaCu]::GetCursorPos([ref]$cp)) {
          if ([Math]::Abs($cp.X - $cx) -gt 3 -or [Math]::Abs($cp.Y - $cy) -gt 3) {
            throw "cursor-mismatch: pointer landed at $($cp.X),$($cp.Y) instead of $cx,$cy (mixed-DPI desktop); nothing was scrolled"
          }
        }
        $lastScreen = @{ x = $cx; y = $cy }
      }
      [KovaCu]::mouse_event(0x0800, 0, 0, [int]($a.dy * 120), [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 120
      Assert-Foreground
      $steps += "scroll $($a.dy) notch at $($lastScreen.x),$($lastScreen.y)"
    }
    default { throw "unsupported action: $($a.action)" }
  }
}

# 回传窗口边界：Node 侧用 frameToScreen 复算一遍点击坐标并与脚本结果比对，
# 防止"脚本里的换算"和"被单测覆盖的换算"两套算法悄悄漂开。
@{ ok = $true; steps = $steps; rect = @{ left = $rect.Left; top = $rect.Top; w = $rectW; h = $rectH } } | ConvertTo-Json -Compress
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  # 失败也必须给回执：catch 里直接 exit 1 会把 $steps 一起丢掉，于是"已经点过
  # 两次"被上层报成"动作没有执行"，模型据此重试就会重复输入。这里正常输出
  # 半截回执（ok=false + failedAt + 已完成步骤）并 exit 0；真正的"一步没做"
  # 只会是 spawn 失败或前台被拒（failedAt = -1）。
  if ($null -eq $steps) { $steps = @() }
  @{ ok = $false; failedAt = [int]$actionIndex; steps = $steps; error = $_.Exception.Message } | ConvertTo-Json -Compress
  exit 0
}
`;

/** 动作 → PowerShell 侧的载荷（键位在 Node 侧先翻成 SendKeys 记号） */
function windowsPayload(hwnd: number, actions: readonly CuAction[]): string {
  const payload = {
    hwnd,
    actions: actions.map((action) => {
      if (action.action === "click") {
        return {
          action: "click",
          x: action.x,
          y: action.y,
          frameW: action.frameWidth,
          frameH: action.frameHeight,
          button: action.button,
          count: action.count,
        };
      }
      if (action.action === "keypress") {
        return { action: "keypress", sendKeys: keysToSendKeys(action.keys) };
      }
      if (action.action === "typeText") return { action: "typeText", text: action.text };
      return { action: "scroll", dy: action.dy };
    }),
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

async function runPowerShell(script: string, timeoutMs: number): Promise<string> {
  // -EncodedCommand 收 Base64(UTF-16LE)：绕开引号转义与 ExecutionPolicy
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return new Promise<string>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { windowsHide: true },
      );
    } catch (err) {
      reject(new Error(`failed to launch powershell: ${err instanceof Error ? err.message : err}`));
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // 登记子进程：cu_kill 要能真的把它掐掉（否则"中止"只停了投屏）
    activeChild = child;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 256 * 1024) stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      reject(new Error(`failed to launch powershell: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      if (timedOut) {
        reject(new Error(`computer action timed out after ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      if (code !== 0) {
        // 被 cu_kill 掐掉：这是"中止"而不是"执行失败"，文案要区分开（调用方
        // 会据此告诉模型"先 observe 确认，别整批重放"）
        if (haltReason) {
          reject(new Error(`computer-action-aborted: ${haltReason}`));
          return;
        }
        reject(new Error(powerShellError(stderr, code)));
        return;
      }
      resolve(stdout);
    });
  });
}

/** stderr 里挑一句能给人看的：丢掉 CLIXML 记录与 XML 块（见脚本里的 ProgressPreference） */
function powerShellError(stderr: string, code: number | null): string {
  const line = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#<") && !l.includes("<Objs") && !l.startsWith("<"))
    .pop();
  if (line) return line;
  return `computer action failed (exit ${code ?? "?"})`;
}

/* ------------------------------ 总入口 ------------------------------ */

/**
 * 全局中止（`cu_kill`）：杀正在跑的 PowerShell，并禁止后续由**模型**发起的动作
 * 继续（用户重新投屏/在面板里点一下会解禁，见 resumeActions）。
 *
 * 为什么必须有：以前 `cu_kill` 只停帧流，一次最多 8 个动作的注入仍然会继续，
 * 用户按了"全部中止"却还会被继续点击/输入——那是"停止"按钮最不能有的语义。
 */
let haltReason: string | null = null;
let activeChild: ReturnType<typeof spawn> | null = null;

export function haltActions(): void {
  haltReason = "用户按下了「全部中止」";
  const child = activeChild;
  activeChild = null;
  if (child && !child.killed) {
    try {
      child.kill();
    } catch {
      /* 进程可能已经退出 */
    }
  }
}

/** 用户重新授权（重新投屏 / 面板点击）：解除中止态 */
export function resumeActions(): void {
  haltReason = null;
}

function assertNotHalted(): void {
  if (haltReason) {
    throw new Error(
      `computer-action-aborted: ${haltReason}；需要用户重新发起（重新选择窗口投屏，或在面板里点一下）后再试`,
    );
  }
}

/**
 * 只读描述，给审计用——**绝不包含键入内容**（audit.ts 对用户的承诺：
 * "AI 到底动了什么"可查，但不做按键取证）。typeText 只记字符数，keypress
 * 只记"几个键 + 哪些修饰键"：模型逐键输入密码时，键位本身也是秘密。
 */
export function describeAction(action: CuAction): string {
  switch (action.action) {
    case "click":
      return `click ${action.button}@${Math.round(action.x)},${Math.round(action.y)}`;
    case "typeText":
      return `typeText ${action.text.length} chars`;
    case "keypress": {
      const mods = action.keys
        .map((key) => key.trim().toLowerCase())
        .filter((key) => Object.prototype.hasOwnProperty.call(SENDKEYS_MODIFIERS, key));
      const others = action.keys.length - mods.length;
      return `keypress ${mods.length > 0 ? `${mods.join("+")}+` : ""}${others} key(s)`;
    }
    case "scroll":
      return `scroll ${action.dy}`;
  }
}

/**
 * 执行动作数组（前台档）。抛错即"没执行 / 执行中断"，由调用方转成 didnt。
 * 平台不支持时抛 `computer-action-unsupported: <platform>`，不做假成功。
 *
 * macOS 为什么直接拒绝：osascript 的 `click at` 收的是全局屏幕坐标，而我们手里
 * 只有帧内像素；没有 helper 给窗口全局边界就无法换算到位。加上 System Events
 * 既没有逐动作回执、也无法校验前台是不是目标窗口，真跑起来就是"点偏了还报成功"
 * ——那正是这套机制最不能容忍的失败方式。等 helper（AX + CGEventPostToPid）落地
 * 再接，而不是先给个会误伤的实现。
 */
export async function executeActions(
  rootId: string,
  actions: readonly CuAction[],
): Promise<CuActOutcome> {
  assertNotHalted();
  const startedAt = Date.now();
  if (process.platform === "win32") {
    const hwnd = parseRootHwnd(rootId);
    if (hwnd === null) {
      throw new Error(`cannot resolve a window handle from rootId "${rootId}"`);
    }
    const script = WINDOWS_SCRIPT.replace("__PAYLOAD__", windowsPayload(hwnd, actions));
    const stdout = await runPowerShell(script, SCRIPT_TIMEOUT_MS);
    return verifyReceipt(stdout, actions, startedAt);
  }
  if (process.platform === "darwin") {
    throw new Error(
      "computer-action-unsupported: macOS 的动作注入要等原生 helper（窗口全局边界 + " +
        "前台校验）落地；现在直接拒绝，避免点偏或按到别的应用上。只读观察不受影响。",
    );
  }
  throw new Error(`computer-action-unsupported: ${process.platform}`);
}

/**
 * 解析脚本回执并做三件事：
 * 1. 脚本中途失败（`ok:false`）时**保留已完成步骤**：说清"前 N 个做了、第 N+1
 *    个失败、后面的没做"。以前这种情形被当成"动作没有执行"，模型会整批重放，
 *    于是前 N 个动作被执行两遍；
 * 2. 用 Node 侧 `frameToScreen` **复算**点击坐标，与脚本回传的 screen 坐标比对，
 *    防止"脚本里的换算"和"被单测覆盖的换算"两套算法悄悄漂开；
 * 3. 换算不一致只降级成 `unknown` 并写进回执，**不抛错**——点击已经发生了，
 *    报"没有执行"反而是撒谎。
 */
export function verifyReceipt(stdout: string, actions: readonly CuAction[], startedAt: number): CuActOutcome {
  const elapsedMs = Date.now() - startedAt;
  const line = stdout
    .split("\n")
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith("{"));
  if (!line) throw new Error("computer action produced no receipt");
  let parsed: { ok?: unknown; failedAt?: unknown; error?: unknown; steps?: unknown; rect?: unknown };
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new Error(
      `computer action receipt parse failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const details = Array.isArray(parsed.steps) ? parsed.steps.map((s) => String(s)) : [];
  if (parsed.ok !== true) {
    const rawFailedAt = typeof parsed.failedAt === "number" ? Math.trunc(parsed.failedAt) : -1;
    const error = typeof parsed.error === "string" && parsed.error ? parsed.error : "动作执行失败";
    // -1 = 循环还没进（窗口不见了 / 前台被拒）：一个动作都没发出去，可以诚实地说"没执行"
    if (rawFailedAt < 0) {
      return {
        outcome: "didnt",
        policy: "foreground",
        steps: actions.map((action) => ({
          action: action.action,
          detail: `${describeAction(action)}（未执行：${error}）`,
        })),
        elapsedMs,
        completed: 0,
        error,
      };
    }
    const failedAt = Math.min(rawFailedAt, actions.length - 1);
    const steps = actions.map((action, index) => {
      if (index < failedAt) {
        return {
          action: action.action,
          detail: details[index] ?? `${describeAction(action)}（已执行）`,
        };
      }
      if (index === failedAt) {
        return { action: action.action, detail: `${describeAction(action)}（失败：${error}）` };
      }
      return { action: action.action, detail: `${describeAction(action)}（未执行）` };
    });
    return {
      // 已经发出过动作就不能说"没执行"：UI 状态未知，按 unknown 报
      outcome: failedAt > 0 ? "unknown" : "didnt",
      policy: "foreground",
      steps,
      elapsedMs,
      completed: failedAt,
      error,
    };
  }
  const steps = actions.map((action, index) => ({
    action: action.action,
    detail: details[index] ?? describeAction(action),
  }));

  const rect = parsed.rect as
    | { left?: unknown; top?: unknown; w?: unknown; h?: unknown }
    | undefined;
  const warnings: string[] = [];
  if (
    rect &&
    typeof rect.left === "number" &&
    typeof rect.top === "number" &&
    typeof rect.w === "number" &&
    typeof rect.h === "number"
  ) {
    const windowRect = { left: rect.left, top: rect.top, width: rect.w, height: rect.h };
    actions.forEach((action, index) => {
      if (action.action !== "click") return;
      const expected = frameToScreen(
        { x: action.x, y: action.y },
        { width: action.frameWidth, height: action.frameHeight },
        windowRect,
      );
      const m = /-> screen (-?\d+),(-?\d+)/.exec(steps[index].detail);
      if (!m) {
        warnings.push(`action ${index + 1}: 回执缺少屏幕坐标，无法复核`);
        return;
      }
      const sx = Number(m[1]);
      const sy = Number(m[2]);
      if (Math.abs(sx - expected.x) > 2 || Math.abs(sy - expected.y) > 2) {
        warnings.push(
          `action ${index + 1}: 坐标复算不一致（脚本 ${sx},${sy} / 复算 ${expected.x},${expected.y}）`,
        );
      }
    });
  } else {
    warnings.push("回执缺少窗口边界，点击坐标未能复核");
  }

  return {
    outcome: warnings.length > 0 ? "unknown" : "worked",
    policy: "foreground",
    steps: warnings.length > 0
      ? [...steps, ...warnings.map((text) => ({ action: "verify", detail: text }))]
      : steps,
    elapsedMs,
    completed: actions.length,
    ...(warnings.length > 0 ? { error: warnings.join("；") } : {}),
  };
}
