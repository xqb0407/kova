/**
 * 命令注册总装：一个 ipcMain.handle 收全部渲染层 invoke（对齐旧桌面壳
 * generate_handler 清单）。命令名、参数名（camelCase）、错误字符串与 Rust 版一致。
 */
import { register, makeChannelPusher, isChannelArg, setWatchedSessions, type CmdCtx } from "./ipc";
import { setupStoreCommands } from "./store";
import { setupTerminalActionCommands } from "./terminal-actions";
import { setupLoggingCommands } from "./logging";
import { setupFsCommands } from "./fs-cmds";
import { setupEditorsCommands } from "./editors";
import { setupLibraryCommands } from "./library-cmds";
import { ensureLibraryRoot } from "./library";
import { ensureTaskWorkspaceRoot, recoverTaskWorkspaceMigrate } from "./task-workspace-root";
import { startLibraryWatch } from "./library-watch";
import { setupNotifyCommands } from "./notify";
import { setupWebhookCommands } from "./webhook";
import { setupTriggerCommands } from "./trigger-commands";
import { setupAboutCommands } from "./about";
import { setupGpuCommands } from "./gpu";
import { setupAppearanceCommands } from "./appearance";
import { setupBridgeCommands } from "./bridge";
import { setupResourceCommands } from "./resource";
import { setupPetWindowCommands } from "./pet-window";
import { setupGitCommands } from "./git";
import { setupWorktreeCommands, worktreesStartupSweep } from "./worktrees";
import { setupBrowserCommands } from "./browser";
import { setupRemoteCommands } from "./remote";
import { setupSshCommands } from "./ssh";
import { setupWslCommands } from "./wsl";
import { setupTunnelCommands } from "./tunnel";
import { setupBackupCommands } from "./backup";
import { setupUpdateCommands } from "./update";
import { setupShareCommands } from "./share";
import { setupUhpCommands } from "./uhp";
import { setupImCommands } from "./im/im-commands";
import { setupInboxConnectorCommands } from "./inbox-connectors";
import { setupVoiceCommands } from "./voice/ipc";
import { setupComputerCommands } from "./computer";
import { setupThemeAgentCommands } from "./theme-agent";
import { setupQuitCommands } from "./quit";
import { setImRouterTap, setImSessionInterest } from "./pi-agent";
import { handleAgentFrame, imNeedsSessionFrame } from "./im/router";
import * as pty from "./pty";
import * as pi from "./pi-agent";

export function registerAllCommands(): void {
  setupStoreCommands(register);
  setupTerminalActionCommands(register);
  setupLoggingCommands(register);
  setupFsCommands(register);
  setupEditorsCommands(register);
  // 资料库：注册命令前先确保根目录在位（用户改过位置也照样建；index.ts 里
  // initStore 先于本函数，kv 可读）。根就位后挂上变更监听（系统删除/同步盘
  // 感知，见 library-watch.ts）
  ensureLibraryRoot();
  setupLibraryCommands(register);
  startLibraryWatch();
  // 任务产物：先恢复上次中断的迁移（复制中丢暂存 / 收尾中续跑 / rename 后补
  // 切根），再确保当前根在位。恢复异步进行——完成前 kv 仍指旧根，数据本就
  // 安全；fs 命令在迁移期间返回 busy。
  void recoverTaskWorkspaceMigrate();
  ensureTaskWorkspaceRoot();
  // worktree 启动清扫：trash 过期清理 + 目录已消失的死记录剔除（非阻塞）
  void worktreesStartupSweep().catch(() => undefined);
  setupNotifyCommands(register);
  setupWebhookCommands(register);
  setupTriggerCommands(register);
  setupAboutCommands(register);
  setupGpuCommands(register);
  setupAppearanceCommands(register);
  setupBridgeCommands(register);
  setupResourceCommands(register);
  setupPetWindowCommands(register);
  setupGitCommands(register);
  setupWorktreeCommands(register);
  setupBrowserCommands(register);
  setupRemoteCommands(register);
  setupSshCommands(register);
  setupWslCommands(register);
  setupTunnelCommands(register);
  setupBackupCommands(register);
  setupUpdateCommands(register);
  setupShareCommands(register);
  setupUhpCommands(register);
  setupImCommands(register);
  setupInboxConnectorCommands(register);
  setupVoiceCommands(register);
  setupComputerCommands(register);
  setupThemeAgentCommands(register);
  setupQuitCommands(register);

  /* IM 回程 tap：sidecar 无 id 帧旁路给 im/router 聚合回复 */
  setImRouterTap((parsed) => {
    try {
      handleAgentFrame(parsed);
    } catch {
      // 回程聚合失败不影响主 chunk 流
    }
  });
  setImSessionInterest(imNeedsSessionFrame);

  /* pi-agent 桥（对齐 pi_agent.rs commands） */
  register("pi_prompt", (a) => pi.piPrompt(a as any));
  register("pi_abort", (a) => pi.piAbort(a as any));
  register("pi_reset", () => pi.piReset());
  register("pi_request", (a) => {
    // automation_run 只允许主进程内部（调度器触发）使用；渲染层走 pi_request
    // 不能伪造一条长任务绕过 prompt 队列。
    if ((a as { payload?: { type?: unknown } })?.payload?.type === "automation_run") {
      throw new Error("automation_run is host-only");
    }
    return pi.piRequest(a as any);
  });
  // 渲染层声明本窗口正在看的会话：pi-chunk-batch 的逐 token 增量据此裁剪
  register("pi_watch_sessions", (a, ctx) => {
    setWatchedSessions(ctx.sender, a.sessions);
    return null;
  });

  /* PTY（对齐 pty.rs：on_data 为 Channel） */
  register("pty_open", (a: any, ctx: CmdCtx) => {
    if (!isChannelArg(a.onData)) throw new Error("pty_open requires on_data channel");
    return pty.ptyOpen(
      {
        id: String(a.id),
        cwd: a.cwd ?? null,
        remoteHostId: a.remoteHostId ?? null,
        wslDistro: a.wslDistro ?? null,
        cols: Number(a.cols ?? 80),
        rows: Number(a.rows ?? 24),
        onData: a.onData,
      },
      makeChannelPusher(ctx.sender, a.onData),
    );
  });
  register("pty_write", (a) => pty.ptyWrite(a as any));
  register("pty_resize", (a) => pty.ptyResize(a as any));
  register("pty_close", (a) => pty.ptyClose(a as any));
}
