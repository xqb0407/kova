"use client";

import { useCallback } from "react";
import { useAui } from "@assistant-ui/react";
import { filePathOf, invoke } from "@/desktop-bridge/core";
import { toast } from "@/components/ui/toast";
import { isDesktop } from "@/lib/desktop-env";
import { pathBasename } from "@/lib/workspace/workspace-store";
import {
  docMimeFromName,
  imageMimeFromName,
  localPathToFileUrl,
  promptFileKind,
  promptFileKindFromName,
  PROMPT_IMAGE_MAX_BYTES,
  PROMPT_IMAGE_MAX_COUNT,
  validatePromptFile,
} from "@/lib/attachments/prompt-attachments";
import { stagePastedText } from "@/lib/attachments/pasted-text";

/** base64 → Uint8Array（逐字符填环避免超长调用栈），attachment_read_base64 回程解码用 */
function b64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * composer 附件添加的共用入口（「+」菜单 / 粘贴 / 整页拖拽共用一套校验与闸门）。
 *
 * 桌面端路径（addPaths）：系统对话框或拖拽拿到绝对路径——
 *  - 图片：读盘成字节（Rust attachment_read_base64，24MiB 传输 sanity 上限）
 *    合成 File 走与粘贴同一条 adapter 管线；超限图由 sidecar 缩放/转码后仍进上下文；
 *  - 文档：保持 file:// 路径载荷，零落盘零复制，sidecar 原位引用。
 * File 入口（addFiles）：粘贴、网页端选择器、非桌面拖拽——File 直进 adapter。
 * addDroppedFiles：桌面拖拽的 File 优先经 webUtils 还原成磁盘路径，走 addPaths
 * （大图不整块读进渲染层）；虚拟文件（无磁盘路径）回退 addFiles。
 * addPastedText：超长纯文本粘贴（见 lib/attachments/pasted-text）——落盘成 .txt
 * 文档附件，输入框只留芯片。
 *
 * 图片沿用单条 4 张的添加时闸门；文档不拦添加（数量由 sidecar 裁决折算说明行）。
 * 不按模型能力隐藏——纯文本模型发图由 sidecar 折算占位说明，UI 恒可用。
 */
export function useAddAttachments() {
  const aui = useAui();

  /** 图片张数闸门（与草稿内已有图片合并计数）；返回是否放行 */
  const allowImage = useCallback((count: number): boolean => {
    if (count < PROMPT_IMAGE_MAX_COUNT) return true;
    toast.error(`单条消息最多 ${PROMPT_IMAGE_MAX_COUNT} 张图片`);
    return false;
  }, []);

  const countImages = useCallback(
    () =>
      (aui.composer.getState().attachments ?? []).filter(
        (a) => a.type === "image",
      ).length,
    [aui],
  );

  const addPaths = useCallback(
    async (paths: readonly string[]): Promise<number> => {
      if (paths.length === 0) return 0;
      const imageCount = countImages();
      let imageTaken = 0;
      let added = 0;
      for (const p of paths) {
        const name = pathBasename(p);
        // dialog/拖拽只给路径、不给 MIME，判类必须走 FromName 那条（见其注释）
        const kind = promptFileKindFromName(name);
        if (!kind) {
          toast.error(
            `「${name}」不是支持的附件（图片 PNG/JPEG/GIF/WebP/BMP，或文档 PDF/Word/Excel/PPT/文本/代码文件）`,
          );
          continue;
        }
        const isImage = kind === "image";
        if (isImage && !allowImage(imageCount + imageTaken)) continue;
        const mime = isImage ? imageMimeFromName(name) : docMimeFromName(name);

        if (isImage) {
          // 图片读盘合成 File，与粘贴同一条 adapter 管线（有缩略图预览、
          // 发送内联 data URL、超限在添加时就 toast 而非发送后被静默省略）
          try {
            const res = await invoke<{ base64: string; size: number }>(
              "attachment_read_base64",
              { path: p },
            );
            imageTaken += 1;
            await aui.composer
              .addAttachment(
                new File([b64ToBytes(res.base64)], name, { type: mime ?? "image/png" }),
              )
              .catch(() => {});
            added += 1;
          } catch (err) {
            toast.error(
              err === "too-large"
                ? `「${name}」超过 ${(PROMPT_IMAGE_MAX_BYTES / (1024 * 1024)).toFixed(0)}MiB 上限`
                : `「${name}」读取失败`,
            );
          }
          continue;
        }

        // 文档保持原路径载荷：原路径编码成 file:// URL 进 content（裸绝对路径
        // 会被 runtime 的 toMediaWireUrl 误包成 base64 data URL；file:// 可原样
        // 通过），发送时 extractPromptAttachments 再解回本地路径进 path 载荷
        await aui.composer
          .addAttachment({
            type: kind,
            name,
            contentType: mime ?? "application/octet-stream",
            content: [
              {
                type: "file",
                data: localPathToFileUrl(p),
                mimeType: mime ?? "application/octet-stream",
                filename: name,
                sourceType: "url",
              },
            ],
          })
          .catch(() => {});
        added += 1;
      }
      return added;
    },
    [allowImage, aui, countImages],
  );

  const addFiles = useCallback(
    async (files: readonly File[]): Promise<number> => {
      if (files.length === 0) return 0;
      const accepted: File[] = [];
      for (const file of files) {
        const err = validatePromptFile(file);
        if (err) toast.error(err);
        else accepted.push(file);
      }
      const imageCount = countImages();
      let imageTaken = 0;
      let added = 0;
      for (const file of accepted) {
        const isImage = promptFileKind(file.name, file.type) === "image";
        if (isImage) {
          if (!allowImage(imageCount + imageTaken)) continue;
          imageTaken += 1;
        }
        await aui.composer.addAttachment(file).catch(() => {});
        added += 1;
      }
      return added;
    },
    [allowImage, aui, countImages],
  );

  /** 拖拽入口：桌面端优先还原磁盘路径（大图不整块进渲染层），虚拟文件回退 File */
  const addDroppedFiles = useCallback(
    async (files: readonly File[]): Promise<number> => {
      if (files.length === 0) return 0;
      const paths: string[] = [];
      const virtual: File[] = [];
      for (const file of files) {
        const path = isDesktop() ? filePathOf(file) : null;
        if (path) paths.push(path);
        else virtual.push(file);
      }
      let added = 0;
      if (paths.length > 0) added += await addPaths(paths);
      if (virtual.length > 0) added += await addFiles(virtual);
      return added;
    },
    [addFiles, addPaths],
  );

  /**
   * 超长粘贴文本 → 文档附件芯片：正文落盘到数据目录的附件区，composer 上只挂
   * 一张带路径载荷的文档卡（发送后气泡里也是同一张卡，点卡可看全文）。
   * 返回 false = 没转成（网页端无本地 FS / 落盘失败），调用方据此把原文插回
   * 输入框——绝不静默吞掉用户内容。
   */
  const addPastedText = useCallback(
    async (text: string, threadId?: string | null): Promise<boolean> => {
      const staged = await stagePastedText(text, threadId);
      if (!staged) return false;
      await aui.composer
        .addAttachment({
          type: "document",
          name: staged.name,
          contentType: "text/plain",
          content: [
            {
              type: "file",
              data: localPathToFileUrl(staged.path),
              mimeType: "text/plain",
              filename: staged.name,
              sourceType: "url",
            },
          ],
        })
        .catch(() => {});
      return true;
    },
    [aui],
  );

  return { addFiles, addPaths, addDroppedFiles, addPastedText };
}
