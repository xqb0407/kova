// 电脑控制 M0 探针（macOS）——零焦点可行性验证
//
// 量三件事：
//   1) 不抢焦点地「看见」：AX 树 + ScreenCaptureKit 单窗抓图（含被遮挡窗口）；
//   2) 不抢焦点地「操作」：AXPress / AXSetAttributeValue；
//   3) 不抢系统光标的坐标点击：CGEventPostToPid（这一条必须实测，读全局鼠标
//      位置的应用会失效，失效就记为失败，不糊弄）。
//
// 编译（macOS 14+，需 Xcode 命令行工具）：
//   swiftc -O probe.swift -o probe \
//     -framework ApplicationServices -framework ScreenCaptureKit \
//     -framework CoreGraphics -framework AppKit
//
// 前置授权：系统设置 → 隐私与安全性 → 辅助功能（AX）、屏幕录制（SCK）。
//
// 用法：
//   ./probe list
//   ./probe shot   <windowId>
//   ./probe tree   <pid>
//   ./probe act    <pid> <角色> <名称>      # 例：./probe act 1234 AXButton 保存
//   ./probe click  <pid> <x> <y>            # CGEventPostToPid，不动系统光标
//   ./probe matrix                          # 产出 matrix.json / matrix.csv
//
// 纪律：act/click 只做单次、显式指定的操作；不做批量试探。

import Foundation
import ApplicationServices
import ScreenCaptureKit
import CoreGraphics
import AppKit

// ---------------------------------------------------------------- 基础

func axAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, name as CFString, &v)
    return err == .success ? (v as AnyObject?) : nil
}

func axString(_ el: AXUIElement, _ name: String) -> String {
    return (axAttr(el, name) as? String) ?? ""
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    return (axAttr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success, let arr = names as? [String] else { return [] }
    return arr
}

func axValueSettable(_ el: AXUIElement) -> Bool {
    var ok: DarwinBoolean = false
    let err = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &ok)
    return err == .success && ok.boolValue
}

// ---------------------------------------------------------------- 窗口枚举

struct WinInfo {
    let id: CGWindowID
    let pid: pid_t
    let app: String
    let title: String
    let layer: Int
    let rect: CGRect
}

func listWindows() -> [WinInfo] {
    let opts: CGWindowListOption = [.optionAll]
    guard let raw = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return [] }
    var out: [WinInfo] = []
    for w in raw {
        guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0 else { continue }
        guard let pid = w[kCGWindowOwnerPID as String] as? Int32 else { continue }
        guard let id = w[kCGWindowNumber as String] as? UInt32 else { continue }
        guard let bounds = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let rect = CGRect(x: bounds["X"] as? CGFloat ?? 0, y: bounds["Y"] as? CGFloat ?? 0,
                          width: bounds["Width"] as? CGFloat ?? 0, height: bounds["Height"] as? CGFloat ?? 0)
        if rect.width < 80 || rect.height < 40 { continue }
        let app = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (w[kCGWindowName as String] as? String) ?? ""
        if title.isEmpty && app.isEmpty { continue }
        out.append(WinInfo(id: id, pid: pid, app: app, title: title, layer: layer, rect: rect))
    }
    return out
}

// ---------------------------------------------------------------- AX 统计

struct AxStats {
    var nodes = 0
    var pressable = 0
    var settable = 0
    var actions: Set<String> = []
    var truncated = false
    var trusted = false
}

func walkAx(pid: pid_t, limit: Int) -> AxStats {
    var stats = AxStats()
    stats.trusted = AXIsProcessTrusted()
    if !stats.trusted { return stats }
    let app = AXUIElementCreateApplication(pid)
    var queue: [(AXUIElement, Int)] = [(app, 0)]
    var head = 0
    while head < queue.count {
        if stats.nodes >= limit { stats.truncated = true; break }
        let (el, depth) = queue[head]; head += 1
        stats.nodes += 1
        let acts = axActions(el)
        if !acts.isEmpty { stats.actions.formUnion(acts); stats.pressable += acts.contains(kAXPressAction as String) ? 1 : 0 }
        if axValueSettable(el) { stats.settable += 1 }
        if depth < 12 {
            for c in axChildren(el) { queue.append((c, depth + 1)) }
        }
    }
    return stats
}

// ---------------------------------------------------------------- 抓图

