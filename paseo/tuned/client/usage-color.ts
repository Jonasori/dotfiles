export type UsagePalette = {
  success: string;
  warning: string;
  danger: string;
  muted: string;
};

type Rgb = readonly [number, number, number];

function parseHex(color: string): Rgb | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return null;
  const hex = match[1]!;
  const expanded =
    hex.length === 3
      ? hex
          .split("")
          .map((digit) => `${digit}${digit}`)
          .join("")
      : hex;
  return [
    Number.parseInt(expanded.slice(0, 2), 16),
    Number.parseInt(expanded.slice(2, 4), 16),
    Number.parseInt(expanded.slice(4, 6), 16),
  ];
}

function toHex([r, g, b]: Rgb): string {
  const channel = (value: number) =>
    Math.round(value).toString(16).padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

function mix(from: Rgb, to: Rgb, t: number): Rgb {
  return [
    from[0] + (to[0] - from[0]) * t,
    from[1] + (to[1] - from[1]) * t,
    from[2] + (to[2] - from[2]) * t,
  ];
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/**
 * Continuous color for a remaining percentage:
 * 100% -> success, 50% -> warning, 0% -> danger, eased across both halves.
 */
export function usageColor(remaining: number | null, palette: UsagePalette): string {
  if (remaining === null) return palette.muted;
  const left = Math.max(0, Math.min(100, remaining));
  const [low, mid, high] = [
    parseHex(palette.danger),
    parseHex(palette.warning),
    parseHex(palette.success),
  ];
  if (!low || !mid || !high) {
    return left <= 25 ? palette.danger : left <= 50 ? palette.warning : palette.success;
  }
  if (left >= 50) {
    const t = smoothstep((100 - left) / 50);
    return toHex(mix(high, mid, t));
  }
  const t = smoothstep((50 - left) / 50);
  return toHex(mix(mid, low, t));
}
