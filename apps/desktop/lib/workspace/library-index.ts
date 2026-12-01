"use client";

import { useEffect, useRef, useState } from "react";
import { listen } from "@/desktop-bridge/event";
import { isDesktop } from "@/lib/desktop-env";
import {
  getLibraryRootInfo,
  useLibraryRoot,
} from "@/lib/workspace/library-root";
import {
  libraryFileMetaListSafe,
  type LibraryFileMeta,
  type LibraryFileMetaList,
} from "@/lib/workspace/library-note-meta";
import {
  knowledgeRefsRecent,
  libraryScan,
  type LibraryScanEntry,
} from "@/lib/workspace/library-files";
import { rankLibraryEntries } from "knowledge-core";

export { rankLibraryEntries };

/**
 * 资料库检索索引（引用到对话的 @ 选择器 / + 菜单 picker 共用一份数据源）：
 * `library_scan`（文件清单，名字过滤，mtime 倒序）+ `library_file_meta`
 * （标题/标签）合并打分。
 *
 * 排序约定（与选择器的分组一致）：
 * - 无关键词：笔记（.md/.knote）在前、其余文件在后，各自按修改时间倒序——最近在
 *   写的笔记最容易要引用；
 * - 有关键词：标题命中 > tag 命中 > 文件名 > rel 路径，同分按修改时间。
 */

export interface LibraryIndexEntry extends LibraryScanEntry {
  /** 元数据标题（无记录为空串；展示回退 name） */
  title: string;
  tags: string[];
  /** 最近一次被任务使用（knowledge_refs）；无记录为 0 */
  lastUsed?: number;
}

export interface LibrarySearchResult {
  entries: LibraryIndexEntry[];
  truncated: boolean;
  rootMissing: boolean;
}

const EMPTY: LibrarySearchResult = {
  entries: [],
  truncated: false,
  rootMissing: false,
};

/** 基础清单缓存：扫描结果与 query 无关——输入时只做本地过滤/打分，不能每个
 *  防抖周期都全量扫资料库。key = root + under + notesOnly（资料库页按 KB 搜索
 *  与 @/picker 全局搜索会并存，单槽会被互相顶掉）；资料库变更/窗口聚焦时
 *  invalidateLibraryIndex 清空，TTL 兜底外部改动。 */
const BASE_TTL_MS = 15_000;
const BASE_CACHE_MAX = 8;
type LibraryBase = {
  at: number;
  scan: { entries: LibraryScanEntry[]; truncated: boolean };
  meta: LibraryFileMetaList;
};
const baseCache = new Map<string, LibraryBase>();

export function invalidateLibraryIndex(): void {
  baseCache.clear();
}

function baseKey(root: string, under: string, notesOnly: boolean): string {
  return `${root}\u0000${under}\u0000${notesOnly ? "1" : "0"}`;
}

/**
 * 资料库检索：清单 + 元数据合并后**在渲染层过滤/打分**。
 *
 * 关键：scan 必须拉全量（query=""）——主进程的 library_scan 只按文件名匹配，
 * 只命中标签/派生标题的查询会在扫描阶段被滤掉。基础清单按 root/under/
 * notesOnly 缓存 15s，输入关键词时不再重扫全库；fresh = 显式强制重扫
 * （picker 打开时用来避开刚被外部改动、但还没收到 watcher 的窗口）。
 */
