"use client";

import type { CSSProperties } from "react";
import {
  ArrowUp,
  BarChart3,
  CalendarCheck2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Folder,
  GitBranch,
  LayoutGrid,
  Library,
  MessageSquare,
  Mic,
  Minus,
  Monitor,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Paperclip,
  Palette,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { AmbientStage } from "./ambient-stage";
import {
  LanternOrnament,
  MoonOrnament,
  SnowflakeOrnament,
  StarOrnament,
} from "./ornaments";
import {
  SCENES,
  sceneVars,
  themeVars,
  type PrototypeAmbient,
  type PrototypeEnv,
  type PrototypeTheme,
  type SceneId,
  type SceneResolution,
} from "./prototype-data";

const NAV = [
  { label: "对话", icon: MessageSquare },
  { label: "搜索", icon: Search },
  { label: "资料库", icon: Library },
  { label: "自动化", icon: CalendarCheck2 },
  { label: "连接器", icon: LayoutGrid },
  { label: "文件", icon: Folder },
];

const THREADS = [
  { title: "主题编辑器与动态装饰", time: "14:32", active: true },
  { title: "整理 Kova 的周报", time: "09:18" },
  { title: "修复终端快捷命令", time: "昨天" },
  { title: "检查 Windows 标题栏", time: "昨天" },
];

const FOOT = [
  { label: "设置", icon: Settings },
  { label: "统计", icon: BarChart3 },
  { label: "远程", icon: Monitor },
];

function SceneBadge({ resolution }: { resolution: SceneResolution }) {
  if (!resolution.scene) {
    return (
      <span className="pv-badge pv-badge-muted">
        <Palette className="size-3" />
        装饰已关闭
      </span>
    );
  }
  const meta = SCENES[resolution.scene];
  return (
    <span className="pv-badge">
      <Sparkles className="size-3" />
      {meta.label}
    </span>
  );
}

function Titlebar() {
  return (
    <header className="pv-ktitlebar">
      <div className="pv-ktitlebar-left">
        <span className="pv-kbrand">K</span>
        <span className="pv-kdivider" />
        <div className="pv-ktitlebar-nav">
          <span className="pv-kicon">
            <ChevronLeft className="size-3.5" />
          </span>
          <span className="pv-kicon">
            <ChevronRight className="size-3.5" />
          </span>
        </div>
        <span className="pv-kicon">
          <Search className="size-3.5" />
        </span>
        <span className="pv-kicon">
          <PanelLeft className="size-3.5" />
        </span>
      </div>
      <nav className="pv-kmenus" aria-label="应用菜单">
        <span>文件</span>
        <span>编辑</span>
        <span>视图</span>
        <span>帮助</span>
      </nav>
      <div className="pv-ktitlebar-right">
        <span className="pv-kicon">
          <Terminal className="size-3.5" />
        </span>
        <span className="pv-kicon">
          <PanelRight className="size-3.5" />
        </span>
        <div className="pv-kwindow-controls" aria-hidden>
          <span className="pv-kwin-btn">
            <Minus className="size-3" />
          </span>
          <span className="pv-kwin-btn">
            <Square className="size-2.5" />
          </span>
          <span className="pv-kwin-btn pv-kwin-close">
            <X className="size-3" />
          </span>
        </div>
      </div>
    </header>
  );
}

function Rail() {
  return (
    <aside className="pv-krail">
      <button type="button" className="pv-knew">
        <Plus className="size-3.5" />
        新对话
      </button>
      <nav className="pv-knav" aria-label="侧栏导航">
        {NAV.map((item, index) => {
          const Icon = item.icon;
          return (
            <div key={item.label} className={cn("pv-knav-item", index === 0 && "pv-knav-item-active")}>
              <Icon className="size-3.5 shrink-0" />
              <span>{item.label}</span>
            </div>
          );
        })}
      </nav>
      <div className="pv-kthreads">
        <div className="pv-ksection">今天</div>
        {THREADS.map((thread) => (
          <div key={thread.title} className={cn("pv-kthread-item", thread.active && "pv-kthread-item-active")}>
            <span className="pv-kthread-title">{thread.title}</span>
            <span className="pv-kthread-time">{thread.time}</span>
          </div>
        ))}
      </div>
      <div className="pv-krail-foot">
        {FOOT.map((item) => {
          const Icon = item.icon;
          return (
            <div key={item.label} className="pv-knav-item">
              <Icon className="size-3.5 shrink-0" />
              <span>{item.label}</span>
            </div>
          );
        })}
      </div>
    </aside>
  );
}

function SceneAccent({ scene }: { scene: SceneId }) {
  if (scene === "new-year" || scene === "lantern-festival") {
    return <LanternOrnament className="pv-kfestive pv-kfestive-lantern" />;
  }
  if (scene === "mid-autumn") {
    return <MoonOrnament className="pv-kfestive pv-kfestive-moon" />;
  }
  if (scene === "christmas") {
    return <SnowflakeOrnament className="pv-kfestive pv-kfestive-snow" />;
  }
  if (scene === "national-day") {
    return <StarOrnament className="pv-kfestive pv-kfestive-ribbon" />;
  }
  return null;
}

function Composer({
  empty,
  resolution,
}: {
  empty: boolean;
  resolution: SceneResolution;
}) {
  return (
    <div className="pv-kcomposer-area">
      {resolution.scene && <SceneAccent scene={resolution.scene} />}
      <div className="pv-kcomposer">
        <div className="pv-kcomposer-row">
          <span className="pv-kcomposer-plus">
            <Plus className="size-3" />
          </span>
          <span className="pv-kcomposer-input">
            {empty ? "给这个主题加一点雾气……" : "继续调整这个主题……"}
          </span>
          <span className="pv-kicon pv-kcomposer-mic">
            <Mic className="size-3.5" />
          </span>
          <span className="pv-kcomposer-send">
            <ArrowUp className="size-3.5" />
          </span>
        </div>
        <div className="pv-kcomposer-tools">
          <span className="pv-kpill">
            Kova · v4.1
            <ChevronDown className="size-2.5" />
          </span>
          <span className="pv-kpill">标准</span>
          {resolution.scene && (
            <span className="pv-kpill pv-kpill-scene">
              <span className="pv-kdot" />
              {SCENES[resolution.scene].label}
            </span>
          )}
          <span className="pv-kpill pv-kpill-muted">
            <Paperclip className="size-2.5" />
            上下文 32k
          </span>
        </div>
      </div>
      <p className="pv-kdisclaimer">Kova 可能会出错，请检查重要信息。</p>
    </div>
  );
}

export function ThemePreview({
  theme,
  ambient,
  env,
  resolution,
  compact = false,
  className,
}: {
  theme: PrototypeTheme;
  ambient: PrototypeAmbient;
  env: PrototypeEnv;
  resolution: SceneResolution;
  compact?: boolean;
  className?: string;
}) {
  const empty = ambient.placement === "empty";
  const stage = resolution.scene ? (
    <AmbientStage
      scene={resolution.scene}
      intensity={ambient.intensity}
      motion={ambient.motion}
      className="pv-kchat-ambient"
    />
  ) : null;

  return (
    <div className={cn("pv-app", compact && "pv-kcompact", className)} style={themeVars(theme)}>
      <div className="pv-kwindow">
        <Titlebar />
        <div className="pv-kbody">
          <Rail />
          <div className="pv-kworkspace">
            <main
              className="pv-kchat"
              style={
                resolution.scene
                  ? sceneVars(resolution.scene, ambient.intensity)
                  : undefined
              }
            >
              {stage}
              <header className="pv-kchat-header">
                <div className="pv-kchat-title">{empty ? "新对话" : "主题编辑器与动态装饰"}</div>
                {!compact && (
                  <span className="pv-kworkspace-badge">
                    <GitBranch className="size-2.5" />
                    kova-electron · main
                  </span>
                )}
                <div className="pv-kchat-actions">
                  <SceneBadge resolution={resolution} />
                  {!compact && (
                    <span className="pv-kicon">
                      <MoreHorizontal className="size-3.5" />
                    </span>
                  )}
                </div>
              </header>

              <div className="pv-kchat-scroll">
                <div className="pv-kthread">
                  {empty ? (
                    <div className="pv-kempty">
                      <div className="pv-kempty-mark">
                        <Palette className="size-4" />
                      </div>
                      <h2 className="pv-kempty-title">今天想做什么？</h2>
                      <p className="pv-kempty-desc">装饰只在空态出现，写下第一句话就退场。</p>
                      <div className="pv-kempty-chips">
                        <span>改一个主题</span>
                        <span>看看今天的场景</span>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="pv-kdayline">今天</div>
                      <div className="pv-kmsg-user">
                        <div className="pv-kbubble-user">
                          把页面装饰换成秋天的吧，低一点。别挡字。
                        </div>
                      </div>
                      <div className="pv-kmsg-assistant">
                        <div className="pv-kavatar">
                          <Sparkles className="size-3" />
                        </div>
                        <div className="pv-kassistant">
                          <div className="pv-kassistant-text">
                            已切到 <strong>秋·落叶</strong>，强度 42%。空态和侧栏都会保留一点暖色，
                            正文区域保持干净。
                          </div>
                          <div className="pv-kactions">
                            <span>
                              <Copy className="size-2.5" />
                              复制
                            </span>
                            <span>
                              <RotateCcw className="size-2.5" />
                              重试
                            </span>
                          </div>
                          {!compact && (
                            <div className="pv-kcode">
                              <div className="pv-kcode-head">
                                <span className="pv-kcode-dot" />
                                <span>theme.ts</span>
                                <span className="pv-kcode-lang">TypeScript</span>
                              </div>
                              <pre>
                                <code>
                                  <span className="pv-tok-key">const</span>{" "}
                                  <span className="pv-tok-var">ambient</span> = {"{"}
                                  {"\n"}  scene: <span className="pv-tok-str">"autumn-leaves"</span>,
                                  {"\n"}  intensity: <span className="pv-tok-num">42</span>,
                                  {"\n"}  motion: <span className="pv-tok-str">"subtle"</span>,
                                  {"\n"}
                                  {"}"};
                                </code>
                              </pre>
                            </div>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>

              <Composer empty={empty} resolution={resolution} />
            </main>

            {!compact && (
              <aside className="pv-kpanel">
                <header className="pv-kpanel-header">
                  <span>Agent</span>
                  <span className="pv-kpanel-tabs">任务 · 文件</span>
                  <span className="pv-kicon">
                    <PanelRight className="size-3" />
                  </span>
                </header>
                <div className="pv-kpanel-body">
                  <div className="pv-kpanel-card">
                    <div className="pv-kpanel-kicker">当前任务</div>
                    <div className="pv-kpanel-title">主题编辑器与动态装饰</div>
                    <div className="pv-kprogress">
                      <span />
                    </div>
                    <div className="pv-kpanel-meta">3 个文件 · 进行中</div>
                  </div>
                  <div className="pv-kpanel-card">
                    <div className="pv-kpanel-kicker">最近改动</div>
                    <div className="pv-kfile-row">
                      <span>theme-editor.tsx</span>
                      <span>+128</span>
                    </div>
                    <div className="pv-kfile-row">
                      <span>prototype.css</span>
                      <span>+64</span>
                    </div>
                  </div>
                  <div className="pv-kpanel-empty">
                    <Sparkles className="size-3" />
                    等待下一步指令
                  </div>
                </div>
              </aside>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function PreviewFrame({
  children,
  className,
  style,
}: {
  children: React.ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div className={cn("pv-frame", className)} style={style}>
      {children}
    </div>
  );
}
