"use client";

/**
 * 「添加 / 编辑模型」弹窗（新版样式）。纯 props 驱动，不接 sidecar —— 正式接入时
 * 由 model-settings 喂 providers / initial / onSave / onFetchModels。
 *
 * 两种形态（与旧「添加 AI 服务」弹窗等价，版式换新）：
 * - 内置厂商：提供商 + API Key + 补充凭据字段（extraCredentialFields 声明的，
 *   如 Cloudflare 的 Account/Gateway ID）+ 模型启用勾选区（getProviderModels 给
 *   目录全集；保存时把启用集原样交给调用方走 set_provider_filter）。
 * - 自定义（CUSTOM_PROVIDER_ID）：提供商与名称同排，再展开 API 格式 / 接口地址 /
 *   API Key / 自定义 Headers / 模型。模型区一行一个：行内只留图标 + 名称 + 容量
 *   摘要 + 属性/删除，「属性」开「模型属性」二级弹窗（复用 model-attr-editor 的
 *   AttrEditor）；「自动获取」按接口地址拉列表后开「已获取模型」勾选加入。
 *
 * 编辑模式（initial）：提供商下拉锁死；API Key 不回填（sidecar 只回掩码），
 * 留空保存 = 保持原 Key（内置与自定义端点同语义）。
 *
 * 提供商下拉走 Popover/Portal：表单区会滚动，absolute 面板会被裁剪。
 * 表单状态放在 ModelAddForm 里：DialogContent 关闭即卸载，下次打开按 initial
 * 重新初始化，不用靠 effect 盯 open 去重置。
 */

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FC,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Settings2Icon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ProviderIcon } from "@/components/custom-ui/provider-icon";
import {
  AttrEditor,
  emptyAttrDraft,
  specToAttrDraft,
  type AttrDraft,
} from "@/components/settings/components/model-attr-editor";
import {
  addBuiltinModelIds,
  addModelRow,
  attrSummary,
  baseUrlError,
  buildSaveInput,
  canSave as canSaveGate,
  cleanHeaders,
  extraBuiltinModelIds,
  filterBuiltinModels,
  filterModelRows,
  isDraftFresh,
  mergeSeed,
  modelIdError,
  normalizeBaseUrl,
  parseModelIds,
  seedDraftWithModelSpec,
  thinkingSummary,
  toggleAllVisible,
  type ModelRow,
} from "@/components/settings/components/model-add-dialog-logic";
import type {
  PiCustomApiKind,
  PiCustomModelSpec,
  PiFetchedModelDetail,
  PiFetchedModelsResult,
} from "@/lib/pi/pi-bridge";
import { fmtContextWindow } from "@/lib/model/model-format";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** 「自定义」选项的 providerId：调用方据此区分内置厂商与自定义端点 */
export { CUSTOM_PROVIDER_ID } from "@/components/settings/components/model-add-dialog-logic";
import { CUSTOM_PROVIDER_ID } from "@/components/settings/components/model-add-dialog-logic";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export type ModelAddProviderOption = { id: string; name: string };

export type ModelAddHeader = { name: string; value: string };

/** 内置服务的目录模型（启用勾选区条目） */
export type ModelAddBuiltinModel = {
  id: string;
  name?: string;
  contextWindow?: number;
  /** 目录生效值：给了它，行内才有「属性」可改（上下文/输出/模态/单价/思考…） */
  spec?: PiCustomModelSpec;
  /** 思考档位现值（目录 supportedThinkingLevels）与关闭下发值、生图标记 */
  thinkingLevels?: string[];
  thinkingOff?: string;
  t2i?: boolean;
};

/** 内置服务的目录全集 + 当前启用集（null 语义由父层折算成全选） */
export type ModelAddBuiltinCatalog = {
  models: ModelAddBuiltinModel[];
  selected: string[];
};

/** 目录种子（lookup_thinking_seed 应答的结构子集）：新增模型属性预填用 */
export type ModelAddModelSeed = {
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  input: string[];
  thinkingLevelMap?: Record<string, string | null> | null;
  supportedThinkingLevels: string[];
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
};

/** 一个待保存的自定义模型：属性提交口径照旧流程（spec 只带用户改过的/缺省的） */
export type ModelAddModelInput = {
  id: string;
  spec: PiCustomModelSpec;
  /** 勾选的思考档位（thinkingLevelMap 键） */
  thinkingLevels: string[];
  /** 关闭思考时下发的参数值（空 = 不发） */
  thinkingOff: string;
  /** 可生成图片标记（imagegen 配置覆盖层） */
  t2i: boolean;
  /** 本次在弹窗里进过属性编辑（草稿非空且确定过）。没进过 = 不落思考映射/
   *  生图标记，避免拿缺省值把目录推导覆盖成显式关闭 */
  touched?: boolean;
};

export type ModelAddCustomInput = {
  name: string;
  api: PiCustomApiKind;
  baseUrl: string;
  /** 已去掉空名行 */
  headers: ModelAddHeader[];
  models: ModelAddModelInput[];
  /** 动态模型发现：注册合并发现缓存里的 AUTO 模型（见 docs/dynamic-model-discovery.md） */
  autoDiscover: boolean;
};

export type ModelAddSaveInput = {
  providerId: string;
  apiKey: string;
  /** 内置服务的非密钥补充字段（仅声明了字段的 provider 会带） */
  env?: Record<string, string>;
  /** 内置服务的启用模型集（全选也照发，与旧行为一致） */
  models?: string[];
  /** 内置厂商：本次在弹窗里改过属性的模型，保存时逐个与目录求差落 update_model */
  modelAttrs?: ModelAddModelInput[];
  /** providerId === CUSTOM_PROVIDER_ID 时才有 */
  custom?: ModelAddCustomInput;
};

export type ModelAddFetchInput = Pick<
  ModelAddCustomInput,
  "api" | "baseUrl" | "headers"
> & {
  apiKey: string;
  /** 编辑态密钥留空时带上：sidecar 按 providerId 取已存凭据兜底 */
  providerId?: string;
};

/** 「测试连接」入参：拉取参数 + 用来发最小请求的模型 id */
export type ModelAddTestInput = ModelAddFetchInput & { model: string };

/** 编辑模式预填：内置厂商给凭据/启用集，自定义端点给完整表单 */
export type ModelAddInitial = {
  providerId: string;
  /** 编辑态掩码提示（sidecar 只回掩码，明文不进渲染进程） */
  apiKeyMasked?: string;
  /** 内置服务：补充字段初值（明文存 kv，直接回填可改） */
  env?: Record<string, string>;
  /** 内置服务：当前启用集（目录全集由 getProviderModels 动态给） */
  builtinSelected?: string[];
  /** 自定义端点：完整预填 */
  custom?: {
    name: string;
    api: PiCustomApiKind;
    baseUrl: string;
    headers: ModelAddHeader[];
    models: ModelAddModelInput[];
    /** 动态模型发现开关现值（编辑态回填） */
    autoDiscover?: boolean;
  };
};

export type ModelAddDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 内置厂商；「自定义」由组件固定追加在末尾，不要在这里传 */
  providers: ModelAddProviderOption[];
  onSave: (input: ModelAddSaveInput) => void | Promise<void>;
  /** 编辑模式预填；null/缺席 = 新增 */
  initial?: ModelAddInitial | null;
  /** 内置服务的补充凭据字段（如 Cloudflare 的 Account/Gateway ID），按 providerId 索引 */
  extraCredentialFields?: Record<
    string,
    { name: string; label: string; hintKey?: string }[]
  >;
  /** 内置服务的目录全集与当前启用集（启用勾选区候选），按 providerId 现取。
   *  异步：父层要查 get_provider_filter 才知道已启用的子集 */
  getProviderModels?: (providerId: string) => Promise<ModelAddBuiltinCatalog>;
  /** 「自动获取」：按接口地址拉模型 id 列表。不传则按钮不显示 */
  onFetchModels?: (input: ModelAddFetchInput) => Promise<PiFetchedModelsResult>;
  /** 「测试连接」：用表单当前值 + 第一个模型发一条最小请求，成功 resolve、失败 reject。
   *  不传则按钮不显示 */
  onTestConnection?: (input: ModelAddTestInput) => Promise<void>;
  /** 目录种子查询（旧弹窗的 lookup_thinking_seed）：新增/目录外模型的属性弹窗
   *  预填用，只补空字段不覆盖已填值。不传则属性弹窗全空 */
  onLookupSeed?: (modelId: string) => Promise<ModelAddModelSeed | null>;
  /** 保存失败的错误：显示在页脚上方，弹窗保持打开可改 */
  error?: string | null;
  /** 保存进行中：保存按钮禁用并显示"保存中…" */
  saving?: boolean;
};

const CUSTOM_OPTION: ModelAddProviderOption = {
  id: CUSTOM_PROVIDER_ID,
  name: "",
};

