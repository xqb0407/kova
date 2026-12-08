/**
 * 模型命令：清单/过滤/选择/思考档位与 thinkingLevelMap 覆盖/属性种子反查。
 * 目录本体在 model/（catalog + state + thinking），覆盖应用见 custom-providers。
 */
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { send, sendSessionsChanged } from "../stream";
import { getImageGenConfig } from "../../tools/imagegen-config";
import { findRunBySession, running } from "../../sessions/sessions";
import {
  appendModelChangeRow,
  appendThinkingLevelChangeRow,
} from "../../sessions/transcript";
import { rewriteRunPrompt } from "../../agent/modes";
import { kvSet, modelsAll, modelsDeleteProvider, modelsList, modelsReplace, sessionGet, sessionPrefsSet, type ModelReplaceItem } from "../../storage/hostdb";
import {
  applyRowToCatalogModel,
  clearExtraCatalogModels,
  getCurrentModelKey,
  getLastUsedModelKey,
  getModelDefaultedAttrs,
  getModels,
  isCustomProvider,
  lookupCatalogModelSeed,
  reconcileLastUsedModel,
  setCurrentModelKey,
  setLastUsedModelKey,
  setCurrentThinkingLevel,
  setThinkingMapOverrides,
  THINKING_LEVELS,
  type DefaultedAttr,
  type ThinkingLevel,
} from "../../model/model-catalog";
import { normalizeProviderId } from "../../model/provider-id";
import { logErr } from "../../log";
import type { CommandHandler } from "../command";
import type { Running } from "../../types";

