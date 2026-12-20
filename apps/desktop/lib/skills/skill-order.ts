/**
 * 技能手动排序的纯逻辑（设置页拖拽排序用）。
 *
 * 持久化序列是全局的 key 列表；某个页签拖拽时，需要先把该页签当前显示顺序
 * 并入序列（首次拖拽时序列还是空的），再移动被拖条目，最后剔除已删除技能的
 * 死 key。返回 null 表示这次拖拽无效（同一张卡 / 目标不在序列里），调用方
 * 不应写回。
 */
export function reorderSkillKeys(input: {
  /** 已持久化的全局顺序 */
  order: readonly string[];
  /** 当前页签的完整显示顺序（不受搜索过滤影响） */
  tabKeys: readonly string[];
  draggedKey: string;
  targetKey: string;
  /** true = 插到目标前，false = 插到目标后 */
  before: boolean;
  /** 当前清单里仍存在的 key（剔除已删除技能） */
  liveKeys: ReadonlySet<string>;
}): string[] | null {
  const { order, tabKeys, draggedKey, targetKey, before, liveKeys } = input;
  if (!draggedKey || draggedKey === targetKey) return null;

  const effective = [...order];
  const known = new Set(effective);
  for (const key of tabKeys) {
    if (!known.has(key)) {
      effective.push(key);
      known.add(key);
    }
  }

  const rest = effective.filter((key) => key !== draggedKey);
  const at = rest.indexOf(targetKey);
  if (at === -1) return null;
  rest.splice(before ? at : at + 1, 0, draggedKey);

  return rest.filter((key) => liveKeys.has(key));
}
