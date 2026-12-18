# 电脑控制 M0 探针（Windows）——零焦点可行性验证
#
# 目的：在接产品之前，量出三件事
#   1) 每个窗口能不能「不抢焦点地看见」（UIA 树 + PrintWindow 抓图）；
#   2) 能不能「不抢焦点地操作」（UIA Invoke / ValuePattern）；
#   3) 哪些窗口只能靠前台档（语义树为空 + 抓图全黑）。
#
# 纪律：默认只读。任何真实操作必须显式 -Apply，且只走 UIA 语义（不调
# SendInput / SetCursorPos / SetForegroundWindow）——这三个 API 一旦出现，
# 就不算零焦点验证了。
#
# 用法（PowerShell 5+，普通权限即可；管理员窗口需要提权后跑才能看到 UIA）：
#   powershell -ExecutionPolicy Bypass -File probe.ps1 -Action list
#   powershell -ExecutionPolicy Bypass -File probe.ps1 -Action shot   -Id 12345
#   powershell -ExecutionPolicy Bypass -File probe.ps1 -Action tree   -Id 12345
#   powershell -ExecutionPolicy Bypass -File probe.ps1 -Action matrix -MaxWindows 8
#   powershell -ExecutionPolicy Bypass -File probe.ps1 -Action act    -Id 12345 `
#            -Name "保存" -ControlType Button -Kind invoke -Apply
#
# 产物：<OutDir>/matrix.json、<OutDir>/matrix.csv、<OutDir>/win-<id>.png

