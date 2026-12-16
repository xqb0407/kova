/**
 * prompt 附件（用户图片 + 文档）的解析与闸门（设计：docs/user-image-attachment-plan.md）。
 *
 * 前端经 prompt 消息的 attachments 字段下发（[{ name, mimeType, data | path }]），
 * 这里单点裁决哪些附件进模型上下文 / 落盘：
 * - 图片：MIME 白名单（png/jpeg/gif/webp/bmp；SVG 整体挡掉）、每条 ≤4 张。
 *   **超限不再丢**：图先交给 image-normalize.ts（Photon）解码 → EXIF 摆正 →
 *   缩放到当前模型 inputLimits.images.resize（缺省 2000x2000）→ 逐档降质/降尺寸
 *   直到 base64 ≤ 内联闸门（2MiB 原始字节）→ BMP 转 PNG，然后组装成
 *   ImageContent 交 agent.prompt(text, images)——pi-agent-core 会把图片拼进
 *   user 消息 content，随 agent 消息本体自动落转录（persist 存整条 agent JSON）。
 *   解不开/处理不了才折算成一行说明。
 * - 文档（PDF/Word/Excel/PPT + 文本/配置/代码等）：多模态 API 不吃文档内联，
 *   统一落盘到 <cwd>/.kova/attachments/（时间戳前缀防撞名），路径折算成说明行
 *   追加到 prompt 文本尾部——agent 用文件工具读取处理（docx/pdf 的解析交给
 *   agent 的 bash/技能，文本/代码类由 agent 直接读，本层只负责把文件送到 agent
 *   的工作目录）。两种载荷：
 *   path（桌面端：前端经 Rust attachment_stage 落盘中转，这里校验后复制，
 *   帧不带字节，上限 20MiB）/ data（网页端回退：base64 内联，上限 8MiB 并计入
 *   总体积红线）。
 * - 体积红线：内联附件（图片经归一化后 + data 文档）裸字节合计 ≤
 *   PROMPT_ATTACH_TOTAL_MAX_BYTES（base64 后 ~14.7MiB，低于 Rust 重放缓冲
 *   16MiB），超出者拒收说明。path 模式不占帧体积，不计入。
 *
 * 拒收不抛错不静默：一律折算成一行中文说明追加到 prompt 文本尾部（模型可读、
 * 刷新后可见），与 image-parts 的降级占位哲学一致。
 * 模型能力门在请求侧按元数据收口（pi-ai downgradeUnsupportedImages，补丁已
 * 恢复 user 分支）：目录标为纯文本输入的模型，图片在 transformMessages 阶段
 * 替换为占位文本，转录与 UI 不动；视觉辅助开关打开时，streamFn 先把这些图片
 * 换成带 imageId 的占位（model/image-refs.ts），模型可主动调 see_image 查看；
 * 误标模型可在 设置→模型 修正输入能力，
 * 元数据标成支持图像但端点真拒图的残余由 provider-retry 拒图修复兜底。
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { QueueAttachment } from "pi-protocol";
import { PROMPT_DOC_TYPES, type PromptDocType } from "pi-protocol";
import { IMAGE_INLINE_MAX_BYTES } from "../tools/image-parts";
import {
  IMAGE_INPUT_MAX_BYTES,
  getDefaultImageProcessor,
  imageHints,
  imageLimitsForModel,
  prepareImageBase64,
  type ImageLimitModel,
} from "../tools/image-normalize";
import { normalizeProcessableMime } from "../tools/image-mime";
import type { ImageProcessor } from "../vendor/pi-images/processor";
import { INLINE_IMAGE_TYPES } from "../vendor/pi-images/processor";

/** 单条 prompt 允许携带的图片上限 */
export const PROMPT_IMAGE_MAX_COUNT = 4;

/** 单个文档字节上限（path 模式：前端已落盘中转，这里复制，不受帧体积约束） */
export const PROMPT_DOC_MAX_BYTES = 20 * 1024 * 1024;

