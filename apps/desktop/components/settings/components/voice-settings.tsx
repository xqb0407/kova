"use client";

import { useEffect, useState, type FC, type ReactNode } from "react";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  DownloadIcon,
  Loader2Icon,
  MicIcon,
  Trash2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SettingRow } from "@/components/custom-ui/setting-row";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import type {
  SttLocalModelEntry,
  SttLocalModelInstallState,
  SttProviderKind,
  SttSettings,
} from "pi-protocol";
import {
  getSttSettings,
  refreshSttSettings,
  saveSttKey,
  saveSttSettings,
  testStt,
  useSttSettings,
} from "@/lib/settings/stt-config";
import {
  cancelLocalModelDownload,
  deleteLocalModel,
  downloadLocalModel,
  refreshLocalVoiceStatus,
  transcribeWithLocalModel,
  useLocalVoice,
} from "@/lib/voice/local-engine";
import { startAudioCapture } from "@/lib/voice/audio-capture";
import { wavBase64 } from "@/lib/voice/wav";
import { isDesktop } from "@/lib/desktop-env";

/**
 * 语音设置页（设置 → 语音）。
 *
 * 主页面只有两件事（对齐 Paseo 的「听写」结构）：
 * - 听写开关：关闭后输入框不再出现麦克风；
 * - 「语音转文字」入口：右侧显示当前后端（本地 · SenseVoice），点进去选
 *   本地开源模型或远程 OpenAI 兼容接口。
 *
 * 本地模型在桌面宿主下载/推理（sherpa-onnx，离线）；远程接口走 harness
 * `/audio/transcriptions` 代理。修改即时保存，文本字段失焦/回车提交。
 */

const fmtSize = (bytes: number): string =>
  `${(bytes / 1024 / 1024).toFixed(0)} MB`;

const PROVIDERS: { value: SttProviderKind; labelKey: string }[] = [
  { value: "local", labelKey: "settings.voice.providerLocal" },
  { value: "openai", labelKey: "settings.voice.providerOpenAI" },
  { value: "groq", labelKey: "settings.voice.providerGroq" },
  { value: "siliconflow", labelKey: "settings.voice.providerSiliconCloud" },
  { value: "custom", labelKey: "settings.voice.providerCustom" },
];

/** 失焦/回车才提交的文本输入（避免逐字符打协议） */
const CommitInput: FC<{
  value: string;
  placeholder?: string;
  password?: boolean;
  className?: string;
  onCommit: (value: string) => void;
}> = ({ value, placeholder, password = false, className, onCommit }) => {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <Input
      className={className ?? "bg-background h-8 text-sm"}
      type={password ? "password" : "text"}
      autoComplete={password ? "off" : undefined}
      value={draft}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== value) onCommit(draft.trim());
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
};

