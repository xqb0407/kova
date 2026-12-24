/**
 * 远程工作区忽略规则：与本地同口径读取远端 `.kovaignore` / `.gitignore`。
 * 缺失或读取失败回退内置默认，不阻断搜索。
 */
import {
  workspaceIgnoreFromText,
  withDefaultWorkspaceIgnore,
  type WorkspaceIgnore,
} from "../../agent/workspace-ignore";
import type { RemoteTarget } from "../../types";
import { remoteExec } from "./exec";

const KOVA_MARKER = "__KOVA_IGNORE_NATIVE__";
const GIT_MARKER = "__KOVA_IGNORE_GIT__";

export async function loadRemoteWorkspaceIgnore(
  target: RemoteTarget,
  cwd: string,
): Promise<WorkspaceIgnore> {
  try {
    const result = await remoteExec(
      target,
      `if [ -f .kovaignore ]; then printf '${KOVA_MARKER}'; cat .kovaignore; ` +
        `elif [ -f .gitignore ]; then printf '${GIT_MARKER}'; cat .gitignore; fi`,
      { cwd, timeoutMs: 3_000, resolveOnNonZeroExit: true },
    );
    if (result.stdout.startsWith(KOVA_MARKER)) {
      return workspaceIgnoreFromText(cwd, result.stdout.slice(KOVA_MARKER.length));
    }
    if (result.stdout.startsWith(GIT_MARKER)) {
      const trimmed = cwd.replace(/\/+$/, "");
      return workspaceIgnoreFromText(
        cwd,
        withDefaultWorkspaceIgnore(result.stdout.slice(GIT_MARKER.length)),
        ".gitignore",
        `${trimmed || ""}/.gitignore`,
      );
    }
  } catch {
    /* 规则读取失败回退内置默认，不阻断搜索 */
  }
  return workspaceIgnoreFromText(cwd, "", "builtin");
}
