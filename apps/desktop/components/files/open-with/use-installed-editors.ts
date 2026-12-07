"use client";

import { useEffect, useState } from "react";
import { listEditors, type EditorApp } from "@/desktop-bridge/editors";
import { isDesktop } from "@/lib/desktop-env";

/**
 * 已安装编辑器列表：菜单每次打开都重新探测（安装/卸载后无需重启），
 * 并发挂载共享同一次 IPC。主进程侧探测本身只做 existsSync；图标是首次
 * 提取后缓存，失败有短 TTL 负缓存，不会让后续菜单反复付提取成本。
 */
let inflight: Promise<EditorApp[]> | null = null;

function fetchEditors(): Promise<EditorApp[]> {
  if (!isDesktop()) return Promise.resolve([]);
  if (!inflight) {
    inflight = listEditors().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

export function useInstalledEditors(enabled = true): {
  editors: EditorApp[];
  loading: boolean;
} {
  const [editors, setEditors] = useState<EditorApp[]>([]);
  const [loading, setLoading] = useState(Boolean(enabled && isDesktop()));

  useEffect(() => {
    if (!enabled || !isDesktop()) {
      setEditors([]);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void fetchEditors()
      .then((list) => {
        if (!alive) return;
        setEditors(list);
        setLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setEditors([]);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [enabled]);

  return { editors, loading };
}
