/**
 * 浏览器轮尾截图落盘：本轮用过 browser_* 工具的轮次，在 agent_end 时对当前
 * 激活标签补一张「最终状态」截图，写到 `<sessionsDir>/turn-shots/<sessionId>/`。
 * 渲染端经 data-turnShot 旁路帧拿到 ref（相对路径），按需用 turn_shot_read
 * 命令取回字节——字节不过协议流、不进转录，localStorage 台账只存 ref。
 *
 * 生命周期：每会话 LRU 上限（TURN_SHOT_MAX_FILES）淘汰最旧；会话删除时整目录
 * 清理（handlers/sessions.ts 与 artifact-store 同点）。
 */
import { randomBytes } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { sessionsDirRoot } from "../storage/storage";

export const TURN_SHOT_MAX_FILES = 12;
/** 单文件 8MB：webview 面板 PNG 的实际上限远小于此，防异常载荷写盘 */
export const TURN_SHOT_MAX_BYTES = 8 * 1024 * 1024;

export type TurnShotInput = {
  sessionId: string;
  base64: string;
  mimeType: string;
  width?: number;
  height?: number;
  /** 截图时的页面地址（渲染端「在浏览器中打开」入口） */
  url?: string;
};

export type SavedTurnShot = {
  /** 相对 sessions 根的路径：`turn-shots/<sessionId>/<file>` */
  ref: string;
  bytes: number;
};

function turnShotsRoot(): string {
  return resolve(sessionsDirRoot() || "./sessions", "turn-shots");
}

function safeSegment(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned || "unknown";
}

function sessionDir(sessionId: string): string {
  return join(turnShotsRoot(), safeSegment(sessionId));
}

function extFor(mimeType: string): string {
  if (/png/i.test(mimeType)) return "png";
  if (/jpe?g/i.test(mimeType)) return "jpg";
  if (/webp/i.test(mimeType)) return "webp";
  if (/gif/i.test(mimeType)) return "gif";
  return "png";
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

/** 每会话 LRU：超出上限时按 mtime 淘汰最旧（尽力而为，失败不影响本次写入） */
async function pruneSessionDirectory(directory: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  const files: { path: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(directory, entry.name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      files.push({ path, mtimeMs: info.mtimeMs });
    } catch {
      /* 扫描窗口内消失：忽略 */
    }
  }
  files.sort((left, right) => left.mtimeMs - right.mtimeMs);
  for (const file of files.slice(0, Math.max(0, files.length - TURN_SHOT_MAX_FILES))) {
    await unlink(file.path).catch(() => undefined);
  }
}

/** 保存一张轮尾截图；任何失败返回 null（截图是展示增强，绝不影响轮次结算） */
export async function saveTurnShot(input: TurnShotInput): Promise<SavedTurnShot | null> {
  if (!input.sessionId || typeof input.base64 !== "string" || input.base64.length === 0) {
    return null;
  }
  const bytes = Buffer.byteLength(input.base64, "base64");
  if (bytes <= 0 || bytes > TURN_SHOT_MAX_BYTES) return null;
  try {
    const root = turnShotsRoot();
    const directory = sessionDir(input.sessionId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const realRoot = await realpath(root);
    const realDirectory = await realpath(directory);
    if (!isWithin(realRoot, realDirectory)) return null;

    const fileName = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.${extFor(input.mimeType)}`;
    const target = join(realDirectory, fileName);
    // 临时文件 + rename：避免半截文件被 read 命中
    const temp = join(realDirectory, `.${fileName}.${randomBytes(4).toString("hex")}.tmp`);
    await writeFile(temp, Buffer.from(input.base64, "base64"), { mode: 0o600, flag: "wx" });
    try {
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    await pruneSessionDirectory(realDirectory).catch(() => undefined);
    return {
      ref: `turn-shots/${safeSegment(input.sessionId)}/${fileName}`,
      bytes,
    };
  } catch {
    return null;
  }
}

/** 按 ref 读回截图字节；ref 越界/不存在/超限返回 null */
export async function readTurnShot(
  sessionId: string,
  ref: string,
): Promise<{ base64: string; mimeType: string } | null> {
  if (!sessionId || !ref) return null;
  // ref 必须形如 turn-shots/<sessionId>/<file>：只认 basename，拒绝任何路径穿越
  const fileName = ref.split("/").pop() ?? "";
  if (!fileName || fileName.startsWith(".") || !/^[A-Za-z0-9._-]+$/.test(fileName)) return null;
  if (!ref.startsWith(`turn-shots/${safeSegment(sessionId)}/`)) return null;
  try {
    const root = turnShotsRoot();
    const directory = sessionDir(sessionId);
    const realRoot = await realpath(root);
    const realDirectory = await realpath(directory);
    if (!isWithin(realRoot, realDirectory)) return null;
    const target = join(realDirectory, fileName);
    const realTarget = await realpath(target);
    if (!isWithin(realDirectory, realTarget)) return null;
    const info = await stat(realTarget);
    if (!info.isFile() || info.size <= 0 || info.size > TURN_SHOT_MAX_BYTES) return null;
    const bytes = await readFile(realTarget);
    return {
      base64: bytes.toString("base64"),
      mimeType: mimeFor(fileName),
    };
  } catch {
    return null;
  }
}

function mimeFor(fileName: string): string {
  if (fileName.endsWith(".jpg")) return "image/jpeg";
  if (fileName.endsWith(".webp")) return "image/webp";
  if (fileName.endsWith(".gif")) return "image/gif";
  return "image/png";
}

/** 会话删除时清掉它的轮尾截图目录 */
export async function removeSessionTurnShots(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const root = turnShotsRoot();
  const directory = sessionDir(sessionId);
  try {
    const realRoot = await realpath(root);
    const realDirectory = await realpath(directory);
    if (!isWithin(realRoot, realDirectory)) return;
    await rm(realDirectory, { recursive: true, force: true });
  } catch {
    /* 目录不存在 = 无事可做 */
  }
}
