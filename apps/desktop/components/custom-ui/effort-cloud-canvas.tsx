"use client";

import { useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";

/**
 * 思考深度滑杆的填充层动画：不画云团，只在 CSS 渐变上叠一层
 * 低透明度 fbm 噪声薄纱 + 稀疏星点（对齐 Hextaui 的 effort slider 口径）。
 *
 * 为什么用 canvas 而不是 DOM 云团：云团数量一多就会叠成白雾，少一点又
 * 看不出动画；噪声层是一整片连续纹理，密度和白度只由 alpha 控制，且
 * 只画一个 canvas，不会有几十个滤镜/transform 层。
 *
 * 颜色从主题 token 取：噪声用 --ring 与白的浅混合，星点用白色；
 * 浅混合比例刻意压到 1/4 白，避免在绿色填充上发白。
 */
export function EffortCloudCanvas({ level }: { level: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const levelRef = useRef(level);
  const redrawRef = useRef<(() => void) | null>(null);
  const reduce = useReducedMotion();
  levelRef.current = level;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let stopped = false;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let glow: [number, number, number] = [180, 255, 210];
    let noise: HTMLCanvasElement | null = null;
    let noiseWidth = 0;
    const startedAt = 60 * Math.random();
    let last = performance.now();
    let smoothLevel = levelRef.current;
    // 相位必须自己积分：直接写 time * speed，档位一变 speed 跳变，
    // 噪声会像被拽了一下（提到最高档时那一下“很快的动画”）。
    let noisePhase = 50 * Math.random();
    let starPhase = 50 * Math.random();

    const cssRgb = (raw: string): [number, number, number] | null => {
      const probe = document.createElement("canvas");
      probe.width = probe.height = 1;
      const probeCtx = probe.getContext("2d");
      if (!probeCtx) return null;
      probeCtx.fillStyle = "#ffffff";
      probeCtx.fillRect(0, 0, 1, 1);
      probeCtx.fillStyle = raw;
      probeCtx.fillRect(0, 0, 1, 1);
      const d = probeCtx.getImageData(0, 0, 1, 1).data;
      return [d[0] / 255, d[1] / 255, d[2] / 255];
    };

    const readGlow = () => {
      const style = getComputedStyle(canvas);
      const ring = cssRgb(style.getPropertyValue("--ring").trim());
      if (!ring) return;
      // 一半白：保留强调色，同时让云在绿色填充上看得见。
      glow = [
        ring[0] * 0.5 + 0.5,
        ring[1] * 0.5 + 0.5,
        ring[2] * 0.5 + 0.5,
      ];
    };

    const hash = (x: number, y: number, seed: number) => {
      const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
      return n - Math.floor(n);
    };
    const valueNoise = (
      x: number,
      y: number,
      seed: number,
      px: number,
      py: number,
    ) => {
      const xi = Math.floor(x);
      const yi = Math.floor(y);
      const xf = x - xi;
      const yf = y - yi;
      const u = xf * xf * (3 - 2 * xf);
      const v = yf * yf * (3 - 2 * yf);
      const h = (i: number, j: number) =>
        hash(((i % px) + px) % px, ((j % py) + py) % py, seed);
      const a = h(xi, yi);
      const b = h(xi + 1, yi);
      const c = h(xi, yi + 1);
      const d = h(xi + 1, yi + 1);
      return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
    };
    const smoothstep = (a: number, b: number, x: number) => {
      const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
      return t * t * (3 - 2 * t);
    };
    const fbm = (x: number, y: number, seed: number) => {
      let value = 0;
      let amplitude = 0.5;
      let px = 8;
      let py = 2;
      for (let i = 0; i < 4; i++) {
        value += amplitude * valueNoise(x * px, y * py, seed + i, px, py);
        px *= 2;
        py *= 2;
        amplitude *= 0.5;
      }
      return value;
    };

    const buildNoise = () => {
      const w = 256;
      const h = 64;
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const noiseCtx = c.getContext("2d");
      if (!noiseCtx) return;
      const image = noiseCtx.createImageData(w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const field = fbm(x / (w - 1), y / (h - 1), 3.7);
          // 只在噪声高处出现薄纱。纹理要能水平无缝平铺：不要把
          // “越靠右越强”的横向梯度烘进 alpha，否则平铺回绕时会闪一下。
          const alpha = smoothstep(0.3, 0.85, field) * 0.95;
          const i = (y * w + x) * 4;
          image.data[i] = glow[0] * 255;
          image.data[i + 1] = glow[1] * 255;
          image.data[i + 2] = glow[2] * 255;
          image.data[i + 3] = alpha * 255;
        }
      }
      noiseCtx.putImageData(image, 0, 0);
      noise = c;
      noiseWidth = w;
    };

    // 星点尺寸按 CSS px 记，绘制时再乘 DPR；之前 1–2 设备像素在 DPR 2 下
    // 只剩 0.5–1 CSS px，肉眼几乎看不见。
    const stars = Array.from({ length: 30 }, (_, i) => ({
      x: hash(i, 2.1, 9.3),
      y: 0.12 + hash(i, 5.7, 3.1) * 0.76,
      seed: hash(i, 8.4, 6.2),
      size: 1.5 + hash(i, 1.2, 4.4) * 1.5,
    }));

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const nextW = Math.max(1, Math.round(rect.width * dpr));
      const nextH = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== nextW || canvas.height !== nextH) {
        canvas.width = nextW;
        canvas.height = nextH;
        width = nextW;
        height = nextH;
      }
    };

    const draw = (now: number) => {
      if (stopped) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const target = Math.min(1, Math.max(0, levelRef.current));
      const ease = reduce ? 1 : 1 - Math.exp(-dt * 9);
      smoothLevel += (target - smoothLevel) * ease;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      resize();
      if (!width || !height) {
        raf = requestAnimationFrame(draw);
        return;
      }
      ctx.clearRect(0, 0, width, height);
      // 判「还在不在」用缓动后的值：只认 target 的话，降到关闭档会当场切没，
      // 缓动只写在注释里（降档本该是渐隐）。
      if (smoothLevel <= 0.004 || !noise) {
        raf = requestAnimationFrame(draw);
        return;
      }

      const time = reduce ? startedAt : startedAt + now / 1000;
      const speed = 0.18 + 1.4 * smoothLevel;
      if (!reduce) {
        // 相位按噪声贴图宽回绕；绘制时也用 noiseWidth 平铺，两者必须一致，
        // 否则贴图每回绕一次就会错位闪一下。
        noisePhase = (noisePhase + dt * speed * 40) % noiseWidth;
        starPhase = (starPhase + dt * 0.06 * (0.3 + smoothLevel)) % 1;
      }
      const offset = noisePhase;

      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 0.25 + 0.4 * smoothLevel;
      // 按纹理自身宽度平铺：offset 的模也是 noiseWidth，画宽不能用
      // canvas 宽度（那会把纹理横向拉长，回绕时错位闪一下）。
      for (let x = -offset; x < width; x += noiseWidth) {
        ctx.drawImage(noise, x, 0, noiseWidth, height);
      }

      // 星点：只在较高档位出现，随噪声一起向左漂，亮度由 sin 控制。
      if (smoothLevel > 0.45) {
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
        const drift = starPhase;
        for (const star of stars) {
          const x = ((star.x - drift) % 1 + 1) % 1;
          const twinkle = Math.pow(
            0.5 + 0.5 * Math.sin(time * (2.5 + star.seed * 5) + star.seed * 40),
            4,
          );
          const alpha =
            twinkle *
            smoothstep(0.15, 0.55, x) *
            smoothstep(1, 0.8, x) *
            Math.min(1, (smoothLevel - 0.45) / 0.35);
          if (alpha <= 0.01) continue;
          const size = Math.max(1, Math.round(star.size * dpr));
          ctx.fillStyle = `rgba(255,255,255,${alpha * 0.85})`;
          ctx.fillRect(
            Math.round(x * width),
            Math.round(star.y * height),
            size,
            size,
          );
        }
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      if (!reduce) raf = requestAnimationFrame(draw);
    };

    redrawRef.current = () => draw(performance.now());
    readGlow();
    buildNoise();
    // resize 用 canvas 实际尺寸；窗口变化时重新测量。
    resize();
    const observer = new ResizeObserver(() => {
      resize();
      if (reduce) redrawRef.current?.();
    });
    observer.observe(canvas);
    const themeObserver = new MutationObserver(() => {
      readGlow();
      buildNoise();
      redrawRef.current?.();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    raf = requestAnimationFrame(draw);
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      redrawRef.current = null;
      observer.disconnect();
      themeObserver.disconnect();
      noise = null;
    };
  }, [reduce]);

  // 减少动效时不跑 rAF：档位变化单独重绘一帧。
  useEffect(() => {
    if (reduce) redrawRef.current?.();
  }, [level, reduce]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 size-full"
    />
  );
}
