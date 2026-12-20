"use client";

/**
 * localStorage 旧项目名称/外观 → 后端项目实体的补齐（幂等，不是一次性）。
 *
 * 触发时机：桌面启动、项目注册表加载后；项目表被重建/清空时也会重新补齐。
 * 规则：
 * - 只补 DB 缺失字段：项目 display_name / appearance_json 为空时，才用
 *   localStorage 对应 cwd 的值回填；DB 已有值不覆盖（避免旧缓存盖新改名）
 * - 没匹配到的 cwd 如果有元数据 → 建隐藏项目（show_when_empty=0）并写入
 * - 都没有 → 保留在备份 key 里，不建空项目
 * - 旧 key 保留为显示缓存，另复制一份到 legacy-backup
 */
import {
  fetchProjects,
  findProjectByPath,
  projectDisplayName,
  saveProject,
  type ProjectRecord,
} from "@/lib/pi/pi-projects";

const LEGACY_NAMES_KEY = "project-display-name-v1";
const LEGACY_APPEARANCE_KEY = "project-appearance-v1";
const BACKUP_KEY = "project-meta.legacy-backup.v1";
const MIGRATION_DONE_KEY = "project-meta.migrated.v1";

type LegacyNames = Record<string, string>;
type LegacyAppearance = Record<string, Record<string, unknown>>;

function readLegacyNames(): LegacyNames {
  try {
    const raw = localStorage.getItem(LEGACY_NAMES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as LegacyNames) : {};
  } catch {
    return {};
  }
}

function readLegacyAppearance(): LegacyAppearance {
  try {
    const raw = localStorage.getItem(LEGACY_APPEARANCE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as LegacyAppearance) : {};
  } catch {
    return {};
  }
}

function writeBackup(names: LegacyNames, appearance: LegacyAppearance): void {
  try {
    localStorage.setItem(BACKUP_KEY, JSON.stringify({ names, appearance }));
  } catch {
    /* 配额/隐私模式：备份失败不阻断 */
  }
}

/**
 * localStorage 旧名称/外观 → 项目实体的补齐入口。
 *
 * 不是严格“一次性”：项目表被重建/清空（重装、回滚清理、换库）后，DB 里
 * 的名称/外观会缺失，而 localStorage 缓存仍在——此时要继续回填，否则侧栏
 * 只剩文件夹 basename。规则：**只补 DB 缺失的字段**，DB 已有值一律不覆盖
 * （避免用本端过期缓存盖掉另一窗口的新改名）。重复执行是幂等的。
 *
 * 单条 cwd 失败（目录已删除、名称冲突等）不阻断其它条目：数据仍在活动
 * key/备份里，只是这条暂时无法写入项目实体。
 */
