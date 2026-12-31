/**
 * 独立数据目录的共享凭据镜像注入。
 *
 * 原生客户端在桌面版占用共享数据目录时会回退到独立目录（com.kova.assistant.native）。
 * 新目录的 state.db 是空的，若只靠环境变量凭据，用户在桌面端配置的所有模型都不可见。
 * 这里把桌面端导出到 ~/.kova/credentials.json 的镜像（凭据、自定义 provider、模型表、
 * 默认模型与动态发现缓存）原子对齐进本地 state.db，语义与 sidecar 的
 * injectSharedCredentials 一致：共享文件是配置源，本地为全量镜像。
 *
 * 仅在 KOVA_SEED_SHARED_CREDENTIALS=1 时执行（Rust 端只在回退独立目录时设置），
 * 普通 e2e/测试沙箱不会去读用户真实镜像。源路径可用 KOVA_SHARED_CREDENTIALS_SOURCE 覆盖。
 * 绝不写回源文件。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readCredentialFile } from "pi-protocol/credential-file";
import { getDb } from "../../electron/main/store";
import { encrypt, isSecretCipherReady } from "../../electron/main/secret";
import { logInfo, logWarn } from "../../electron/main/logging";

export function sharedCredentialSourcePath(): string {
  const explicit = process.env.KOVA_SHARED_CREDENTIALS_SOURCE?.trim();
  if (explicit) return explicit;
  return join(homedir(), ".kova", "credentials.json");
}

/** 把一份已解密的共享镜像写进当前 state.db。返回注入的凭据/自定义服务/模型数量。 */
export function seedSharedCredentialMirror(
  decoded: NonNullable<ReturnType<typeof readCredentialFile>>,
  now = new Date().toISOString(),
): { credentials: number; customProviders: number; models: number } {
  const db = getDb();
  const credentials = Object.entries(decoded.credentials).filter(
    ([provider, key]) => provider.length > 0 && typeof key === "string" && key.length > 0,
  );
  const customProviders = decoded.customProviders.filter(
    (row): row is typeof row & { id: string; baseUrl: string } =>
      Boolean(row?.id && row?.baseUrl),
  );
  const models = decoded.models.filter(
    (row): row is typeof row & { provider: string; modelId: string } =>
      Boolean(row?.provider && row?.modelId),
  );

  db.transaction(() => {
    // credentials：全量镜像（共享文件里删掉的 provider 本地也删）
    const keepProviders = new Set(credentials.map(([provider]) => provider));
    for (const row of db.prepare("SELECT provider FROM credentials").all()) {
      const provider = String(row.provider ?? "");
      if (!keepProviders.has(provider)) {
        db.prepare("DELETE FROM credentials WHERE provider = ?1").run(provider);
      }
    }
    const upsertCredential = db.prepare(
      `INSERT INTO credentials (provider, api_key, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(provider) DO UPDATE SET api_key = excluded.api_key, updated_at = excluded.updated_at`,
    );
    for (const [provider, key] of credentials) {
      upsertCredential.run(provider, encrypt(key), now);
    }

    // custom_providers：全量镜像
    const keepCustom = new Set(customProviders.map((row) => row.id));
    for (const row of db.prepare("SELECT id FROM custom_providers").all()) {
      const id = String(row.id ?? "");
      if (!keepCustom.has(id)) {
        db.prepare("DELETE FROM custom_providers WHERE id = ?1").run(id);
      }
    }
    const upsertCustom = db.prepare(
      `INSERT INTO custom_providers
         (id, name, base_url, models, api, enabled, auto_discover, headers)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         base_url = excluded.base_url,
         models = excluded.models,
         api = excluded.api,
         enabled = excluded.enabled,
         auto_discover = excluded.auto_discover,
         headers = excluded.headers`,
    );
    for (const row of customProviders) {
      upsertCustom.run(
        row.id,
        row.name ?? "",
        row.baseUrl,
        row.models || "[]",
        row.api || "openai-chat",
        row.enabled === false ? 0 : 1,
        row.autoDiscover ? 1 : 0,
        row.headers || "{}",
      );
    }

    // models：全量镜像（按 provider 整包替换的语义合并为一次清空再插入）
    db.prepare("DELETE FROM models").run();
    const insertModel = db.prepare(
      `INSERT OR REPLACE INTO models
         (provider, model_id, name, reasoning, context_window, max_tokens,
          input_json, cost_json, prompt_cache_json, enabled)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    );
    for (const row of models) {
      insertModel.run(
        row.provider,
        row.modelId,
        row.name ?? null,
        typeof row.reasoning === "boolean" ? (row.reasoning ? 1 : 0) : null,
        typeof row.contextWindow === "number" ? Math.trunc(row.contextWindow) : null,
        typeof row.maxTokens === "number" ? Math.trunc(row.maxTokens) : null,
        row.input == null ? null : JSON.stringify(row.input),
        row.cost == null ? null : JSON.stringify(row.cost),
        row.promptCache == null ? null : JSON.stringify(row.promptCache),
        row.enabled === false ? 0 : 1,
      );
    }

    // 默认模型：与桌面端同源；缺省时保留本地已有选择。
    if (decoded.currentModel?.provider && decoded.currentModel.modelId) {
      db.prepare(
        `INSERT INTO kv (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(
        "pi.model",
        JSON.stringify({
          provider: decoded.currentModel.provider,
          modelId: decoded.currentModel.modelId,
        }),
      );
    }

    // 动态模型发现缓存：AUTO 模型只存在 kv 缓存里。
    const desiredDiscovery = new Set<string>();
    for (const [providerId, cache] of Object.entries(decoded.discoveryCache ?? {})) {
      if (!providerId || !cache || typeof cache !== "object") continue;
      const key = `pi.dynamic-models.${providerId}`;
      desiredDiscovery.add(key);
      db.prepare(
        `INSERT INTO kv (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(key, JSON.stringify(cache));
    }
    for (const row of db
      .prepare("SELECT key FROM kv WHERE key LIKE 'pi.dynamic-models.%'")
      .all()) {
      const key = String(row.key ?? "");
      if (key && !desiredDiscovery.has(key)) {
        db.prepare("DELETE FROM kv WHERE key = ?1").run(key);
      }
    }
  });

  return {
    credentials: credentials.length,
    customProviders: customProviders.length,
    models: models.length,
  };
}

/** 按环境开关读取共享文件并注入；失败只记日志，不影响宿主启动。 */
export function seedSharedCredentialsIfRequested(): boolean {
  if (process.env.KOVA_SEED_SHARED_CREDENTIALS !== "1") return false;
  if (!isSecretCipherReady()) {
    logWarn("[shared-seed] 主密钥未就绪，跳过共享凭据注入");
    return false;
  }
  const source = sharedCredentialSourcePath();
  if (!existsSync(source)) {
    logInfo(`[shared-seed] 未找到共享凭据文件（${source}），跳过注入`);
    return false;
  }
  let decoded: ReturnType<typeof readCredentialFile>;
  try {
    decoded = readCredentialFile(source);
  } catch (err) {
    logWarn(
      `[shared-seed] 读取共享凭据文件失败（${source}）：${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
  if (!decoded) return false;
  const readable = Object.values(decoded.credentials).filter(
    (key) => typeof key === "string" && key.length > 0,
  ).length;
  if (readable === 0 && decoded.customProviders.length === 0 && decoded.models.length === 0) {
    logWarn(
      `[shared-seed] 共享凭据文件为空或全部无法解密（解密失败 ${decoded.credentialErrors.length} 条），跳过注入`,
    );
    return false;
  }
  try {
    const counts = seedSharedCredentialMirror(decoded);
    if (decoded.credentialErrors.length > 0) {
      logWarn(
        `[shared-seed] 部分凭据解密失败已跳过（${decoded.credentialErrors.length} 条）：${decoded.credentialErrors
          .slice(0, 3)
          .join("; ")}`,
      );
    }
    logInfo(
      `[shared-seed] 已从共享镜像注入：credentials=${counts.credentials}, customProviders=${counts.customProviders}, models=${counts.models}`,
    );
    return true;
  } catch (err) {
    logWarn(
      `[shared-seed] 注入共享凭据镜像失败：${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}
