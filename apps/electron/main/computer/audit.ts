/**
 * 电脑控制审计：每次 `computer_act` 落一行 JSON（JSONL）。
 *
 * 只存元数据——时间、目标窗口、动作描述、结果、策略——**不存画面、不存键入内容**
 * （typeText 只记字符数）：审计是给用户事后查"AI 到底动了什么"，不是按键取证。
 *
 * 位置：`<数据目录>/computer-audit.jsonl`；超过 2MB 轮转一次（保留 .1 一份），
 * 避免长期使用后无限增长。写盘失败只记日志，绝不阻断动作本身。
 */
import { appendFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appDataDir } from "../paths";

const MAX_BYTES = 2 * 1024 * 1024;

export type CuAuditEntry = {
  ts: string;
  /** 触发来源：工具调用（computer_act）或面板命令（cu_act） */
  source: "tool" | "panel";
  threadId?: string | null;
  rootId: string;
  title?: string | null;
  actions: string[];
  outcome: "worked" | "didnt" | "unknown";
  policy: "foreground";
  elapsedMs: number;
  error?: string;
};

function auditPath(): string {
  return join(appDataDir(), "computer-audit.jsonl");
}

/** 追加一行；任何失败都吞掉（审计不能把功能拖死） */
export async function appendAudit(entry: CuAuditEntry): Promise<void> {
  const line = `${JSON.stringify(entry)}\n`;
  const path = auditPath();
  try {
    const { size } = await stat(path);
    if (size > MAX_BYTES) {
      try {
        await rename(path, `${path}.1`);
      } catch {
        // 轮转失败（杀软/编辑器占着 .1）：退化成清空当前文件，至少不让它无限长。
        // 不静默跳过——跳过的话每写一行都要 stat 一次大文件，长期使用会明显变慢。
        await writeFile(path, "", "utf8").catch(() => undefined);
      }
    }
  } catch {
    // 文件还不存在：直接追加
  }
  await appendFile(path, line, "utf8").catch(() => undefined);
}