param(
  [ValidateSet("list", "shot", "tree", "matrix", "act")]
  [string]$Action = "list",
  [int]$Id = 0,
  [string]$Name = "",
  [string]$ControlType = "",
  [ValidateSet("invoke", "setvalue")]
  [string]$Kind = "invoke",
  [string]$Value = "",
  [int]$MaxWindows = 12,
  [int]$MaxNodes = 400,
  [string]$OutDir = (Join-Path $PSScriptRoot "out"),
  [switch]$Apply
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type -Language CSharp @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public class CuNative {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@

# ---------------------------------------------------------------- 窗口枚举

function Get-TopLevelWindows {
  $list = New-Object System.Collections.ArrayList
  $cb = [CuNative+EnumWindowsProc] {
    param($h, $l)
    if (-not [CuNative]::IsWindowVisible($h)) { return $true }
    $sb = New-Object System.Text.StringBuilder 512
    [void][CuNative]::GetWindowTextW($h, $sb, 512)
    $title = $sb.ToString()
    if ([string]::IsNullOrWhiteSpace($title)) { return $true }
    $cls = New-Object System.Text.StringBuilder 256
    [void][CuNative]::GetClassNameW($h, $cls, 256)
    $procId = 0                       # 注意：$PID 是 PowerShell 只读自动变量，不能复用
    [void][CuNative]::GetWindowThreadProcessId($h, [ref]$procId)
    $r = [CuNative+RECT]::new()
    [void][CuNative]::GetWindowRect($h, [ref]$r)
    $w = $r.Right - $r.Left; $ht = $r.Bottom - $r.Top
    if ($w -lt 80 -or $ht -lt 40) { return $true }   # 托盘/工具条之类的碎片跳过
    $procName = ""
    try { $procName = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { }
    [void]$list.Add([pscustomobject]@{
      hwnd  = [int64]$h
      pid   = $procId
      app   = $procName
      title = $title
      cls   = $cls.ToString()
      x     = $r.Left; y = $r.Top; w = $w; h = $ht
      dpi   = [int][CuNative]::GetDpiForWindow($h)
    })
    return $true
  }
  [void][CuNative]::EnumWindows($cb, [IntPtr]::Zero)
  return $list
}

# ---------------------------------------------------------------- UIA 特征

function Get-UiaStats {
  param([IntPtr]$Hwnd, [int]$Limit)
  $result = [pscustomobject]@{
    reachable = $false; elements = 0; named = 0
    invoke = 0; value = 0; toggle = 0; selection = 0; expand = 0; scroll = 0
    depthCap = $false; error = $null
  }
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
    if ($null -eq $root) { return $result }
    $result.reachable = $true
    $queue = New-Object System.Collections.Queue
    $queue.Enqueue(@($root, 0))
    while ($queue.Count -gt 0) {
      if ($result.elements -ge $Limit) { $result.depthCap = $true; break }
      $item = $queue.Dequeue(); $el = $item[0]; $d = $item[1]
      $result.elements++
      try { if ($el.Current.Name) { $result.named++ } } catch { }
      foreach ($p in @(
          @("invoke", [System.Windows.Automation.InvokePattern]::Pattern),
          @("value", [System.Windows.Automation.ValuePattern]::Pattern),
          @("toggle", [System.Windows.Automation.TogglePattern]::Pattern),
          @("selection", [System.Windows.Automation.SelectionItemPattern]::Pattern),
          @("expand", [System.Windows.Automation.ExpandCollapsePattern]::Pattern),
          @("scroll", [System.Windows.Automation.ScrollPattern]::Pattern))) {
        $obj = $null
        try {
          if ($el.TryGetCurrentPattern($p[1], [ref]$obj)) {
            $result.($p[0]) = [int]$result.($p[0]) + 1
          }
        } catch { }
      }
      if ($d -lt 12) {
        $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
        $child = $null
        try { $child = $walker.GetFirstChild($el) } catch { }
        while ($null -ne $child) {
          $queue.Enqueue(@($child, $d + 1))
          try { $child = $walker.GetNextSibling($child) } catch { break }
        }
      }
    }
  } catch {
    $result.error = $_.Exception.Message
  }
  return $result
}

# ---------------------------------------------------------------- 抓图

function Save-WindowPng {
  param([IntPtr]$Hwnd, [string]$Path)
  $r = [CuNative+RECT]::new()
  [void][CuNative]::GetWindowRect($Hwnd, [ref]$r)
  $w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
  if ($w -le 0 -or $h -le 0) { return $null }
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  # PW_RENDERFULLCONTENT = 2：让 GPU 合成的窗口（Chromium 系）也走完整渲染
  $ok = [CuNative]::PrintWindow($Hwnd, $hdc, 2)
  $g.ReleaseHdc($hdc)
  $g.Dispose()
  if (-not $ok) { $g2 = [System.Drawing.Graphics]::FromImage($bmp); $g2.Clear([System.Drawing.Color]::Black); $g2.Dispose() }
  $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)

  # 黑屏判定：均匀采样，黑像素占比 > 95% 视为抓图失败（GPU/DirectX 常见）
  $dark = 0; $total = 0
  for ($px = 0; $px -lt $w; $px += [Math]::Max(4, [int]($w / 24))) {
    for ($py = 0; $py -lt $h; $py += [Math]::Max(4, [int]($h / 24))) {
      $c = $bmp.GetPixel($px, $py)
      $total++
      if ($c.R -lt 8 -and $c.G -lt 8 -and $c.B -lt 8) { $dark++ }
    }
  }
  $bmp.Dispose()
  return [pscustomobject]@{
    ok = [bool]$ok; width = $w; height = $h
    blackRatio = if ($total -gt 0) { [math]::Round($dark / $total, 3) } else { 1.0 }
  }
}

# ---------------------------------------------------------------- 动作（默认不执行）

function Invoke-UiaAction {
  param([IntPtr]$Hwnd, [string]$Name, [string]$ControlType, [string]$Kind, [string]$Value)

  if (-not $Apply) {
    Write-Host "[dry-run] 不会真的操作。加 -Apply 才执行。" -ForegroundColor Yellow
    return
  }
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
  $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
  if ($null -eq $el) { Write-Host "未找到名为「$Name」的元素" -ForegroundColor Red; return }
  $ct = $null
  try { $ct = $el.Current.ControlType.ProgrammaticName } catch { }
  if ($ControlType -and $ct -notlike "*$ControlType*") {
    Write-Host "元素类型不匹配：实际 $ct" -ForegroundColor Red; return
  }
  Write-Host ("目标：{0} / {1} / {2}" -f $Name, $ct, $el.Current.AutomationId)

  if ($Kind -eq "invoke") {
    $p = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) {
      $p.Invoke(); Write-Host "已 Invoke（语义，未移动光标）" -ForegroundColor Green
    } elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) {
      $p.Toggle(); Write-Host "已 Toggle（语义）" -ForegroundColor Green
    } else {
      Write-Host "该元素不暴露 Invoke/Toggle：零焦点档无法操作，需要窗口消息或前台档" -ForegroundColor Yellow
    }
  } else {
    $p = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) {
      $p.SetValue($Value); Start-Sleep -Milliseconds 120
      $read = $p.Current.Value
      Write-Host ("SetValue 回读：{0}" -f $read) -ForegroundColor Green
    } else {
      Write-Host "该元素不暴露 ValuePattern：文本输入需要 EM_REPLACESEL 或前台档" -ForegroundColor Yellow
    }
  }
}

# ---------------------------------------------------------------- 入口

if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

