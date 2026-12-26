"use client";

import { useEffect, useRef, type FC } from "react";
import { useReducedMotion } from "motion/react";

/**
 * 新对话页 / 面板空态的墨水背景。
 *
 * 移植自 Monocode Native 的 `ink_field.rs`：6px 网格上的密度场 + 速度场，
 * 指针划过拖出墨迹、按住蓄力成漩涡、松开荡开冲击波，墨随速度场平流、
 * 四邻扩散、指数淡出，完全静止后停掉 rAF（空页零占用）。
 *
 * 这里是**一份场 + 多块画布**：聊天列和右侧面板各挂一块画布，共用同一个
 * 单例引擎，坐标直接用视口坐标。所以指针从聊天列扫进面板时速度、蓄力、
 * 涟漪都是连续的，墨也能跨过分界继续走——这是“每块画布各自一套模拟”
 * 做不到的。
 *
 * 绘制按 3px 的 4×4 Bayer 阈值写进 ImageData，整帧一次 putImageData 再放粗，
 * 得到和 GPUI 版一致的半色调点阵。
 *
 * 尊重 `prefers-reduced-motion`：不挂画布、不跑模拟，空页保持静止。
 */

/** 按住多久蓄满漩涡（秒） */
const CHARGE = 1.2;
/** 单次指针移动最多补多少个墨点，防止长距离瞬移一次性灌爆 */
const MAX_SPLATS = 4000;
/** 场的世界尺寸按台阶量化：拖分界时每帧 resize，台阶内零分配 */
const SIZE_STEP = 64;

/** 4×4 Bayer 阈值（0–15）：除以 16 得到每格的覆盖阈值，行列错开才像网点 */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/** 墨的三档透明度：浓度越高越亮，三档拉开才有层次（低对比，不糊成实心） */
const INK_ALPHA = [0.08, 0.12, 0.16];
/** 被涟漪/漩涡照亮时的三档透明度 */
const LIT_ALPHA = [0.11, 0.16, 0.2];

type Splat = { x: number; y: number; vx: number; vy: number };
type Ripple = { x: number; y: number; age: number; strength: number };
type Press = { x: number; y: number; held: number };

/** 一块订阅画布：记下它在视口里的矩形，绘制时按这个偏移取场的子矩形 */
type View = {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  buffer: HTMLCanvasElement;
  bctx: CanvasRenderingContext2D;
  image: ImageData;
  pixels: Uint32Array;
  dpr: number;
  left: number;
  top: number;
  width: number;
  height: number;
  observer: ResizeObserver;
};

/** 涟漪寿命：蓄力越足，荡得越久 */
const rippleLife = (strength: number) => 0.7 + 0.7 * strength;
/** 涟漪环的宽度 */
const rippleBand = (strength: number) => 7 + 12 * strength;

/** 涟漪当前的前沿半径与残余强度；还没开始（age < 0）返回 null */
const rippleFront = (ripple: Ripple) => {
  if (ripple.age < 0) return null;
  const life = rippleLife(ripple.strength);
  const t = Math.min(1, ripple.age / life);
  const reach = (260 + 300 * ripple.strength) * life * 0.5;
  return [
    reach * (1 - (1 - t) ** 3),
    Math.min(1, ripple.strength) * (1 - t) ** 1.5,
  ] as const;
};

/** 浓度分档：0/1/2 对应上面两组三档透明度 */
const level = (tone: number) => Math.min(2, Math.max(0, Math.floor(tone * 3)));
/** 该格是否点墨：阈值来自 Bayer，覆盖率越小点越稀 */
const inked = (x: number, y: number, coverage: number) =>
  (BAYER[(y & 3) * 4 + (x & 3)] ?? 0) / 16 < coverage;

