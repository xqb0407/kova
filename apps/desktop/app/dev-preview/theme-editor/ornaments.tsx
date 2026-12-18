/**
 * 原型装饰图形：手绘 inline SVG，统一 24px 网格。
 * 颜色走 --pv-scene-a / --pv-scene-b，跟随当前场景，不引外部素材。
 */
import type { CSSProperties } from "react";

type OrnamentProps = {
  className?: string;
  style?: CSSProperties;
};

export function LanternOrnament({ className, style }: OrnamentProps) {
  return (
    <svg
      viewBox="0 0 24 34"
      className={className}
      style={style}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 0v3" stroke="var(--pv-scene-b, #f59e0b)" strokeWidth="1" strokeLinecap="round" />
      <rect x="8" y="2.2" width="8" height="2.2" rx="1.1" fill="var(--pv-scene-b, #fbbf24)" />
      <ellipse cx="12" cy="14" rx="8" ry="10" fill="var(--pv-scene-a, #ef4444)" />
      <ellipse cx="9" cy="10.5" rx="2.1" ry="4.2" fill="#ffffff" opacity="0.18" />
      <path
        d="M12 4.2c-4.1 2.1-6.1 6-6.1 9.8s2 7.7 6.1 9.8c4.1-2.1 6.1-6 6.1-9.8s-2-7.7-6.1-9.8Z"
        stroke="#ffffff"
        strokeOpacity="0.28"
        strokeWidth="0.8"
      />
      <path
        d="M6.4 9.2c3.1 1.4 8.1 1.4 11.2 0M6.4 18.8c3.1-1.4 8.1-1.4 11.2 0"
        stroke="var(--pv-scene-b, #fbbf24)"
        strokeWidth="0.8"
        opacity="0.85"
      />
      <rect x="9.4" y="23.4" width="5.2" height="1.7" rx="0.85" fill="var(--pv-scene-b, #fbbf24)" />
      <path
        d="M12 25.1v3.6M10.4 28.7v3.1M13.6 28.7v3.1"
        stroke="var(--pv-scene-b, #f59e0b)"
        strokeWidth="0.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function MoonOrnament({ className, style }: OrnamentProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      style={style}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="9.2" fill="var(--pv-scene-b, #fcd34d)" />
      <circle cx="9" cy="9" r="1.5" fill="#f59e0b" opacity="0.22" />
      <circle cx="15.2" cy="13.2" r="2.1" fill="#f59e0b" opacity="0.18" />
      <circle cx="10.8" cy="16" r="1.1" fill="#f59e0b" opacity="0.22" />
      <path
        d="M7.8 6.4c2.1-1.5 5-1.9 7.4-.9"
        stroke="#ffffff"
        strokeOpacity="0.55"
        strokeWidth="1"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function SnowflakeOrnament({ className, style }: OrnamentProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      style={style}
      fill="none"
      stroke="var(--pv-scene-a, #93c5fd)"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7" />
      <path d="M12 5.2 9.8 3M12 5.2 14.2 3M12 18.8l-2.2 2.2M12 18.8l2.2 2.2" />
      <path d="m5.6 9.6-2.8-.6M7.1 12.1l-2.9 1M18.4 14.4l2.8.6M16.9 11.9l2.9-1" />
    </svg>
  );
}

export function StarOrnament({ className, style }: OrnamentProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      style={style}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="m12 2.6 2.9 6 6.6.9-4.8 4.6 1.2 6.5-5.9-3.2-5.9 3.2 1.2-6.5L2.5 9.5l6.6-.9 2.9-6Z"
        fill="var(--pv-scene-b, #facc15)"
        stroke="var(--pv-scene-a, #ef4444)"
        strokeWidth="1"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function PetalOrnament({ className, style }: OrnamentProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      style={style}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M12 2.2c5 4.2 7.4 9.2 0 19.6C4.6 11.4 7 6.4 12 2.2Z"
        fill="var(--pv-scene-a, #f9a8d4)"
      />
      <path d="M12 5v13" stroke="#ffffff" strokeOpacity="0.55" strokeWidth="0.8" />
    </svg>
  );
}

export function LeafOrnament({ className, style }: OrnamentProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      style={style}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M12 2.2c7 4 8 11.8 0 19.6C4 14 5 6.2 12 2.2Z"
        fill="var(--pv-scene-a, #f59e0b)"
      />
      <path
        d="M12 4v16M12 9.5 7.8 6.8M12 14.2l4.2-2.7"
        stroke="#78350f"
        strokeOpacity="0.55"
        strokeWidth="0.8"
        strokeLinecap="round"
      />
    </svg>
  );
}
