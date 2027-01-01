/**
 * 工具宿主 utilityProcess 冒烟（KOVA_SMOKE_TOOL_HOST=1）：
 * 通过真实 tool-host/client.ts 拉起 utilityProcess，执行 write → read → bash，
 * 再验证 task_stop 停止后台任务，最后干净退出。
 * 由 index.ts 在数据目录沙箱（KOVA_DATA_DIR）下触发；不碰真实用户数据。
 */
import { app } from "electron";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { appDataDir } from "./paths";
import { runToolViaHost, stopToolHost } from "./tool-host/client";

export async function runToolHostSmoke(): Promise<void> {
  try {
    const smokeDir = join(appDataDir(), "tool-host-smoke");
    mkdirSync(smokeDir, { recursive: true });
    const w = (await runToolViaHost("s1", {
      name: "write",
      cwd: smokeDir,
      params: { file_path: "a.txt", content: "from-tool-host" },
    })) as { output?: string };
    const r = (await runToolViaHost("s2", {
      name: "read",
      cwd: smokeDir,
      params: { file_path: "a.txt" },
    })) as { output?: string };
    const b = (await runToolViaHost("s3", {
      name: "bash",
      cwd: smokeDir,
      params: { command: "echo bash-ok" },
    })) as { output?: string };
    const bg = (await runToolViaHost("s4", {
      name: "bash",
      cwd: smokeDir,
      owner: "smoke-thread",
      params: { command: "sleep 10", runInBackground: true },
    })) as { taskId?: number };
    const listedBefore = (await runToolViaHost("s5", {
      name: "task_output",
      cwd: smokeDir,
      owner: "smoke-thread",
      params: { taskId: bg.taskId, waitMs: 50 },
    })) as { running?: boolean };
    const stopped = (await runToolViaHost("s6", {
      name: "task_stop",
      cwd: smokeDir,
      owner: "smoke-thread",
      params: { taskId: bg.taskId },
    })) as { running?: boolean };
    const ok =
      String(w?.output ?? "").includes("Wrote") &&
      String(r?.output ?? "").includes("from-tool-host") &&
      String(b?.output ?? "").includes("bash-ok") &&
      typeof bg?.taskId === "number" &&
      listedBefore.running === true &&
      stopped.running === false;
    process.stdout.write(
      `[smoke:tool-host] ${JSON.stringify({ ok, read: r?.output, bash: b?.output, bgTaskId: bg?.taskId })}\n`,
    );
    await stopToolHost();
    app.exit(ok ? 0 : 1);
  } catch (err) {
    process.stdout.write(
      `[smoke:tool-host] crashed: ${String((err as Error)?.message ?? err)}\n`,
    );
    app.exit(1);
  }
}