export async function searchLibrary(
  query: string,
  opts?: { fresh?: boolean; under?: string; notesOnly?: boolean },
): Promise<LibrarySearchResult> {
  const root = getLibraryRootInfo()?.root ?? null;
  const exists = getLibraryRootInfo()?.exists ?? false;
  if (!isDesktop() || !root || !exists) return EMPTY;
  const needle = query.trim().toLowerCase();
  const under = opts?.under?.trim() || undefined;
  const notesOnly = opts?.notesOnly === true;
  const underKey = under ?? "";
  const fresh = opts?.fresh === true;
  const key = baseKey(root, underKey, notesOnly);
  let base = baseCache.get(key);
  if (!base || fresh || Date.now() - base.at > BASE_TTL_MS) {
    const [scan, meta] = await Promise.all([
      libraryScan({
        query: "",
        ...(under ? { under } : {}),
        ...(notesOnly ? { notesOnly } : {}),
      }),
      libraryFileMetaListSafe(root),
    ]);
    base = { at: Date.now(), scan, meta };
    baseCache.set(key, base);
    // 有界：资料库页会在多个 KB 之间切换，别让缓存随 KB 数量无限增长
    while (baseCache.size > BASE_CACHE_MAX) {
      const oldest = baseCache.keys().next().value;
      if (oldest === undefined) break;
      baseCache.delete(oldest);
    }
  }
  const usage = needle
    ? []
    : await knowledgeRefsRecent({
        source: "library",
        scopeId: root,
        limit: 200,
      }).catch(() => []);
  const lastUsed = new Map(usage.map((row) => [row.path, row.lastTs]));
  const metaByRel = new Map<string, LibraryFileMeta>(
    base.meta.entries.filter((e) => !e.missing).map((e) => [e.rel, e]),
  );
  const entries: LibraryIndexEntry[] = base.scan.entries.map((entry) => {
    const m = metaByRel.get(entry.rel);
    return {
      ...entry,
      title: m?.title ?? "",
      tags: m?.tags ?? [],
      lastUsed: lastUsed.get(entry.rel) ?? 0,
    };
  });
  return {
    entries: rankLibraryEntries(entries, needle),
    truncated: base.scan.truncated,
    rootMissing: base.meta.rootMissing,
  };
}

/** 最近资料库条目（@ 选择器用）：挂载/根变化拉取；watcher 变更防抖重拉 */
export function useRecentLibraryEntries(): {
  entries: LibraryIndexEntry[];
  loading: boolean;
  truncated: boolean;
  rootMissing: boolean;
} {
  const info = useLibraryRoot();
  const root = info?.root ?? null;
  const exists = info?.exists ?? false;
  const [state, setState] = useState<{
    entries: LibraryIndexEntry[];
    loading: boolean;
    truncated: boolean;
    rootMissing: boolean;
  }>({ entries: [], loading: false, truncated: false, rootMissing: false });
  /** 根/可用性变化才失效缓存；同一根下 composer 重挂载可复用 15s 缓存 */
  const lastRootKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const rootKey = `${root ?? ""}\u0000${exists}`;
    if (lastRootKeyRef.current !== rootKey) {
      lastRootKeyRef.current = rootKey;
      invalidateLibraryIndex();
    }
    if (!isDesktop() || !root || !exists) {
      setState({
        entries: [],
        loading: false,
        truncated: false,
        rootMissing: Boolean(root) && !exists,
      });
      return;
    }
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    searchLibrary("")
      .then((r) => {
        if (alive) {
          setState({
            entries: r.entries,
            loading: false,
            truncated: r.truncated,
            rootMissing: r.rootMissing,
          });
        }
      })
      .catch(() => {
        if (alive) setState((s) => ({ ...s, loading: false }));
      });
    return () => {
      alive = false;
    };
  }, [root, exists]);

  // watcher 变更：失效缓存并防抖重拉（同一次批量删除只重拉一次）
  useEffect(() => {
    if (!isDesktop() || !root) return;
    let alive = true;
    let off: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refetch = () => {
      invalidateLibraryIndex();
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (!alive) return;
        void searchLibrary("", { fresh: true }).then((r) => {
          if (alive) {
            setState({
              entries: r.entries,
              loading: false,
              truncated: r.truncated,
              rootMissing: r.rootMissing,
            });
          }
        });
      }, 500);
    };
    void listen("library:changed", refetch).then((un) => {
      if (!alive) un();
      else off = un;
    });
    return () => {
      alive = false;
      off?.();
      if (timer) clearTimeout(timer);
    };
  }, [root]);

  return state;
}
