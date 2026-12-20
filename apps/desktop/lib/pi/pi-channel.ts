"use client";

import { invoke } from "@/desktop-bridge/core";
import { listen } from "@/desktop-bridge/event";
import { subscribeWireFrames } from "@/lib/pi/wire-bus";
import type { PiHookConfig, PiResponse } from "@/lib/pi/pi-bridge";

/**
 * pi-agent 通道抽象：把"管理类请求-响应 + 自发通知订阅 + 全局中断"收口成接口。
 * - DesktopPiChannel：桌面端，走 桌面壳 invoke/event
 * - WsPiChannel：远程网页端，走 WebSocket（见 pi-ws-channel.ts）
 *
 * prompt 流式输出不走本接口：react-pi 新链路（pi-runtime/PiClientBase）经
 * 桌面桥事件行 / WS 原始行自行分流并重建 partial。piRequest 通过模块级注册表
 * （setPiChannel/getPiChannel）与具体通道解耦：运行时 provider 挂载前 set，
 * 之后所有调用原样工作在任一通道上。
 */

/** prompt 附件（用户图片 + 文档，随 prompt 下发 sidecar）。
 *  闸门在 sidecar（prompt-attachments.ts），前端在 addAttachment 时做同款前置校验 */
export type PiPromptAttachment = {
  name: string;
  mimeType: string;
  /** 图片与网页端文档：裸 base64 内联（注意请求体体积） */
  data?: string;
  /** 桌面端文档：经 Rust attachment_stage 落盘中转后的绝对路径（帧不带字节） */
  path?: string;
};

export type PiChannelStatus = {
  connected: boolean;
  error?: string;
};

/* 通知帧契约单源 pi-protocol（设计文档 §1）：与 sidecar 广播端共用 schema，
 * 本文件不再手抄镜像。插件清单载荷域内自有契约，在本地类型上以交叉保留。 */
import type {
  AutomationFiredFrame,
  AutomationRunDoneFrame,
  ContextChangedFrame,
  InboxChangedFrame,
  McpAuthResultFrame,
  PluginOpResultFrame,
  ProjectsChangedFrame,
  RunningTurn,
  SessionsChangedFrame,
  SubagentActivityItem,
  SubagentRunStatus,
} from "pi-protocol";
import { channelTimeoutMs } from "pi-protocol";

export type { SubagentRunStatus, SubagentActivityItem };

/** list_running turns 明细项：一个确定在跑的轮次（会话 + 其 prompt requestId） */
export type PiRunningTurn = RunningTurn;

/** 定时任务自发通知帧（sidecar automation 调度器钩子发出，无 id） */
export type PiAutomationFrame = AutomationFiredFrame | AutomationRunDoneFrame;

/** 会话清单变更自发通知帧（sidecar 落行/首条落盘/删除/改名/归档/截断/换目录时广播，无 id） */
export type PiSessionsChangedFrame = SessionsChangedFrame;

/** 项目实体变更自发通知帧（save/delete 后广播，无 id；各端重拉项目清单） */
export type PiProjectsChangedFrame = ProjectsChangedFrame;

/** 钩子 systemMessage 自发帧（无 id）：sidecar 在钩子输出 systemMessage 时发出，
 *  桌面端以 toast 提示；远程网关经白名单转发，远程端同样 toast。 */
export type PiHookMessageFrame = {
  type: "hook_message";
  sessionId?: string;
  threadId?: string;
  event?: string;
  hookName?: string;
  text: string;
};

/**
 * 插件耗时操作结果自发通知帧（sidecar plugins 分发 case 发出，无 id；
 * 受理 → plugin_op_accepted，完成 → plugin_op_result）。
 * 成功时携带刷新后的 plugins + marketplaces 双清单，前端 store 整包并入。
 */
export type PiPluginOpFrame = PluginOpResultFrame & {
  plugins?: import("@/lib/pi/pi-bridge").PiPluginEntry[];
  marketplaces?: import("@/lib/pi/pi-bridge").PiMarketplaceEntry[];
  workspaceCwd?: string | null;
};

/**
 * MCP OAuth 授权结果自发通知帧（sidecar handlers/mcp.ts 发出，无 id；
 * 受理 → mcp_auth_started 应答，完成 → mcp_auth_result）。
 * 成功时携带刷新后的 MCP 清单（servers/pluginServers/workspaceCwd/diagnostics），
 * 设置页据此整包并入镜像，不必再拉一轮。
 */
