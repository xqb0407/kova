/**
 * 工具调用失败判定（聊天工具行 / 回退行 / 面板活动流共用，保证三处口径一致）。
 *
 * 规则：**结构化 `isError` 优先，文本标记只当兜底**。
 * - `isError === true` → 失败；
 * - `isError === false` → **明确的成功**，不再扫正文（`git diff` / `cat` 本仓库
 *   源码时正文里可能“引用” `[exit code: 1]`，扫文本会误判红）；
 * - `isError` 缺失（旧转录 / messageProjection 只写了 true）→ 退回文本兜底。
 *
 * 文本兜底的三个标记都必须**锚在行首**（runBash 是以换行追加在输出末尾的）：
 * - `[exit code: N]`：但 `[exit code: 1] no stdout` 是 runBash 对「grep 无匹配 /
 *   diff --quiet 有差异」的豁免说明，即便没拿到 isError=false 也不能判红；
 * - `[timeout]`；
 * - `User rejected this tool call.`（审批拒绝 / hook block 的正文前缀；句点后是
 *   空格或换行，后接 "Ask how to proceed..." 或 "with feedback: ..."）。
 */

/** sidecar bash 失败标记（供测试与外部引用） */
export const FAILED_RE = /^\[exit code: \d+\]|^\[timeout\]/m;

const REJECTED_RE = /^User rejected this tool call[.\s]/m;
const EXEMPT_EXIT_ONE_PREFIX = "[exit code: 1] no stdout";

export function toolFailed(
  isError: boolean | undefined,
  result: string | null | undefined,
  interrupted = false,
): boolean {
  if (interrupted || isError === true) return true;
  if (isError === false) return false;
  if (result == null) return false;
  if (REJECTED_RE.test(result)) return true;
  for (const line of result.split("\n")) {
    if (line.startsWith("[exit code:") && !line.startsWith(EXEMPT_EXIT_ONE_PREFIX)) {
      return true;
    }
    if (line.startsWith("[timeout]")) return true;
  }
  return false;
}
