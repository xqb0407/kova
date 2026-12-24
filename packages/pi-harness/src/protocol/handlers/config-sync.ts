/**
 * 跨机配置同步命令：导出配置包、预览导入差异、备份后应用。
 * 核心读写/热重载在 sync/config-sync.ts；格式/脱敏/加密/校验在 sync/config-pack.ts。
 */
import { send } from "../stream";
import { scopedCwd, scopedProjectId } from "./workspace-cwd";
import {
  applyConfigPackText,
  exportConfigPack,
  previewConfigPackText,
  type ConfigExportOptions,
  type ConfigSelection,
} from "../../sync/config-sync";
import type { ConfigCategory } from "../../sync/config-pack";
import type { CommandHandler } from "../command";

export const handlers: Record<string, CommandHandler> = {
  config_export_pack: async (reqId, msg) => {
    const options: ConfigExportOptions = {
      ...(Array.isArray(msg.categories)
        ? { categories: msg.categories.map((value) => String(value)) as ConfigCategory[] }
        : {}),
      includeSecrets: msg.includeSecrets === true,
      ...(typeof msg.passphrase === "string" ? { passphrase: msg.passphrase } : {}),
    };
    const result = await exportConfigPack(options);
    send({
      id: reqId,
      type: "config_pack",
      data: result.data,
      summary: result.summary,
    });
  },

  config_preview_pack: async (reqId, msg) => {
    const data = typeof msg.data === "string" ? msg.data : "";
    if (!data) throw new Error("config_preview_pack: data is required");
    const result = await previewConfigPackText(
      data,
      typeof msg.passphrase === "string" ? msg.passphrase : undefined,
    );
    send({
      id: reqId,
      type: "config_preview",
      categories: result.categories,
      pack: result.pack,
    });
  },

  config_apply_pack: async (reqId, msg) => {
    const data = typeof msg.data === "string" ? msg.data : "";
    if (!data) throw new Error("config_apply_pack: data is required");
    const selections = Array.isArray(msg.selections)
      ? (msg.selections as ConfigSelection[])
      : undefined;
    const result = await applyConfigPackText(
      data,
      selections,
      typeof msg.passphrase === "string" ? msg.passphrase : undefined,
      {
        ...(scopedCwd(msg.cwd, msg.projectId) ? { cwd: scopedCwd(msg.cwd, msg.projectId) } : {}),
        ...(scopedProjectId(msg.projectId)
          ? { projectId: scopedProjectId(msg.projectId) }
          : {}),
      },
    );
    send({
      id: reqId,
      type: "config_applied",
      items: result.items,
      ...(result.backupDir ? { backupDir: result.backupDir } : {}),
      ...(result.reloadErrors ? { reloadErrors: result.reloadErrors } : {}),
    });
  },
};