/** 录一段固定时长的 16k 单声道音频（设置页「测试」用） */
async function recordSamples(ms: number): Promise<Float32Array> {
  const parts: Float32Array[] = [];
  const capture = await startAudioCapture({
    onSamples: (samples) => parts.push(samples),
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, ms));
  } finally {
    capture.stop();
  }
  const total = parts.reduce((n, part) => n + part.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const modelStateLabel = (
  t: ReturnType<typeof useT>,
  state: SttLocalModelInstallState,
): string => {
  switch (state.status) {
    case "not-installed":
      return t("settings.voice.stateNotInstalled");
    case "downloading":
      return t("settings.voice.stateDownloading");
    case "verifying":
      return t("settings.voice.stateVerifying");
    case "extracting":
      return t("settings.voice.stateExtracting");
    case "installed":
      return t("settings.voice.stateInstalled");
    case "failed":
      return t("settings.voice.stateFailed");
  }
};

const LocalModelRow: FC<{
  entry: SttLocalModelEntry;
  selected: boolean;
  /** 下载镜像前缀（设置页「下载源」） */
  mirror: string;
  onSelect: () => void;
}> = ({ entry, selected, mirror, onSelect }) => {
  const t = useT();
  const { spec, state } = entry;
  const busy =
    state.status === "downloading" ||
    state.status === "verifying" ||
    state.status === "extracting";
  const percent =
    state.status === "downloading" && state.totalBytes > 0
      ? Math.min(100, Math.round((state.receivedBytes / state.totalBytes) * 100))
      : 0;

  return (
    <div
      className={`flex flex-col gap-2 rounded-xl border p-3 ${
        selected ? "border-primary/50 bg-primary/5" : "border-border/40"
      }`}
    >
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={onSelect}
          className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border"
          aria-label={t("settings.voice.useModel")}
          aria-pressed={selected}
        >
          {selected ? <CheckIcon className="size-3.5" /> : null}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{spec.label}</span>
            {spec.recommended ? (
              <span className="bg-primary/10 text-primary rounded px-1.5 py-0.5 text-[11px]">
                {t("settings.voice.recommended")}
              </span>
            ) : null}
            <span className="text-muted-foreground text-xs">
              {fmtSize(spec.downloadSizeBytes)}
            </span>
            <span className="text-muted-foreground text-xs">
              {modelStateLabel(t, state)}
            </span>
          </div>
          <p className="text-muted-foreground mt-1 text-xs leading-5">
            {spec.description}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {busy ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-8"
              onClick={() => void cancelLocalModelDownload(spec.id)}
            >
              {t("settings.voice.cancel")}
            </Button>
          ) : state.status === "installed" ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-8"
              onClick={() => void deleteLocalModel(spec.id)}
            >
              <Trash2Icon className="size-3.5" />
              {t("settings.voice.delete")}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              onClick={() => void downloadLocalModel(spec.id, mirror)}
            >
              <DownloadIcon className="size-3.5" />
              {t("settings.voice.download")}
            </Button>
          )}
        </div>
      </div>
      {state.status === "downloading" ? (
        <div className="flex items-center gap-2">
          <div className="bg-muted h-1.5 flex-1 overflow-hidden rounded-full">
            <div
              className="bg-primary h-full rounded-full transition-[width]"
              style={{ width: `${percent}%` }}
            />
          </div>
          <span className="text-muted-foreground text-[11px] tabular-nums">
            {percent}%
          </span>
        </div>
      ) : null}
      {state.status === "failed" ? (
        <span className="text-destructive text-xs">
          {t("settings.voice.downloadFailed", { error: state.error.slice(0, 160) })}
        </span>
      ) : null}
    </div>
  );
};