/** 单个文档字节上限（data 内联回退：网页端无本地 FS，受请求体/重放缓冲约束） */
export const PROMPT_DOC_INLINE_MAX_BYTES = 8 * 1024 * 1024;

/** 单条 prompt 文档数上限的环境变量名：缺省不按数量截断（0/未设置）——
 *  桌面 path 模式每个文档只占一行路径说明、不再复制落盘，单文档体积与内联
 *  总体积红线已够用；需要防说明行刷屏的部署可配正整数上限。 */
export const PROMPT_DOC_MAX_COUNT_ENV = "PI_PROMPT_DOC_MAX_COUNT";

/** 生效的文档数量上限；0 = 不限（未设置/非法值） */
export function promptDocMaxCount(): number {
  const raw = Number(process.env[PROMPT_DOC_MAX_COUNT_ENV]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** 单条 prompt 内联附件（图片+data 文档）裸字节合计上限（base64 后 ~14.7MiB，
 *  低于 Rust 重放缓冲 16MiB；path 模式不占帧体积，不计入） */
export const PROMPT_ATTACH_TOTAL_MAX_BYTES = 11 * 1024 * 1024;

/** 单条 prompt 图片"输入侧"原始字节合计上限：归一化前先挡住并发解码/内存尖峰
 *  （输出侧仍由 2MiB/张与 11MiB 红线约束）。24MiB/张 × 4 张的理论尖峰太大，
 *  这里按 48MiB 合计收口；超出的图按顺序得到说明行。 */
export const PROMPT_IMAGE_INPUT_TOTAL_MAX_BYTES = 48 * 1024 * 1024;

/** 文档白名单单源在 pi-protocol（与桌面 composer 共用）；这里只补
 *  mime → 代表类型的显式反查（同一 mime 多扩展名时取首项，不再依赖
 *  Object 插入顺序，改分组顺序不会悄悄换掉说明行标签）。 */
const DOC_TYPES = PROMPT_DOC_TYPES;
const DOC_BY_MIME = new Map<string, { ext: string } & PromptDocType>();
for (const [ext, t] of Object.entries(DOC_TYPES)) {
  if (!DOC_BY_MIME.has(t.mime)) DOC_BY_MIME.set(t.mime, { ext, ...t });
}

/**
 * 按扩展名优先、mime 兜底判定文档种类；命中返回种类描述。
 * 客户端 mime 常缺失（系统粘贴板给空 type），扩展名是主判据，mime 只做交叉。
 */
export function docTypeOf(
  name: string,
  mime?: unknown,
): ({ ext: string } & PromptDocType) | null {
  const norm = name.toLowerCase();
  const dot = norm.lastIndexOf(".");
  const ext = dot > 0 ? norm.slice(dot + 1) : "";
  if (ext && DOC_TYPES[ext]) return { ext, ...DOC_TYPES[ext]! };
  const m = typeof mime === "string" ? mime.trim().toLowerCase() : "";
  if (!m) return null;
  const byMime = DOC_BY_MIME.get(m);
  return byMime ? { ...byMime } : null;
}

export type PreparedPromptAttachments = {
  images: ImageContent[];
  /** 拒收/落盘说明行（空数组 = 全部合法）；调用方按行拼接进 prompt 文本尾部 */
  noticeLines: string[];
};

/** preparePromptAttachments 的可选项；processor 供测试注入（缺省懒加载 Photon） */
export type PreparePromptAttachmentsOptions = {
  cwd?: string;
  /** 当前会话模型：只用于 inputLimits.images.resize，不做能力硬门 */
  model?: ImageLimitModel;
  /** undefined = 用默认 Photon；null = 禁用处理（降级回旧内联闸门） */
  processor?: ImageProcessor | null;
  /** 单条 prompt 文档数上限覆盖；undefined = 读 PI_PROMPT_DOC_MAX_COUNT（缺省不限） */
  maxDocs?: number;
};

/** 原始 prompt 文本 + 拒收说明行 → 模态文本（空行分隔，无说明时原样返回） */
export function noticeAppendedText(text: string, noticeLines: string[]): string {
  return noticeLines.length ? `${text}\n${noticeLines.join("\n")}` : text;
}

/** data URL 防御性剥离（约定传裸 base64，历史客户端可能整段粘贴 data URL） */
function stripDataUrl(data: string): string {
  return data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data;
}

/** 文档落盘目录：<cwd>/.kova/attachments（与全局/工作区层 .kova 同居一处） */
export function docSaveDir(cwd: string): string {
  return join(cwd, ".kova", "attachments");
}

/** 文件名消毒：取 basename、去控制字符防路径穿越；空/点名回退 */
function sanitizeDocName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "document";
}

/** 落盘文件名：时间戳前缀防撞名（同一份文档反复粘贴互不覆盖） */
function timestampedName(name: string): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
  return `${stamp}-${sanitizeDocName(name)}`;
}

