"use client";

import { useEffect, useState } from "react";
import { piRequest } from "@/lib/pi/pi-bridge";

/**
 * 自定义命令清单（composer `/` 菜单的「命令」分类）：事实源在 sidecar
 * （.kova/commands 工作区/全局 + 内置 /init，见 sidecar src/commands），
 * 前端只取清单渲染条目；选中后插 :command 芯片（command-directive.ts），
 * 发送时展开回 `/name`，模板展开由 sidecar 完成（桌面/移动/自动化一套语义）。
 */

export type CustomCommand = {
  name: string;
  description: string;
  argumentHint?: string;
  /** 菜单图标键（小写，如 zap/bookopen/globe；见 composer-commands 的别名表） */
  icon?: string;
  source: "workspace" | "global" | "plugin" | "builtin";
  /** 模板正文（管理页编辑器用；菜单条目忽略） */
  body?: string;
};

const EMPTY: CustomCommand[] = [];

/** 进程级缓存：菜单每次敲 `/` 都重建 items，别为每个键击打一次 RPC */
let cache: { key: string; at: number; items: CustomCommand[] } | null = null;
const inflight = new Map<string, Promise<CustomCommand[]>>();
const STALE_MS = 30_000;

/** 作用域键：共享主目录时 cwd 不能区分项目空间（附加目录只读层归属不同） */
const scopeKey = (cwd: string | null, projectId?: string | null): string =>
  `${cwd ?? ""}\u0000${projectId ?? ""}`;

export async function fetchCustomCommands(
  cwd: string | null,
  projectId?: string | null,
): Promise<CustomCommand[]> {
  const key = scopeKey(cwd, projectId);
  const cached = cache;
  if (cached && cached.key === key && Date.now() - cached.at < STALE_MS) return cached.items;
  const inflightHit = inflight.get(key);
  if (inflightHit) return inflightHit;
  const p = piRequest<{ type: "commands"; commands: CustomCommand[] }>({
    type: "get_commands",
    ...(cwd ? { cwd } : {}),
    ...(projectId ? { projectId } : {}),
  })
    .then((res) => {
      const items = (res.commands ?? []).filter(
        (c): c is CustomCommand =>
          typeof c?.name === "string" &&
          typeof c?.description === "string" &&
          (c.source === "workspace" || c.source === "global" || c.source === "plugin" || c.source === "builtin"),
      );
      cache = { key, at: Date.now(), items };
      return items;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** `/` 菜单打开期间的自定义命令条目：workspace/项目空间变化或缓存过期即重取 */
export function useCustomCommands(
  workspace: string | null,
  projectId?: string | null,
): CustomCommand[] {
  const [items, setItems] = useState<CustomCommand[]>(() => {
    const key = scopeKey(workspace, projectId);
    return cache && cache.key === key ? cache.items : EMPTY;
  });
  useEffect(() => {
    let alive = true;
    void fetchCustomCommands(workspace, projectId)
      .then((list) => {
        if (alive) setItems(list);
      })
      .catch(() => {
        /* sidecar 未就绪/请求失败：保持现状，下轮再取 */
      });
    return () => {
      alive = false;
    };
  }, [workspace, projectId]);
  return items;
}

/** 保存（新建/覆盖/改名）：应答即刷新后的清单，同步进缓存并返回 */
export async function saveCommand(input: {
  cwd: string | null;
  projectId?: string | null;
  scope: "workspace" | "global";
  name: string;
  description?: string;
  argumentHint?: string;
  icon?: string;
  body: string;
  replaceName?: string;
}): Promise<CustomCommand[]> {
  const cwd = input.cwd ?? undefined;
  const res = await piRequest<{ type: "commands"; commands: CustomCommand[] }>({
    type: "save_command",
    scope: input.scope,
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.argumentHint !== undefined ? { argumentHint: input.argumentHint } : {}),
    ...(input.icon ? { icon: input.icon } : {}),
    body: input.body,
    ...(cwd ? { cwd } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.replaceName ? { replaceName: input.replaceName } : {}),
  });
  const items = (res.commands ?? []).filter(
    (c): c is CustomCommand =>
      typeof c?.name === "string" &&
      typeof c?.description === "string" &&
      (c.source === "workspace" || c.source === "global" || c.source === "plugin" || c.source === "builtin"),
  );
  cache = {
    key: scopeKey(cwd ?? null, input.projectId),
    at: Date.now(),
    items,
  };
  return items;
}

/** 删除：应答即刷新后的清单，同步进缓存并返回 */
export async function deleteCommand(input: {
  cwd: string | null;
  projectId?: string | null;
  scope: "workspace" | "global";
  name: string;
}): Promise<CustomCommand[]> {
  const cwd = input.cwd ?? undefined;
  const res = await piRequest<{ type: "commands"; commands: CustomCommand[] }>({
    type: "delete_command",
    scope: input.scope,
    name: input.name,
    ...(cwd ? { cwd } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
  });
  const items = (res.commands ?? []).filter(
    (c): c is CustomCommand =>
      typeof c?.name === "string" &&
      typeof c?.description === "string" &&
      (c.source === "workspace" || c.source === "global" || c.source === "plugin" || c.source === "builtin"),
  );
  cache = {
    key: scopeKey(cwd ?? null, input.projectId),
    at: Date.now(),
    items,
  };
  return items;
}