/** 场在浮点格坐标处的双线性采样；越界钳到边缘 */
const sampleField = (
  field: Float32Array,
  cols: number,
  rows: number,
  x: number,
  y: number,
) => {
  if (!cols || !rows) return 0;
  const cx = Math.min(cols - 1.001, Math.max(0, x));
  const cy = Math.min(rows - 1.001, Math.max(0, y));
  const col0 = Math.floor(cx);
  const row0 = Math.floor(cy);
  const fx = cx - col0;
  const fy = cy - row0;
  const col1 = Math.min(cols - 1, col0 + 1);
  const row1 = Math.min(rows - 1, row0 + 1);
  const at = (c: number, r: number) => field[r * cols + c] ?? 0;
  const top = at(col0, row0) + (at(col1, row0) - at(col0, row0)) * fx;
  const bottom = at(col0, row1) + (at(col1, row1) - at(col0, row1)) * fx;
  return top + (bottom - top) * fy;
};

/**
 * 共享墨水场。一块画布 mount/unmount 只增减订阅，场本身不重置：
 * 聊天列发了第一条消息退出空态时，右栏那摊墨还在原处继续散。
 */
class InkFieldEngine {
  /** Windows 低功耗档：这是全屏 Canvas 2D 密度场模拟（每帧网格积分 + 逐点双线性
   *  采样 + putImageData），4x CPU 降速实测光 paint/step 就占 ~800ms/1.3s；空态
   *  到访涟漪、鼠标划过都会触发，是 Windows 操作对话时掉帧的隐蔽大项之一。
   *  网格/网点改为 8px/4px（格子与像素数各降 ~44%）并把模拟限到 30fps；
   *  点阵观感差异很小，交互余量明显变好。macOS 保持 6/3 + 60fps。
   *  平台在引擎构造时判定（首次挂载时 head 脚本早已写好 data-os），不在
   *  模块求值时固化。 */
  private readonly field: number;
  /** 抖动点边长（CSS px）：真正上屏的像素块，和 4×4 阈值一起构成半色调 */
  private readonly dot: number;
  /** 模拟/重绘最小帧间隔（ms）：0 = 跟 rAF（macOS）；Win 限 30fps */
  private readonly frameIntervalMs: number;
  private views: View[] = [];
  private ink = new Float32Array(0);
  private vx = new Float32Array(0);
  private vy = new Float32Array(0);
  private scratch = new Float32Array(0);
  private cols = 0;
  private rows = 0;
  private peak = 0;
  private clock = 0;
  /** rAF 时间戳；0 表示还没有上一帧（唤醒后的第一帧只画不推进） */
  private last = 0;
  private raf = 0;
  private running = false;
  /** 到访涟漪只给第一块画布一次 */
  private greeted = false;
  private splats: Splat[] = [];
  private ripples: Ripple[] = [];
  private press: Press | null = null;
  private pointer: { x: number; y: number; at: number } | null = null;
  private inkColors: number[] = [];
  private litColors: number[] = [];
  private themeKey: string | null = null;
  private themeObserver: MutationObserver | null = null;

  constructor() {
    const lowPower =
      typeof document !== "undefined" &&
      document.documentElement.dataset.os === "win";
    this.field = lowPower ? 8 : 6;
    this.dot = lowPower ? 4 : 3;
    this.frameIntervalMs = lowPower ? 32 : 0;
  }