const fmtBytes = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)}MiB`
    : `${Math.max(1, Math.round(bytes / 1024))}KB`;

/**
 * 入队时把 data 内联的文档先落盘，msg 里换成 path。
 *
 * queue_state 是整行持久化的全量快照：base64 留在队列里，每次入队/取消/
 * 排序都会把整份文档再追加进 session JSONL，几 MB 的文档很快把状态文件
 * 撑大。落盘后快照只带路径，派发时 path 模式照常引用同一文件。
 * - 远程会话（msg.remote）跳过：cwd 是远端路径，本地落盘没有意义；
 * - 落盘失败保留 data（宁可变胖也不丢附件）；图片不处理（要保持内联）。
 * 返回新对象，不改调用方手里的 msg。
 */
export function stageQueuedDocData(
  msg: Record<string, unknown>,
): Record<string, unknown> {
  if (msg.remote) return msg;
  const cwd = typeof msg.cwd === "string" && msg.cwd ? msg.cwd : "";
  const raw = Array.isArray(msg.attachments) ? msg.attachments : [];
  if (!cwd || raw.length === 0) return msg;
  let changed = false;
  const attachments = raw.map((entry, index) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const mimeRaw = item.mimeType ?? item.mediaType;
    const mimeType = typeof mimeRaw === "string" ? mimeRaw : "";
    if (normalizeProcessableMime(mimeType)) return entry;
    const name = typeof item.name === "string" ? item.name : "";
    const doc = docTypeOf(name, mimeType);
    const data = typeof item.data === "string" ? item.data.trim() : "";
    const path = typeof item.path === "string" ? item.path.trim() : "";
    if (!doc || !data || path) return entry;
    try {
      mkdirSync(docSaveDir(cwd), { recursive: true });
      // 序号前缀：同一毫秒内两条同名文档（都叫 config.json）不会互相覆盖
      const staged = join(
        docSaveDir(cwd),
        timestampedName(`${index}-${name || `attachment.${doc.ext}`}`),
      );
      writeFileSync(staged, Buffer.from(stripDataUrl(data), "base64"));
      changed = true;
      const next: Record<string, unknown> = { ...item, path: staged };
      delete next.data;
      return next;
    } catch {
      return entry;
    }
  });
  return changed ? { ...msg, attachments } : msg;
}

/**
 * prompt 消息 → 可进模型的 ImageContent 列表 + 拒收/落盘说明行。
 * 图片按序收满 PROMPT_IMAGE_MAX_COUNT 张；超限图先归一化到模型/内联限制，
 * 处理不了才降级说明；文档按序收满生效上限（opts.maxDocs / PI_PROMPT_DOC_MAX_COUNT，
 * 缺省不限）个（opts.cwd 提供时落盘并说明路径，缺省拒收）；其余与非法项各得一行说明。
 */
export async function preparePromptAttachments(
  msg: Record<string, unknown>,
  opts?: PreparePromptAttachmentsOptions,
): Promise<PreparedPromptAttachments> {
  const raw = Array.isArray(msg.attachments) ? msg.attachments : [];
  if (raw.length === 0) return { images: [], noticeLines: [] };

  const processorOption = opts?.processor;
  const maxDocs = opts?.maxDocs ?? promptDocMaxCount();
  const limits = imageLimitsForModel(opts?.model);
  const noticeLines: string[] = [];
  const images: ImageContent[] = [];
  let docsSaved = 0;
  let totalBytes = 0;
  let imageInputBytes = 0;

  for (let i = 0; i < raw.length; i++) {
    const item = (raw[i] ?? {}) as Record<string, unknown>;
    const rawName =
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim().slice(0, 120)
        : "";
    const mimeRaw = item.mimeType ?? item.mediaType;
    let data = typeof item.data === "string" ? stripDataUrl(item.data.trim()) : "";
    const rawPath = typeof item.path === "string" && item.path.trim() ? item.path.trim() : "";
    let bytes = data ? Buffer.byteLength(data, "base64") : 0;
    const imageMime = normalizeProcessableMime(mimeRaw);
    const docType = imageMime ? null : docTypeOf(rawName, mimeRaw);

    // dialog 直选的图片（path 载荷、无 data）：读盘转 base64，与内联图片走
    // 完全同一套降采样/转码；读盘失败或超过处理上限给专用说明行
    if (!data && rawPath && imageMime) {
      try {
        const st = statSync(rawPath);
        if (!st.isFile() || st.size > IMAGE_INPUT_MAX_BYTES) throw new Error("size");
        data = readFileSync(rawPath).toString("base64");
        bytes = Buffer.byteLength(data, "base64");
      } catch {
        noticeLines.push(
          `[${rawName || `图片${i + 1}`} 已省略：附件图片不可读或超过 ${(IMAGE_INPUT_MAX_BYTES / (1024 * 1024)).toFixed(0)}MiB 处理上限]`,
        );
        continue;
      }
    }

    if (imageMime) {
      const name = rawName || `图片${i + 1}`;
      if (bytes <= 0) {
        noticeLines.push(`[${name} 已省略：图片数据为空]`);
        continue;
      }
      if (bytes > IMAGE_INPUT_MAX_BYTES) {
        noticeLines.push(
          `[${name} 已省略：图片超过 ${(IMAGE_INPUT_MAX_BYTES / (1024 * 1024)).toFixed(0)}MiB 处理上限]`,
        );
        continue;
      }
      if (images.length >= PROMPT_IMAGE_MAX_COUNT) {
        noticeLines.push(`[${name} 已省略：单条消息最多 ${PROMPT_IMAGE_MAX_COUNT} 张图片]`);
        continue;
      }
      // 归一化前合计输入上限：防多张超大图把解码内存/CPU 叠加成尖峰
      if (imageInputBytes + bytes > PROMPT_IMAGE_INPUT_TOTAL_MAX_BYTES) {
        noticeLines.push(`[${name} 已省略：单条消息图片输入总体积超限]`);
        continue;
      }
      imageInputBytes += bytes;
      // 懒加载：只有真的处理图片时才初始化 Photon（文档-only 的 prompt 不碰 WASM）
      const processor =
        processorOption === undefined ? getDefaultImageProcessor() : processorOption;
      // 处理到合规：模型限制（2000x2000 / 4.5MiB）+ 内联闸门（2MiB）取严
      let prepared = await prepareImageBase64(data, imageMime, limits, processor);
      if (!prepared) {
        // 处理器不可用（wasm 加载失败）时维持旧闸门：本来合规的内联图放行
        if (
          processor === null &&
          INLINE_IMAGE_TYPES.has(imageMime) &&
          bytes <= IMAGE_INLINE_MAX_BYTES
        ) {
          prepared = { data, mimeType: imageMime };
        } else {
          noticeLines.push(`[${name} 已省略：图片无法解码或压缩到内联上限]`);
          continue;
        }
      }
      const outBytes = Buffer.byteLength(prepared.data, "base64");
      // 处理器承诺"压到 limits.maxBytes 内"；这里再兜一道（处理器被替换/降级
      // 时也不能把超闸门的 base64 塞进 prompt 帧）
      if (outBytes > IMAGE_INLINE_MAX_BYTES) {
        noticeLines.push(
          `[${name} 已省略：图片无法压缩到 ${(IMAGE_INLINE_MAX_BYTES / (1024 * 1024)).toFixed(0)}MiB 内联上限]`,
        );
        continue;
      }
      if (totalBytes + outBytes > PROMPT_ATTACH_TOTAL_MAX_BYTES) {
        noticeLines.push(`[${name} 已省略：单条消息附件总体积超限]`);
        continue;
      }
      totalBytes += outBytes;
      images.push({ type: "image", data: prepared.data, mimeType: prepared.mimeType });
      noticeLines.push(...imageHints(prepared, imageMime));
      continue;
    }

    const name = rawName || `附件${i + 1}`;

    if (docType) {
      if (maxDocs > 0 && docsSaved >= maxDocs) {
        noticeLines.push(`[${name} 已省略：单条消息最多 ${maxDocs} 个文档]`);
        continue;
      }
      const cwd = opts?.cwd;
      if (!cwd) {
        noticeLines.push(`[${name} 已省略：附件落盘目录不可用]`);
        continue;
      }

      // path 模式：前端给的是真实存在的本地文件（dialog 直选的原文件，或粘贴
      // 经 Rust 中转的落盘文件）——原位引用不复制，不往 cwd 写任何东西
      // （避免污染工作区 git 状态）。说明行直接给绝对路径，agent 用文件工具读。
      if (rawPath) {
        let size = 0;
        try {
          const st = statSync(rawPath);
          if (!st.isFile()) throw new Error("not-file");
          size = st.size;
        } catch {
          noticeLines.push(`[${name} 已省略：附件文件不存在或不可读]`);
          continue;
        }
        if (size > PROMPT_DOC_MAX_BYTES) {
          noticeLines.push(
            `[${name} 已省略：文档超过 ${(PROMPT_DOC_MAX_BYTES / (1024 * 1024)).toFixed(0)}MiB 上限]`,
          );
          continue;
        }
        docsSaved += 1;
        noticeLines.push(
          `[用户附件：${sanitizeDocName(name)}（${docType.label}，${fmtBytes(size)}）位于 ${rawPath}，请用文件工具读取处理]`,
        );
        continue;
      }

      // data 内联回退（网页端）：base64 经帧传输，上限更紧并计入总体积红线
      if (bytes <= 0 || bytes > PROMPT_DOC_INLINE_MAX_BYTES) {
        noticeLines.push(
          `[${name} 已省略：文档超过 ${(PROMPT_DOC_INLINE_MAX_BYTES / (1024 * 1024)).toFixed(0)}MiB 上限]`,
        );
        continue;
      }
      if (totalBytes + bytes > PROMPT_ATTACH_TOTAL_MAX_BYTES) {
        noticeLines.push(`[${name} 已省略：单条消息附件总体积超限]`);
        continue;
      }
      // 序号前缀：同一毫秒内两条同名文档不会互相覆盖
      const fname = timestampedName(`${i}-${name}`);
      try {
        mkdirSync(docSaveDir(cwd), { recursive: true });
        writeFileSync(join(docSaveDir(cwd), fname), Buffer.from(data, "base64"));
      } catch {
        noticeLines.push(`[${name} 已省略：附件落盘失败]`);
        continue;
      }
      totalBytes += bytes;
      docsSaved += 1;
      // 显示名与落盘名都取消毒后的 basename：穿越符不进模型上下文，避免
      // 模型误读出一个目录外的路径
      noticeLines.push(
        `[用户附件：${sanitizeDocName(name)}（${docType.label}，${fmtBytes(bytes)}）已保存到 .kova/attachments/${fname}，请用文件工具读取处理]`,
      );
      continue;
    }

    noticeLines.push(
      `[${name} 已省略：仅支持图片（PNG/JPEG/GIF/WebP/BMP）或文档（PDF/Word/Excel/PPT/文本/代码文件）]`,
    );
  }
  return { images, noticeLines };
}

/* ------------------------- 队列条目的附件透传 -------------------------
 * 队列快照（sessions/prompt-queue.ts）与出队（protocol/handlers/queue.ts）
 * 必须按**前端真实帧形状**过滤附件：{ name, mimeType, data | path }——
 * 这里没有 `type: "image"` 字段（曾按它过滤，导致带图排队项的图片在快照/
 * 出队时被整体丢弃，刷新、重启、接力泵重发全丢图）。两处共用 queueAttachments，
 * 形状一旦再漂移只需改一处。
 *
 * 文档附件同样随队列透传（path 原样 / data 内联）：入队帧里的文档在派发前
 * 并没有落盘或折算说明行，只在 preparePromptAttachments 跑过之后才有——
 * 因此快照持久化必须带上文档，否则重启后的孤儿队列会静默丢掉文档。
 * 队列条 UI 只需要图片缩略图，用 queueImageAttachments 过滤。
 * ------------------------------------------------------------------------- */

/** prompt 帧 attachments → 可随队列携带的附件（图片 + 文档；有 data/path 才收） */
export function queueAttachments(msg: Record<string, unknown>): QueueAttachment[] {
  const raw = Array.isArray(msg.attachments) ? msg.attachments : [];
  const out: QueueAttachment[] = [];
  for (const entry of raw) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const mimeCandidate = item.mimeType ?? item.mediaType;
    // 快照 schema 要求 mimeType 是 string：缺 MIME 时归空串（文档仍可按扩展名判类）
    const mimeType = typeof mimeCandidate === "string" ? mimeCandidate : "";
    const nameFull =
      typeof item.name === "string" && item.name.trim() ? item.name.trim() : "";
    const nameRaw = nameFull ? nameFull.slice(0, 120) : undefined;
    // 可处理图片（含 BMP）或文档白名单；真正的降采样/转码与落盘在出队派发时
    // 由 preparePromptAttachments 做，这里只负责别把合法附件丢掉。
    // 判类用完整 name：120 字截断可能正好切掉扩展名
    const isImage = !!normalizeProcessableMime(mimeType);
    if (!isImage && !docTypeOf(nameFull, mimeType)) continue;
    const data = typeof item.data === "string" && item.data.trim() ? item.data : undefined;
    const path = typeof item.path === "string" && item.path.trim() ? item.path.trim() : undefined;
    if (!data && !path) continue;
    out.push({
      ...(nameRaw ? { name: nameRaw } : {}),
      mimeType,
      ...(data ? { data: stripDataUrl(data.trim()) } : {}),
      ...(path ? { path } : {}),
    });
  }
  return out;
}

/** 队列条 UI / steer 等待行用：只取图片（缩略图渲染按 data/mimeType 读） */
export function queueImageAttachments(msg: Record<string, unknown>): QueueAttachment[] {
  return queueAttachments(msg).filter((att) =>
    normalizeProcessableMime(att.mimeType),
  );
}

/** 出队/重发用：path-only 图片读出字节内联（超过处理上限才拒）；读不了返回 null
 *  （调用方丢弃该项并留痕——重发链路要的是可直接进 prompt 的 data 载荷）。
 *  文档 path 原样返回：重发链路按路径引用，不需要内联（派发时再校验存在性）。
 *  2MiB 内联闸门不在这里：出队派发时 preparePromptAttachments 会先降采样/转码。 */
export function inlineQueueAttachment(att: QueueAttachment): QueueAttachment | null {
  if (att.data) return att;
  if (!att.path) return null;
  if (!normalizeProcessableMime(att.mimeType)) return att;
  try {
    const st = statSync(att.path);
    if (!st.isFile() || st.size > IMAGE_INPUT_MAX_BYTES) return null;
    return { ...att, data: readFileSync(att.path).toString("base64") };
  } catch {
    return null;
  }
}
