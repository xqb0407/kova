/**
 * 恢复换入：staging → 本机数据目录，换入前把当前数据移到 aside。
 *
 * 纯逻辑（不依赖 Electron/真实 fs），文件操作用 RestoreSwapFs 注入，便于单测。
 * 任一步失败时逆序回滚：新数据回 staging、旧数据从 aside 回原位。否则
 * pending-restore 标记还在，下次启动会基于「半新半旧」的 staging 继续换入，
 * 得到混合数据。
 */
import { dirname, join } from "node:path";
import { DB_FILE, type RestoreStep } from "./backup-plan";

export interface RestoreSwapDirs {
  /** staging 内容根（包里条目按相对路径放在这里） */
  staging: string;
  /** 换入前旧数据的临时存放目录 */
  aside: string;
  /** 数据根：state.db 及其 WAL/SHM 所在目录 */
  dataDir: string;
}

export interface RestoreSwapFs {
  exists(path: string): boolean;
  mkdirp(path: string): void;
  move(src: string, dest: string): void;
  remove(path: string): void;
}

export interface RestoreSwapOptions {
  /** 回滚自身失败时的告警（不中断后续回滚） */
  onWarn?: (message: string) => void;
}

const WAL_FILES = ["state.db-wal", "state.db-shm"];

export function swapStagingIntoPlace(
  steps: RestoreStep[],
  dirs: RestoreSwapDirs,
  ops: RestoreSwapFs,
  options: RestoreSwapOptions = {},
): void {
  const warn = options.onWarn ?? (() => undefined);
  const applied: { step: RestoreStep; movedAside: boolean }[] = [];
  const walMoved: [string, string][] = [];

  const rollback = (): void => {
    for (const { step, movedAside } of [...applied].reverse()) {
      const current = step.target.dest;
      try {
        if (ops.exists(current)) {
          const back = join(dirs.staging, step.target.rel);
          ops.mkdirp(dirname(back));
          ops.remove(back);
          ops.move(current, back);
        }
        if (movedAside) {
          const asidePath = join(dirs.aside, step.target.rel);
          if (ops.exists(asidePath)) {
            ops.mkdirp(dirname(current));
            ops.move(asidePath, current);
          }
        }
      } catch (e) {
        warn(`[backup] restore rollback failed for ${step.target.rel}: ${e instanceof Error ? e.message : e}`);
      }
    }
    for (const [current, asidePath] of [...walMoved].reverse()) {
      try {
        if (ops.exists(asidePath)) {
          ops.remove(current);
          ops.move(asidePath, current);
        }
      } catch (e) {
        warn(`[backup] restore rollback failed for ${current}: ${e instanceof Error ? e.message : e}`);
      }
    }
  };

  try {
    // SQLite 的 WAL/SHM 不随包走：恢复旧库时必须把当前副本一并移开，
    // 否则新库会读到旧 WAL。
    if (steps.some((step) => step.target.rel === DB_FILE && step.moveIn)) {
      for (const name of WAL_FILES) {
        const current = join(dirs.dataDir, name);
        if (!ops.exists(current)) continue;
        const asidePath = join(dirs.aside, name);
        try {
          ops.move(current, asidePath);
          walMoved.push([current, asidePath]);
        } catch (e) {
          throw new Error(`移出旧 ${name}: ${e instanceof Error ? e.message : e}`);
        }
      }
    }

    for (const step of steps) {
      if (!step.moveIn) continue;
      const current = step.target.dest;
      let movedAside = false;
      if (step.moveAside) {
        const dest = join(dirs.aside, step.target.rel);
        ops.mkdirp(dirname(dest));
        try {
          ops.move(current, dest);
          movedAside = true;
        } catch (e) {
          throw new Error(`移出旧 ${step.target.rel}: ${e instanceof Error ? e.message : e}`);
        }
      }
      try {
        ops.mkdirp(dirname(current));
        ops.move(join(dirs.staging, step.target.rel), current);
      } catch (e) {
        // EXDEV 退化拷贝可能留下半成品：先清掉，再把刚移开的旧数据放回
        if (movedAside) {
          try {
            ops.remove(current);
            ops.move(join(dirs.aside, step.target.rel), current);
          } catch (restoreErr) {
            warn(
              `[backup] failed to restore ${step.target.rel} after failed swap: ${restoreErr instanceof Error ? restoreErr.message : restoreErr}`,
            );
          }
        }
        throw new Error(`换入 ${step.target.rel}: ${e instanceof Error ? e.message : e}`);
      }
      applied.push({ step, movedAside });
    }
  } catch (e) {
    rollback();
    throw e;
  }
}
