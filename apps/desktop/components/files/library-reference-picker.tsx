"use client";

/**
 * 「引用资料库文件…」选择器（composer「+」菜单入口）：
 * 大尺寸多选 Dialog 复用 files/library-picker-dialog（搜索 + 表格列 + 底部
 * 已选计数）。确认后把 `:library[...]` 引用芯片插到输入框光标处——引用是
 * 指针，内容不复制；文件之后被移动/删除由草稿守卫（library-ref-guard）
 * 标记并拦截发送。
 */

import type { FC } from "react";
import { toast } from "@/components/ui/toast";
import { insertIntoComposer } from "@/components/agent-thread/cm-composer-input";
import {
  buildLibraryDirective,
  joinFsPath,
} from "@/lib/composer/library-reference";
import { useT } from "@/lib/i18n";
import { LibraryPickerDialog } from "./library-picker-dialog";

export const LibraryReferencePicker: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
}> = ({ open, onOpenChange }) => {
  const tt = useT();
  return (
    <LibraryPickerDialog
      open={open}
      onOpenChange={onOpenChange}
      title={tt("library.referencePicker.title")}
      description={tt("library.referencePicker.description")}
      notesOnly
      onConfirm={(entries, root) => {
        const tokens = entries.map((entry) =>
          buildLibraryDirective({
            rel: entry.rel,
            // 芯片 label 与树/查看器一致用文件名；派生标题只参与搜索
            name: entry.name,
            absPath: joinFsPath(root, entry.rel),
          }),
        );
        if (tokens.length === 0) return;
        if (!insertIntoComposer(tokens.join(" "))) {
          toast.error(tt("library.referencePicker.composerNotReady"));
          return;
        }
        onOpenChange(false);
      }}
    />
  );
};
