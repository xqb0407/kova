"use client";

/**
 * 变体 C：章节式。
 * 像一篇配置指南：按「底色 → 强调色 → 排版 → 装饰 → 全貌」往下读，
 * 每章左边调、右边看局部大样张；右上角有一个 sticky 小预览。
 */
import type { ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import { AmbientControls } from "./ambient-controls";
import { AmbientStage } from "./ambient-stage";
import { ColorRow, Segmented, ThemeControls } from "./prototype-controls";
import { ThemePreview } from "./theme-preview";
import {
  SCENES,
  readableOn,
  type Density,
  type FontChoice,
  type FontSize,
  type PrototypeAmbient,
  type PrototypeEnv,
  type PrototypeTheme,
  type SceneResolution,
} from "./prototype-data";

function Chapter({
  index,
  title,
  desc,
  children,
  sample,
  wide = false,
}: {
  index: string;
  title: string;
  desc: string;
  children: ReactNode;
  sample: ReactNode;
  wide?: boolean;
}) {
  return (
    <section className={cn("pv-c-chapter", wide && "pv-c-chapter-wide")}>
      <div className="pv-c-copy">
        <div className="pv-c-index">{index}</div>
        <h2>{title}</h2>
        <p>{desc}</p>
        <div className="pv-controls pv-controls-light">{children}</div>
      </div>
      <div className="pv-c-sample">{sample}</div>
    </section>
  );
}

export function VariantC({
  theme,
  ambient,
  env,
  resolution,
  onThemeChange,
  onAmbientChange,
  onEnvChange,
  onReset,
}: {
  theme: PrototypeTheme;
  ambient: PrototypeAmbient;
  env: PrototypeEnv;
  resolution: SceneResolution;
  onThemeChange: (theme: PrototypeTheme) => void;
  onAmbientChange: (ambient: PrototypeAmbient) => void;
  onEnvChange: (patch: Partial<PrototypeEnv>) => void;
  onReset: () => void;
}) {
  const patchTheme = (patch: Partial<PrototypeTheme>) =>
    onThemeChange({ ...theme, ...patch });
  const patchAmbient = (patch: Partial<PrototypeAmbient>) =>
    onAmbientChange({ ...ambient, ...patch });
  const scene = resolution.scene ?? "winter-snow";
  const sampleFont =
    theme.font === "serif"
      ? "Georgia, 'Songti SC', 'SimSun', serif"
      : theme.font === "mono"
        ? "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace"
        : "'Geist Variable', ui-sans-serif, 'PingFang SC', 'Microsoft YaHei', sans-serif";
  const sampleSize =
    theme.fontSize === "sm" ? "12.5px" : theme.fontSize === "lg" ? "15px" : "13.5px";

  return (
    <div className="pv-variant pv-variant-c">
      <header className="pv-c-top">
        <div>
          <span className="pv-variant-kicker">Variant C · Guided Chapters</span>
          <h1>像读一篇配置指南</h1>
        </div>
        <button type="button" className="pv-ghost-btn pv-ghost-light" onClick={onReset}>
          <RotateCcw className="size-3.5" />
          重置
        </button>
      </header>

      <div className="pv-c-grid">
        <main className="pv-c-main">
          <Chapter
            index="01"
            title="底色"
            desc="先决定房间的墙。背景、正文、壳层三色定调，其余表面由它们派生。"
            sample={
              <div className="pv-c-color-sample" style={{ background: theme.background }}>
                <div className="pv-c-color-shell" style={{ background: theme.surface }}>
                  <div
                    className="pv-c-color-card"
                    style={{
                      color: theme.foreground,
                      background:
                        theme.mode === "dark"
                          ? "rgb(255 255 255 / 0.12)"
                          : "rgb(255 255 255 / 0.55)",
                    }}
                  >
                    <span style={{ background: theme.accent }} />
                    <strong>安静工坊</strong>
                    <p>背景 / 正文 / 壳层，三色足够撑起一套主题。</p>
                  </div>
                </div>
              </div>
            }
          >
            <ThemeControls theme={theme} onChange={patchTheme} groups={["base"]} />
          </Chapter>

          <Chapter
            index="02"
            title="强调色"
            desc="强调色只出现在真正需要被看见的地方：主按钮、选中态、链接。别让它铺满整页。"
            sample={
              <div
                className="pv-c-accent-sample"
                style={{
                  background: theme.background,
                  color: theme.foreground,
                  borderColor:
                    theme.mode === "dark"
                      ? "rgba(255,255,255,0.12)"
                      : "rgba(0,0,0,0.1)",
                }}
              >
                <button
                  type="button"
                  className="pv-demo-primary"
                  style={{ background: theme.accent, color: readableOn(theme.accent) }}
                >
                  主操作
                </button>
                <button
                  type="button"
                  className="pv-demo-secondary"
                  style={{ borderColor: theme.accent, color: theme.accent }}
                >
                  次操作
                </button>
                <span className="pv-demo-link" style={{ color: theme.accent }}>
                  一条链接
                </span>
                <span
                  className="pv-demo-chip"
                  style={{ background: theme.accent, color: readableOn(theme.accent) }}
                >
                  选中
                </span>
              </div>
            }
          >
            <ColorRow label="强调色" value={theme.accent} onChange={(accent) => patchTheme({ accent })} />
            <p className="pv-c-hint">默认取前景色，也可以从预设色板里挑一个。</p>
          </Chapter>

          <Chapter
            index="03"
            title="排版"
            desc="字号只有三档，字体跟随主题。选项少一点，长期使用才不容易调乱。"
            sample={
              <div
                className="pv-c-type-sample"
                style={{
                  background: theme.background,
                  color: theme.foreground,
                  fontFamily: sampleFont,
                  fontSize: sampleSize,
                }}
              >
                <div className="pv-c-type-meta">ASSISTANT · 14:32</div>
                <p className="pv-c-type-title">主题不是装修，是工作台的秩序。</p>
                <p className="pv-c-type-body">
                  这句话用来看正文的呼吸感。行高、字重、留白都在这一块里暴露问题。
                </p>
                <div className="pv-c-type-mono">const order = "quiet";</div>
              </div>
            }
          >
            <div className="pv-ctl-row">
              <span className="pv-ctl-label">字体</span>
              <Segmented<FontChoice>
                value={theme.font}
                options={[
                  { value: "sans", label: "无衬线" },
                  { value: "serif", label: "衬线" },
                  { value: "mono", label: "等宽" },
                ]}
                onChange={(font) => patchTheme({ font })}
              />
            </div>
            <div className="pv-ctl-row">
              <span className="pv-ctl-label">字号</span>
              <Segmented<FontSize>
                value={theme.fontSize}
                options={[
                  { value: "sm", label: "小" },
                  { value: "md", label: "标准" },
                  { value: "lg", label: "大" },
                ]}
                onChange={(fontSize) => patchTheme({ fontSize })}
              />
            </div>
            <div className="pv-ctl-row">
              <span className="pv-ctl-label">密度</span>
              <Segmented<Density>
                value={theme.density}
                options={[
                  { value: "comfortable", label: "舒适" },
                  { value: "compact", label: "紧凑" },
                ]}
                onChange={(density) => patchTheme({ density })}
              />
            </div>
          </Chapter>

          <Chapter
            index="04"
            title="装饰"
            desc="装饰是窗外的天气，不是墙上的壁纸。它应该能被关掉、调低、固定在某个场景。"
            sample={
              <div className="pv-c-stage" style={{ background: theme.background }}>
                <AmbientStage
                  scene={scene}
                  intensity={ambient.intensity}
                  motion={ambient.motion}
                  className="pv-c-stage-ambient"
                />
                <div className="pv-c-stage-label">
                  <span>{SCENES[scene].label}</span>
                  <small>{resolution.detail}</small>
                </div>
              </div>
            }
          >
            <AmbientControls
              ambient={ambient}
              onChange={patchAmbient}
              env={env}
              onEnvChange={onEnvChange}
              compact
            />
          </Chapter>

          <Chapter
            index="05"
            title="全貌"
            wide
            desc="最后回到真实界面：侧栏、消息、输入卡都在，确认装饰没有抢走正文的注意力。"
            sample={
              <ThemePreview
                theme={theme}
                ambient={ambient}
                env={env}
                resolution={resolution}
                className="pv-c-full-preview"
              />
            }
          >
            <p className="pv-c-hint">
              这一版适合第一次配置或教学；日常微调还是 A/B 更快。
            </p>
          </Chapter>
        </main>

        <aside className="pv-c-aside">
          <div className="pv-c-mini">
            <div className="pv-c-mini-head">
              <span>实时小预览</span>
              <span>{resolution.detail}</span>
            </div>
            <ThemePreview
              theme={theme}
              ambient={ambient}
              env={env}
              resolution={resolution}
              compact
              className="pv-c-mini-preview"
            />
          </div>
          <div className="pv-c-aside-note">
            <strong>原型说明</strong>
            <p>所有状态只在内存里，刷新重置；天气/定位都是模拟，不发网络请求。</p>
          </div>
        </aside>
      </div>
    </div>
  );
}
