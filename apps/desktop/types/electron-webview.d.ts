/**
 * Electron `<webview>` 的 JSX 类型声明（主窗口 webPreferences.webviewTag=true）。
 *
 * 面板内置浏览器走 `<webview>`（DOM 嵌入渲染，对齐参考实现的内置浏览器）：
 * guest 的 webContents 由主进程经 did-attach 上报的 id 绑定驱动
 * （apps/electron/main/browser.ts 的 browser_bind_guest），渲染端只用到下面
 * 这些属性与方法。只声明用得到的部分——Electron 的完整 webview API 面很大，
 * 照抄一遍只会让类型漂移没人维护。
 */
import type { DetailedHTMLProps, HTMLAttributes } from "react";

/** `<webview>` 元素实例（自定义元素，方法由 Electron 注入到原型） */
export interface ElectronWebviewElement extends HTMLElement {
  src: string;
  /** 导航到 url；返回 Promise（失败 reject 一个 Error） */
  loadURL(url: string, options?: Record<string, unknown>): Promise<void>;
  /** 当前页 url（未加载时为空串） */
  getURL(): string;
  reload(): void;
  /** guest 的 webContents id（did-attach 后才有；用于主进程绑定） */
  getWebContentsId(): number;
  /** 引擎历史（Electron webview API；主进程侧对应 wc.navigationHistory） */
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  /** 页内查找：返回 requestId；结果经 found-in-page 事件回 */ 
  findInPage(text: string, options?: { forward?: boolean; findNext?: boolean }): number;
  stopFindInPage(action: "clearSelection" | "keepSelection" | "activateSelection"): void;
  /** 页面缩放（per-origin，由 Chromium 自己记住） */
  setZoomFactor(factor: number): void;
  getZoomFactor(): number;
  /** 调起系统打印对话框；返回 Promise（渲染进程侧异步完成，失败 reject） */
  print(options?: {
    silent?: boolean;
    printBackground?: boolean;
    deviceName?: string;
    color?: boolean;
    margins?: {
      marginType?: "default" | "none" | "printableArea" | "custom";
      top?: number;
      bottom?: number;
      left?: number;
      right?: number;
    };
    landscape?: boolean;
    scaleFactor?: number;
    pagesPerSheet?: number;
    collate?: boolean;
    copies?: number;
    pageRanges?: { from: number; to: number }[];
    header?: string;
    footer?: string;
    pageSize?:
      | "A3"
      | "A4"
      | "A5"
      | "Legal"
      | "Letter"
      | "Tabloid"
      | { width: number; height: number };
  }): Promise<void>;
  /** 截图（当前页面可见区域）；返回带 toDataURL 的 NativeImage */
  capturePage(rect?: { x: number; y: number; width: number; height: number }): Promise<{
    toDataURL(): string;
    isEmpty(): boolean;
  }>;
}

type WebviewProps = DetailedHTMLProps<
  HTMLAttributes<ElectronWebviewElement>,
  ElectronWebviewElement
> & {
  src?: string;
  partition?: string;
  /** Electron 的布尔属性以字符串存在（"true"） */
  allowpopups?: string;
  /** guest 的 webPreferences 覆写，形如 "contextIsolation=yes,sandbox=yes" */
  webpreferences?: string;
  useragent?: string;
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      webview: WebviewProps;
    }
  }
}