switch ($Action) {
  "list" {
    $rows = Get-TopLevelWindows
    $rows | Select-Object -First 40 | Format-Table hwnd, pid, app, cls, dpi, w, h, title -AutoSize
    Write-Host ("共 {0} 个候选窗口" -f $rows.Count) -ForegroundColor Cyan
  }

  "shot" {
    if ($Id -eq 0) { Write-Host "需要 -Id（先用 -Action list 拿 hwnd）" -ForegroundColor Red; exit 1 }
    $path = Join-Path $OutDir ("win-{0}.png" -f $Id)
    $info = Save-WindowPng -Hwnd ([IntPtr]$Id) -Path $path
    if ($null -eq $info) { Write-Host "窗口无效或尺寸为 0" -ForegroundColor Red; exit 1 }
    Write-Host ("抓图 {0}：{1}x{2}，PrintWindow={3}，黑屏占比={4}" -f $path, $info.width, $info.height, $info.ok, $info.blackRatio)
    Write-Host $(if ($info.blackRatio -gt 0.95) { "→ 该窗口抓图不可用（典型：GPU 合成/DirectX），面板投屏需走 DXGI 兜底" } else { "→ 抓图可用于面板投屏" })
  }

  "tree" {
    if ($Id -eq 0) { Write-Host "需要 -Id" -ForegroundColor Red; exit 1 }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Id)
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $script:count = 0
    function Dump($el, $d) {
      if ($null -eq $el -or $script:count -ge $MaxNodes) { return }
      $script:count++
      $pad = "  " * $d
      $ct = "?"; $nm = ""; $pat = @()
      try { $ct = $el.Current.ControlType.ProgrammaticName -replace "ControlType\.", "" } catch { }
      try { $nm = $el.Current.Name } catch { }
      foreach ($p in @(
          @("Invoke", [System.Windows.Automation.InvokePattern]::Pattern),
          @("Value", [System.Windows.Automation.ValuePattern]::Pattern),
          @("Toggle", [System.Windows.Automation.TogglePattern]::Pattern),
          @("Select", [System.Windows.Automation.SelectionItemPattern]::Pattern),
          @("Expand", [System.Windows.Automation.ExpandCollapsePattern]::Pattern),
          @("Scroll", [System.Windows.Automation.ScrollPattern]::Pattern))) {
        $o = $null
        try { if ($el.TryGetCurrentPattern($p[1], [ref]$o)) { $pat += $p[0] } } catch { }
      }
      "{0}{1} [{2}] {3}" -f $pad, $ct, ($pat -join ","), $nm
      $child = $null
      try { $child = $walker.GetFirstChild($el) } catch { }
      while ($null -ne $child) {
        Dump $child ($d + 1)
        try { $child = $walker.GetNextSibling($child) } catch { break }
      }
    }
    Dump $root 0
    Write-Host ("（{0} 个节点，上限 {1}）" -f $script:count, $MaxNodes) -ForegroundColor Cyan
  }

  "act" {
    if ($Id -eq 0 -or [string]::IsNullOrWhiteSpace($Name)) {
      Write-Host "需要 -Id 与 -Name" -ForegroundColor Red; exit 1
    }
    Invoke-UiaAction -Hwnd ([IntPtr]$Id) -Name $Name -ControlType $ControlType -Kind $Kind -Value $Value
  }

  "matrix" {
    $rows = Get-TopLevelWindows | Select-Object -First $MaxWindows
    $report = New-Object System.Collections.ArrayList
    foreach ($w in $rows) {
      Write-Host ("→ {0} ({1})" -f $w.title, $w.app) -ForegroundColor DarkGray
      $uia = Get-UiaStats -Hwnd ([IntPtr]$w.hwnd) -Limit $MaxNodes
      $png = Join-Path $OutDir ("win-{0}.png" -f $w.hwnd)
      $shot = Save-WindowPng -Hwnd ([IntPtr]$w.hwnd) -Path $png
      # 判定：语义可操作 > 有树但无 pattern（只能看图/坐标） > 无树（必须前台档）
      $grade =
        if (-not $uia.reachable -or $uia.elements -lt 2) { "foreground-only" }
        elseif (($uia.invoke + $uia.value + $uia.toggle + $uia.selection) -eq 0) { "visual-only" }
        else { "zero-focus" }
      [void]$report.Add([pscustomobject]@{
        hwnd = $w.hwnd; app = $w.app; title = $w.title; cls = $w.cls
        dpi = $w.dpi; w = $w.w; h = $w.h
        uiaElements = $uia.elements; named = $uia.named
        invoke = $uia.invoke; value = $uia.value; toggle = $uia.toggle
        selection = $uia.selection; expand = $uia.expand; scroll = $uia.scroll
        truncated = $uia.depthCap; uiaError = $uia.error
        captureOk = if ($null -ne $shot) { $shot.ok } else { $false }
        blackRatio = if ($null -ne $shot) { $shot.blackRatio } else { 1.0 }
        grade = $grade
      })
    }
    $json = Join-Path $OutDir "matrix.json"
    $csv = Join-Path $OutDir "matrix.csv"
    $report | ConvertTo-Json -Depth 4 | Set-Content -Path $json -Encoding UTF8
    $report | Export-Csv -Path $csv -NoTypeInformation -Encoding UTF8
    $report | Format-Table app, grade, uiaElements, invoke, value, blackRatio -AutoSize
    Write-Host ""
    $zf = ($report | Where-Object { $_.grade -eq "zero-focus" }).Count
    Write-Host ("零焦点可操作 {0}/{1}；产物：{2}" -f $zf, $report.Count, $json) -ForegroundColor Cyan
  }
}
