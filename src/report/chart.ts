import type { PDFFont, PDFPage } from 'pdf-lib';
import type { Point } from '../analysis/curve-fitting';
import { COLORS, toPdfText } from './pdf-layout';

export interface ChartSpec {
  readonly xLabel: string;
  readonly yLabel: string;
  readonly points: readonly Point[];
  readonly errorBars?: readonly number[];
  readonly curve?: (x: number) => number;
  readonly highlight?: {
    readonly from: number;
    readonly to: number;
    readonly fn: (x: number) => number;
  };
  readonly markerX?: number;
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Evenly spaced "nice" tick values (1, 2 or 5 x 10^n) covering [min, max]. */
export const niceTicks = (min: number, max: number, target = 5): number[] => {
  const span = max - min || Math.abs(max) || 1;
  const rough = span / target;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step =
    [1, 2, 5, 10].map((factor) => factor * magnitude).find((value) => value >= rough) ??
    10 * magnitude;

  const ticks: number[] = [];
  const end = Math.ceil(max / step - 1e-9) * step;
  for (let value = Math.floor(min / step) * step; value <= end + step * 1e-9; value += step) {
    ticks.push(Number(value.toFixed(10)));
  }
  return ticks;
};

const label = (value: number): string => String(Number(value.toPrecision(6)));

export const drawChart = (page: PDFPage, font: PDFFont, box: Box, spec: ChartSpec): void => {
  const plot = { x: box.x + 42, y: box.y + 30, width: box.width - 52, height: box.height - 40 };
  const xs = spec.points.map((point) => point.x);
  const ys = spec.points.flatMap((point, index) => {
    const bar = spec.errorBars?.[index] ?? 0;
    return [point.y - bar, point.y + bar];
  });
  const xTicks = niceTicks(Math.min(0, ...xs), Math.max(...xs));
  const yTicks = niceTicks(Math.min(0, ...ys), Math.max(...ys));
  const [xMin = 0, xMax = 1] = [xTicks[0], xTicks[xTicks.length - 1]];
  const [yMin = 0, yMax = 1] = [yTicks[0], yTicks[yTicks.length - 1]];
  const toX = (x: number): number => plot.x + ((x - xMin) / (xMax - xMin || 1)) * plot.width;
  const toY = (y: number): number =>
    plot.y + ((Math.min(Math.max(y, yMin), yMax) - yMin) / (yMax - yMin || 1)) * plot.height;
  const text = (value: string, x: number, y: number, size = 7): void => {
    page.drawText(toPdfText(value), { x, y, size, font, color: COLORS.muted });
  };

  page.drawRectangle({
    x: plot.x,
    y: plot.y,
    width: plot.width,
    height: plot.height,
    color: COLORS.zebra,
  });

  for (const tick of yTicks) {
    page.drawLine({
      start: { x: plot.x, y: toY(tick) },
      end: { x: plot.x + plot.width, y: toY(tick) },
      thickness: 0.4,
      color: COLORS.rule,
    });
    text(label(tick), plot.x - 6 - font.widthOfTextAtSize(label(tick), 7), toY(tick) - 2.5);
  }

  for (const tick of xTicks) {
    text(label(tick), toX(tick) - font.widthOfTextAtSize(label(tick), 7) / 2, plot.y - 10);
  }

  page.drawRectangle({
    x: plot.x,
    y: plot.y,
    width: plot.width,
    height: plot.height,
    borderColor: COLORS.glass,
    borderWidth: 0.6,
  });

  text(
    spec.xLabel,
    plot.x + plot.width / 2 - font.widthOfTextAtSize(toPdfText(spec.xLabel), 8) / 2,
    box.y + 4,
    8,
  );
  text(spec.yLabel, box.x, plot.y + plot.height + 4, 8);

  if (spec.highlight !== undefined) {
    const { from, to, fn } = spec.highlight;
    page.drawRectangle({
      x: toX(from),
      y: plot.y,
      width: toX(to) - toX(from),
      height: plot.height,
      color: COLORS.warnTint,
      opacity: 0.8,
    });
    page.drawLine({
      start: { x: toX(from), y: toY(fn(from)) },
      end: { x: toX(to), y: toY(fn(to)) },
      thickness: 1.4,
      color: COLORS.warn,
      dashArray: [3, 2],
    });
  }

  if (spec.markerX !== undefined) {
    page.drawLine({
      start: { x: toX(spec.markerX), y: plot.y },
      end: { x: toX(spec.markerX), y: plot.y + plot.height },
      thickness: 0.8,
      color: COLORS.fail,
      dashArray: [2, 2],
    });
  }

  const curve = spec.curve;
  if (curve !== undefined) {
    const steps = 80;
    for (let step = 0; step < steps; step += 1) {
      const x0 = xMin + ((xMax - xMin) * step) / steps;
      const x1 = xMin + ((xMax - xMin) * (step + 1)) / steps;
      const y0 = curve(x0);
      const y1 = curve(x1);
      if (Number.isFinite(y0) && Number.isFinite(y1)) {
        page.drawLine({
          start: { x: toX(x0), y: toY(y0) },
          end: { x: toX(x1), y: toY(y1) },
          thickness: 1.6,
          color: COLORS.accent,
        });
      }
    }
  }

  spec.points.forEach((point, index) => {
    const bar = spec.errorBars?.[index];
    if (bar !== undefined && bar > 0) {
      page.drawLine({
        start: { x: toX(point.x), y: toY(point.y - bar) },
        end: { x: toX(point.x), y: toY(point.y + bar) },
        thickness: 0.6,
        color: COLORS.indigo,
      });
    }
    page.drawCircle({
      x: toX(point.x),
      y: toY(point.y),
      size: 2.4,
      color: COLORS.indigo,
      borderColor: COLORS.white,
      borderWidth: 0.6,
    });
  });
};