const API_FORMATS: {
  value: PiCustomApiKind;
  label: string;
  endpoint: string;
}[] = [
  {
    value: "openai-chat",
    label: "OpenAI Chat Completions",
    endpoint: "/chat/completions",
  },
  {
    value: "openai-responses",
    label: "OpenAI Responses",
    endpoint: "/responses",
  },
  {
    value: "anthropic-messages",
    label: "Anthropic Messages",
    endpoint: "/v1/messages",
  },
];

/**
 * 与 ui/Input 同一套填充式外观，给套不了 Input 的控件用（combobox 触发器是 button）。
 * 聚焦态的两份字面量是因为 Tailwind 静态扫描，拼不出来。
 */
const CONTROL =
  "bg-muted/60 hover:bg-muted h-9 w-full rounded-lg border border-transparent px-3 text-sm transition-colors outline-none";
const CONTROL_FOCUS_VISIBLE =
  "focus-visible:bg-background focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50";

/** 必填星标 */
const Req: FC = () => (
  <span className="text-destructive ms-0.5" aria-hidden>
    *
  </span>
);

const Field: FC<{
  label: ReactNode;
  htmlFor: string;
  required?: boolean;
  children: ReactNode;
}> = ({ label, htmlFor, required, children }) => (
  <div className="flex flex-col gap-2">
    <label htmlFor={htmlFor} className="text-sm font-medium">
      {label}
      {required && <Req />}
    </label>
    {children}
  </div>
);

/** 无单一控件可关联的区块（Headers、模型）：标题 + 内容 */
const Section: FC<{
  label: ReactNode;
  required?: boolean;
  children: ReactNode;
}> = ({ label, required, children }) => (
  <div className="flex flex-col gap-2.5">
    <div className="text-sm font-medium">
      {label}
      {required && <Req />}
    </div>
    {children}
  </div>
);

/** 「+ 添加」：沿用系统 outline 按钮 */
const AddButton: FC<{ onClick: () => void; children: ReactNode }> = ({
  onClick,
  children,
}) => (
  <Button variant="outline" className="h-9" onClick={onClick}>
    <PlusIcon className="size-4" />
    {children}
  </Button>
);

export function ModelAddDialog({
  open,
  onOpenChange,
  providers,
  onSave,
  initial,
  extraCredentialFields,
  getProviderModels,
  onFetchModels,
  onTestConnection,
  onLookupSeed,
  error,
  saving,
}: ModelAddDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogContent className="flex max-h-[calc(100dvh-4rem)] min-h-[350px] flex-col gap-0 rounded-3xl p-6 sm:max-w-[600px]">
        <ModelAddForm
          key={initial?.providerId ?? "new"}
          providers={providers}
          initial={initial ?? null}
          extraCredentialFields={extraCredentialFields}
          getProviderModels={getProviderModels}
          saving={saving}
          error={error}
          onCancel={() => onOpenChange(false)}
          onSave={onSave}
          onFetchModels={onFetchModels}
          onTestConnection={onTestConnection}
          onLookupSeed={onLookupSeed}
        />
      </DialogContent>
    </Dialog>
  );
}

