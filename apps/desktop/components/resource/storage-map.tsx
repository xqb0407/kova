"use client";

import { useMemo, useState, type FC } from "react";
import {
  Treemap,
  TreemapPlot,
  TreemapTooltip,
  type TreemapNode,
  type TreemapTile,
} from "@/components/charts/treemap";
import { Button } from "@/components/ui/button";
import { formatBytes, formatPct } from "@/lib/resource/format";
import type { Category, CategoryGroup, Storage } from "@/lib/resource/types";
import { cn } from "@/lib/utils";

/**
 * 三类内容的类别色，对齐「使用统计」图表的数据可视化色：
 * 缓存与日志 = 靛紫实色（可清理的大头，最该被看见）；会话与历史 = 琥珀淡彩；
 * 个人内容 = 绿色淡彩。实色块配白字，淡彩块配前景字——颜色只区分"内容类别"
 * 这一个维度，明暗深浅不再编码第二个数值（面积已经是数值了），否则容易被
 * 误读成"颜色越深占得越多"。淡彩用 color-mix 混当前主题背景，亮暗主题各自成立。
 */
const GROUP_COLOR: Record<CategoryGroup, string> = {
  cache: "#4f46e5",
  data: "#f59e0b",
  personal: "#22c55e",
};

const GROUP_LABEL: Record<CategoryGroup, string> = {
  cache: "缓存与日志",
  data: "会话与历史",
  personal: "个人内容",
};

/** 缓存与日志用实色，另两类用淡彩 */
const GROUP_SOLID: Record<CategoryGroup, boolean> = {
  cache: true,
  data: false,
  personal: false,
};

function groupBackground(group: CategoryGroup): string {
  return GROUP_SOLID[group]
    ? GROUP_COLOR[group]
    : `color-mix(in oklab, ${GROUP_COLOR[group]} 18%, var(--background))`;
}

/**
 * 存储类目地图：charts/treemap（beui）承载布局/键盘导航/动画/无障碍数据表，
 * 这里只供给数据与瓦片内容。面积 = 类目占用；每个方块右上角带
 * 「可清理 / 仅查看」徽标，副行给"百分比 · 分组名"；小方块自动收起文字只留
 * 色块（明细靠悬停提示与点选后的明细条）。明细条里有「打开」与「清理」，
 * 与列表操作同口径。
 */
export const StorageMap: FC<{
  storage: Storage;
  onClean: (category: Category) => void;
  onReveal: (category: Category) => void;
  /** 正在清理的类目 id（期间禁用所有清理按钮） */
  cleaningId: string | null;
}> = ({ storage, onClean, onReveal, cleaningId }) => {
  // 地图选中项（悬停/键盘聚焦的类目）：受控挂到 Treemap 上，明细条跟着它走；
  // 类目被清理掉后 id 会落空，按 null 处理回到提示行。
  const [activeId, setActiveId] = useState<string | null>(null);

  const data = useMemo<TreemapNode[]>(
    () =>
      storage.categories.map((category) => ({
        id: category.id,
        label: category.label,
        value: category.bytes,
        color: groupBackground(category.group),
        textColor: GROUP_SOLID[category.group] ? "#ffffff" : "var(--foreground)",
        description: category.hint,
      })),
    [storage],
  );
  const byId = useMemo(
    () => new Map(storage.categories.map((category) => [category.id, category])),
    [storage],
  );
  const active = activeId ? (byId.get(activeId) ?? null) : null;
  const appSharePct =
    storage.disk.total > 0 ? (storage.totalBytes / storage.disk.total) * 100 : null;

  /** 瓦片内容：标签 + 徽标 / 大数字 / 百分比/分组名；按瓦片实际尺寸逐级收起 */
  const renderTile = (tile: TreemapTile) => {
    const category = byId.get(tile.id);
    if (!category) return null;
    const solid = GROUP_SOLID[category.group];
    const showLabel = tile.width >= 72 && tile.height >= 40;
    const showBadge = tile.width >= 104 && tile.height >= 40;
    const showValue = tile.width >= 104 && tile.height >= 78;
    const showMeta = tile.width >= 132 && tile.height >= 102;
    return (
      <span className="flex flex-col">
        <span className="flex items-start justify-between gap-2">
          {showLabel ? (
            <span className="min-w-0 truncate text-sm font-medium">{category.label}</span>
          ) : (
            <span />
          )}
          {showBadge && (
            <span
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-2xs leading-none",
                solid ? "bg-white/20 text-white" : "bg-background/80 text-foreground",
              )}
            >
              {category.cleanable ? "可清理" : "仅查看"}
            </span>
          )}
        </span>
        {showValue && (
          <span className="mt-1.5 block truncate text-lg font-bold tabular-nums">
            {formatBytes(category.bytes)}
          </span>
        )}
        {showMeta && (
          <span
            className={cn(
              "mt-0.5 block truncate text-xs tabular-nums",
              solid ? "text-white/75" : "text-muted-foreground",
            )}
          >
            {formatPct(tile.share * 100)} · {GROUP_LABEL[category.group]}
          </span>
        )}
      </span>
    );
  };

  return (
    // flex-1：父级（存储分支容器 min-h-full flex-col）把磁贴/工具行之外的剩余
    // 高度都给地图——全屏窗口下地图跟着长高，不留下方空白；小窗口由 plot 的
    // min-h 兜底，页面转为滚动。
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <Treemap
        data={data}
        label="存储类目地图"
        formatValue={formatBytes}
        activeId={activeId}
        onActiveChange={setActiveId}
        className="flex min-h-0 flex-1 flex-col space-y-3"
      >
        <TreemapPlot
          className="min-h-[280px] flex-1 rounded-xl"
          tileClassName="focus-visible:ring-ring"
          renderTile={renderTile}
        />
        <TreemapTooltip />
      </Treemap>

      {/* 明细条：高度预留，悬停切换时页面不跳；操作与列表同口径 */}
      <div className="min-h-12 text-xs leading-5" aria-live="polite">
        {active ? (
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
            <div className="min-w-0">
              <div className="truncate">
                <span className="font-medium">{active.label}</span>
                <span className="text-muted-foreground">
                  {" · "}
                  {formatBytes(active.bytes)} · 占本应用{" "}
                  {formatPct((active.bytes / (storage.totalBytes || 1)) * 100)}
                  {active.cleanable ? " · 可清理" : " · 仅查看"}
                </span>
              </div>
              <div className="text-muted-foreground truncate">{active.hint}</div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                disabled={active.paths.length === 0}
                aria-label={`打开${active.label}`}
                onClick={() => onReveal(active)}
              >
                打开
              </Button>
              {active.cleanable && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={cleaningId !== null}
                  aria-label={`清理${active.label}`}
                  onClick={() => onClean(active)}
                >
                  {cleaningId === active.id ? "清理中…" : "清理"}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <span className="text-muted-foreground">
            本应用 {formatBytes(storage.totalBytes)}
            {appSharePct !== null ? ` · 占所在卷 ${formatPct(appSharePct)}` : ""}
            ；方块面积 = 类目占用，悬停或点选类目查看明细与操作。
          </span>
        )}
      </div>
    </div>
  );
};