export const handlers: Record<string, CommandHandler> = {
  list_models: async (reqId, msg) => {
    // authedOnly = 只回已配置凭据的厂商（移动端）：全目录是 1500+ 条/数百 KB 的
    // 单帧 NDJSON，桌面浏览器无感，但 iOS 的 WebSocket 对超大单帧不友好——
    // 手机上整帧丢失，表现为模型目录永远为空。桌面端不传此参数，行为不变。
    const authedOnly = msg.authedOnly === true;
    const models = getModels();
    const out: {
      provider: string;
      providerName: string;
      id: string;
      name: string;
      reasoning: boolean;
      /** 该模型实际支持的思考档位（pi-ai 按 reasoning + thinkingLevelMap 推导，不含 off） */
      supportedThinkingLevels: string[];
      /** 生效中的思考参数映射（目录原值 + 前端覆盖合并；编辑器种子） */
      thinkingLevelMap: Record<string, string | null> | null;
      contextWindow: number;
      maxTokens: number;
      /** 仍由 sidecar 缺省猜测值占位的属性（空 = 目录真值或用户已填） */
      defaultedAttrs: DefaultedAttr[];
      input: string[];
      /** 图片输入能力三态：null = 未声明（请求侧不预剥图） */
      supportsImage: boolean | null;
      cost: Record<string, unknown>;
      /** prompt cache TTL（秒）：模型属性弹窗回显用（undefined = 未声明，不参与缓存保活） */
      promptCache?: { short?: number; long?: number };
      enabled: boolean;
      authed: boolean;
      /** 用户标记"可生成图片"（设置 → 模型属性勾选）：文生图默认模型下拉据此过滤 */
      t2i: boolean;
    }[] = [];
    const providerMap = new Map<string, { id: string; name: string; authed: boolean }>();
    // models 表行：enabled 位 + 属性覆盖（属性已在启动/保存时合并进目录模型对象）。
    // 行语义是稀疏白名单：provider 有行时，行 enabled=1 可见、无行/enabled=0 隐藏；无任何行 = 全可见。
    const rows = await modelsAll();
    const enabledMap = new Map<string, boolean>();
    const hasRows = new Set<string>();
    for (const r of rows) {
      enabledMap.set(`${r.provider}/${r.modelId}`, r.enabled);
      hasRows.add(r.provider);
    }
    // 生图能力标记：imagegen 配置里的 imageModels 清单（"provider/modelId"）覆盖层
    const t2iSet = new Set(getImageGenConfig().imageModels);
    for (const p of models.getProviders()) {
      let authed = false;
      try {
        authed = (await models.getAuth(p.id)) !== undefined;
      } catch {
        authed = false;
      }
      if (authedOnly && !authed) continue;
      providerMap.set(p.id, { id: p.id, name: p.name, authed });
      // 稀疏白名单语义只属于内置厂商的勾选过滤。自定义服务的 models 行是
      // 手写清单而非过滤集，AUTO 模型按设计不落行——无行不能判成隐藏，否则
      // 动态发现模型会在 ACP 和桌面选择器里一起消失（有手写行时必然发生）。
      const customProvider = isCustomProvider(p.id);
      for (const m of p.getModels()) {
        const rowEnabled = enabledMap.get(`${p.id}/${m.id}`);
        out.push({
          provider: p.id,
          providerName: p.name,
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          supportedThinkingLevels: getSupportedThinkingLevels(m).filter(
            (l) => l !== "off",
          ),
          thinkingLevelMap: (m.thinkingLevelMap ??
            null) as Record<string, string | null> | null,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          defaultedAttrs: getModelDefaultedAttrs(p.id, m.id),
          input: m.input,
          supportsImage:
            m.supportsImage === null
              ? null
              : (m.supportsImage ?? m.input.includes("image")),
          cost: m.cost as unknown as Record<string, unknown>,
          promptCache: m.promptCache ?? undefined,
          enabled:
            hasRows.has(p.id) && !customProvider
              ? (rowEnabled ?? false)
              : (rowEnabled ?? true),
          authed,
          t2i: t2iSet.has(`${p.id}/${m.id}`),
        });
      }
    }
    send({
      id: reqId,
      type: "models",
      models: out,
      providers: [...providerMap.values()],
    });
  },

  get_provider_filter: async (reqId, msg) => {
    const provider = String(msg.provider ?? "");
    const rows = await modelsList(provider);
    // 无行 = 从未设置过滤（目录全可见）；有行 = 勾选集为 enabled=1 的行
    const modelIds = rows.length
      ? rows.filter((r) => r.enabled).map((r) => r.modelId)
      : null;
    send({ id: reqId, type: "provider_filter", provider, models: modelIds });
  },

  set_provider_filter: async (reqId, msg) => {
    const provider = String(msg.provider ?? "");
    const checked = new Set(
      Array.isArray(msg.models)
        ? (msg.models as unknown[]).filter(
            (s): s is string => typeof s === "string" && !!s.trim(),
          )
        : [],
    );
    if (checked.size === 0) {
      // 空勾选 = 清除过滤记录（目录恢复全可见）；目录外新增模型没有目录兜底，
      // 行删掉后必须同步摘掉内存里挂载的 extras，否则会"复活"到全可见清单
      await modelsDeleteProvider(provider);
      clearExtraCatalogModels(provider);
      // lastUsed 可能正指向刚被摘掉的目录外模型
      await reconcileLastUsedModel();
      send({ id: reqId, type: "provider_filter", provider, models: null });
      return;
    }
    // 勾选集写 enabled=1 行（属性覆盖保留）；未勾选的既有行保留属性、enabled=0
    const existing = new Map(
      (await modelsList(provider)).map((r) => [r.modelId, r]),
    );
    const items: ModelReplaceItem[] = [];
    for (const id of checked) {
      const base = existing.get(id);
      items.push({
        modelId: id,
        enabled: true,
        name: base?.name ?? null,
        reasoning: base?.reasoning ?? null,
        contextWindow: base?.contextWindow ?? null,
        maxTokens: base?.maxTokens ?? null,
        input: base?.input ?? null,
        cost: base?.cost ?? null,
      });
    }
    for (const row of existing.values()) {
      if (checked.has(row.modelId)) continue;
      items.push({
        modelId: row.modelId,
        enabled: false,
        name: row.name,
        reasoning: row.reasoning,
        contextWindow: row.contextWindow,
        maxTokens: row.maxTokens,
        input: row.input,
        cost: row.cost,
      });
    }
    await modelsReplace(provider, items);
    // 新勾选的目录外模型（内置厂商手动添加的 modelId）按行挂进目录；既有模型重放覆盖
    for (const item of items) {
      applyRowToCatalogModel({
        provider,
        modelId: item.modelId,
        name: item.name ?? null,
        reasoning: item.reasoning ?? null,
        contextWindow: item.contextWindow ?? null,
        maxTokens: item.maxTokens ?? null,
        input: item.input ?? null,
        cost: item.cost ?? null,
      });
    }
    // 勾选变化可能把最近使用的模型隐藏掉：按新可见性自愈（失效→默认/清空）
    await reconcileLastUsedModel();
    send({
      id: reqId,
      type: "provider_filter",
      provider,
      models: [...checked],
    });
  },

  set_model: async (reqId, msg) => {
    const provider = normalizeProviderId(String(msg.provider ?? ""));
    const modelId = String(msg.modelId ?? "");
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId.trim() : "";
    const model = getModels().getModel(provider, modelId);
    if (!model) throw new Error(`model not found: ${provider}/${modelId}`);
    const auth = await getModels().getAuth(provider).catch(() => undefined);
    if (!auth) throw new Error(`no credentials configured for ${provider}/${modelId}`);
    // 定靶形态先校验会话存在（校验全部前置：被拒命令不得留下任何状态变更）
    if (sessionId && !(await sessionGet(sessionId)))
      throw new Error(`session not found: ${sessionId}`);
    // 模型行是系统提示词环境段的一部分：换模型后整段重排，驻留 run 即时生效
    const restamp = async (run: Running): Promise<void> => {
      run.agent.state.model = model;
      // 模型行属于环境段：换模型整体重写（换模型本来就会丢缓存）。
      rewriteRunPrompt(run, model);
      // see_image 按主模型图像能力条件注册：换模型后工具表整组重建，既保证
      // 能力跨界即时生效，也清掉上一次重建失败可能留下的陈旧工具表。重建
      // 失败不回滚已生效的模型切换（下一次换模型/开关重建会自愈）。
      try {
        // 动态导入：sessions/resolve 经 automation 链回到 protocol.ts（防环）
        const { reloadToolsForRun } = await import("../../sessions/resolve");
        await reloadToolsForRun(run);
      } catch (err) {
        logErr("set_model: reload tools failed:", err);
      }
    };
    if (sessionId) {
      // 会话定靶（对话页选择器）：转录 model_change 行 = 会话模型真值（§6 M4），
      // 只落被点名的会话——盖写所有驻留会话正是「A 切模型、B 跟着变」的根因。
      // 全局默认（kv pi.model / currentModelKey）不随对话页选择漂移：那是设置页
      // 「默认模型」的专属真值，漂移会把无记录会话的显示与运行模型一起盖掉。
      // 偏好行同步 await（前端紧接的快照回拉必须读到新值，fire-and-forget 会竞态）
      const owner = findRunBySession(sessionId);
      if (owner) await restamp(owner.run);
      appendModelChangeRow(sessionId, provider, modelId);
      await sessionPrefsSet(sessionId, { modelProvider: provider, modelId }).catch(() => {});
      sendSessionsChanged("updated", sessionId);
    } else {
      // 全局默认变更（设置页/启动恢复）：kv 持久化（重启由 initCurrentModelKey 恢复），
      // 供新会话与从未显式选过模型的会话跟随；只即时刷「从未显式选过模型」的驻留 run
      // （无偏好行 = 真值跟随全局默认）；已有自身选择的会话保持原模型，不落行
      setCurrentModelKey({ provider, modelId });
      void kvSet("pi.model", JSON.stringify({ provider, modelId })).catch(() => {});
      for (const run of running.values()) {
        const row = await sessionGet(run.sessionId);
        if (row?.modelProvider && row?.modelId) continue;
        await restamp(run);
      }
    }
    // 最近使用缓存：会话定靶切换 = 用户主动切换，恒记录；全局形态只有显式
    // 标记（设置页/引导页的用户选择）才记录——启动恢复的 set_model 不带标记，
    // 否则每次启动都会把 lastUsed 冲回默认模型。
    if (sessionId || msg.rememberAsLastUsed === true) {
      await setLastUsedModelKey({ provider, modelId });
    }
    send({ id: reqId, type: "model", provider, modelId });
  },

  /** 草稿期切换模型（还没有 sessionId，不能走全局 set_model 改默认模型）：
   *  只更新最近使用缓存，供新会话初始选择 */
  set_last_used_model: async (reqId, msg) => {
    const provider = normalizeProviderId(String(msg.provider ?? ""));
    const modelId = String(msg.modelId ?? "");
    const model = getModels().getModel(provider, modelId);
    if (!model) throw new Error(`model not found: ${provider}/${modelId}`);
    const auth = await getModels().getAuth(provider).catch(() => undefined);
    if (!auth)
      throw new Error(`no credentials configured for ${provider}/${modelId}`);
    await setLastUsedModelKey({ provider, modelId });
    send({ id: reqId, type: "last_used_model", provider, modelId });
  },

  get_model: async (reqId) => {
    // 读之前自愈一次：外部改动（凭据/过滤/目录）可能让缓存失效，前端拿到的
    // 应当已经是「失效 → 默认（默认也不可用则空）」之后的值
    await reconcileLastUsedModel();
    const mk = getCurrentModelKey();
    const lastUsed = getLastUsedModelKey();
    send({
      id: reqId,
      type: "model",
      provider: mk ? normalizeProviderId(mk.provider) : "",
      modelId: mk?.modelId ?? "",
      // 最近使用缓存随真值一起下发：前端新对话草稿的显示回退链要用它
      lastUsedProvider: lastUsed?.provider ?? "",
      lastUsedModelId: lastUsed?.modelId ?? "",
    });
  },

  set_thinking: async (reqId, msg) => {
    const level = String(msg.level ?? "");
    if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
      throw new Error(`unknown thinking level: ${level}`);
    }
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId.trim() : "";
    // 定靶形态先校验会话存在（与 set_model 同规：被拒命令不得留下任何状态变更）
    if (sessionId && !(await sessionGet(sessionId)))
      throw new Error(`session not found: ${sessionId}`);
    if (sessionId) {
      // 会话定靶（档位选择器）：转录 thinking_level_change 行 = 会话档位真值（§6 M4），
      // 只落被点名的会话；默认档位（kv pi.thinking）不随对话页选择漂移
      const owner = findRunBySession(sessionId);
      if (owner) owner.run.agent.state.thinkingLevel = level as ThinkingLevel;
      appendThinkingLevelChangeRow(sessionId, level);
      await sessionPrefsSet(sessionId, { thinkingLevel: level }).catch(() => {});
      sendSessionsChanged("updated", sessionId);
    } else {
      // 默认档位变更（设置页/启动恢复）：kv 持久化供新会话与从未定靶选档的会话跟随；
      // 只即时刷「从未显式选过档位」的驻留 run（无偏好行 = 真值跟随全局默认），不落行
      setCurrentThinkingLevel(level as ThinkingLevel);
      void kvSet("pi.thinking", level).catch(() => {});
      for (const run of running.values()) {
        const row = await sessionGet(run.sessionId);
        if (row?.thinkingLevel) continue;
        run.agent.state.thinkingLevel = level as ThinkingLevel;
      }
    }
    send({ id: reqId, type: "thinking", level });
  },

  set_thinking_maps: async (reqId, msg) => {
    // 模型级思考参数映射整包替换（前端 kv 是事实源，这里是内存副本）：
    // {"provider/modelId": {"off":"none","minimal":null,...}}，见 model-catalog
    const applied = setThinkingMapOverrides(msg.maps);
    send({ id: reqId, type: "thinking_maps", applied });
  },

  lookup_thinking_seed: async (reqId, msg) => {
    // 属性弹窗预填：自定义/目录外模型按 modelId 反查内置目录的属性种子
    //（思考参数 + contextWindow/maxTokens/input/cost 目录真值）
    const modelId = String(msg.modelId ?? "").trim();
    send({
      id: reqId,
      type: "thinking_seed",
      seed: modelId ? (lookupCatalogModelSeed(modelId) ?? null) : null,
    });
  },
};