export async function migrateLegacyProjectMeta(): Promise<boolean> {
  if (typeof window === "undefined" || !window.localStorage) return false;

  const names = readLegacyNames();
  const appearance = readLegacyAppearance();
  const cwds = new Set([...Object.keys(names), ...Object.keys(appearance)]);
  if (cwds.size === 0) {
    localStorage.setItem(MIGRATION_DONE_KEY, JSON.stringify({ at: Date.now() }));
    return false;
  }

  try {
    const projects = await fetchProjects(true);
    const unmatchedNames: LegacyNames = {};
    const unmatchedAppearance: LegacyAppearance = {};
    let applied = 0;
    let failed = 0;
    // 自定义名称现在有唯一校验：历史 localStorage 可能有重名，迁移时给
    // 后来者加序号，避免整条迁移因“名称已存在”被跳过而丢数据。
    const namesById = new Map(
      projects.map((project) => [project.id, projectDisplayName(project).trim()]),
    );
    const nameTaken = (candidate: string, selfId?: string): boolean =>
      [...namesById.entries()].some(
        ([id, value]) =>
          id !== selfId &&
          value.length > 0 &&
          value.toLocaleLowerCase() === candidate.toLocaleLowerCase(),
      );
    const uniqueLegacyName = (base: string, selfId?: string): string => {
      if (!nameTaken(base, selfId)) return base;
      let suffix = 2;
      while (nameTaken(`${base} ${suffix}`, selfId)) suffix += 1;
      return `${base} ${suffix}`;
    };

    // 归一化去重："/x" 与 "/x/" 是同一目录。不去重的话第一条建成隐藏项目、
    // 第二条会在主目录唯一校验上永远失败并反复重试。元数据读取仍用原始 key。
    const seen = new Map<string, string>();
    for (const cwd of cwds) {
      // 受管 worktree 目录属于原项目，不是独立工作空间；旧迁移曾把它建成
      // 空项目卡，删除 worktree 后侧栏会残留 kova-team-… / wt-… 项目。
      if (/[/\\]worktrees[/\\](?:kova-|wt-)/.test(cwd)) continue;
      const norm = cwd.trim().replace(/[\\/]+$/u, "").toLocaleLowerCase();
      if (seen.has(norm)) continue;
      seen.set(norm, cwd);
      const project = findProjectByPath(projects, cwd);
      const name = names[cwd];
      const appearanceData = appearance[cwd];
      const baseName = typeof name === "string" ? name.trim() : "";
      const hasName = Boolean(baseName);
      const hasAppearance = appearanceData && Object.keys(appearanceData).length > 0;

      try {
        if (project) {
          // 只补 DB 缺的字段；DB 已有名称/外观时不覆盖（另一窗口可能更新过）
          const needsName = hasName && !project.displayName?.trim();
          const needsAppearance = hasAppearance && !project.appearanceJson;
          // 旧迁移建的是 show_when_empty=0 的隐藏项目；用户要求旧文件夹都能
          // 作为工作空间出现，这里顺带提升为可见空项目卡。
          const needsShow =
            (hasName || hasAppearance) && !project.showWhenEmpty;
          if (needsName || needsAppearance || needsShow) {
            const finalName = needsName
              ? uniqueLegacyName(baseName, project.id)
              : "";
            if (finalName) namesById.set(project.id, finalName);
            await saveProject({
              id: project.id,
              ...(needsName
                ? { name: finalName, nameIsCustom: true }
                : {}),
              ...(needsAppearance
                ? { appearanceJson: JSON.stringify(appearanceData) }
                : {}),
              ...(needsShow ? { showWhenEmpty: true } : {}),
              folders: project.folders.map((folder) => folder.path),
              primaryPath: project.folders.find((folder) => folder.isPrimary)
                ?.path,
            });
            applied += 1;
          }
        } else if (hasName || hasAppearance) {
          // 没有项目但有元数据：补成工作空间项目（空项目卡也展示，
          // 用户要求“原先的文件夹全部变成项目空间”），元数据一并保留。
          // 即使旧数据没有名称，也显式给一个唯一的回落名（文件夹 basename），
          // 否则与同 basename 的项目撞唯一校验会让这条迁移被跳过。
          const baseLabel =
            cwd.split(/[\\/]/u).filter(Boolean).at(-1) || cwd || "项目";
          const finalName = hasName
            ? uniqueLegacyName(baseName)
            : uniqueLegacyName(baseLabel);
          const created = await saveProject({
            name: finalName,
            nameIsCustom: hasName,
            ...(hasAppearance
              ? { appearanceJson: JSON.stringify(appearanceData) }
              : {}),
            folders: [cwd],
            primaryPath: cwd,
            showWhenEmpty: true,
          });
          namesById.set(created.id, finalName);
          applied += 1;
        } else {
          // 没有项目也没有有效元数据：留备份不建项目
          if (name !== undefined) unmatchedNames[cwd] = name;
          if (appearanceData) unmatchedAppearance[cwd] = appearanceData;
        }
      } catch {
        // 目录不存在/校验失败等：保留在备份里，不阻断其它项目
        failed += 1;
        if (name !== undefined) unmatchedNames[cwd] = name;
        if (appearanceData) unmatchedAppearance[cwd] = appearanceData;
      }
    }

    // 备份旧数据（全量，含未匹配/失败的）。
    // **不删活动 key**：侧栏/胶囊仍从 localStorage 读名称/外观（同步显示缓存），
    // 后端是持久化事实源。删了 key 会导致自定义名称/图标在侧栏消失。
    writeBackup(names, appearance);
    localStorage.setItem(
      MIGRATION_DONE_KEY,
      JSON.stringify({ at: Date.now(), applied, failed }),
    );
    return true;
  } catch {
    // 迁移失败：旧数据保留在活动 key，下次启动重试
    return false;
  }
}

let ensureRunning: Promise<void> | undefined;

/** 还有旧元数据待补齐（活动 key 非空；marker 不再阻断重跑） */
function legacyMetaPending(): boolean {
  try {
    const names = readLegacyNames();
    const appearance = readLegacyAppearance();
    return Object.keys(names).length > 0 || Object.keys(appearance).length > 0;
  } catch {
    return false;
  }
}

/**
 * 启动链路的幂等入口：侧车可能还没就绪，失败按退避重试若干次。
 * 迁移成功后刷新项目注册表，让侧栏立即看到新写入的名称/外观。
 */
export function ensureLegacyProjectMetaMigrated(attempt = 0): Promise<void> {
  ensureRunning ??= (async () => {
    const ok = await migrateLegacyProjectMeta();
    if (!ok && legacyMetaPending()) {
      ensureRunning = undefined;
      if (attempt < 5) {
        const delay = [800, 2_000, 5_000, 10_000, 20_000][attempt] ?? 20_000;
        setTimeout(() => {
          void ensureLegacyProjectMetaMigrated(attempt + 1);
        }, delay);
      }
      return;
    }
    try {
      const { refreshRegistry } = await import("@/lib/pi/pi-projects");
      await refreshRegistry();
    } catch {
      /* 注册表刷新失败不影响迁移结果 */
    }
  })();
  return ensureRunning;
}

/** 测试缝：清掉迁移标记（仅测试用） */
export function resetLegacyMigrationForTest(): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  localStorage.removeItem(MIGRATION_DONE_KEY);
  localStorage.removeItem(BACKUP_KEY);
}

export type { ProjectRecord };
