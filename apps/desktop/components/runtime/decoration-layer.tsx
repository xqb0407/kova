"use client";

/**
 * 氛围点缀层（v2）：主题可携带的 canvas 粒子层（雪花/花瓣/灯笼/流萤）。
 *
 * 挂在会话卡（data-chat-card）内部：absolute inset-0、pointer-events-none、
 * z-0，位于卡片底色/壁纸之上、正文之下。密度由 decorations.intensity 驱动，
 * 动效由 motion 驱动；`prefers-reduced-motion` 强制静态帧。
 */

import { useEffect, useRef, useState } from "react";
import { isDarkMode, useUiPrefs } from "@/lib/settings/ui-prefs";
import type { DecorationScene } from "@/lib/theme/types";

type Particle = {
  x: number;
  y: number;
  /** 水平漂移速度（px/s） */
  vx: number;
  /** 垂直速度（px/s，正值向下） */
  vy: number;
  /** 尺寸 px */
  size: number;
  /** 闪烁/摇摆相位 */
  phase: number;
  spin: number;
  alpha: number;
};

const AREA_FACTOR: Record<DecorationScene, number> = {
  snow: 1 / 16000,
  petals: 1 / 30000,
  lantern: 1 / 60000,
  fireflies: 1 / 45000,
};

/** 场景粒子尺寸区间 [min,max] px */
const SIZE_RANGE: Record<DecorationScene, [number, number]> = {
  snow: [1.6, 4.2],
  petals: [4, 8],
  lantern: [5, 11],
  fireflies: [1.6, 3.2],
};

function pick(min: number, max: number, random: () => number): number {
  return min + (max - min) * random();
}

function makeParticle(
  scene: DecorationScene,
  width: number,
  height: number,
  random: () => number = Math.random,
): Particle {
  const [min, max] = SIZE_RANGE[scene];
  return {
    x: random() * width,
    y: random() * height,
    // snow/petals 向下飘，lantern/fireflies 缓慢上浮或游移
    vx: (random() - 0.5) * (scene === "fireflies" ? 26 : 14),
    vy:
      scene === "lantern"
        ? -(10 + random() * 22)
        : scene === "fireflies"
          ? (random() - 0.5) * 14
          : 24 + random() * 42,
    size: pick(min, max, random),
    phase: random() * Math.PI * 2,
    spin: (random() - 0.5) * 1.6,
    alpha: 0.45 + random() * 0.5,
  };
}

/**
 * 氛围点缀 canvas。`area` 由宿主声明（会话页/其他页面），
 * 与 decorations.targets 求交后决定是否渲染。
 */
export function DecorationLayer({ area }: { area: "chat" | "pages" }) {
  const prefs = useUiPrefs();
  const decorations = prefs.decorations;
  const dark = isDarkMode(prefs);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const active =
    decorations?.enabled === true &&
    (decorations.targets?.length ? decorations.targets.includes(area) : area === "chat");
  // targets 是每次 sanitizeDecorations 重建的新数组：直接进依赖会让任意
  // patchUiPrefs（滑杆拖动等）都重建粒子层。用字符串值做稳定依赖。
  const targetsKey = decorations?.targets?.join(" ") ?? "";
  // 系统「减少动态效果」在运行期也可能切换：订阅 change 而不是在 effect
  // 创建时读一次，否则用户改完系统设置要重启窗口才生效。
  const [reducedMotion, setReducedMotion] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!active || !decorations) return;
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    if (!canvas || !parent) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const scene = decorations.scene;
    const motion = reducedMotion ? "off" : decorations.motion;
    const speedScale = motion === "subtle" ? 0.45 : 1;

    const sceneColors: Record<DecorationScene, string> = dark
      ? {
          snow: "rgba(226, 238, 255, 0.85)",
          petals: "rgba(244, 165, 196, 0.8)",
          lantern: "rgba(255, 176, 92, 0.9)",
          fireflies: "rgba(214, 249, 157, 0.9)",
        }
      : {
          snow: "rgba(148, 176, 214, 0.75)",
          petals: "rgba(240, 138, 175, 0.75)",
          lantern: "rgba(240, 146, 60, 0.8)",
          fireflies: "rgba(154, 200, 80, 0.8)",
        };
    const color = sceneColors[scene];

    let width = 0;
    let height = 0;
    let particles: Particle[] = [];
    let raf = 0;
    let last = 0;
    let running = true;

    const dpr = Math.min(2, window.devicePixelRatio || 1);

    const resize = () => {
      const rect = parent.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      const count = Math.max(
        1,
        Math.round(width * height * AREA_FACTOR[scene] * (decorations.intensity / 100)),
      );
      particles = Array.from({ length: count }, () =>
        makeParticle(scene, width, height),
      );
      drawFrame(0);
    };

    const drawFrame = (delta: number) => {
      const dt = Math.min(0.05, delta / 1000);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = color;
      for (const particle of particles) {
        if (motion !== "off") {
          particle.phase += dt * particle.spin * 2;
          particle.x += (particle.vx + Math.sin(particle.phase) * (scene === "snow" ? 18 : 8)) * dt * speedScale;
          particle.y += particle.vy * dt * speedScale;
          if (particle.y > height + 20) particle.y = -20;
          if (particle.y < -20) particle.y = height + 20;
          if (particle.x > width + 20) particle.x = -20;
          if (particle.x < -20) particle.x = width + 20;
        }
        ctx.globalAlpha =
          scene === "fireflies"
            ? particle.alpha * (0.4 + 0.6 * Math.abs(Math.sin(particle.phase * 1.4)))
            : particle.alpha;
        if (scene === "petals") {
          ctx.save();
          ctx.translate(particle.x, particle.y);
          ctx.rotate(particle.phase * 0.8);
          ctx.beginPath();
          ctx.ellipse(0, 0, particle.size, particle.size * 0.62, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.arc(particle.x, particle.y, particle.size, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    };

    const loop = (time: number) => {
      if (!running) return;
      drawFrame(last ? time - last : 16);
      last = time;
      raf = requestAnimationFrame(loop);
    };

    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(parent);
    if (motion !== "off") raf = requestAnimationFrame(loop);

    return () => {
      running = false;
      observer.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
    // decorations 配置变化（场景/密度/动效/明暗）时重建粒子层；
    // 只依赖稳定值，不依赖整个 prefs 或每次重建的 targets 数组
  }, [
    active,
    decorations?.scene,
    decorations?.intensity,
    decorations?.motion,
    targetsKey,
    dark,
    reducedMotion,
  ]);

  if (!active) return null;
  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 z-0"
    />
  );
}
