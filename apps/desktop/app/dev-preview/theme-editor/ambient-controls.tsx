"use client";

import { useRef, useState } from "react";
import { CloudSun, Loader2, MapPin, RefreshCw, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { Section, Segmented, SliderRow, SwitchRow, SelectRow } from "./prototype-controls";
import {
  MOCK_DATE_OPTIONS,
  MOCK_WEATHER_OPTIONS,
  REFRESH_OPTIONS,
  SCENES,
  SCENE_IDS,
  resolveScene,
  simulateLocate,
  type AmbientMotion,
  type AmbientPlacement,
  type AmbientSource,
  type MockDateId,
  type MockWeatherId,
  type PrototypeAmbient,
  type PrototypeEnv,
  type SceneId,
  type WeatherRefresh,
} from "./prototype-data";

const SEASON_SCENES = SCENE_IDS.filter((id) => SCENES[id].kind === "season");
const HOLIDAY_SCENES = SCENE_IDS.filter((id) => SCENES[id].kind === "holiday");
const WEATHER_SCENES = SCENE_IDS.filter((id) => SCENES[id].kind === "weather");

export function AmbientControls({
  ambient,
  onChange,
  env,
  onEnvChange,
  showEnv = true,
  compact = false,
}: {
  ambient: PrototypeAmbient;
  onChange: (patch: Partial<PrototypeAmbient>) => void;
  env: PrototypeEnv;
  onEnvChange: (patch: Partial<PrototypeEnv>) => void;
  showEnv?: boolean;
  compact?: boolean;
}) {
  const [locating, setLocating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [status, setStatus] = useState("原型不会真的发请求");
  const timer = useRef<number | null>(null);

  const setSource = (source: AmbientSource, value: boolean) => {
    onChange({ sources: { ...ambient.sources, [source]: value } });
  };

  /** 选天气时自动开启天气来源，并补一个模拟城市——否则「选了没反应」 */
  const applyWeatherKind = (weather: MockWeatherId) => {
    onEnvChange({ weather });
    onChange({
      weather: ambient.weather
        ? { ...ambient.weather, kind: weather }
        : { city: "杭州", kind: weather, source: "manual" },
      sources: { ...ambient.sources, weather: true },
    });
    if (!ambient.weather) setStatus("已使用模拟城市：杭州");
  };

  const locate = async () => {
    if (locating) return;
    setLocating(true);
    setStatus("正在根据出口 IP 推测城市……");
    const result = await simulateLocate();
    setLocating(false);
    onChange({
      weather: { city: result.city, kind: env.weather, source: "ip" },
      sources: { ...ambient.sources, weather: true },
    });
    setStatus(`已定位：${result.city}（原型模拟，未联网）`);
  };

  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    setStatus("正在刷新天气……");
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setRefreshing(false);
      setStatus("刚刚更新（原型模拟）");
    }, 800);
  };

  const resolution = resolveScene(ambient, env);
  const weatherHint = !ambient.enabled
    ? "先启用装饰"
    : ambient.scene !== "auto"
      ? "当前手动固定场景；切回自动才会跟随天气"
      : !ambient.sources.weather
        ? "天气来源未开启；选择天气会自动开启"
        : !ambient.weather
          ? "先自动定位或选择城市"
          : resolution.reason === "holiday"
            ? "节日优先：当前被节日场景覆盖，切回今天才能看到天气"
            : resolution.reason === "weather"
              ? "天气已生效"
              : "当前场景由其他来源决定";

  return (
    <div className={cn("pv-ambient-controls", compact && "pv-ambient-compact")}>
      <Section title="动态装饰" hint="默认关闭，开了也保持低对比">
        <SwitchRow
          label="启用装饰"
          hint="关掉后不挂任何装饰 DOM"
          checked={ambient.enabled}
          onChange={(enabled) => onChange({ enabled })}
        />
        <div className="pv-source-grid">
          <SwitchRow
            label="季节"
            checked={ambient.sources.season}
            onChange={(value) => setSource("season", value)}
          />
          <SwitchRow
            label="节日"
            checked={ambient.sources.holiday}
            onChange={(value) => setSource("holiday", value)}
          />
          <SwitchRow
            label="天气"
            hint={ambient.weather ? undefined : "开启后使用模拟城市"}
            checked={ambient.sources.weather}
            onChange={(value) => {
              if (!value) {
                setSource("weather", false);
                return;
              }
              if (ambient.weather) {
                setSource("weather", true);
                return;
              }
              onChange({
                weather: { city: "杭州", kind: env.weather, source: "manual" },
                sources: { ...ambient.sources, weather: true },
              });
              setStatus("已使用模拟城市：杭州");
            }}
          />
        </div>
        <SliderRow
          label="强度"
          value={ambient.intensity}
          min={0}
          max={100}
          format={(value) => `${value}%`}
          onChange={(intensity) => onChange({ intensity })}
        />
        <div className="pv-ctl-row">
          <span className="pv-ctl-label">动效</span>
          <Segmented<AmbientMotion>
            value={ambient.motion}
            options={[
              { value: "off", label: "关闭" },
              { value: "subtle", label: "轻微" },
              { value: "full", label: "完整" },
            ]}
            onChange={(motion) => onChange({ motion })}
          />
        </div>
        <div className="pv-ctl-row">
          <span className="pv-ctl-label">落点</span>
          <Segmented<AmbientPlacement>
            value={ambient.placement}
            options={[
              { value: "window", label: "整窗" },
              { value: "empty", label: "空态" },
              { value: "both", label: "两者" },
            ]}
            onChange={(placement) => onChange({ placement })}
          />
        </div>
      </Section>

      <Section title="场景" hint="自动时按 手动 > 节日 > 天气 > 季节">
        <div className="pv-ctl-row">
          <span className="pv-ctl-label">场景</span>
          <select
            className="pv-select pv-select-wide"
            value={ambient.scene}
            aria-label="装饰场景"
            onChange={(event) => {
              const value = event.target.value;
              onChange({ scene: value === "auto" ? "auto" : (value as SceneId) });
            }}
          >
            <option value="auto">自动（跟随日期/天气）</option>
            <optgroup label="季节">
              {SEASON_SCENES.map((id) => (
                <option key={id} value={id}>
                  {SCENES[id].label}
                </option>
              ))}
            </optgroup>
            <optgroup label="节日">
              {HOLIDAY_SCENES.map((id) => (
                <option key={id} value={id}>
                  {SCENES[id].label}
                </option>
              ))}
            </optgroup>
            <optgroup label="天气">
              {WEATHER_SCENES.map((id) => (
                <option key={id} value={id}>
                  {SCENES[id].label}
                </option>
              ))}
            </optgroup>
          </select>
        </div>
        <div className="pv-resolution">
          <Sparkles className="size-3.5" />
          <span className="pv-resolution-scene">
            {resolution.scene ? SCENES[resolution.scene].label : "无场景"}
          </span>
          <span className="pv-resolution-detail">{resolution.detail}</span>
        </div>
      </Section>

      {showEnv && (
        <Section title="模拟输入" hint="原型用下拉模拟日期与天气">
          <SelectRow<MockDateId>
            label="日期"
            value={env.date}
            options={MOCK_DATE_OPTIONS}
            onChange={(date) => onEnvChange({ date })}
          />
          <SelectRow<MockWeatherId>
            label="天气"
            value={env.weather}
            options={MOCK_WEATHER_OPTIONS}
            onChange={applyWeatherKind}
          />
        </Section>
      )}

      <Section title="天气" hint="真实版会按间隔轮询，这里只演示 UI">
        <div className="pv-city-row">
          <div className="pv-city-main">
            <MapPin className="size-3.5" />
            <span>{ambient.weather ? ambient.weather.city : "未选择城市"}</span>
            {ambient.weather && (
              <span className="pv-city-badge">
                {ambient.weather.source === "ip" ? "自动" : "手动"}
              </span>
            )}
          </div>
          <button type="button" className="pv-mini-btn" onClick={() => void locate()} disabled={locating}>
            {locating ? <Loader2 className="size-3 animate-spin" /> : <CloudSun className="size-3" />}
            {locating ? "定位中" : "自动定位"}
          </button>
        </div>
        {!compact && (
          <p className="pv-privacy-note">
            自动定位会把网络出口 IP 发给第三方定位服务；原型不会联网，只模拟 1.2 秒。
          </p>
        )}
        <SelectRow<MockWeatherId>
          label="天气状态"
          value={env.weather}
          options={MOCK_WEATHER_OPTIONS}
          onChange={applyWeatherKind}
        />
        <p className="pv-weather-hint">{weatherHint}</p>
        {resolution.reason === "holiday" && (
          <button
            type="button"
            className="pv-text-btn"
            onClick={() => onEnvChange({ date: "today" })}
          >
            切回今天看天气
          </button>
        )}
        <SelectRow<WeatherRefresh>
          label="刷新间隔"
          value={ambient.refresh}
          options={REFRESH_OPTIONS}
          onChange={(refresh) => onChange({ refresh })}
        />
        <div className="pv-weather-foot">
          <button type="button" className="pv-text-btn" onClick={refresh} disabled={refreshing}>
            <RefreshCw className={cn("size-3", refreshing && "animate-spin")} />
            {refreshing ? "刷新中" : "立即刷新"}
          </button>
          <span className="pv-status">{status}</span>
        </div>
      </Section>
    </div>
  );
}