const ModelAddForm: FC<{
  providers: ModelAddProviderOption[];
  initial: ModelAddInitial | null;
  extraCredentialFields?: ModelAddDialogProps["extraCredentialFields"];
  getProviderModels?: ModelAddDialogProps["getProviderModels"];
  saving?: boolean;
  error?: string | null;
  onCancel: () => void;
  onSave: ModelAddDialogProps["onSave"];
  onFetchModels: ModelAddDialogProps["onFetchModels"];
  onTestConnection: ModelAddDialogProps["onTestConnection"];
  onLookupSeed: ModelAddDialogProps["onLookupSeed"];
}> = ({
  providers,
  initial,
  extraCredentialFields,
  getProviderModels,
  saving,
  error,
  onCancel,
  onSave,
  onFetchModels,
  onTestConnection,
  onLookupSeed,
}) => {
  const t = useT();
  const providerFieldId = useId();
  const nameFieldId = useId();
  const apiFieldId = useId();
  const urlFieldId = useId();
  const keyFieldId = useId();

  const editing = initial !== null;
  // 编辑模式锁死提供商（旧弹窗同语义：编辑目标不可切换）
  const [providerId, setProviderId] = useState<string | null>(
    initial?.providerId ?? null,
  );
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);

  // 自定义端点
  const [name, setName] = useState(initial?.custom?.name ?? "");
  const [api, setApi] = useState<PiCustomApiKind>(
    initial?.custom?.api ?? "openai-chat",
  );
  const [baseUrl, setBaseUrl] = useState(initial?.custom?.baseUrl ?? "");
  const [headers, setHeaders] = useState<ModelAddHeader[]>(
    initial?.custom?.headers ?? [],
  );
  // 动态模型发现：开启时 sidecar 从 /models 自动补齐没手写的模型（AUTO），
  // 手写行永不被覆盖。编辑态回填现值
  const [autoDiscover, setAutoDiscover] = useState(
    initial?.custom?.autoDiscover ?? false,
  );
  const [models, setModels] = useState<ModelRow[]>(() =>
    (initial?.custom?.models ?? []).map((m) => ({
      id: m.id,
      draft: specToAttrDraft(m.id, m.spec, {
        levels: m.thinkingLevels,
        off: m.thinkingOff,
        t2i: m.t2i,
      }),
      // 编辑预填只是基线：用户没重新进属性弹窗就算没改过
      touched: false,
    })),
  );
  const [addingModel, setAddingModel] = useState(false);
  const [modelDraft, setModelDraft] = useState("");
  /** 手填/粘贴模型时的行内错误（非法空白、重复等） */
  const [modelDraftError, setModelDraftError] = useState<string | null>(null);
  // 自定义模型多的时候的行内搜索
  const [modelSearch, setModelSearch] = useState("");
  // 批量删除的勾选：跨搜索累积；删除行后清理失效的 id
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // 获取/测试的请求代次：地址/API Key/首个模型变化后，旧响应直接丢弃
  const fetchSeq = useRef(0);
  const testSeq = useRef(0);
  const latestFetchKey = useRef("");
  const latestTestKey = useRef("");
  // 保存时模型输入框里可能还有没回车的草稿：blur/click 的刷新时序不保证，
  // 用 ref 留住最新值，submit 里再校验/并入，避免非法草稿被静默丢掉。
  const modelDraftRef = useRef("");

  // 内置厂商：补充字段 + 启用集（目录全集经 getProviderModels 现取）
  const [env, setEnv] = useState<Record<string, string>>(initial?.env ?? {});
  const [builtinSelected, setBuiltinSelected] = useState<string[]>(
    initial?.builtinSelected ?? [],
  );
  const [builtinCatalog, setBuiltinCatalog] = useState<ModelAddBuiltinModel[]>(
    [],
  );
  const [builtinSearch, setBuiltinSearch] = useState("");
  // 内置厂商也能手填目录外模型 ID（后端 set_provider_filter 会挂到该 provider）
  const [builtinDraft, setBuiltinDraft] = useState("");
  const [builtinDraftError, setBuiltinDraftError] = useState<string | null>(
    null,
  );
  const builtinDraftRef = useRef("");
  // 目录/已选集还在路上时禁止保存：此时 builtinSelected 还是空集，提交会把
  // 现有过滤行全量关掉（set_provider_filter 的白名单语义）
  const [builtinReady, setBuiltinReady] = useState(false);
  // 内置模型在弹窗里改过的属性（草稿）：行内「属性」弹窗确定时写入，随保存提交
  const [builtinAttrs, setBuiltinAttrs] = useState<
    Record<string, { draft: AttrDraft }>
  >({});
  // 已取过目录的 providerId：同一服务不反复拉取（父层 models 刷新会换回调身份，
  // 不能据此重置用户改到一半的勾选）
  const builtinLoadedFor = useRef<string | null>(null);

  // 「模型属性」二级弹窗：null = 关闭；draft 是行草稿的副本，确定才写回。
  // attrSeed：打开的是缺省态新模型时异步拉的目录种子（undefined = 拉取中/不适用）
  const [attrEdit, setAttrEdit] = useState<{
    id: string;
    draft: AttrDraft;
  } | null>(null);
  const [attrSeed, setAttrSeed] = useState<
    ModelAddModelSeed | null | undefined
  >(undefined);
  // 种子归属的模型 id：异步回来时核对"属性弹窗还开着同一个模型"，防止 A 的种子
  // 串到后打开的 B 上（旧弹窗用 attrEditIdRef 做过同样的事）
  const attrSeedFor = useRef<string | null>(null);

  // 自动获取：拉到的列表非 null 即二级弹窗打开
  const [fetchState, setFetchState] = useState<"idle" | "loading" | "error">(
    "idle",
  );
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetched, setFetched] = useState<PiFetchedModelDetail[] | null>(null);
  /** 分页达到上限时的提示（null = 完整） */
  const [fetchedTruncated, setFetchedTruncated] = useState<{
    pages?: number;
  } | null>(null);

  // 测试连接：用表单当前值 + 第一个模型发最小请求
  const [testState, setTestState] = useState<
    "idle" | "testing" | "ok" | "error"
  >("idle");
  const [testError, setTestError] = useState<string | null>(null);

  const isCustom = providerId === CUSTOM_PROVIDER_ID;
  const editingBuiltin = editing && !isCustom;

  const selected = useMemo(
    () =>
      providerId === null
        ? null
        : isCustom
          ? CUSTOM_OPTION
          : (providers.find((p) => p.id === providerId) ?? null),
    [providerId, isCustom, providers],
  );

  // 即时格式校验：空串不报（还没填不算错），填了给具体原因。
  // 先收敛完整端点（/v1/models、/v1/chat/completions…），校验与发送用同一个值。
  const normalizedBaseUrl = isCustom ? normalizeBaseUrl(baseUrl) : baseUrl;
  const urlError = isCustom ? baseUrlError(normalizedBaseUrl) : null;
  const testModelId = models[0]?.id ?? "";
  modelDraftRef.current = modelDraft;
  builtinDraftRef.current = builtinDraft;
  // 渲染期记录当前参数指纹：请求回来时只有指纹没变才允许落地
  latestFetchKey.current = JSON.stringify({
    baseUrl: normalizedBaseUrl,
    api,
    apiKey: apiKey.trim(),
    headers: cleanHeaders(headers),
  });
  latestTestKey.current = JSON.stringify({
    baseUrl: normalizedBaseUrl,
    api,
    apiKey: apiKey.trim(),
    headers: cleanHeaders(headers),
    model: testModelId,
  });

  // 模型多的时候按 id/名称过滤行内列表
  const filteredModels = useMemo(
    () => filterModelRows(models, modelSearch),
    [models, modelSearch],
  );
  const pickedVisible = filteredModels.filter((r) => picked.has(r.id)).length;
  const allVisiblePicked =
    filteredModels.length > 0 && pickedVisible === filteredModels.length;
  const togglePicked = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const togglePickedAll = () =>
    setPicked(
      (prev) =>
        new Set(
          toggleAllVisible(
            [...prev],
            filteredModels.map((r) => r.id),
          ),
        ),
    );
  const removePicked = () => {
    setModels((prev) => prev.filter((r) => !picked.has(r.id)));
    setPicked(new Set());
  };
  const removeRow = (id: string) => {
    setModels((prev) => prev.filter((r) => r.id !== id));
    setPicked((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  // 目录全集与当前启用集异步现取；编辑预填的启用集优先于父层给的当前值
  useEffect(() => {
    if (!providerId || isCustom) {
      setBuiltinCatalog([]);
      setBuiltinReady(false);
      builtinLoadedFor.current = null;
      return;
    }
    if (builtinLoadedFor.current === providerId) return;
    let alive = true;
    builtinLoadedFor.current = providerId;
    setBuiltinReady(false);
    void (
      getProviderModels?.(providerId) ??
      Promise.resolve({ models: [], selected: [] })
    )
      .then((r) => {
        if (!alive) return;
        const baseSelected =
          initial?.providerId === providerId && initial.builtinSelected
            ? initial.builtinSelected
            : r.selected;
        const catalogIds = new Set(r.models.map((m) => m.id));
        setBuiltinCatalog(r.models);
        // 目录请求返回前用户可能已经手填了目录外 id：这些不在 r.selected 里，
        // 不能因为一次异步回填被抹掉
        setBuiltinSelected((prev) => [
          ...new Set([
            ...baseSelected,
            ...prev.filter((id) => !catalogIds.has(id)),
          ]),
        ]);
        setBuiltinReady(true);
      })
      .catch(() => {
        // 目录取不到也放行，让用户能改 Key/保存；不能让弹窗永远卡在禁用态
        if (alive) setBuiltinReady(true);
      });
    return () => {
      alive = false;
    };
  }, [providerId, isCustom, getProviderModels, initial]);
  const builtinFiltered = useMemo(
    () => filterBuiltinModels(builtinCatalog, builtinSearch),
    [builtinCatalog, builtinSearch],
  );
  // 已选但目录里没有的 id = 本次手填/目录外新增；单独渲染，不能因为搜不到就
  // 把它们从勾选集里弄丢
  const builtinExtraIds = useMemo(
    () => extraBuiltinModelIds(builtinCatalog, builtinSelected),
    [builtinCatalog, builtinSelected],
  );
  const builtinExtraFiltered = useMemo(() => {
    const q = builtinSearch.trim().toLowerCase();
    return q
      ? builtinExtraIds.filter((id) => id.toLowerCase().includes(q))
      : builtinExtraIds;
  }, [builtinExtraIds, builtinSearch]);
  const builtinAllVisibleSelected =
    builtinFiltered.length > 0 &&
    builtinFiltered.every((m) => builtinSelected.includes(m.id));
  const toggleBuiltin = (id: string) =>
    setBuiltinSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  const toggleBuiltinAll = () =>
    setBuiltinSelected((prev) =>
      toggleAllVisible(
        prev,
        builtinFiltered.map((m) => m.id),
      ),
    );
  const removeBuiltinModel = (id: string) => {
    setBuiltinSelected((prev) => prev.filter((x) => x !== id));
    setBuiltinDraftError(null);
  };
  /** 确认输入框里的手填 ID（回车/点添加）：与自定义模型的 commit 同口径，
   *  部分成功也保留成功项；纯重复/纯非法时保留原文方便改。 */
  const commitBuiltinDraft = (raw: string) => {
    const result = addBuiltinModelIds(builtinSelected, raw);
    if (result.added > 0) setBuiltinSelected(result.selected);
    setBuiltinDraftError(result.error);
    if (result.added > 0 || !raw.trim()) {
      setBuiltinDraft("");
      builtinDraftRef.current = "";
    }
  };
  /** 切换提供商：内置侧的勾选/手填/属性草稿都属于上一个 provider，必须清掉，
   *  否则会把旧 provider 的 id 带进新 provider 的保存载荷。 */
  const selectProvider = (id: string) => {
    if (id === providerId) return;
    setProviderId(id);
    setBuiltinSelected(
      initial?.providerId === id ? (initial.builtinSelected ?? []) : [],
    );
    setBuiltinCatalog([]);
    setBuiltinAttrs({});
    setBuiltinSearch("");
    setBuiltinDraft("");
    setBuiltinDraftError(null);
    setBuiltinReady(false);
    builtinDraftRef.current = "";
    builtinLoadedFor.current = null;
  };

  const envFields =
    providerId && !isCustom ? (extraCredentialFields?.[providerId] ?? []) : [];

  // 内置厂商要密钥（编辑态可留空 = 保持原 Key），且目录/已选集加载完才允许保存；
  // 自定义端点要名称 + 合法地址 + 至少一个模型（本地端点常常没密钥；开启自动
  // 发现时模型可由发现流程补齐，豁免）
  const canSave =
    canSaveGate({
      saving: !!saving,
      providerId,
      isCustom,
      editingBuiltin,
      name,
      baseUrl,
      apiKey,
      modelCount: models.length,
      autoDiscover,
    }) &&
    (isCustom || builtinReady);

  const submit = () => {
    if (!canSave || providerId === null) return;
    // 模型输入框里还没回车的草稿：blur 与 click 的刷新时序不保证，这里再校验并入，
    // 既避免非法草稿被静默丢掉，也避免合法草稿因闭包旧值没进保存载荷。
    let effectiveModels = models;
    const draft = modelDraftRef.current.trim();
    if (draft) {
      const ids = parseModelIds(draft);
      if (ids.length === 0 && !/^\[\s*\]$/.test(draft)) {
        setModelDraftError(t("settings.models.form.modelIdErrChars"));
        return;
      }
      for (const id of ids) {
        const problem = modelIdError(id);
        if (problem) {
          setModelDraftError(problem);
          return;
        }
        effectiveModels = addModelRow(effectiveModels, id);
      }
    }
    // 内置厂商手填模型同理：还没回车的草稿在保存时补进勾选集（目录外 id
    // 由 sidecar 的 set_provider_filter 挂到该 provider）
    let effectiveBuiltinSelected = builtinSelected;
    const builtinDraftText = builtinDraftRef.current.trim();
    if (!isCustom && builtinDraftText) {
      const ids = parseModelIds(builtinDraftText);
      if (ids.length === 0 && !/^\[\s*\]$/.test(builtinDraftText)) {
        setBuiltinDraftError(t("settings.models.form.modelIdErrChars"));
        return;
      }
      const next = [...effectiveBuiltinSelected];
      for (const id of ids) {
        const problem = modelIdError(id);
        if (problem) {
          setBuiltinDraftError(problem);
          return;
        }
        if (!next.includes(id)) next.push(id);
      }
      effectiveBuiltinSelected = next;
    }
    void onSave(
      buildSaveInput({
        providerId,
        apiKey,
        isCustom,
        custom: {
          name,
          api,
          baseUrl,
          headers,
          models: effectiveModels,
          autoDiscover,
        },
        builtin: {
          hasEnvFields: envFields.length > 0,
          env,
          selected: effectiveBuiltinSelected,
          attrs: builtinAttrs,
        },
      }),
    );
  };

  const addModelId = (raw: string, meta?: PiFetchedModelDetail) => {
    const seedSpec =
      meta && (meta.contextLength !== undefined || meta.maxTokens !== undefined)
        ? {
            ...(meta.contextLength !== undefined
              ? { contextWindow: meta.contextLength }
              : {}),
            ...(meta.maxTokens !== undefined
              ? { maxTokens: meta.maxTokens }
              : {}),
          }
        : undefined;
    setModels((prev) => addModelRow(prev, raw, seedSpec));
  };

  /** 手填/粘贴的模型 ID：拆行、校验、去重后一次加入。
   *  返回 true = 输入可以清空（全部成功，或部分成功且错误已展示）；
   *  false = 全部非法，保留原文让用户改。 */
  const commitModelDraft = (raw: string): boolean => {
    const ids = parseModelIds(raw);
    if (ids.length === 0) {
      const text = raw.trim();
      // 空输入 / 空 JSON 数组 = 没东西可加；其它非空但拆不出 ID 的（如 [{}]）
      // 不能静默清空，保留原文并给非法字符提示
      if (text && !/^\[\s*\]$/.test(text)) {
        setModelDraftError(t("settings.models.form.modelIdErrChars"));
        return false;
      }
      setModelDraftError(null);
      return true;
    }
    let working = models;
    let added = 0;
    let firstError: string | null = null;
    let firstDuplicate: string | null = null;
    for (const id of ids) {
      const problem = modelIdError(id);
      if (problem) {
        firstError ??= problem;
        continue;
      }
      if (working.some((row) => row.id === id)) {
        firstDuplicate ??= id;
        continue;
      }
      working = addModelRow(working, id);
      added += 1;
    }
    if (working !== models) setModels(working);
    if (firstError) {
      setModelDraftError(firstError);
      return added > 0;
    }
    if (firstDuplicate) {
      setModelDraftError(
        t("settings.models.form.modelIdDuplicate", { id: firstDuplicate }),
      );
    } else {
      setModelDraftError(null);
    }
    return true;
  };

  /** 打开属性弹窗；新模型（还没有草稿 / 草稿仍是缺省态）异步拉目录种子，
   *  回来后由弹窗内部合并。种子按模型 id 守卫，关掉或换模型后不再落地 */
  const openAttr = (row: ModelRow) => {
    setAttrSeed(undefined);
    setAttrEdit({
      id: row.id,
      draft: seedDraftWithModelSpec(
        row.draft ? { ...row.draft } : emptyAttrDraft(row.id),
        row.seedSpec,
      ),
    });
    if (!onLookupSeed) return;
    const fresh = row.draft === null || isDraftFresh(row.draft);
    if (!fresh) return;
    attrSeedFor.current = row.id;
    void onLookupSeed(row.id)
      .then((seed) => {
        if (attrSeedFor.current === row.id) setAttrSeed(seed);
      })
      .catch(() => {
        if (attrSeedFor.current === row.id) setAttrSeed(null);
      });
  };

  /** 内置模型的属性弹窗：优先用本次弹窗里改过的草稿（重开不丢改动），
   *  否则从目录生效值预填（无种子查询——值已在目录里） */
  const openBuiltinAttr = (m: ModelAddBuiltinModel) => {
    if (!m.spec) return;
    attrSeedFor.current = null;
    setAttrSeed(undefined);
    setAttrEdit({
      id: m.id,
      draft:
        builtinAttrs[m.id]?.draft ??
        specToAttrDraft(m.id, m.spec, {
          levels: m.thinkingLevels ?? [],
          off: m.thinkingOff ?? "",
          t2i: m.t2i ?? false,
        }),
    });
  };

  // 测试连接 / 自动获取的结果只对当次参数有效：地址、格式或密钥一改就作废
  useEffect(() => {
    setTestState("idle");
    setTestError(null);
    setFetchState("idle");
    setFetchError(null);
    setFetchedTruncated(null);
  }, [baseUrl, api, apiKey, headers]);

  // 测试连接用第一个模型发请求：首个模型变了，旧测试结果也作废
  useEffect(() => {
    setTestState("idle");
    setTestError(null);
  }, [testModelId]);

  const fetchModels = async () => {
    if (!onFetchModels || fetchState === "loading") return;
    // 地址不合法不当场禁用按钮（"点了没反应"会被当成功能坏了）：
    // 允许点击，点了把原因写在按钮下方。完整端点先收敛回 baseUrl。
    const normalized = normalizeBaseUrl(baseUrl);
    if (normalized !== baseUrl) setBaseUrl(normalized);
    const problem = !normalized
      ? t("settings.models.form.requireUrl")
      : baseUrlError(normalized);
    if (problem) {
      setFetchState("error");
      setFetchError(problem);
      return;
    }
    const requestKey = JSON.stringify({
      baseUrl: normalized,
      api,
      apiKey: apiKey.trim(),
      headers: cleanHeaders(headers),
    });
    const seq = ++fetchSeq.current;
    setFetchState("loading");
    setFetchError(null);
    try {
      const list = await onFetchModels({
        api,
        baseUrl: normalized,
        apiKey: apiKey.trim(),
        headers: cleanHeaders(headers),
        // 编辑态密钥留空：sidecar 按 providerId 取已存凭据兜底
        ...(editing && !apiKey.trim() && initial.providerId
          ? { providerId: initial.providerId }
          : {}),
      });
      // 参数在等待期间变了：旧响应直接丢弃，避免把旧端点的清单弹出来
      if (seq !== fetchSeq.current || latestFetchKey.current !== requestKey)
        return;
      setFetched(list.models);
      setFetchedTruncated(list.truncated ? { pages: list.pages } : null);
      setFetchState("idle");
    } catch (err) {
      if (seq !== fetchSeq.current || latestFetchKey.current !== requestKey)
        return;
      setFetchState("error");
      setFetchError(err instanceof Error ? err.message : String(err));
    }
  };

  /** 测试连接：缺地址/缺模型不禁用按钮，点了把原因写在旁边（同自动获取的道理） */
  const testConnection = async () => {
    if (!onTestConnection || testState === "testing") return;
    const normalized = normalizeBaseUrl(baseUrl);
    if (normalized !== baseUrl) setBaseUrl(normalized);
    const problem = !normalized
      ? t("settings.models.form.requireUrl")
      : baseUrlError(normalized);
    if (problem) {
      setTestState("error");
      setTestError(problem);
      return;
    }
    const model = models[0]?.id;
    if (!model) {
      setTestState("error");
      setTestError(t("settings.models.form.requireModel"));
      return;
    }
    const requestKey = JSON.stringify({
      baseUrl: normalized,
      api,
      apiKey: apiKey.trim(),
      headers: cleanHeaders(headers),
      model,
    });
    const seq = ++testSeq.current;
    setTestState("testing");
    setTestError(null);
    try {
      await onTestConnection({
        api,
        baseUrl: normalized,
        apiKey: apiKey.trim(),
        headers: cleanHeaders(headers),
        model,
        ...(editing && !apiKey.trim() && initial.providerId
          ? { providerId: initial.providerId }
          : {}),
      });
      if (seq !== testSeq.current || latestTestKey.current !== requestKey)
        return;
      setTestState("ok");
    } catch (err) {
      if (seq !== testSeq.current || latestTestKey.current !== requestKey)
        return;
      setTestState("error");
      setTestError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="shrink-0 text-xl font-semibold">
          {editing
            ? t("settings.models.form.editTitle")
            : t("settings.models.form.addTitle")}
        </DialogTitle>
      </DialogHeader>
      {/* 滚动容器左右留 4px 余量（负 margin 保对齐）：Input 的 focus ring 画在边框外，
          overflow 容器会把贴边控件的 ring 裁掉，只留上下两条 */}
      <div className="-mx-1 min-h-0 flex-1 overflow-y-auto my-6 px-1">
        <div className="flex flex-col gap-5">
          {/* 自定义时名称与提供商同排 */}
          <div className={cn("grid gap-4", isCustom && "grid-cols-2")}>
            <Field
              label={t("settings.models.form.provider")}
              htmlFor={providerFieldId}
              required
            >
              {editing ? (
                // 编辑模式锁死提供商（旧弹窗同语义）
                <div
                  className={cn(
                    CONTROL,
                    "flex items-center gap-2 pe-3 text-start opacity-60",
                  )}
                  aria-disabled
                >
                  {selected && selected.id !== CUSTOM_PROVIDER_ID && (
                    <ProviderIcon
                      provider={selected.id}
                      providerName={selected.name}
                      className="size-4 shrink-0"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {selected
                      ? selected.id === CUSTOM_PROVIDER_ID
                        ? t("settings.models.form.custom")
                        : selected.name
                      : providerId}
                  </span>
                  <ChevronDownIcon className="text-muted-foreground size-4 shrink-0" />
                </div>
              ) : (
                <ProviderCombobox
                  id={providerFieldId}
                  providers={providers}
                  selected={selected}
                  onSelect={(opt) => selectProvider(opt.id)}
                />
              )}
            </Field>
            {isCustom && (
              <Field
                label={t("settings.models.form.providerName")}
                htmlFor={nameFieldId}
                required
              >
                <Input
                  id={nameFieldId}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t(
                    "settings.models.form.providerNamePlaceholder",
                  )}
                  autoComplete="off"
                />
              </Field>
            )}
          </div>

          {isCustom && (
            <>
              {/* 格式窄、地址长，同排省一行的纵向空间 */}
              <div className="grid grid-cols-[14rem_1fr] gap-4">
                <Field
                  label={t("settings.models.form.apiFormat")}
                  htmlFor={apiFieldId}
                >
                  <Select value={api} onValueChange={(v) => v && setApi(v)}>
                    <SelectTrigger id={apiFieldId} className="w-full">
                      <SelectValue>
                        {(v: PiCustomApiKind | null) =>
                          API_FORMATS.find((f) => f.value === v)?.label ??
                          t("settings.models.form.selectApiFormat")
                        }
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent align="start">
                      {API_FORMATS.map((f) => (
                        <SelectItem key={f.value} value={f.value}>
                          {f.label}
                          <span className="text-muted-foreground ms-1.5 text-ui leading-5">
                            {f.endpoint}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>

                <Field
                  label={t("settings.models.form.baseUrl")}
                  htmlFor={urlFieldId}
                  required
                >
                  <Input
                    id={urlFieldId}
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    onPaste={(e) => {
                      // 从文档里复制来的常是完整端点：粘贴时直接收敛成 baseUrl
                      const text = e.clipboardData.getData("text");
                      if (!text) return;
                      const normalized = normalizeBaseUrl(text);
                      if (normalized !== text) {
                        e.preventDefault();
                        setBaseUrl(normalized);
                      }
                    }}
                    onBlur={() => setBaseUrl((v) => normalizeBaseUrl(v))}
                    placeholder={
                      api === "anthropic-messages"
                        ? "https://api.anthropic.com"
                        : "https://api.example.com/v1"
                    }
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-invalid={urlError !== null || undefined}
                    className="font-mono text-ui leading-5 md:text-ui leading-5"
                  />
                  {/* 填了才校验：空着不报，避免一打开就满屏红 */}
                  {urlError && (
                    <p className="text-destructive -mt-0.5 text-ui leading-5">
                      {urlError}
                    </p>
                  )}
                </Field>
              </div>

              {/* 动态模型发现：拉网关 /models 自动补齐没手写的模型（AUTO）。
                  手写行永不被覆盖；AUTO 模型不进本弹窗的可编辑行，由
                  服务列表的刷新按钮管理 */}
              <label className="hover:bg-muted/60 flex cursor-pointer items-start gap-3 rounded-lg px-2 py-1.5">
                <Checkbox
                  checked={autoDiscover}
                  onCheckedChange={(v) => setAutoDiscover(v === true)}
                  className="mt-0.5"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">
                    {t("settings.models.form.autoDiscover")}
                  </span>
                  <span className="text-muted-foreground block text-ui leading-5">
                    {t("settings.models.form.autoDiscoverDesc")}
                  </span>
                </span>
              </label>
            </>
          )}

          {/* 内置厂商新增必填；编辑态留空 = 保持原 Key；自定义端点可空（本地端点） */}
          <Field
            label="API Key"
            htmlFor={keyFieldId}
            required={!isCustom && !editingBuiltin}
          >
            {/* InputGroup：显隐按钮作为 addon，焦点环由整框承载（与搜索/地址类输入一致） */}
            <InputGroup className="h-9">
              <InputGroupInput
                id={keyFieldId}
                type={showKey ? "text" : "password"}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                onKeyDown={(e) => {
                  // IME 组合中（中文选字等）：回车是确认候选词，不是提交
                  if (
                    e.nativeEvent.isComposing ||
                    e.nativeEvent.keyCode === 229
                  )
                    return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submit();
                  }
                }}
                placeholder={
                  initial?.apiKeyMasked
                    ? t("settings.models.form.apiKeySaved", {
                        mask: initial.apiKeyMasked,
                      })
                    : t("settings.models.form.apiKeyPlaceholder")
                }
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-sm"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={
                    showKey
                      ? t("settings.models.form.hideKey")
                      : t("settings.models.form.showKey")
                  }
                >
                  {showKey ? (
                    <EyeIcon className="size-4" />
                  ) : (
                    <EyeOffIcon className="size-4" />
                  )}
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </Field>

          {/* 内置服务的补充凭据字段（如 Cloudflare 网关）：缺了它们该服务的模型
              解析不出凭据，整体从模型选择里消失 */}
          {envFields.map((f) => (
            <Field key={f.name} label={f.label} htmlFor={`env-${f.name}`}>
              <Input
                id={`env-${f.name}`}
                value={env[f.name] ?? ""}
                onChange={(e) =>
                  setEnv((prev) => ({ ...prev, [f.name]: e.target.value }))
                }
                placeholder={
                  editing
                    ? t("settings.models.form.envPlaceholder", { name: f.name })
                    : f.name
                }
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                className="font-mono text-ui leading-5 md:text-ui leading-5"
              />
              {f.hintKey && (
                <p className="text-muted-foreground text-ui leading-5">
                  {t(f.hintKey)}
                </p>
              )}
            </Field>
          ))}

          {isCustom ? (
            <>
              {/* 自定义请求头：键值行可增删；空名行保存时忽略 */}
              <Section label={t("settings.models.form.headers")}>
                {headers.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {headers.map((h, i) => (
                      <div
                        key={i}
                        className="grid grid-cols-[1fr_1fr_auto] gap-2"
                      >
                        <Input
                          value={h.name}
                          onChange={(e) =>
                            setHeaders((prev) =>
                              prev.map((row, j) =>
                                j === i
                                  ? { ...row, name: e.target.value }
                                  : row,
                              ),
                            )
                          }
                          placeholder={t("settings.models.form.headerName")}
                          autoComplete="off"
                          spellCheck={false}
                          className="font-mono text-ui leading-5 md:text-ui leading-5"
                        />
                        <Input
                          value={h.value}
                          onChange={(e) =>
                            setHeaders((prev) =>
                              prev.map((row, j) =>
                                j === i
                                  ? { ...row, value: e.target.value }
                                  : row,
                              ),
                            )
                          }
                          placeholder={t("settings.models.form.headerValue")}
                          autoComplete="off"
                          spellCheck={false}
                          className="font-mono text-ui leading-5 md:text-ui leading-5"
                        />
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={t("settings.models.form.removeHeader")}
                          className="text-muted-foreground hover:text-foreground size-9"
                          onClick={() =>
                            setHeaders((prev) => prev.filter((_, j) => j !== i))
                          }
                        >
                          <XIcon className="size-4" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                <div>
                  <AddButton
                    onClick={() =>
                      setHeaders((prev) => [...prev, { name: "", value: "" }])
                    }
                  >
                    {t("settings.models.form.add")}
                  </AddButton>
                </div>
              </Section>

              {/* 模型：一行一个，行内 属性/删除；手填或自动获取后勾选加入。
                  多的时候列表限高滚动 + 搜索，不再把整个表单顶长。
                  开启自动发现时模型区非必填（由发现流程补齐） */}
              <Section
                label={t("settings.models.form.modelsCount", {
                  count: models.length,
                })}
                required={!autoDiscover}
              >
                {models.length > 0 && (
                  <>
                    {(models.length > 8 || modelSearch.length > 0) && (
                      <div className="relative">
                        <SearchIcon className="text-muted-foreground absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2" />
                        <Input
                          value={modelSearch}
                          onChange={(e) => setModelSearch(e.target.value)}
                          placeholder={t("settings.models.form.searchModels")}
                          className="h-9 ps-7"
                        />
                      </div>
                    )}
                    <div className="border-input max-h-56 overflow-y-auto overscroll-contain rounded-xl border p-1">
                      {filteredModels.map((row) => (
                        <div
                          key={row.id}
                          className="hover:bg-muted/60 group flex h-10 items-center gap-2.5 rounded-lg px-2"
                        >
                          {/* 自定义端点无品牌，按 modelId 认厂家；内置按服务 */}
                          <Checkbox
                            checked={picked.has(row.id)}
                            onCheckedChange={() => togglePicked(row.id)}
                            aria-label={t("settings.models.form.selectModel", {
                              id: row.id,
                            })}
                            className="shrink-0"
                          />
                          <ProviderIcon
                            provider={isCustom ? row.id : providerId}
                            modelId={row.id}
                            providerName={selected?.name}
                            className="size-4 shrink-0"
                          />
                          <span
                            className="min-w-0 flex-1 truncate text-sm"
                            title={row.id}
                          >
                            {row.draft?.name.trim() || row.id}
                          </span>
                          <span className="text-muted-foreground shrink-0 text-ui leading-5 tabular-nums">
                            {attrSummary(row.draft)}
                          </span>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t("settings.models.form.attrFor", {
                              id: row.id,
                            })}
                            className="text-muted-foreground group-hover:text-foreground"
                            onClick={() => openAttr(row)}
                          >
                            <Settings2Icon />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t("settings.models.form.removeModel", {
                              id: row.id,
                            })}
                            className="text-muted-foreground hover:text-destructive"
                            onClick={() => removeRow(row.id)}
                          >
                            <Trash2Icon />
                          </Button>
                        </div>
                      ))}
                      {filteredModels.length === 0 && (
                        <div className="text-muted-foreground py-6 text-center text-sm">
                          {t("settings.models.form.noMatchingModels")}
                        </div>
                      )}
                    </div>
                    {/* 批量操作：全选只作用于当前筛选的可见集；删除所选跨搜索累积 */}
                    {models.length > 8 && (
                      <div className="flex items-center gap-3">
                        <label className="text-muted-foreground hover:bg-muted/60 flex h-8 cursor-pointer items-center gap-3 rounded-lg px-2 text-sm">
                          <Checkbox
                            checked={allVisiblePicked}
                            indeterminate={
                              !allVisiblePicked && pickedVisible > 0
                            }
                            onCheckedChange={togglePickedAll}
                          />
                          {t("settings.models.form.selectAllFiltered", {
                            picked: pickedVisible,
                            total: filteredModels.length,
                          })}
                        </label>
                        {picked.size > 0 && (
                          <Button
                            variant="ghost"
                            className="text-destructive hover:text-destructive h-8 px-2"
                            onClick={removePicked}
                          >
                            <Trash2Icon className="size-3.5" />
                            {t("settings.models.form.removePicked", {
                              count: picked.size,
                            })}
                          </Button>
                        )}
                      </div>
                    )}
                  </>
                )}
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-3">
                    {addingModel ? (
                      <Input
                        autoFocus
                        value={modelDraft}
                        onChange={(e) => {
                          setModelDraft(e.target.value);
                          setModelDraftError(null);
                        }}
                        onPaste={(e) => {
                          const text = e.clipboardData.getData("text");
                          if (!text) return;
                          // 单条粘贴走默认行为；多行/中英文逗号、分号、制表符/JSON 数组一次拆成多条
                          if (
                            !/[\r\n,;\t，；、]/.test(text) &&
                            !/^\s*\[/.test(text)
                          )
                            return;
                          e.preventDefault();
                          if (commitModelDraft(text)) {
                            setModelDraft("");
                          } else {
                            setModelDraft(text);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (
                            e.nativeEvent.isComposing ||
                            e.nativeEvent.keyCode === 229
                          )
                            return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            if (commitModelDraft(modelDraft)) {
                              setModelDraft("");
                            }
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            setModelDraft("");
                            setModelDraftError(null);
                            setAddingModel(false);
                          }
                        }}
                        onBlur={() => {
                          if (commitModelDraft(modelDraft)) {
                            setModelDraft("");
                            setAddingModel(false);
                          }
                        }}
                        placeholder={t(
                          "settings.models.form.modelIdPlaceholder",
                        )}
                        autoComplete="off"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        aria-invalid={modelDraftError !== null || undefined}
                        className="w-64 font-mono text-ui leading-5 md:text-ui leading-5"
                      />
                    ) : (
                      <AddButton
                        onClick={() => {
                          setAddingModel(true);
                          setModelDraftError(null);
                        }}
                      >
                        {t("settings.models.form.add")}
                      </AddButton>
                    )}
                    {onFetchModels && (
                      <Button
                        variant="ghost"
                        className="h-9 px-3"
                        disabled={fetchState === "loading"}
                        onClick={() => void fetchModels()}
                      >
                        {fetchState === "loading" ? (
                          <>
                            <RefreshCwIcon className="size-3.5 animate-spin" />
                            {t("settings.models.form.fetching")}
                          </>
                        ) : (
                          t("settings.models.form.fetch")
                        )}
                      </Button>
                    )}
                    {onTestConnection && (
                      <Button
                        variant="ghost"
                        className={cn(
                          "h-9 px-3",
                          testState === "ok" &&
                            "text-lime-600 hover:text-lime-600",
                        )}
                        disabled={testState === "testing"}
                        onClick={() => void testConnection()}
                      >
                        {testState === "testing" ? (
                          <>
                            <RefreshCwIcon className="size-3.5 animate-spin" />
                            {t("settings.models.form.testing")}
                          </>
                        ) : testState === "ok" ? (
                          <>
                            <CheckIcon className="size-3.5" />
                            {t("settings.models.form.testOk")}
                          </>
                        ) : (
                          <>
                            <PlugIcon className="size-3.5" />
                            {t("settings.models.form.test")}
                          </>
                        )}
                      </Button>
                    )}
                  </div>
                  {modelDraftError && (
                    <p className="text-destructive text-ui leading-5 break-all">
                      {modelDraftError}
                    </p>
                  )}
                </div>
                {fetchState === "error" && fetchError && (
                  <p className="text-destructive text-ui leading-5 break-all">
                    {fetchError}
                  </p>
                )}
                {testState === "error" && testError && (
                  <p className="text-destructive text-ui leading-5 break-all">
                    {testError}
                  </p>
                )}
              </Section>
            </>
          ) : providerId !== null ? (
            /* 内置厂商：目录模型勾选 + 手填目录外模型 ID（保存走
               set_provider_filter，sidecar 会把目录外 id 挂到该 provider，
               沿用其 auth/stream 实现，内置 OpenCode Go 因此也能带 session 头） */
            <Section
              label={t("settings.models.form.builtinModels", {
                selected: builtinSelected.length,
                total: builtinCatalog.length + builtinExtraIds.length,
              })}
            >
              <div className="flex gap-2">
                <Input
                  value={builtinDraft}
                  onChange={(e) => {
                    setBuiltinDraft(e.target.value);
                    setBuiltinDraftError(null);
                  }}
                  onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                    // IME 组合中（中文选字等）：回车是确认候选词，不是添加
                    if (
                      e.nativeEvent.isComposing ||
                      e.nativeEvent.keyCode === 229
                    )
                      return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitBuiltinDraft(builtinDraft);
                    }
                  }}
                  placeholder={t("settings.models.form.modelIdPlaceholder")}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="font-mono text-ui leading-5 md:text-ui leading-5"
                />
                <Button
                  variant="outline"
                  className="shrink-0"
                  onClick={() => commitBuiltinDraft(builtinDraft)}
                >
                  {t("settings.models.form.add")}
                </Button>
              </div>
              {builtinDraftError && (
                <p className="text-destructive text-ui leading-5 break-all">
                  {builtinDraftError}
                </p>
              )}
              {builtinCatalog.length > 0 && (
                <div className="relative">
                  <SearchIcon className="text-muted-foreground absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2" />
                  <Input
                    value={builtinSearch}
                    onChange={(e) => setBuiltinSearch(e.target.value)}
                    placeholder={t("settings.models.form.searchModels")}
                    className="h-9 ps-7"
                  />
                </div>
              )}
              {(builtinCatalog.length > 0 || builtinExtraIds.length > 0) && (
                <div className="border-input max-h-56 overflow-y-auto overscroll-contain rounded-xl border p-1">
                  {/* 目录外新增：目录还没收录，不能走 openBuiltinAttr（无 spec），
                      先保存，sidecar 挂载后重开弹窗即可编辑属性 */}
                  {builtinExtraFiltered.map((id) => (
                    <div
                      key={id}
                      title={id}
                      className="hover:bg-muted/60 flex h-9 items-center gap-3 rounded-lg px-2 text-sm"
                    >
                      <Checkbox
                        checked
                        aria-label={t("settings.models.form.selectModel", {
                          id,
                        })}
                        onCheckedChange={() => removeBuiltinModel(id)}
                      />
                      <span className="min-w-0 flex-1 truncate">{id}</span>
                      <Badge variant="outline" className="shrink-0">
                        {t("settings.models.form.custom")}
                      </Badge>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("settings.models.form.removeModel", {
                          id,
                        })}
                        className="text-muted-foreground hover:text-foreground shrink-0"
                        onClick={() => removeBuiltinModel(id)}
                      >
                        <XIcon />
                      </Button>
                    </div>
                  ))}
                  {builtinFiltered.map((m) => {
                    const touched = builtinAttrs[m.id];
                    return (
                      <div
                        key={m.id}
                        title={m.id}
                        className="hover:bg-muted/60 flex h-9 items-center gap-3 rounded-lg px-2 text-sm"
                      >
                        <Checkbox
                          checked={builtinSelected.includes(m.id)}
                          onCheckedChange={() => toggleBuiltin(m.id)}
                        />
                        <span
                          className="min-w-0 flex-1 cursor-pointer truncate"
                          onClick={() => toggleBuiltin(m.id)}
                        >
                          {m.name || m.id}
                        </span>
                        <span className="text-muted-foreground shrink-0 text-ui leading-5 tabular-nums">
                          {touched
                            ? attrSummary(touched.draft)
                            : m.contextWindow != null
                              ? fmtContextWindow(m.contextWindow)
                              : ""}
                        </span>
                        {/* 目录带生效值的模型可改属性（与旧弹窗的铅笔一致）：
                            改过的高亮，随「保存」与目录求差后落 update_model */}
                        {m.spec && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t("settings.models.form.attrFor", {
                              id: m.id,
                            })}
                            className={cn(
                              "shrink-0",
                              touched
                                ? "text-foreground"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                            onClick={() => openBuiltinAttr(m)}
                          >
                            <Settings2Icon />
                          </Button>
                        )}
                      </div>
                    );
                  })}
                  {builtinFiltered.length === 0 &&
                    builtinExtraFiltered.length === 0 && (
                      <div className="text-muted-foreground py-6 text-center text-sm">
                        {t("settings.models.form.noMatchingModels")}
                      </div>
                    )}
                </div>
              )}
              {builtinCatalog.length > 0 && (
                <label className="text-muted-foreground flex h-8 w-fit cursor-pointer items-center gap-3 rounded-lg px-2 text-sm hover:bg-muted/60">
                  <Checkbox
                    checked={builtinAllVisibleSelected}
                    indeterminate={
                      !builtinAllVisibleSelected &&
                      builtinFiltered.some((m) =>
                        builtinSelected.includes(m.id),
                      )
                    }
                    onCheckedChange={toggleBuiltinAll}
                  />
                  {t("settings.models.form.selectAllShort")}
                </label>
              )}
              <p className="text-muted-foreground text-ui leading-5">
                {t("settings.models.form.builtinHint")}
              </p>
            </Section>
          ) : null}
        </div>
      </div>

      {error && (
        <p className="text-destructive mt-3 shrink-0 text-ui leading-5 break-all">
          {error}
        </p>
      )}

      <DialogFooter className="mt-5 shrink-0 gap-3">
        <Button variant="outline" onClick={onCancel}>
          {t("settings.models.form.cancel")}
        </Button>
        <Button
          disabled={!canSave}
          onClick={submit}
          className="disabled:bg-muted-foreground/50 disabled:text-primary-foreground disabled:opacity-100"
        >
          {saving
            ? t("settings.models.form.saving")
            : t("settings.models.form.save")}
        </Button>
      </DialogFooter>

      {attrEdit !== null && (
        <ModelAttrDialog
          key={attrEdit.id}
          edit={attrEdit}
          seed={attrSeed}
          onCommit={(draft) => {
            if (isCustom) {
              setModels((prev) =>
                prev.map((r) =>
                  r.id === attrEdit.id ? { id: r.id, draft, touched: true } : r,
                ),
              );
            } else {
              setBuiltinAttrs((prev) => ({
                ...prev,
                [attrEdit.id]: { draft },
              }));
            }
            attrSeedFor.current = null;
            setAttrEdit(null);
          }}
          onClose={() => {
            attrSeedFor.current = null;
            setAttrEdit(null);
          }}
        />
      )}

      {fetched !== null && (
        <FetchedModelsDialog
          models={fetched}
          truncated={fetchedTruncated}
          onClose={() => {
            setFetched(null);
            setFetchedTruncated(null);
          }}
          onAdd={(picked) => {
            picked.forEach((model) => addModelId(model.id, model));
            setFetched(null);
            setFetchedTruncated(null);
          }}
        />
      )}
    </>
  );
};

/**
 * 「模型属性」二级弹窗：复用 model-attr-editor 的 AttrEditor（与旧「添加 AI 服务」
 * 同一份表单）。思考区默认折叠成一行摘要（口径照旧弹窗的"自动"态），点「手动
 * 覆盖」才展开编辑；「恢复自动」回落到 openai 兼容网关的保守缺省并重新折叠。
 * 种子异步到达时合并进草稿（只补空/缺省字段）——草稿是弹窗内部状态，父层不能
 * 直接改，必须在这里 useEffect 消费。
 */
const ModelAttrDialog: FC<{
  edit: { id: string; draft: AttrDraft };
  seed?: ModelAddModelSeed | null;
  onCommit: (draft: AttrDraft) => void;
  onClose: () => void;
}> = ({ edit, seed, onCommit, onClose }) => {
  const t = useT();
  const [draft, setDraft] = useState<AttrDraft>(edit.draft);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  useEffect(() => {
    if (seed) setDraft((prev) => mergeSeed(prev, seed));
  }, [seed]);
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogTitle className="flex min-w-0 items-center gap-2 pr-6 text-base font-semibold">
          <span className="shrink-0">
            {t("settings.models.form.attrTitle")}
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Badge variant="outline" className="max-w-[360px]" />
              }
            >
              <span className="min-w-0 truncate">{edit.id}</span>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm">
              <p className="break-all">{edit.id}</p>
            </TooltipContent>
          </Tooltip>
        </DialogTitle>
        <AttrEditor
          draft={draft}
          busy={false}
          showThinking
          thinkingAuto
          thinkingOverride={thinkingOpen}
          thinkingAutoSummary={thinkingSummary(draft)}
          defaultedAttrs={[]}
          onRequestThinkingOverride={() => setThinkingOpen(true)}
          onRestoreAutoThinking={() => {
            setDraft((prev) => ({
              ...prev,
              tOff: "",
              tMin: true,
              tLow: true,
              tMed: true,
              tHigh: true,
              tXhigh: false,
              tMax: false,
            }));
            setThinkingOpen(false);
          }}
          onRestoreAutoAttrs={() =>
            setDraft((prev) => ({
              ...prev,
              ctx: "",
              max: "",
              text: false,
              image: false,
              cIn: "",
              cOut: "",
              cRead: "",
              cWrite: "",
              pcShort: "",
              pcLong: "",
            }))
          }
          onChange={(patch) => setDraft((prev) => ({ ...prev, ...patch }))}
          onConfirm={() => onCommit(draft)}
          onCancel={onClose}
        />
      </DialogContent>
    </Dialog>
  );
};

/**
 * 二级弹窗「已获取模型」：勾选要加入的模型。默认全不勾——用户筛选后勾了谁就加谁，
 * 预填全选会让"只想要几条"的操作把整个端点都带回来。已有模型重复勾选会在
 * 加入时按 id 去重，不另做禁用。全选作用于当前筛选的可见集。
 */
const FetchedModelsDialog: FC<{
  models: PiFetchedModelDetail[];
  truncated?: { pages?: number } | null;
  onClose: () => void;
  onAdd: (picked: PiFetchedModelDetail[]) => void;
}> = ({ models, truncated, onClose, onAdd }) => {
  const t = useT();
  const [search, setSearch] = useState("");
  const [checked, setChecked] = useState<Set<string>>(() => new Set());

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? models.filter((m) => m.id.toLowerCase().includes(q)) : models;
  }, [models, search]);
  const visibleChecked = filtered.filter((m) => checked.has(m.id)).length;
  const allVisibleSelected =
    filtered.length > 0 && visibleChecked === filtered.length;

  const toggle = (id: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) filtered.forEach((m) => next.delete(m.id));
      else filtered.forEach((m) => next.add(m.id));
      return next;
    });

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        // 布局必须显式用 flex 纵向（父级「添加模型」弹窗同款），不要沿用
        // DialogContent 默认的 grid：grid 的自动列会被子项最小内容宽度撑开，
        // 列表/页脚就会横向溢出卡片右侧（右侧按钮被切）。高度上限跟父级同口径
        // （85dvh），列表自己的上限按 dvh 扣掉标题/搜索/页脚，见下方 max-h。
        className="flex max-h-[85dvh] flex-col gap-0 rounded-3xl p-6 sm:max-w-[480px]"
      >
        <DialogTitle className="text-xl font-semibold">
          {t("settings.models.form.fetchedTitle")}
        </DialogTitle>
        <DialogClose
          render={
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:text-foreground absolute top-5 right-5"
            />
          }
        >
          <XIcon className="size-5" />
          <span className="sr-only">{t("settings.models.form.close")}</span>
        </DialogClose>

        <div className="mt-6 flex min-w-0 flex-col gap-2.5">
          <div className="relative min-w-0">
            <SearchIcon className="text-muted-foreground absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("settings.models.form.searchModels")}
              className="h-9 ps-7"
            />
          </div>
          {/* 扣减的非列表高度 ≈ 上下 p-6(3) + 标题行高(1.75) + 中段 mt-6(1.5)
              + 搜索框 h-9(2.25) + gap(0.625) + 页脚 mt-6(1.5) + 页脚按钮 h-8(2)
              ≈ 12.6rem，取 13rem 留余量；改标题/页脚结构时同步这个数 */}
          <div className="border-input max-h-[min(14rem,max(0px,calc(85dvh_-_13rem)))] min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain rounded-2xl border p-1">
            {truncated && (
              <p className="text-destructive px-2 py-1.5 text-ui leading-5">
                {t("settings.models.form.fetchTruncated")}
              </p>
            )}
            {filtered.map((m) => (
              <label
                key={m.id}
                className="hover:bg-muted/60 flex h-10 cursor-pointer items-center gap-3.5 rounded-lg px-2.5 text-sm"
              >
                <Checkbox
                  checked={checked.has(m.id)}
                  onCheckedChange={() => toggle(m.id)}
                />
                <span className="min-w-0 flex-1 truncate">{m.id}</span>
                {m.contextLength !== undefined && (
                  <span className="text-muted-foreground shrink-0 text-ui leading-5">
                    {fmtContextWindow(m.contextLength)}
                  </span>
                )}
              </label>
            ))}
            {filtered.length === 0 && (
              <div className="text-muted-foreground py-8 text-center text-sm">
                {models.length === 0
                  ? t("settings.models.form.noneFetched")
                  : t("settings.models.form.noMatchingModels")}
              </div>
            )}
          </div>
        </div>

        <div className="mt-6 flex min-w-0 items-center justify-between gap-4">
          <label className="flex cursor-pointer items-center gap-3 text-sm">
            <Checkbox
              checked={allVisibleSelected}
              indeterminate={
                !allVisibleSelected && filtered.some((m) => checked.has(m.id))
              }
              onCheckedChange={toggleAll}
            />
            {/* 计数按当前筛选的可见集：搜索后看到的是"这几条里勾了几条"，
                不然 4/39 会让人以为全选在操作全量 */}
            {t("settings.models.form.selectAllCount", {
              checked: visibleChecked,
              total: filtered.length,
            })}
          </label>
          <div className="flex gap-3">
            <Button variant="outline" onClick={onClose}>
              {t("settings.models.form.cancel")}
            </Button>
            <Button
              disabled={checked.size === 0}
              onClick={() => onAdd(models.filter((m) => checked.has(m.id)))}
            >
              {t("settings.models.form.add")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

/**
 * 提供商选择：触发器是填充式按钮（图标 + 名称 / 占位），面板走 Popover Portal——
 * 表单区会滚动，absolute 面板会被裁掉。面板顶部是搜索框（打开即聚焦），
 * 「自定义」固定在末尾、不随搜索过滤消失。键盘：↑↓ 移高亮、Enter 选中；
 * Esc/点外部由 base-ui 收起面板，不会关掉整个弹窗。
 */
const ProviderCombobox: FC<{
  id: string;
  providers: ModelAddProviderOption[];
  selected: ModelAddProviderOption | null;
  onSelect: (opt: ModelAddProviderOption) => void;
}> = ({ id, providers, selected, onSelect }) => {
  const t = useT();
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const [listOpen, setListOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [active, setActive] = useState(0);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return providers;
    return providers.filter(
      (p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q),
    );
  }, [providers, search]);
  // 「自定义」永远是最后一项，参与键盘高亮
  const customIndex = filtered.length;

  const pick = (opt: ModelAddProviderOption) => {
    onSelect(opt);
    setListOpen(false);
    setSearch("");
  };

  // 高亮项跟着键盘滚进可视区
  useEffect(() => {
    if (!listOpen) return;
    listRef.current
      ?.querySelector<HTMLElement>("[data-active]")
      ?.scrollIntoView({ block: "nearest" });
  }, [active, listOpen]);

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActive((i) => Math.min(i + 1, customIndex));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActive((i) => Math.max(i - 1, 0));
        break;
      case "Enter":
        e.preventDefault();
        pick(active < filtered.length ? filtered[active] : CUSTOM_OPTION);
        break;
      // Esc 交给 base-ui：只收面板，焦点回触发器
    }
  };

  return (
    <Popover
      open={listOpen}
      onOpenChange={(next) => {
        setListOpen(next);
        if (next) {
          setSearch("");
          setActive(0);
        } else {
          setSearch("");
        }
      }}
    >
      <PopoverTrigger
        render={
          <button
            id={id}
            type="button"
            role="combobox"
            aria-expanded={listOpen}
            className={cn(
              CONTROL,
              CONTROL_FOCUS_VISIBLE,
              "flex items-center gap-2 text-start",
            )}
          >
            {selected ? (
              <>
                {selected.id !== CUSTOM_PROVIDER_ID && (
                  <ProviderIcon
                    provider={selected.id}
                    providerName={selected.name}
                    className="size-4 shrink-0"
                  />
                )}
                <span className="min-w-0 flex-1 truncate">
                  {selected.id === CUSTOM_PROVIDER_ID
                    ? t("settings.models.form.custom")
                    : selected.name}
                </span>
              </>
            ) : (
              <span className="text-muted-foreground flex-1">
                {t("settings.models.form.selectProvider")}
              </span>
            )}
            <ChevronDownIcon className="text-muted-foreground size-4 shrink-0" />
          </button>
        }
      />
      <PopoverContent
        align="start"
        /* 表单滚动区矮于面板时，默认碰撞避让会兜底翻到锚点侧面（面板跑右边）。
           面板是 Portal 渲染，超出发弹窗底边也不会被裁——钉死在下方即可：
           不翻面、水平方向 shift 进视口 */
        collisionAvoidance={{
          side: "none",
          align: "shift",
          fallbackAxisSide: "none",
        }}
        className="max-h-(--available-height) w-96 max-w-[calc(100vw-4rem)] p-0"
        initialFocus={searchRef}
      >
        <div className="shrink-0 p-2 pb-0">
          {/* 图标压在输入框自己的相对容器里：外层带 pt 时按 50% 定位会偏 */}
          <div className="relative">
            <SearchIcon className="text-muted-foreground absolute start-3 top-1/2 size-4 -translate-y-1/2" />
            <Input
              ref={searchRef}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setActive(0);
              }}
              onKeyDown={onSearchKeyDown}
              placeholder={t("settings.models.form.selectProvider")}
              autoComplete="off"
              spellCheck={false}
              className="h-9 ps-8"
            />
          </div>
        </div>
        <div
          ref={listRef}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
        >
          {filtered.map((opt, i) => (
            <ProviderRow
              key={opt.id}
              active={i === active}
              selected={selected?.id === opt.id}
              onHover={() => setActive(i)}
              onPick={() => pick(opt)}
            >
              <span className="bg-background flex size-8 shrink-0 items-center justify-center rounded-lg border">
                <ProviderIcon
                  provider={opt.id}
                  providerName={opt.name}
                  className="size-4"
                />
              </span>
              <span className="min-w-0 flex-1 truncate text-start">
                {opt.name}
              </span>
            </ProviderRow>
          ))}
          {filtered.length === 0 && (
            <div className="text-muted-foreground py-6 text-center text-sm">
              {t("settings.models.form.noMatchingProviders")}
            </div>
          )}
        </div>
        <div className="shrink-0 border-t p-2 pt-1">
          <ProviderRow
            active={active === customIndex}
            selected={selected?.id === CUSTOM_PROVIDER_ID}
            onHover={() => setActive(customIndex)}
            onPick={() => pick(CUSTOM_OPTION)}
          >
            <span className="flex size-8 shrink-0 items-center justify-center">
              <PlusIcon className="text-muted-foreground size-4" />
            </span>
            <span className="flex-1 text-start">
              {t("settings.models.form.custom")}
            </span>
          </ProviderRow>
        </div>
      </PopoverContent>
    </Popover>
  );
};

const ProviderRow: FC<{
  active: boolean;
  selected: boolean;
  onHover: () => void;
  onPick: () => void;
  children: ReactNode;
}> = ({ active, selected, onHover, onPick, children }) => (
  <button
    type="button"
    role="option"
    aria-selected={selected}
    data-active={active || undefined}
    onMouseEnter={onHover}
    onClick={onPick}
    className="data-active:bg-muted flex h-10 w-full items-center gap-3 rounded-lg px-2.5 text-sm outline-none"
  >
    {children}
  </button>
);