export type PiMcpAuthFrame = McpAuthResultFrame & {
  servers?: import("@/lib/pi/pi-bridge").PiMcpServerEntry[];
  pluginServers?: import("@/lib/pi/pi-bridge").PiMcpServerEntry[];
  workspaceCwd?: string | null;
  diagnostics?: string[];
};

/** 上下文读数变化自发通知帧（sidecar 轮次收尾点现算推送，无 id，盖事件
 *  水印；设计文档 §7——桌面占用环经 pi-context 镜像直更，缺口回拉 context_info）。 */
export type PiContextChangedFrame = ContextChangedFrame;

/**
 * 设计主题推送帧族（无 id 自发通知，见 handlers/design-md.ts push）：
 * - design_themes：save/delete 后的新清单（发起方另有带 id 应答，双收幂等）
 * - design_theme_set：set 选中后的线程新值；改名重映射/删除收口波及的驻留
 *   线程也逐线程推此帧。他窗胶囊与远程连接据此直更。
 */
export type PiDesignThemesPushFrame = import("@/lib/pi/pi-bridge").PiDesignThemesResponse;
export type PiDesignThemeSetPushFrame = {
  type: "design_theme_set";
  threadId: string;
  sessionId: string;
  theme: import("@/lib/pi/pi-bridge").PiThemeRef | null;
};
export type PiDesignThemePush = PiDesignThemesPushFrame | PiDesignThemeSetPushFrame;

