"use client";

/**
 * 原型装饰舞台：纯 CSS/DOM 粒子，不引 canvas。
 * 目的只是看「季节/节日/天气」在界面里是否打扰阅读，
 * 真实实现会换成带帧率控制的 canvas + SVG。
 */
import { useMemo, type CSSProperties } from "react";
import { useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import {
  SCENES,
  sceneVars,
  type AmbientMotion,
  type SceneId,
} from "./prototype-data";
import {
  LanternOrnament,
  LeafOrnament,
  MoonOrnament,
  PetalOrnament,
  SnowflakeOrnament,
} from "./ornaments";

type ParticleKind = "petal" | "leaf" | "snow" | "firefly" | "rain" | "mote" | "star" | "spark";

function seeded(index: number, salt: number): number {
  const value = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
  return value - Math.floor(value);
}

/** 固定精度：SSR 与客户端序列化同一串数字，避免水合属性不一致 */
function fixed(value: number, digits = 2): number {
  return Number(value.toFixed(digits));
}

function particleKind(scene: SceneId): ParticleKind {
  if (scene === "spring-petals") return "petal";
  if (scene === "autumn-leaves") return "leaf";
  if (scene === "summer-fireflies") return "firefly";
  if (scene === "rain" || scene === "qingming" || scene === "dragon-boat") return "rain";
  if (scene === "snow" || scene === "winter-snow" || scene === "christmas") return "snow";
  if (scene === "clear-night" || scene === "mid-autumn") return "star";
  if (scene === "national-day") return "spark";
  if (scene === "clear-day") return "mote";
  return "mote";
}

function particleCount(scene: SceneId, intensity: number): number {
  const base = scene === "rain" || scene === "fog" ? 30 : scene === "clear-day" ? 10 : 20;
  return Math.round(6 + (base * Math.min(100, Math.max(0, intensity))) / 100);
}

function Lantern({ index, muted }: { index: number; muted: boolean }) {
  const left = fixed(83 + index * 5 + seeded(index, 9) * 2, 2);
  const top = fixed(42 + seeded(index, 10) * 6, 2);
  const delay = fixed(-seeded(index, 4) * 6, 3);
  return (
    <span
      className={cn("pv-lantern", muted && "pv-lantern-muted")}
      style={
        {
          left: `${left}%`,
          top: `${top}px`,
          animationDelay: `${delay}s`,
          "--pv-lantern-h": `${fixed(44 + seeded(index, 7) * 14, 2)}px`,
        } as CSSProperties
      }
    >
      <LanternOrnament />
    </span>
  );
}

function ParticleShape({ kind }: { kind: ParticleKind }) {
  if (kind === "petal") return <PetalOrnament />;
  if (kind === "leaf") return <LeafOrnament />;
  if (kind === "snow") return <SnowflakeOrnament />;
  return null;
}

export function AmbientStage({
  scene,
  intensity,
  motion,
  className,
  showOrnaments = true,
}: {
  scene: SceneId;
  intensity: number;
  motion: AmbientMotion;
  className?: string;
  showOrnaments?: boolean;
}) {
  const reduce = useReducedMotion();
  const still = motion === "off" || !!reduce;
  const kind = particleKind(scene);
  const count = particleCount(scene, intensity);
  const particles = useMemo(
    () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        left: fixed(seeded(index, 1) * 100, 2),
        top: fixed(seeded(index, 2) * 100, 2),
        size: fixed(3 + seeded(index, 3) * 7, 2),
        delay: fixed(-seeded(index, 4) * 14, 3),
        duration: fixed(
          (kind === "rain" ? 1.6 : kind === "firefly" ? 5 : 9) + seeded(index, 5) * 10,
          3,
        ),
        drift: fixed((seeded(index, 6) - 0.5) * 90, 2),
        opacity: fixed(0.35 + seeded(index, 8) * 0.55, 3),
      })),
    [count, kind],
  );
  const lanterns = scene === "new-year" || scene === "lantern-festival";
  const moon = scene === "mid-autumn" || scene === "clear-night";
  const bursts = scene === "national-day";
  const fog = scene === "fog";

  return (
    <div
      aria-hidden
      data-scene={scene}
      data-still={still ? "true" : undefined}
      className={cn("pv-ambient", still && "pv-static", className)}
      style={sceneVars(scene, intensity)}
    >
      <div className="pv-ambient-glow" />
      {fog && (
        <>
          <span className="pv-fog pv-fog-a" />
          <span className="pv-fog pv-fog-b" />
          <span className="pv-fog pv-fog-c" />
        </>
      )}
      {moon && <MoonOrnament className="pv-ambient-moon" />}
      {bursts && showOrnaments && (
        <>
          <span className="pv-burst pv-burst-a" />
          <span className="pv-burst pv-burst-b" />
          <span className="pv-burst pv-burst-c" />
        </>
      )}
      {lanterns && showOrnaments && (
        <div className="pv-lantern-row">
          {[0, 1, 2].map((index) => (
            <Lantern key={index} index={index} muted={scene === "lantern-festival"} />
          ))}
        </div>
      )}
      {!fog &&
        particles.map((particle) => (
          <span
            key={particle.index}
            className={cn("pv-particle", `pv-${kind}`)}
            style={
              {
                left: `${particle.left}%`,
                top: `${particle.top}%`,
                width: `${particle.size}px`,
                height: kind === "rain" ? `${14 + particle.size * 2}px` : `${particle.size}px`,
                opacity: particle.opacity,
                animationDelay: `${particle.delay}s`,
                animationDuration: `${particle.duration}s`,
                "--pv-drift": `${particle.drift}px`,
              } as CSSProperties
            }
          >
            <ParticleShape kind={kind} />
          </span>
        ))}
      {scene === "mid-autumn" && showOrnaments && (
        <div className="pv-osmanthus">
          {[0, 1, 2, 3, 4].map((index) => (
            <span key={index} style={{ left: `${18 + index * 16}%`, animationDelay: `${-index * 1.7}s` }} />
          ))}
        </div>
      )}
      <span className="pv-scene-name">{SCENES[scene].label}</span>
    </div>
  );
}