func savePng(_ img: CGImage, _ path: String) -> Bool {
    let url = URL(fileURLWithPath: path)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else { return false }
    CGImageDestinationAddImage(dest, img, nil)
    return CGImageDestinationFinalize(dest)
}

/// ScreenCaptureKit 单窗抓图：desktop-independent window filter，不含光标、
/// 不含阴影；被遮挡的窗口同样能拍到（这是"面板投屏"的关键前提）。
func captureWindowSCK(id: CGWindowID) -> CGImage? {
    guard #available(macOS 14.0, *) else { return nil }
    var result: CGImage?
    let sem = DispatchSemaphore(value: 0)
    Task {
        defer { sem.signal() }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let win = content.windows.first(where: { $0.windowID == id }) else { return }
            let filter = SCContentFilter(desktopIndependentWindow: win)
            let cfg = SCStreamConfiguration()
            cfg.width = Int(win.frame.width * 2)
            cfg.height = Int(win.frame.height * 2)
            cfg.showsCursor = false
            cfg.ignoreShadowsSingleWindow = true
            result = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        } catch {
            FileHandle.standardError.write("[sck] \(error)\n".data(using: .utf8)!)
        }
    }
    _ = sem.wait(timeout: .now() + 10)
    return result
}

/// 兜底：screencapture 按窗口 id 抓图（SCK 失败时用；语义上同样是单窗）
func captureWindowFallback(id: CGWindowID, out: String) -> Bool {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    p.arguments = ["-x", "-o", "-l", String(id), out]
    do { try p.run(); p.waitUntilExit(); return p.terminationStatus == 0 } catch { return false }
}

/// 黑屏判定：均匀采样（CGImage 直接读 dataProvider 太重，这里缩到 24x24 再看）
func blackRatio(_ img: CGImage) -> Double {
    let w = 24, h = 24
    var buf = [UInt8](repeating: 0, count: w * h * 4)
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: &buf, width: w, height: h, bitsPerComponent: 8,
                              bytesPerRow: w * 4, space: cs,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 1.0 }
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    var dark = 0
    for i in stride(from: 0, to: buf.count, by: 4) {
        if buf[i] < 8 && buf[i + 1] < 8 && buf[i + 2] < 8 { dark += 1 }
    }
    return Double(dark) / Double(w * h)
}

// ---------------------------------------------------------------- 操作

func findElement(pid: pid_t, role: String, name: String, limit: Int = 4000) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    var queue: [(AXUIElement, Int)] = [(app, 0)]
    var head = 0
    var visited = 0
    while head < queue.count && visited < limit {
        let (el, depth) = queue[head]; head += 1; visited += 1
        let r = axString(el, kAXRoleAttribute)
        let t = axString(el, kAXTitleAttribute)
        let d = axString(el, kAXDescriptionAttribute)
        if (role.isEmpty || r == role) && (name.isEmpty || t == name || d == name) { return el }
        if depth < 14 { for c in axChildren(el) { queue.append((c, depth + 1)) } }
    }
    return nil
}

func doPress(pid: pid_t, role: String, name: String) {
    guard AXIsProcessTrusted() else {
        print("辅助功能未授权：系统设置 → 隐私与安全性 → 辅助功能")
        exit(2)
    }
    guard let el = findElement(pid: pid, role: role, name: name) else {
        print("未找到元素（role=\(role), name=\(name)）")
        exit(1)
    }
    let acts = axActions(el)
    print("目标 actions=\(acts)")
    if acts.contains(kAXPressAction as String) {
        let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
        print(err == .success ? "AXPress ok（零焦点）" : "AXPress 失败：\(err.rawValue)")
    } else if axValueSettable(el) {
        let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, name as CFTypeRef)
        print(err == .success ? "SetValue ok（零焦点）" : "SetValue 失败：\(err.rawValue)")
    } else {
        print("该元素无 AXPress 且 Value 不可写 → 零焦点档无法操作，需要 CGEventPostToPid 或前台档")
    }
}

