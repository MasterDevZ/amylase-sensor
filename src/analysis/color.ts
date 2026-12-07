import type { Rgb } from './types';

/** Hue in degrees (0-360), saturation and value in percent. */
export interface Hsv {
  readonly h: number;
  readonly s: number;
  readonly v: number;
}

/** CIE L*a*b* (D65). */
export interface Lab {
  readonly l: number;
  readonly a: number;
  readonly b: number;
}

const clampChannel = (value: number): number => Math.min(Math.max(value, 0), 255);

export const luma = ({ r, g, b }: Rgb): number => 0.299 * r + 0.587 * g + 0.114 * b;

export const applyGains = (color: Rgb, gains: Rgb): Rgb => ({
  r: color.r * gains.r,
  g: color.g * gains.g,
  b: color.b * gains.b,
});

/** Each channel's share of the total, in percent (brightness-independent colour). */
export const chromaticity = ({ r, g, b }: Rgb): Rgb => {
  const total = r + g + b;
  if (total <= 0) {
    return { r: 100 / 3, g: 100 / 3, b: 100 / 3 };
  }
  return { r: (100 * r) / total, g: (100 * g) / total, b: (100 * b) / total };
};

export const toHsv = (color: Rgb): Hsv => {
  const red = clampChannel(color.r) / 255;
  const green = clampChannel(color.g) / 255;
  const blue = clampChannel(color.b) / 255;
  const max = Math.max(red, green, blue);
  const delta = max - Math.min(red, green, blue);
  let hue = 0;
  if (delta !== 0) {
    if (max === red) {
      hue = 60 * (((green - blue) / delta) % 6);
    } else if (max === green) {
      hue = 60 * ((blue - red) / delta + 2);
    } else {
      hue = 60 * ((red - green) / delta + 4);
    }
  }
  return { h: (hue + 360) % 360, s: max === 0 ? 0 : (100 * delta) / max, v: 100 * max };
};

const toLinear = (channel: number): number => {
  const value = clampChannel(channel) / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

const labF = (t: number): number =>
  t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116;

export const toLab = (color: Rgb): Lab => {
  const r = toLinear(color.r);
  const g = toLinear(color.g);
  const b = toLinear(color.b);
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
  const fy = labF(y);
  return { l: 116 * fy - 16, a: 500 * (labF(x) - fy), b: 200 * (fy - labF(z)) };
};

/** Signed shortest angle from 'from' to 'to', in degrees (-180 to 180). */
export const hueDifference = (to: number, from: number): number =>
  ((((to - from) % 360) + 540) % 360) - 180;

export const toHex = (color: Rgb): string =>
  `#${[color.r, color.g, color.b]
    .map((channel) => Math.round(clampChannel(channel)).toString(16).padStart(2, '0'))
    .join('')}`;
