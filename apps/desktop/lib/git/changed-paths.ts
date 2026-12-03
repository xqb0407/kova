"use client";

import { useEffect, useState } from "react";
import { gitChangedPaths } from "./git";
import { onGitChanged } from "./git-status";
import { relatedPaths } from "./repo-model";

/**
 * 文件树「只显示变更」的路径集合。
 *
 * 与 Git 面板不同：以文件树根（root）为界，聚合 root 下所有仓库的变更
 * （root 自身在仓库里就只含该仓库；root 是多仓库容器则把直接子仓库的
 * 路径加 `<子目录>/` 前缀）。这样工作区根不是仓库、下面挂多个子仓库时，
 * 过滤按钮也能给出可显示的变更，而不是一句“不是 Git 仓库”。
 *
 * 只在过滤开启时发请求；git-changed/窗口聚焦时重拉，加载期间保留旧路径。
 */
export type ChangedPathsView = {
  /** 结果对应的文件树根；cwd 变化时渲染层先用空加载态，避免旧路径套新树 */
  cwd: string | null;
  /** null = 过滤未开启；Set = 当前可显示的 root 相对路径 */
  paths: Set<string> | null;
  /** root 下参与聚合的仓库数（0 = 不是仓库/没有仓库） */
  repoCount: number;
  loading: boolean;
  missing: "cwd" | "workspace" | null;
  error: boolean;
};

const IDLE: ChangedPathsView = {
  cwd: null,
  paths: null,
  repoCount: 0,
  loading: false,
  missing: null,
  error: false,
};

function loadingView(cwd: string): ChangedPathsView {
  return {
    cwd,
    paths: new Set<string>(),
    repoCount: 0,
    loading: true,
    missing: null,
    error: false,
  };
}

export function useGitChangedPaths(
  cwd: string | null,
  enabled: boolean,
): ChangedPathsView {
  const [view, setView] = useState<ChangedPathsView>(IDLE);

  useEffect(() => {
    if (!enabled || !cwd) {
      setView(IDLE);
      return;
    }
    let alive = true;
    let seq = 0;

    // cwd/开关变化时立刻清掉上一棵树/上一轮的路径：旧路径套到新根上会
    // 把新树过滤成空或闪出无关文件。
    setView(loadingView(cwd));

    const load = () => {
      const mine = ++seq;
      // 首拉用空集合（树显示空态 + 读取中）；后续刷新保留旧路径（SWR）。
      setView((prev) => ({
        ...prev,
        cwd,
        paths: prev.paths ?? new Set<string>(),
        loading: true,
        error: false,
      }));
      gitChangedPaths(cwd)
        .then((result) => {
          if (!alive || mine !== seq) return;
          setView({
            cwd,
            paths: new Set(result.paths),
            repoCount: result.repoCount,
            loading: false,
            missing: result.missing,
            error: false,
          });
        })
        .catch(() => {
          if (!alive || mine !== seq) return;
          setView({
            cwd,
            paths: new Set<string>(),
            repoCount: 0,
            loading: false,
            missing: null,
            error: true,
          });
        });
    };

    load();
    const unsub = onGitChanged((eventCwd) => {
      if (relatedPaths(cwd, eventCwd)) load();
    });
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      unsub();
      window.removeEventListener("focus", onFocus);
    };
  }, [cwd, enabled]);

  if (!enabled || !cwd) return IDLE;
  if (view.cwd !== cwd) return loadingView(cwd);
  return view;
}