/// 坐标点击：投递到指定进程的事件队列，不动系统光标（需实测覆盖率）
func doPostClick(pid: pid_t, x: CGFloat, y: CGFloat) {
    let pt = CGPoint(x: x, y: y)
    guard let src = CGEventSource(stateID: .hidSystemState) else { print("事件源创建失败"); exit(1) }
    let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)
    let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
    let before = CGEvent(source: nil)?.location ?? .zero
    down?.postToPid(pid)
    usleep(40_000)
    up?.postToPid(pid)
    usleep(120_000)
    let after = CGEvent(source: nil)?.location ?? .zero
    print("已 postToPid \(pt)；系统光标 before=\(before) after=\(after)")
    if before == after { print("→ 系统光标未移动：零焦点成立") }
    else { print("→ 系统光标被移动：该路径不能用于面板投屏") }
}

// ---------------------------------------------------------------- 入口

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : "list"

switch cmd {
case "list":
    let wins = listWindows()
    for w in wins.prefix(40) {
        print(String(format: "%-8u pid=%-6d %-24s %@  (%.0f,%.0f %.0fx%.0f)",
                     w.id, w.pid, (w.app as NSString).utf8String!, w.title,
                     w.rect.origin.x, w.rect.origin.y, w.rect.width, w.rect.height))
    }
    print("共 \(wins.count) 个候选窗口；辅助功能授权=\(AXIsProcessTrusted())")

case "shot":
    guard args.count > 2, let id = UInt32(args[2]) else { print("用法：probe shot <windowId>"); exit(1) }
    let out = FileManager.default.currentDirectoryPath + "/win-\(id).png"
    if let img = captureWindowSCK(id: id) {
        _ = savePng(img, out)
        print("SCK 抓图 ok：\(out) \(img.width)x\(img.height) 黑屏占比=\(blackRatio(img))")
    } else if captureWindowFallback(id: id, out: out) {
        print("SCK 失败，screencapture 兜底 ok：\(out)")
    } else {
        print("抓图失败：确认已授权屏幕录制（系统设置 → 隐私与安全性）")
        exit(1)
    }

case "tree":
    guard args.count > 2, let pid = Int32(args[2]) else { print("用法：probe tree <pid>"); exit(1) }
    let s = walkAx(pid: pid, limit: 800)
    print("节点=\(s.nodes) 可按=\(s.pressable) 可写值=\(s.settable) 截断=\(s.truncated) 授权=\(s.trusted)")
    print("actions=\(s.actions.sorted().joined(separator: ","))")

case "act":
    guard args.count > 4, let pid = Int32(args[2]) else { print("用法：probe act <pid> <role> <name>"); exit(1) }
    doPress(pid: pid, role: args[3], name: args[4])

case "click":
    guard args.count > 4, let pid = Int32(args[2]), let x = Double(args[3]), let y = Double(args[4]) else {
        print("用法：probe click <pid> <x> <y>"); exit(1)
    }
    doPostClick(pid: pid, x: CGFloat(x), y: CGFloat(y))

case "matrix":
    let wins = listWindows()
    var rows: [String] = ["app,title,pid,windowId,nodes,pressable,settable,captureOk,blackRatio,grade"]
    var zeroFocus = 0
    for w in wins.prefix(12) {
        let s = walkAx(pid: w.pid, limit: 600)
        var capOk = false
        var black = 1.0
        if let img = captureWindowSCK(id: w.id) { capOk = true; black = blackRatio(img) }
        let grade: String
        if s.nodes < 2 { grade = "foreground-only" }
        else if s.pressable + s.settable == 0 { grade = "visual-only" }
        else { grade = "zero-focus"; zeroFocus += 1 }
        let esc = { (v: String) in v.replacingOccurrences(of: ",", with: " ") }
        rows.append("\(esc(w.app)),\(esc(w.title)),\(w.pid),\(w.id),\(s.nodes),\(s.pressable),\(s.settable),\(capOk),\(String(format: "%.3f", black)),\(grade)")
        print("[\(grade)] \(w.app) — \(w.title) nodes=\(s.nodes) press=\(s.pressable) set=\(s.settable) cap=\(capOk) black=\(String(format: "%.2f", black))")
    }
    let path = FileManager.default.currentDirectoryPath + "/matrix.csv"
    try? rows.joined(separator: "\n").write(toFile: path, atomically: true, encoding: .utf8)
    print("零焦点可操作 \(zeroFocus)/\(min(wins.count, 12))；矩阵写入 \(path)")

default:
    print("未知动作：\(cmd)（list/shot/tree/act/click/matrix）")
    exit(1)
}
