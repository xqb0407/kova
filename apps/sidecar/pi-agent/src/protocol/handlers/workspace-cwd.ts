/**
 * 设置类命令的 cwd 作用域：项目内统一收敛到主目录。
 *
 * MCP / Subagent / Skill / 插件这些“工作空间级配置”按项目主目录读写，
 * 会话本身在哪个附加目录不影响配置归属；没有项目归属时保持原 cwd。
 *
 * 可选 projectId：同一主目录被多个项目空间共享时，cwd 无法唯一归属；
 * 带项目 id 才能确定附加目录只读层（MCP/子智能体/命令）属于哪个空间。
 */
import { configCwdFor } from "../../agent/projects";

export function scopedCwd(
  value: unknown,
  projectId?: unknown,
): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return configCwdFor(value.trim(), scopedProjectId(projectId));
}

/** 协议里的可选项目 id：空串/非字符串一律视为未携带 */
export function scopedProjectId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