/** 设置页卡片里的可点击行（箭头表示进入下一级） */
const DrillRow: FC<{
  label: string;
  value: ReactNode;
  onClick: () => void;
}> = ({ label, value, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className="hover:bg-accent/40 flex w-full items-center justify-between gap-4 rounded-xl px-3 py-3 text-left transition-colors"
  >
    <span className="text-sm font-medium">{label}</span>
    <span className="text-muted-foreground flex min-w-0 items-center gap-2 text-sm">
      <span className="truncate">{value}</span>
      <ChevronRightIcon className="size-4 shrink-0" />
    </span>
  </button>
);

export const VoiceSettings: FC = () => {
  const t = useT();
  const { settings, keys, presets, defaults } = useSttSettings();
  const local = useLocalVoice();
  const desktop = isDesktop();

  const [detail, setDetail] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  /** 「自定义镜像」选择态：镜像前缀为空时也保持自定义视图（空前缀=暂走官方，
   *  见 downloadSourceDesc），不预填任何第三方代理地址（仓库原则）。
   *  选择态随 localStorage 持久化，重载/重启后视图不回落。 */
  const [customSource, setCustomSource] = useState(() => {
    try {
      return localStorage.getItem("voice.downloadSource") === "custom";
    } catch {
      return false;
    }
  });
  const setSourceMode = (mode: "official" | "custom"): void => {
    setCustomSource(mode === "custom");
    try {
      if (mode === "custom") localStorage.setItem("voice.downloadSource", "custom");
      else localStorage.removeItem("voice.downloadSource");
    } catch {
      /* 隐私模式 */
    }
  };
  const [testBusy, setTestBusy] = useState(false);
  const [testText, setTestText] = useState("");

  useEffect(() => {
    void refreshSttSettings();
    if (desktop) void refreshLocalVoiceStatus();
  }, [desktop]);

  // 只保留一个本地模型：新模型装好后旧模型已被删除，这里让选中项自动跟随
  // 当前唯一已装的模型，避免配置还指向一个已被裁掉的 id。
  useEffect(() => {
    if (!desktop || settings.provider !== "local") return;
    const installed = local.models.filter(
      (entry) => entry.state.status === "installed",
    );
    if (installed.length !== 1) return;
    const only = installed[0].spec.id;
    if (only === settings.localModelId) return;
    saveSttSettings({ ...settings, localModelId: only }).catch(() => undefined);
  }, [desktop, local.models, settings]);

  const save = (next: SttSettings) => {
    saveSttSettings(next).catch(() =>
      toast.error(t("settings.voice.saveFailed")),
    );
  };

  const provider: SttProviderKind = settings.provider;
  const isLocal = provider === "local";
  const keyStatus = keys[provider];
  const preset = presets.find((item) => item.kind === provider);
  const installedLocal = local.models.find(
    (entry) => entry.spec.id === settings.localModelId,
  );
  const summary = isLocal
    ? `${t("settings.voice.providerLocalShort")} · ${
        installedLocal?.state.status === "installed"
          ? installedLocal.spec.label
          : t("settings.voice.stateNotInstalled")
      }`
    : `${preset?.label ?? provider} · ${settings.remote.model || t("settings.voice.notSelected")}`;

  const changeProvider = (nextKind: SttProviderKind) => {
    if (nextKind === provider) return;
    setKeyDraft("");
    setTestText("");
    if (nextKind === "local") {
      save({ ...settings, provider: nextKind });
      return;
    }
    const nextPreset = presets.find((item) => item.kind === nextKind);
    const previousPreset = presets.find((item) => item.kind === provider);
    save({
      ...settings,
      provider: nextKind,
      remote: {
        // 预置之间切换用新的默认端点/模型；从自定义切到预置同理
        baseUrl: "",
        model: nextPreset?.model ?? (nextKind === "custom" ? "" : "whisper-1"),
        language: settings.remote.language,
        prompt:
          // 自定义服务的模板类字段不必继承，提示词保留
          previousPreset || provider === "custom" ? settings.remote.prompt : "",
      },
    });
  };

  const saveKey = async (clear: boolean) => {
    try {
      await saveSttKey(provider, clear ? "" : keyDraft, clear);
      setKeyDraft("");
      toast.success(
        clear
          ? t("settings.voice.keyCleared")
          : t("settings.voice.keySaved"),
      );
    } catch {
      toast.error(t("settings.voice.keyFailed"));
    }
  };

  const runTest = async () => {
    if (testBusy) return;
    setTestBusy(true);
    setTestText("");
    try {
      const samples = await recordSamples(5_000);
      if (samples.length < 3_000) throw new Error(t("settings.voice.testTooShort"));
      if (isLocal) {
        const text = await transcribeWithLocalModel(settings.localModelId, samples);
        setTestText(text);
        toast.success(t("settings.voice.testDone"));
      } else {
        const result = await testStt({
          audio: wavBase64(samples),
          mimeType: "audio/wav",
          apiKey: keyDraft.trim() || undefined,
          // 用最新镜像：失焦提交刚保存的端点/模型要立刻参与测试
          settings: getSttSettings(),
        });
        if (!result.ok) throw new Error(result.errorText ?? t("settings.voice.testFailed"));
        setTestText(result.text);
        toast.success(t("settings.voice.testDone"));
      }
    } catch (error) {
      toast.error(
        t("settings.voice.testFailedWith", {
          error: (error instanceof Error ? error.message : String(error)).slice(0, 200),
        }),
      );
    } finally {
      setTestBusy(false);
    }
  };

  // ---- 主页面：只有听写开关与「语音转文字」入口 ----
  if (!detail) {
    return (
      <div className="flex h-full flex-col overflow-y-auto">
        <div className="flex w-full max-w-5xl flex-col gap-8 self-center px-8 py-8">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">
              {t("settings.voice.title")}
            </h1>
            <p className="text-muted-foreground mt-1 text-sm leading-relaxed">
              {t("settings.voice.desc")}
            </p>
          </div>

          <section className="flex flex-col gap-3">
            <h2 className="text-muted-foreground px-1 text-sm">
              {t("settings.voice.listenSection")}
            </h2>
            <div className="bg-muted/50 flex flex-col rounded-2xl p-2">
              <SettingRow
                label={t("settings.voice.listen")}
                desc={t("settings.voice.listenDesc")}
              >
                <Switch
                  checked={settings.enabled}
                  onCheckedChange={(enabled) => save({ ...settings, enabled })}
                />
              </SettingRow>
              <DrillRow
                label={t("settings.voice.sttRow")}
                value={summary}
                onClick={() => setDetail(true)}
              />
            </div>
          </section>

          <p className="text-muted-foreground border-border/50 px-1 text-ui leading-5">
            {t("settings.voice.privacy")}
          </p>
        </div>
      </div>
    );
  }

  // ---- 二级页：语音转文字（本地模型 / 远程接口） ----
  const providerItems = PROVIDERS.filter(
    (item) => item.value !== "local" || desktop,
  ).map((item) => ({ value: item.value, label: t(item.labelKey) }));

  const modelItems = (preset?.models ?? []).map((model) => ({
    value: model,
    label: model,
  }));
  // 已保存但不在清单里的模型仍作为选项显示（自建服务的自由 id）
  if (
    settings.remote.model &&
    !modelItems.some((item) => item.value === settings.remote.model)
  ) {
    modelItems.push({ value: settings.remote.model, label: settings.remote.model });
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="flex w-full max-w-5xl flex-col gap-8 self-center px-8 py-8">
        <div>
          <button
            type="button"
            onClick={() => setDetail(false)}
            className="text-muted-foreground hover:text-foreground mb-4 flex items-center gap-1.5 text-sm transition-colors"
          >
            <ArrowLeftIcon className="size-4" />
            {t("settings.voice.back")}
          </button>
          <h1 className="text-2xl font-bold tracking-tight">
            {t("settings.voice.sttRow")}
          </h1>
          <p className="text-muted-foreground mt-1 text-sm leading-relaxed">
            {t("settings.voice.detailDesc")}
          </p>
        </div>

        <section className="flex flex-col gap-3">
          <h2 className="text-muted-foreground px-1 text-sm">
            {t("settings.voice.general")}
          </h2>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            <SettingRow
              label={t("settings.voice.provider")}
              desc={t("settings.voice.providerDesc")}
            >
              <Select
                value={provider}
                onValueChange={(value) => changeProvider(value as SttProviderKind)}
                items={providerItems}
              >
                <SelectTrigger size="sm" className="w-56 border bg-background">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {providerItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
          </div>
        </section>

        {isLocal ? (
          <section className="flex flex-col gap-3">
            <h2 className="text-muted-foreground px-1 text-sm">
              {t("settings.voice.localTitle")}
            </h2>
            {!desktop ? (
              <p className="text-muted-foreground text-sm">
                {t("settings.voice.localDesktopOnly")}
              </p>
            ) : local.loading && local.models.length === 0 ? (
              <div className="text-muted-foreground flex items-center gap-2 text-sm">
                <Loader2Icon className="size-4 animate-spin" />
                {t("settings.voice.loading")}
              </div>
            ) : (
              <>
                {/* 下载源：官方 GitHub 或镜像前缀（ghproxy 类加速） */}
                <SettingRow
                  label={t("settings.voice.downloadSource")}
                  desc={t("settings.voice.downloadSourceDesc")}
                >
                  <div className="flex w-full max-w-md items-center gap-2">
                    <Select
                      value={
                        settings.localDownloadMirror || customSource
                          ? "custom"
                          : "official"
                      }
                      onValueChange={(value) => {
                        // 不预填任何第三方代理地址（仓库原则）：切自定义先存空串
                        // （= 暂走官方），用户填前缀提交后才真正生效
                        setSourceMode(value === "custom" ? "custom" : "official");
                        save({ ...settings, localDownloadMirror: "" });
                      }}
                      items={[
                        { value: "official", label: t("settings.voice.sourceOfficial") },
                        { value: "custom", label: t("settings.voice.sourceCustom") },
                      ]}
                    >
                      <SelectTrigger size="sm" className="w-44 border bg-background">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent align="end">
                        <SelectItem value="official">
                          {t("settings.voice.sourceOfficial")}
                        </SelectItem>
                        <SelectItem value="custom">
                          {t("settings.voice.sourceCustom")}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    {settings.localDownloadMirror || customSource ? (
                      <CommitInput
                        value={settings.localDownloadMirror}
                        className="bg-background h-8 min-w-0 flex-1 text-sm"
                        placeholder="https://mirror.ghproxy.com"
                        onCommit={(prefix) => {
                          if (!prefix || /^https?:\/\//i.test(prefix)) {
                            save({ ...settings, localDownloadMirror: prefix });
                          } else {
                            toast.error(t("settings.voice.mirrorInvalid"));
                          }
                        }}
                      />
                    ) : null}
                  </div>
                </SettingRow>
                <div className="flex flex-col gap-2">
                  {local.models.map((entry) => (
                    <LocalModelRow
                      key={entry.spec.id}
                      entry={entry}
                      selected={settings.localModelId === entry.spec.id}
                      mirror={settings.localDownloadMirror}
                      onSelect={() =>
                        save({ ...settings, localModelId: entry.spec.id })
                      }
                    />
                  ))}
                </div>
              </>
            )}
            <p className="text-muted-foreground border-border/50 px-1 text-ui leading-5">
              {t("settings.voice.localNote")}
            </p>
          </section>
        ) : (
          <>
            <section className="flex flex-col gap-3">
              <h2 className="text-muted-foreground px-1 text-sm">
                {t("settings.voice.remoteTitle")}
              </h2>
              <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
                <SettingRow
                  label={t("settings.voice.endpoint")}
                  desc={
                    provider === "custom"
                      ? t("settings.voice.endpointCustomDesc")
                      : t("settings.voice.endpointDesc", {
                          default: preset?.baseUrl ?? "—",
                        })
                  }
                >
                  <CommitInput
                    value={settings.remote.baseUrl}
                    className="bg-background h-8 w-80 text-sm"
                    placeholder={
                      provider === "custom"
                        ? "https://my-whisper.example/v1"
                        : preset?.baseUrl ?? "https://…"
                    }
                    onCommit={(baseUrl) =>
                      save({ ...settings, remote: { ...settings.remote, baseUrl } })
                    }
                  />
                </SettingRow>
                <SettingRow label={t("settings.voice.model")} desc={t("settings.voice.modelDesc")}>
                  {preset ? (
                    <Select
                      value={settings.remote.model}
                      onValueChange={(model) =>
                        model &&
                        save({ ...settings, remote: { ...settings.remote, model } })
                      }
                      items={modelItems}
                    >
                      <SelectTrigger size="sm" className="w-72 border bg-background">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent align="end">
                        {modelItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <CommitInput
                      value={settings.remote.model}
                      className="bg-background h-8 w-80 text-sm"
                      placeholder="whisper-1 / SenseVoiceSmall / …"
                      onCommit={(model) =>
                        save({ ...settings, remote: { ...settings.remote, model } })
                      }
                    />
                  )}
                </SettingRow>
                <SettingRow label={t("settings.voice.language")} desc={t("settings.voice.languageDesc")}>
                  <CommitInput
                    value={settings.remote.language}
                    className="bg-background h-8 w-32 text-sm"
                    placeholder={t("settings.voice.languageAuto")}
                    onCommit={(language) =>
                      save({ ...settings, remote: { ...settings.remote, language } })
                    }
                  />
                </SettingRow>
                <SettingRow
                  label={t("settings.voice.apiKey")}
                  desc={
                    keyStatus?.hasKey
                      ? t("settings.voice.apiKeySaved", { mask: keyStatus.masked })
                      : t("settings.voice.apiKeyDesc")
                  }
                >
                  <div className="flex w-full max-w-md items-center gap-2">
                    <Input
                      className="bg-background h-8 min-w-0 flex-1 text-sm"
                      type="password"
                      autoComplete="off"
                      value={keyDraft}
                      placeholder={
                        keyStatus?.hasKey
                          ? t("settings.voice.apiKeyPlaceholderSaved")
                          : t("settings.voice.apiKeyPlaceholder")
                      }
                      onChange={(event) => setKeyDraft(event.target.value)}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 shrink-0"
                      disabled={!keyDraft.trim()}
                      onClick={() => void saveKey(false)}
                    >
                      {t("settings.voice.keySave")}
                    </Button>
                    {keyStatus?.hasKey ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 shrink-0"
                        onClick={() => void saveKey(true)}
                      >
                        {t("settings.voice.keyClear")}
                      </Button>
                    ) : null}
                  </div>
                </SettingRow>
              </div>
            </section>

            <section className="flex flex-col gap-3">
              <h2 className="text-muted-foreground px-1 text-sm">
                {t("settings.voice.advanced")}
              </h2>
              <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
                <SettingRow label={t("settings.voice.prompt")} desc={t("settings.voice.promptDesc")}>
                  <Textarea
                    className="bg-background min-h-20 w-96 text-sm"
                    defaultValue={settings.remote.prompt}
                    placeholder={t("settings.voice.promptPlaceholder")}
                    onBlur={(event) => {
                      const prompt = event.target.value.trim();
                      if (prompt !== settings.remote.prompt) {
                        save({ ...settings, remote: { ...settings.remote, prompt } });
                      }
                    }}
                  />
                </SettingRow>
                <SettingRow
                  label={t("settings.voice.timeout")}
                  desc={t("settings.voice.timeoutDesc", {
                    default: defaults.requestTimeoutMs,
                  })}
                >
                  <CommitInput
                    value={String(settings.requestTimeoutMs)}
                    className="bg-background h-8 w-24 text-sm tabular-nums"
                    onCommit={(value) => {
                      const next = Number(value);
                      if (!Number.isFinite(next)) return;
                      save({
                        ...settings,
                        requestTimeoutMs: Math.min(120_000, Math.max(3_000, Math.trunc(next))),
                      });
                    }}
                  />
                </SettingRow>
              </div>
            </section>
          </>
        )}

        <section className="flex flex-col gap-3">
          <h2 className="text-muted-foreground px-1 text-sm">
            {t("settings.voice.testTitle")}
          </h2>
          <div className="bg-muted/50 flex flex-col gap-1 rounded-2xl p-2">
            <SettingRow
              label={t("settings.voice.test")}
              desc={
                isLocal
                  ? t("settings.voice.testLocalDesc")
                  : t("settings.voice.testRemoteDesc")
              }
            >
              <Button
                variant="outline"
                size="sm"
                className="h-8"
                aria-busy={testBusy || undefined}
                disabled={testBusy || (isLocal && !desktop)}
                onClick={() => void runTest()}
              >
                {testBusy ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <MicIcon className="size-3.5" />
                )}
                {testBusy ? t("settings.voice.testRecording") : t("settings.voice.test")}
              </Button>
            </SettingRow>
            {testText ? (
              <div className="px-3 pb-2">
                <p className="text-muted-foreground text-xs">
                  {t("settings.voice.testResult")}
                </p>
                <p className="mt-1 text-sm leading-6 whitespace-pre-wrap">{testText}</p>
              </div>
            ) : null}
          </div>
          <p className="text-muted-foreground border-border/50 px-1 text-ui leading-5">
            {t("settings.voice.testNote")}
          </p>
        </section>
      </div>
    </div>
  );
};
