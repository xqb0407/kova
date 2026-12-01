"use client";

/**
 * 空态视觉：整页缺省与无命中都用线稿插画（与资料库/收件箱同一套
 * EmptyState 语汇）；小图标瓷片只留给设置页/弹窗里的行内空态。
 */
import { memo, type FC } from "react";
import { EmptyState } from "@/components/ui/empty-state";
import { SearchEmptyArt } from "@/components/ui/empty-illustrations";

/** 默认页缺省（空查询且无最近内容） */
export const SearchEmptyState: FC = memo(function SearchEmptyState() {
  return (
    <EmptyState
      illustration={<SearchEmptyArt className="w-52" />}
      title="搜索会话、消息、产物、资料库与项目"
      className="mx-auto min-h-full w-full max-w-xl pb-16"
    />
  );
});

/** 有查询但无命中 */
export const SearchNoResults: FC<{ query: string }> = memo(
  function SearchNoResults({ query }) {
    return (
      <EmptyState
        illustration={<SearchEmptyArt className="w-44" />}
        title={`没有找到「${query}」`}
        description="试试其他 scope，或用 > 前缀执行操作"
        className="mx-auto min-h-full w-full max-w-xl pb-16"
      />
    );
  },
);