  attach(canvas: HTMLCanvasElement): () => void {
    const ctx = canvas.getContext("2d");
    const buffer = document.createElement("canvas");
    const bctx = buffer.getContext("2d");
    if (!ctx || !bctx) return () => {};

    const view: View = {
      canvas,
      ctx,
      buffer,
      bctx,
      image: new ImageData(1, 1),
      pixels: new Uint32Array(1),
      dpr: 1,
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      observer: new ResizeObserver(() => this.measure(view)),
    };
    view.observer.observe(canvas);
    this.views.push(view);
    this.measure(view);
    if (!this.running) this.start();
    // 后加入的画布只补画，不重置场——先出现的那摊墨不能凭空消失
    if (!this.greeted) {
      this.greeted = true;
      this.ripples.push({
        x: view.left + view.width / 2,
        y: view.top + view.height * 0.38,
        age: 0,
        strength: 0.2,
      });
      this.wake();
    }

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      view.observer.disconnect();
      this.views = this.views.filter((it) => it !== view);
      if (this.views.length === 0) this.stop();
    };
  }

  /** 量尺寸/位置：位置变了只需重画，尺寸变了才重建缓冲 */
  private measure(view: View) {
    const rect = view.canvas.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const resized = width !== view.width || height !== view.height || dpr !== view.dpr;
    view.left = rect.left;
    view.top = rect.top;
    view.width = width;
    view.height = height;
    view.dpr = dpr;
    if (!resized) return;

    view.canvas.width = Math.round(width * dpr);
    view.canvas.height = Math.round(height * dpr);
    view.buffer.width = Math.ceil(width / this.dot);
    view.buffer.height = Math.ceil(height / this.dot);
    view.image = view.bctx.createImageData(view.buffer.width, view.buffer.height);
    view.pixels = new Uint32Array(view.image.data.buffer);
    this.ensureField();
    this.wake();
  }

  /** 场覆盖所有画布的包围盒；只增不减，扩容时把旧墨按坐标搬过去 */
  private ensureField() {
    let maxX = 0;
    let maxY = 0;
    for (const view of this.views) {
      maxX = Math.max(maxX, view.left + view.width);
      maxY = Math.max(maxY, view.top + view.height);
    }
    const worldW = Math.ceil((maxX + SIZE_STEP) / SIZE_STEP) * SIZE_STEP;
    const worldH = Math.ceil((maxY + SIZE_STEP) / SIZE_STEP) * SIZE_STEP;
    const cols = Math.ceil(worldW / this.field) + 1;
    const rows = Math.ceil(worldH / this.field) + 1;
    if (cols <= this.cols && rows <= this.rows) return;

    const nextCols = Math.max(this.cols, cols);
    const nextRows = Math.max(this.rows, rows);
    const size = nextCols * nextRows;
    const ink = new Float32Array(size);
    const vx = new Float32Array(size);
    const vy = new Float32Array(size);
    // 扩容会改 stride，逐行搬一次，避免右栏一打开就“糊掉”左栏的墨
    for (let row = 0; row < Math.min(this.rows, nextRows); row++) {
      for (let col = 0; col < Math.min(this.cols, nextCols); col++) {
        const from = row * this.cols + col;
        const to = row * nextCols + col;
        ink[to] = this.ink[from] ?? 0;
        vx[to] = this.vx[from] ?? 0;
        vy[to] = this.vy[from] ?? 0;
      }
    }
    this.cols = nextCols;
    this.rows = nextRows;
    this.ink = ink;
    this.vx = vx;
    this.vy = vy;
    this.scratch = new Float32Array(size);
  }

  private start() {
    if (this.running) return;
    this.running = true;
    this.clock = 0;
    this.last = 0;
    this.syncTheme();
    this.themeObserver = new MutationObserver(() => {
      this.syncTheme();
      this.wake();
    });
    this.themeObserver.observe(document.documentElement, { attributes: true });
    window.addEventListener("pointermove", this.onPointerMove, { passive: true });
    window.addEventListener("pointerdown", this.onPointerDown, { passive: true });
    window.addEventListener("pointerup", this.onPointerUp, { passive: true });
    window.addEventListener("pointercancel", this.onPointerUp, { passive: true });
    window.addEventListener("blur", this.onBlur);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.wake();
  }

  private stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerdown", this.onPointerDown);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerUp);
    window.removeEventListener("blur", this.onBlur);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.ink = new Float32Array(0);
    this.vx = new Float32Array(0);
    this.vy = new Float32Array(0);
    this.scratch = new Float32Array(0);
    this.cols = 0;
    this.rows = 0;
    this.peak = 0;
    this.greeted = false;
    this.splats.length = 0;
    this.ripples.length = 0;
    this.press = null;
    this.pointer = null;
  }

  /** 主题变了才重新取色（读画布计算色，1×1 探针把 oklch() 折成 sRGB） */
  private syncTheme() {
    const key = document.documentElement.className;
    if (key === this.themeKey) return;
    this.themeKey = key;
    const canvas = this.views[0]?.canvas;
    if (!canvas) return;
    const raw = getComputedStyle(canvas).color || "rgb(128, 128, 128)";
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const pctx = probe.getContext("2d");
    if (!pctx) return;
    pctx.fillStyle = raw;
    pctx.fillRect(0, 0, 1, 1);
    const data = pctx.getImageData(0, 0, 1, 1).data;
    const r = data[0] ?? 128;
    const g = data[1] ?? 128;
    const b = data[2] ?? 128;
    // ImageData 按小端存 RGBA：低位是 R，高位是 A
    const pack = (alpha: number) =>
      ((Math.round(alpha * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
    this.inkColors = INK_ALPHA.map(pack);
    this.litColors = LIT_ALPHA.map(pack);
  }

  /** 视口坐标是否落在任一画布里（pad 是贴边余量） */
  private hit(x: number, y: number, pad: number) {
    return this.views.some(
      (view) =>
        x >= view.left - pad &&
        y >= view.top - pad &&
        x <= view.left + view.width + pad &&
        y <= view.top + view.height + pad,
    );
  }

  /** 遍历 (x, y) 半径内的格子，回传偏移与从中心到边缘衰减的权重 */
  private around(
    x: number,
    y: number,
    radius: number,
    visit: (index: number, dx: number, dy: number, weight: number) => void,
  ) {
    if (!this.cols || !this.rows) return;
    const col0 = Math.max(0, Math.floor((x - radius) / this.field));
    const col1 = Math.min(this.cols - 1, Math.ceil((x + radius) / this.field));
    const row0 = Math.max(0, Math.floor((y - radius) / this.field));
    const row1 = Math.min(this.rows - 1, Math.ceil((y + radius) / this.field));
    for (let row = row0; row <= row1; row++) {
      for (let col = col0; col <= col1; col++) {
        const dx = (col + 0.5) * this.field - x;
        const dy = (row + 0.5) * this.field - y;
        const d = Math.hypot(dx, dy);
        if (d >= radius) continue;
        const falloff = 1 - d / radius;
        visit(row * this.cols + col, dx, dy, falloff * falloff);
      }
    }
  }

  /** 推进一帧模拟：与 ink_field.rs 的 Sim::step 一一对应 */
  private step(dt: number) {
    if (!this.cols || !this.rows || dt <= 0 || this.quiet()) return;
    this.clock += dt;

    // 1. 拖影：墨变浓，并继承指针的方向与速度
    for (const splat of this.splats) {
      const speed = Math.hypot(splat.vx, splat.vy);
      const radius = Math.min(16, 6 + speed * 0.006);
      this.around(splat.x, splat.y, radius, (index, _dx, _dy, weight) => {
        const ink = this.ink[index] ?? 0;
        this.ink[index] = ink + (1 - ink) * weight * 0.28;
        this.vx[index] =
          (this.vx[index] ?? 0) + (splat.vx * 0.45 - (this.vx[index] ?? 0)) * weight * 0.5;
        this.vy[index] =
          (this.vy[index] ?? 0) + (splat.vy * 0.45 - (this.vy[index] ?? 0)) * weight * 0.5;
      });
    }
    this.splats.length = 0;

    // 2. 按住：中心漩涡把墨卷进去，外加两条绕转的旋臂
    if (this.press) {
      const press = this.press;
      press.held += dt;
      const charge = Math.min(1, press.held / CHARGE);
      const reach = 40 + 80 * charge;
      const spin = 140 + 320 * charge;
      const blend = Math.min(1, dt * 8);
      this.around(press.x, press.y, reach, (index, dx, dy, weight) => {
        const d = Math.max(1, Math.hypot(dx, dy));
        const targetX = (-dy / d) * spin * weight;
        const targetY = (dx / d) * spin * weight;
        const pull = 70 * weight;
        this.vx[index] =
          (this.vx[index] ?? 0) +
          (targetX - (dx / d) * pull - (this.vx[index] ?? 0)) * blend * Math.sqrt(weight);
        this.vy[index] =
          (this.vy[index] ?? 0) +
          (targetY - (dy / d) * pull - (this.vy[index] ?? 0)) * blend * Math.sqrt(weight);
      });
      for (const arm of [0, Math.PI]) {
        const angle = this.clock * (5 + 6 * charge) + arm;
        const r = reach * 0.55;
        this.around(
          press.x + Math.cos(angle) * r,
          press.y + Math.sin(angle) * r,
          7,
          (index, _dx, _dy, weight) => {
            const ink = this.ink[index] ?? 0;
            this.ink[index] = ink + (1 - ink) * weight * 0.5;
          },
        );
      }
    }

    // 3. 涟漪：高斯环把墨往外推，同时补一点墨留下尾迹
    for (const ripple of this.ripples) {
      const front = rippleFront(ripple);
      if (!front) continue;
      const [radius, amp] = front;
      const band = rippleBand(ripple.strength);
      this.around(ripple.x, ripple.y, radius + band * 2.5, (index, dx, dy) => {
        const d = Math.max(1, Math.hypot(dx, dy));
        const falloff = Math.exp(-(((d - radius) / band) ** 2)) * amp;
        if (falloff <= 0.02) return;
        const push = 800 * ripple.strength * falloff * dt;
        this.vx[index] = (this.vx[index] ?? 0) + (dx / d) * push;
        this.vy[index] = (this.vy[index] ?? 0) + (dy / d) * push;
        const ink = this.ink[index] ?? 0;
        this.ink[index] = ink + (1 - ink) * falloff * 3 * dt;
      });
    }
    for (let i = this.ripples.length - 1; i >= 0; i--) {
      const ripple = this.ripples[i];
      if (!ripple) continue;
      ripple.age += dt;
      if (ripple.age >= rippleLife(ripple.strength)) this.ripples.splice(i, 1);
    }

    // 4. 静置的墨也要动：三个正弦叠成的慢卷曲场
    for (let row = 0; row < this.rows; row++) {
      for (let col = 0; col < this.cols; col++) {
        const index = row * this.cols + col;
        if ((this.ink[index] ?? 0) <= 0.01) continue;
        const x = col * this.field;
        const y = row * this.field;
        const angle =
          (Math.sin(x * 0.021 + this.clock * 0.37) +
            Math.cos(y * 0.027 - this.clock * 0.29) +
            Math.sin((x + y) * 0.013 + this.clock * 0.21)) *
          1.4;
        this.vx[index] = (this.vx[index] ?? 0) + Math.cos(angle) * 45 * dt;
        this.vy[index] = (this.vy[index] ?? 0) + Math.sin(angle) * 45 * dt;
      }
    }

    // 5. 平流（半拉格朗日回溯）+ 四邻扩散 + 指数淡出
    for (let row = 0; row < this.rows; row++) {
      for (let col = 0; col < this.cols; col++) {
        const index = row * this.cols + col;
        this.scratch[index] = sampleField(
          this.ink,
          this.cols,
          this.rows,
          col - ((this.vx[index] ?? 0) * dt) / this.field,
          row - ((this.vy[index] ?? 0) * dt) / this.field,
        );
      }
    }
    const fade = Math.exp(-dt * 1.6);
    const calm = Math.exp(-dt * 1.8);
    let nextPeak = 0;
    for (let row = 0; row < this.rows; row++) {
      for (let col = 0; col < this.cols; col++) {
        const index = row * this.cols + col;
        const near =
          (this.scratch[row * this.cols + Math.max(0, col - 1)] ?? 0) +
          (this.scratch[row * this.cols + Math.min(this.cols - 1, col + 1)] ?? 0) +
          (this.scratch[Math.max(0, row - 1) * this.cols + col] ?? 0) +
          (this.scratch[Math.min(this.rows - 1, row + 1) * this.cols + col] ?? 0);
        const value = Math.min(
          1,
          Math.max(
            0,
            ((this.scratch[index] ?? 0) * 0.84 + near * 0.04) * fade - 0.002,
          ),
        );
        this.ink[index] = value;
        if (value > nextPeak) nextPeak = value;
        this.vx[index] = (this.vx[index] ?? 0) * calm;
        this.vy[index] = (this.vy[index] ?? 0) * calm;
      }
    }
    this.peak = nextPeak;
  }

  /** 上屏：每块画布按自己的世界偏移取子矩形，写成网点再放大 */
  private paint() {
    if (!this.cols || !this.rows) return;
    this.syncTheme();
    if (!this.inkColors.length) return;

    const rings: Array<{
      x: number;
      y: number;
      radius: number;
      band: number;
      amp: number;
    }> = [];
    for (const ripple of this.ripples) {
      const front = rippleFront(ripple);
      if (!front) continue;
      rings.push({
        x: ripple.x,
        y: ripple.y,
        radius: front[0],
        band: rippleBand(ripple.strength),
        amp: front[1],
      });
    }
    // 按住处的那团亮光：随蓄力变大，还轻轻呼吸
    const orb = this.press
      ? {
          x: this.press.x,
          y: this.press.y,
          radius:
            4 + 14 * Math.min(1, this.press.held / CHARGE) + Math.sin(this.clock * 9) * 1.5,
        }
      : null;

    for (const view of this.views) {
      const dotCols = view.buffer.width;
      const dotRows = view.buffer.height;
      for (let py = 0; py < dotRows; py++) {
        const y = view.top + (py + 0.5) * this.dot;
        for (let px = 0; px < dotCols; px++) {
          const x = view.left + (px + 0.5) * this.dot;
          const tone = sampleField(
            this.ink,
            this.cols,
            this.rows,
            x / this.field - 0.5,
            y / this.field - 0.5,
          );
          let lit = 0;
          for (const ring of rings) {
            const offset = Math.hypot(x - ring.x, y - ring.y) - ring.radius;
            if (Math.abs(offset) >= ring.band * 2.5) continue;
            lit = Math.max(lit, Math.exp(-((offset / ring.band) ** 2)) * ring.amp);
          }
          if (orb) {
            const d = Math.hypot(x - orb.x, y - orb.y);
            if (d < orb.radius) lit = Math.max(lit, Math.sqrt(1 - d / orb.radius));
          }
          const index = py * dotCols + px;
          let packed = 0;
          if (lit > tone && inked(px, py, lit * 0.5)) {
            packed = this.litColors[level(lit)] ?? 0;
          } else if (inked(px, py, tone * 0.55)) {
            packed = this.inkColors[level(tone)] ?? 0;
          }
          view.pixels[index] = packed;
        }
      }

      view.bctx.putImageData(view.image, 0, 0);
      view.ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
      view.ctx.clearRect(0, 0, view.width, view.height);
      // 关掉平滑，网点才是硬边方块；目标尺寸用缓冲的整倍数，
      // 多出来的部分由画布裁掉，网点不会被拉伸
      view.ctx.imageSmoothingEnabled = false;
      view.ctx.drawImage(
        view.buffer,
        0,
        0,
        view.buffer.width * this.dot,
        view.buffer.height * this.dot,
      );
    }
  }

  /** 场是否已彻底静止（可以停表）；按住时不算静止 */
  private quiet() {
    return (
      this.peak < 0.01 &&
      this.ripples.length === 0 &&
      !this.press &&
      this.splats.length === 0
    );
  }

  private readonly loop = (now: number) => {
    this.raf = 0;
    if (document.hidden || !this.running) return;
    // Windows 低功耗档：两帧之间直接跳过模拟/重绘（仍保留 rAF 回调，帧间隔
    // 按真实经过时间推进 dt，墨的物理速度不变，只是采样降到 ~30fps）
    if (
      this.frameIntervalMs > 0 &&
      this.last > 0 &&
      now - this.last < this.frameIntervalMs
    ) {
      this.raf = requestAnimationFrame(this.loop);
      return;
    }
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.05) : 0;
    this.last = now;
    if (dt > 0) this.step(dt);
    this.paint();
    if (this.quiet()) {
      this.last = 0;
      return;
    }
    this.raf = requestAnimationFrame(this.loop);
  };

  /** 唤醒模拟：静止时完全停表，只有交互（或到访）才重新起帧 */
  private wake() {
    if (this.raf || document.hidden || !this.running) return;
    this.last = 0;
    this.raf = requestAnimationFrame(this.loop);
  }

  private readonly onPointerMove = (event: PointerEvent) => {
    const x = event.clientX;
    const y = event.clientY;
    // 留 16px 余量：跨过分界时 pointer 不重置，拖尾才不会在那里断掉
    if (!this.hit(x, y, 16)) {
      this.pointer = null;
      return;
    }
    const now = performance.now();
    if (this.pointer) {
      const elapsed = Math.max(1 / 240, (now - this.pointer.at) / 1000);
      const dx = x - this.pointer.x;
      const dy = y - this.pointer.y;
      const speedX = Math.min(3000, Math.max(-3000, dx / elapsed));
      const speedY = Math.min(3000, Math.max(-3000, dy / elapsed));
      // 每 3px 补一个墨点：快速甩动才是一整条拖影，而不是几个孤点
      const steps = Math.min(200, Math.max(1, Math.ceil(Math.hypot(dx, dy) / 3)));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        this.splats.push({
          x: this.pointer.x + dx * t,
          y: this.pointer.y + dy * t,
          vx: speedX,
          vy: speedY,
        });
      }
      if (this.splats.length > MAX_SPLATS) {
        this.splats.splice(0, this.splats.length - MAX_SPLATS);
      }
    }
    this.pointer = { x, y, at: now };
    if (this.press) {
      this.press.x = x;
      this.press.y = y;
    }
    this.wake();
  };

  /** 只认落在空白背景上的按下：按钮/输入框/可编辑区一律放行 */
  private readonly onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest(
        'button, a, input, textarea, select, [contenteditable="true"], ' +
          '[role="button"], [role="link"], [role="tab"], [role="switch"], [role="slider"]',
      )
    ) {
      return;
    }
    const x = event.clientX;
    const y = event.clientY;
    // 不留余量：分界条本身不是画布，别让拖分界变成蓄力
    if (!this.hit(x, y, 0)) return;
    this.press = { x, y, held: 0 };
    this.wake();
  };

  /** 松开：按蓄力大小给一圈冲击波，蓄力过半还会追加一圈回声 */
  private readonly onPointerUp = () => {
    if (!this.press) return;
    const charge = Math.min(1, this.press.held / CHARGE);
    const strength = 0.3 + 0.7 * charge;
    this.ripples.push({ x: this.press.x, y: this.press.y, age: 0, strength });
    if (charge > 0.4) {
      this.ripples.push({
        x: this.press.x,
        y: this.press.y,
        age: -0.14,
        strength: strength * 0.55,
      });
    }
    this.press = null;
    this.wake();
  };

  private readonly onBlur = () => {
    // 切走窗口：指针位置与按住状态都不再可信，收尾放掉这一下
    this.pointer = null;
    this.onPointerUp();
  };

  private readonly onVisibility = () => {
    if (document.hidden) {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.last = 0;
      return;
    }
    if (!this.quiet()) this.wake();
  };
}

let engine: InkFieldEngine | null = null;
const getEngine = () => (engine ??= new InkFieldEngine());

export const EmptyInkField: FC = () => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reduceMotion = useReducedMotion() ?? false;

  useEffect(() => {
    if (reduceMotion) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    // 只订阅共享场；卸载时退订，场本身留给别的画布继续用
    return getEngine().attach(canvas);
  }, [reduceMotion]);

  if (reduceMotion) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      // text-foreground：计算值即当前主题的前景色，主题切换时重新取样
      className="text-foreground pointer-events-none absolute inset-0 z-0 size-full"
      // 下缘淡出，别和输入卡抢注意力
      style={{ maskImage: "linear-gradient(to bottom, #000 62%, transparent 96%)" }}
    />
  );
};
