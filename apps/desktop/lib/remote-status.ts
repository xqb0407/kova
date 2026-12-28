"use client";

import { useEffect, useState } from "react";
import { invoke } from "@/desktop-bridge/core";
import { isDesktop } from "@/lib/desktop-env";

type RemoteStatusLite = { running?: boolean };

/**
 * 远程网关是否在运行（侧边栏远程图标高亮用）。
 * 首屏拉一次 pi_remote_status，之后跟随主进程 remote:status 事件更新——
 * 设置页启停、绑定模式重启、启动自动恢复都会立即反映到侧边栏。
 */
export function useRemoteGatewayRunning(): boolean {
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const apply = (value: unknown) => {
      if (alive) setRunning(Boolean(value));
    };

    invoke<RemoteStatusLite>("pi_remote_status")
      .then((st) => apply(st?.running))
      .catch(() => {});

    void import("@/desktop-bridge/event")
      .then(({ listen }) =>
        listen<{ running?: boolean }>("remote:status", (e) =>
          apply(e.payload?.running),
        ),
      )
      .then((off) => {
        if (disposed) off();
        else unlisten = off;
      })
      .catch(() => {});

    return () => {
      alive = false;
      disposed = true;
      unlisten?.();
    };
  }, []);

  return running;
}