export interface PiChannel {
  readonly kind: "desktop" | "ws";
  /** 管理类请求-响应；id 注入由实现负责（桌面壳侧 Rust 注入，WS 侧 JS 注入） */
  request(payload: Record<string, unknown>, timeoutMs?: number): Promise<PiResponse>;
  /**
   * 能力可选（与 listRunning 成对）：订阅"会话 turn 起止"事件流。
   * cb(sessionId, active)；sessionId = null 表示事件源失效（后端重启等），
   * 订阅方应清空集合并用 listRunning 重新水合。返回退订函数。
   * 时序契约：监听登记本身可能是异步的（桌面壳 listen 返回 Promise）。注册
   * 窗口里广播的 turn_changed 会永久丢失，而种子无法替它兜底（种子早于事件
   * 时就看不到），所以订阅方必须先 await 返回的退订函数就绪、再发起 listRunning
   * 种子——sidecar 对 turn_changed 与 list_running 响应按 stdout 全序写出，
   * "先订阅、后种子、种子只并入不清除"即可无漏合并。
   * 微信/系统 app 等推送型通道不实现，侧边栏运行指示降级为框架自带的
   * 仅挂载线程 isRunning。
   */
  subscribeTurns?(
    cb: (sessionId: string | null, active: boolean) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（与 subscribeTurns 同款无 id 通道）：订阅子代理活动通知行
   * （subagent_activity：delegate 的思考/正文增量、工具起止、轮次、结算终态）。
   * cb(delegationId, item)。WS 通道暂缺（网关不转发无 id 自发行）→ 缺省即降级：
   * 消息行绑定走 prompt 流 data-subagentDelegation、面板 tab 走快照补水合。
   */
  subscribeSubagentActivity?(
    cb: (delegationId: string, item: SubagentActivityItem) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅定时任务通知帧
   * （automation_fired / automation_run_done，见 PiAutomationFrame）。
   * WS 通道经网关白名单转发（remote.rs broadcast_notification）。
   */
  subscribeAutomationEvents?(
    cb: (frame: PiAutomationFrame) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅 Inbox 计数变更帧
   * （inbox_changed，见 docs/agent-inbox.md §6.2）。只带 counts 与 itemId，
   * 正文仍走 list_inbox 拉取。
   */
  subscribeInboxChanged?(
    cb: (frame: InboxChangedFrame) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅插件耗时操作结果帧
   * （plugin_op_result，见 PiPluginOpFrame）。
   * WS 通道经网关白名单转发（remote.rs broadcast_notification）。
   */
  subscribePluginOps?(
    cb: (frame: PiPluginOpFrame) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅上下文读数推送帧
   * （context_changed，见 PiContextChangedFrame，设计文档 §7）。
   * sidecar 轮次收尾点推送，桌面占用环镜像直更；WS 通道经网关
   * 白名单转发（remote.rs broadcast_notification）。
   */
  subscribeContextChanges?(
    cb: (frame: PiContextChangedFrame) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅设计主题推送帧
   * （design_themes / design_theme_set，见 PiDesignThemePush）。管理页
   * save/delete 与胶囊 set 后 sidecar 自发；他窗清单/胶囊与远程连接
   * 据此直更（remote.rs 白名单转发）。
   */
  subscribeDesignThemes?(
    cb: (frame: PiDesignThemePush) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅会话清单变更帧
   * （sessions_changed，见 PiSessionsChangedFrame）：任一端（移动/网页/桌面）
   * 建会话、首条消息落盘、删除、改名、归档、截断、换目录时 sidecar 广播。
   * cb(null) = 事件源失效（桌面壳 pi-exit / WS 重连），订阅方应重拉清单一次
   * 兜底断档期的变化。WS 通道经网关白名单转发（remote.rs broadcast_notification）。
   */
  subscribeSessionsChanged?(
    cb: (frame: PiSessionsChangedFrame | null) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅项目实体变更帧
   * （projects_changed，见 PiProjectsChangedFrame）：任一端改名/换图标/改目录/
   * 归档项目后 sidecar 广播，各端重拉项目注册表。WS 通道经网关白名单转发。
   */
  subscribeProjectsChanged?(
    cb: (frame: PiProjectsChangedFrame | null) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（无 id 自发通知）：订阅钩子配置变更（hooks_changed）。
   * sidecar 收到 set_hooks 落库后广播；多窗口镜像据此直更，避免用旧列表
   * 全量覆盖。远程端被 REMOTE_DENIED_TYPES 拦截，WS 通道不实现。
   */
  subscribeHooksChanged?(
    cb: (hooks: PiHookConfig[]) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（无 id 自发通知）：订阅钩子 systemMessage（hook_message）。
   * sidecar 入口把钩子输出的 systemMessage 转成该帧；桌面端/远程端 toast 展示。
   */
  subscribeHookMessages?(
    cb: (frame: PiHookMessageFrame) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅 MCP OAuth 授权结果帧
   * （mcp_auth_result，见 PiMcpAuthFrame）：受理应答 mcp_auth_started 只交授权
   * 链接，等用户在浏览器批准（可达数分钟）的结果经本帧回流；成功时携带刷新后的
   * MCP 清单。WS 通道经网关白名单转发（remote.rs broadcast_notification）。
   */
  subscribeMcpAuth?(
    cb: (frame: PiMcpAuthFrame) => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（同款无 id 自发通知通道）：订阅 sidecar 换代广播
   * （pi_restarted，见 pi-protocol notifications.ts）。dev 热重启/崩溃重启后
   * 旧实例的 running 表清零、在跑轮次没有 agent_end 收尾，订阅方收到即对在跑
   * 线程拉快照对账归位。WS 通道经网关白名单转发（remote.rs broadcast_notification）。
   */
  subscribeSidecarRestart?(
    cb: () => void,
  ): (() => void) | Promise<() => void>;
  /**
   * 能力可选（与 subscribeTurns 成对）：当前正在跑 turn 的会话 id 种子清单 */
  listRunning?(): Promise<string[]>;
  /**
   * 能力可选（随 listRunning）：在跑轮次的 {sessionId, requestId} 明细。
   * 运行态事实源（sidecar activeTurns）经此透出请求 id——webview 存储被清/
   * 配额连带导致在飞流登记丢失时，前端据此重建登记并按 requestId attach，
   * 刷新续流不再依赖 sessionStorage 存活。旧后端应答缺 turns 时返回空清单
   * （登记重建降级为仅 localStorage 镜像/最近会话兜底）。
   */
  listRunningTurns?(): Promise<PiRunningTurn[]>;
  /** 中断指定线程的活跃 turn 与其排队消息（缺省 = 全局兜底，停掉一切） */
  abort(threadId?: string): Promise<void>;
  close?(): void;
  /** WS 通道连接状态回调；桌面通道恒连接，可不实现 */
  onStatusChange?(cb: (s: PiChannelStatus) => void): () => void;
}

// ---------- 模块级注册表 ----------

let current: PiChannel | null = null;

/** 通道注册变化监听：setPiChannel 时同步回调（含置 null 的注销）。
 *  给"随通道装配"的常驻订阅器用（见 pi-sessions-sync），免除首帧
 *  子组件 effect 早于父组件 setPiChannel 的时序竞态。 */
type ChannelListener = (ch: PiChannel | null) => void;
const channelListeners = new Set<ChannelListener>();

/**
 * DesktopPiChannel 订阅的宿主判断：没有 window（bun 测试 / SSR）放行；
 * 有 window 时以 Electron preload 注入的 __KOVA_DESKTOP__ 标记为准——
 * 纯浏览器（直接开 localhost）没有桌面试传输，订阅空转，
 * 否则启动期每个订阅方都会换来一条 "kovaHost missing" 警告。
 * 不做进 wire-bus：那里被测试直接经 mock listen 驱动，加宿主门会误伤。
 */
export function desktopChannelAvailable(): boolean {
  if (typeof window === "undefined") return true;
  return "__KOVA_DESKTOP__" in window;
}

function desktopSubscribe<T>(
  types: string[],
  handle: (frame: T) => void,
): Promise<() => void> {
  if (!desktopChannelAvailable()) return Promise.resolve(() => {});
  return subscribeWireFrames<T>(types, handle);
}

export function addPiChannelListener(cb: ChannelListener): () => void {
  channelListeners.add(cb);
  return () => channelListeners.delete(cb);
}

export function setPiChannel(ch: PiChannel | null) {
  current = ch;
  for (const cb of [...channelListeners]) cb(ch);
}

/** 只读探测当前注册通道（无兜底副作用）：供卸载延迟销毁判断"注册表还是不是我" */
export function peekPiChannel(): PiChannel | null {
  return current;
}

export function getPiChannel(): PiChannel {
  // 兜底：未注册时惰性创建 桌面通道（保持桌面端现网行为）；惰性创建同样
  // 是"通道注册"事件，经 setPiChannel 同步喂给变化监听（见 pi-sessions-sync）
  if (!current) {
    const ch = new DesktopPiChannel();
    setPiChannel(ch);
    return ch;
  }
  return current;
}

// ---------- 桌面通道 ----------

export class DesktopPiChannel implements PiChannel {
  readonly kind = "desktop" as const;

  async request(
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<PiResponse> {
    // 纯浏览器（Next dev / dev-preview / 远程网页）没有桌面宿主：直接失败，
    // 不要走 15s 超时。否则页面里任何残留的订阅/请求都会在控制台报
    // "pi-agent request timed out"，把「没接宿主」伪装成「sidecar 超时」。
    if (!desktopChannelAvailable()) {
      throw new Error("pi-agent unavailable: not running inside the Kova desktop shell");
    }
    // 超时预算取自协议表（pi-protocol/timeouts）：慢命令（MCP 握手/授权受理/优化）
    // 的侧车侧上限远大于默认 15s，调用方写短的（或压根不写）都会被抬到预算——
    // 压住它只会让这一层白报超时、侧车继续跑（"全应用假死"的观感来源）。
    const type = typeof payload?.type === "string" ? payload.type : "";
    const budget = channelTimeoutMs(type);
    const waitMs = Math.max(timeoutMs ?? 0, budget);
    if (timeoutMs !== undefined && timeoutMs < budget) {
      console.warn(
        `[pi-channel] ${type || "<no type>"} 的显式超时 ${timeoutMs}ms 低于预算 ${budget}ms，已抬到预算`,
      );
    }
    // waitMs 一并透传主进程：配对等待在那一层，预算必须一致（主进程再 +slack
    // 让渲染层先落定、拿到侧车的明确原因）
    const invokePromise = invoke<string>("pi_request", { payload, timeoutMs: waitMs }).then(
      (line) => JSON.parse(line) as PiResponse,
    );
    return Promise.race([
      invokePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("pi-agent request timed out")), waitMs),
      ),
    ]);
  }

  async abort(threadId?: string) {
    await invoke("pi_abort", { threadId }).catch(() => {});
  }

  async listRunning(): Promise<string[]> {
    const res = await this.request({ type: "list_running" });
    return res.type === "running" ? res.sessionIds : [];
  }

  async listRunningTurns(): Promise<PiRunningTurn[]> {
    const res = await this.request({ type: "list_running" });
    // 旧 sidecar 应答无 turns 字段：空清单 = 登记重建能力自动缺位
    const turns = res.type === "running" ? (res as { turns?: unknown }).turns : undefined;
    if (!Array.isArray(turns)) return [];
    return turns.filter(
      (t): t is PiRunningTurn =>
        !!t &&
        typeof (t as PiRunningTurn).sessionId === "string" &&
        typeof (t as PiRunningTurn).requestId === "string",
    );
  }

  /**
   * turn_changed 是 sidecar 自发通知行（无 id，不进请求配对，Rust 原样
   * 广播）；pi-exit 转成 (null,false)"事件源失效"信号，
   * 订阅方清空并重新水合（sidecar 重启后活跃轮次必然为空）。
   * async：两个 listen() 登记都就绪后才 resolve 退订函数——订阅方据此
   * "await 订阅 → 发种子"，杜绝登记窗口丢事件（见 PiChannel.subscribeTurns）。
   */
  async subscribeTurns(
    cb: (sessionId: string | null, active: boolean) => void,
  ): Promise<() => void> {
    if (!desktopChannelAvailable()) return () => {};
    const [unlistenBatch, unlistenExit] = await Promise.all([
      subscribeWireFrames<{ sessionId?: string; active?: boolean }>(
        ["turn_changed"],
        (parsed) => {
          if (typeof parsed.sessionId === "string") {
            cb(parsed.sessionId, parsed.active === true);
          }
        },
      ),
      listen("pi-exit", () => cb(null, false)),
    ]);
    return () => {
      unlistenBatch();
      unlistenExit();
    };
  }

  /**
   * subagent_activity 自发通知行（无 id，Rust 原样广播）：前缀预筛 + 逐行解析，
   * 与 subscribeTurns 同款热路径优化（token 级增量频率高，非活动行不 JSON.parse）。
   */
  async subscribeSubagentActivity(
    cb: (delegationId: string, item: SubagentActivityItem) => void,
  ): Promise<() => void> {
    return desktopSubscribe<{ delegationId?: string; item?: SubagentActivityItem }>(
      ["subagent_activity"],
      (parsed) => {
        if (typeof parsed.delegationId === "string" && parsed.item) {
          cb(parsed.delegationId, parsed.item);
        }
      },
    );
  }

  /**
   * automation_fired / automation_run_done 自发通知帧（无 id，Rust 原样广播）：
   * 与 subscribeSubagentActivity 同款前缀预筛（触发频率低，但热路径原则一致）。
   */
  async subscribeAutomationEvents(
    cb: (frame: PiAutomationFrame) => void,
  ): Promise<() => void> {
    return desktopSubscribe<PiAutomationFrame>(
      ["automation_fired", "automation_run_done"],
      (parsed) => {
        if (
          (parsed?.type === "automation_fired" || parsed?.type === "automation_run_done") &&
          typeof parsed.taskId === "string"
        ) {
          cb(parsed);
        }
      },
    );
  }

  /** inbox_changed 自发通知帧（无 id）：只带 counts，前端据此更新徽标并防抖重拉 */
  async subscribeInboxChanged(
    cb: (frame: InboxChangedFrame) => void,
  ): Promise<() => void> {
    return desktopSubscribe<InboxChangedFrame>(["inbox_changed"], (parsed) => {
      if (parsed?.type === "inbox_changed" && parsed.counts) cb(parsed);
    });
  }

  /**
   * plugin_op_result 自发通知帧（无 id，Rust 原样广播）：同款前缀预筛。
   * 插件市场的添加/刷新/安装均为耗时操作，受理后据此收敛。
   */
  async subscribePluginOps(cb: (frame: PiPluginOpFrame) => void): Promise<() => void> {
    return desktopSubscribe<PiPluginOpFrame>(["plugin_op_result"], (parsed) => {
      if (parsed?.type === "plugin_op_result" && typeof parsed.opId === "string") {
        cb(parsed);
      }
    });
  }

  /**
   * mcp_auth_result 自发通知帧（无 id，宿主原样广播）：同款前缀预筛。
   * MCP OAuth 授权在浏览器里批准可达数分钟，受理应答只给授权链接，
   * 最终结果与刷新后的清单在此收敛。
   */
  async subscribeMcpAuth(cb: (frame: PiMcpAuthFrame) => void): Promise<() => void> {
    return desktopSubscribe<PiMcpAuthFrame>(["mcp_auth_result"], (parsed) => {
      if (parsed?.type === "mcp_auth_result" && typeof parsed.name === "string") {
        cb(parsed);
      }
    });
  }

  /**
   * context_changed 自发通知帧（无 id，Rust 原样广播）：同款前缀预筛。
   * 轮次收尾点每会话一条（低频），pi-context 镜像据此直更占用环。
   */
  async subscribeContextChanges(
    cb: (frame: PiContextChangedFrame) => void,
  ): Promise<() => void> {
    return desktopSubscribe<PiContextChangedFrame>(["context_changed"], (parsed) => {
      if (parsed?.type === "context_changed" && typeof parsed.sessionId === "string") {
        cb(parsed);
      }
    });
  }

  /**
   * design_themes / design_theme_set 自发通知帧（无 id，Rust 原样广播）：
   * 同款前缀预筛。带 id 的应答帧以 {"id": 开头，不会误入（前缀不同）。
   */
  async subscribeDesignThemes(cb: (frame: PiDesignThemePush) => void): Promise<() => void> {
    return desktopSubscribe<PiDesignThemePush>(
      ["design_themes", "design_theme_set"],
      (parsed) => {
        if (
          parsed?.type === "design_themes"
            ? Array.isArray((parsed as { entries?: unknown }).entries)
            : parsed?.type === "design_theme_set" && typeof parsed.threadId === "string"
        ) {
          cb(parsed);
        }
      },
    );
  }

  /**
   * sessions_changed 自发通知帧（无 id，Rust 原样广播进 pi-chunk-batch）：同款
   * 前缀预筛。清单变更低频，但热路径原则一致。pi-exit 转成 cb(null)"事件源
   * 失效"：订阅方重拉一次清单兜底（sidecar 重启后清单可能与本地快照脱节）。
   */
  async subscribeSessionsChanged(
    cb: (frame: PiSessionsChangedFrame | null) => void,
  ): Promise<() => void> {
    if (!desktopChannelAvailable()) return () => {};
    const [unlistenBatch, unlistenExit] = await Promise.all([
      subscribeWireFrames<PiSessionsChangedFrame>(["sessions_changed"], (parsed) => {
        if (parsed?.type === "sessions_changed" && typeof parsed.sessionId === "string") {
          cb(parsed);
        }
      }),
      listen("pi-exit", () => cb(null)),
    ]);
    return () => {
      unlistenBatch();
      unlistenExit();
    };
  }

  /**
   * projects_changed 自发通知帧：同款前缀预筛。pi-exit → cb(null)，订阅方
   * 重拉一次项目注册表兜底（sidecar 重启后项目清单可能与本地快照脱节）。
   */
  async subscribeProjectsChanged(
    cb: (frame: PiProjectsChangedFrame | null) => void,
  ): Promise<() => void> {
    if (!desktopChannelAvailable()) return () => {};
    const [unlistenBatch, unlistenExit] = await Promise.all([
      subscribeWireFrames<PiProjectsChangedFrame>(["projects_changed"], (parsed) => {
        if (parsed?.type === "projects_changed") cb(parsed);
      }),
      listen("pi-exit", () => cb(null)),
    ]);
    return () => {
      unlistenBatch();
      unlistenExit();
    };
  }

  /** hooks_changed 自发通知帧：set_hooks 落库后广播，多窗口镜像直更。 */
  async subscribeHooksChanged(cb: (hooks: PiHookConfig[]) => void): Promise<() => void> {
    return desktopSubscribe<{ type: "hooks_changed"; hooks?: PiHookConfig[] }>(
      ["hooks_changed"],
      (parsed) => {
        if (parsed?.type === "hooks_changed" && Array.isArray(parsed.hooks)) {
          cb(parsed.hooks);
        }
      },
    );
  }

  /** hook_message 自发通知帧：钩子 systemMessage → 全局 toast。 */
  async subscribeHookMessages(cb: (frame: PiHookMessageFrame) => void): Promise<() => void> {
    return desktopSubscribe<PiHookMessageFrame>(["hook_message"], (parsed) => {
      if (parsed?.type === "hook_message" && typeof parsed.text === "string") {
        cb(parsed);
      }
    });
  }
}
