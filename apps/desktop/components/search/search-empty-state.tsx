"use client";

/**
 * 空态视觉：与全站 EmptyState 同一套（图标瓷片 + 文案），不再铺点阵。
 */
import { memo, type FC } from "react";
import { SearchIcon, SearchXIcon } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";

/** 默认页缺省（空查询且无最近内容） */
export const SearchEmptyState: FC = memo(function SearchEmptyState() {
  return (
    <EmptyState
      icon={<SearchIcon strokeWidth={1.75} />}
      title="搜索会话、消息、产物、资料库与项目"
      className="min-h-full pb-24"
    />
  );
});

/** 有查询但无命中 */
export const SearchNoResults: FC<{ query: string }> = memo(
  function SearchNoResults({ query }) {
    return (
      <EmptyState
        icon={<SearchXIcon strokeWidth={1.75} />}
        title={`没有找到「${query}」`}
        description="试试其他 scope，或用 > 前缀执行操作"
        className="min-h-full pb-24"
      />
    );
  },
);
