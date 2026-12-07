import type { PixelRect } from '../analysis/types';

const MIN_SIDE = 12;

/** Lets the user drag a box over a photo (touch or mouse); the box is kept in image pixel coordinates. */
export class RegionSelector {
  private region: PixelRect;
  private anchor: { x: number; y: number } | undefined;

  constructor(
    private readonly display: HTMLCanvasElement,
    private readonly source: HTMLCanvasElement,
  ) {
    display.width = source.width;
    display.height = source.height;
    const width = Math.round(source.width * 0.2);
    const height = Math.round(source.height * 0.3);
    this.region = {
      x: Math.round((source.width - width) / 2),
      y: Math.round((source.height - height) / 2),
      width,
      height,
    };
    display.addEventListener('pointerdown', (event) => {
      display.setPointerCapture(event.pointerId);
      this.anchor = this.toImage(event);
    });
    display.addEventListener('pointermove', (event) => {
      if (this.anchor !== undefined) {
        this.update(this.anchor, this.toImage(event));
      }
    });
    const stop = (): void => {
      this.anchor = undefined;
    };
    display.addEventListener('pointerup', stop);
    display.addEventListener('pointercancel', stop);
    this.draw();
  }

  get value(): PixelRect {
    return this.region;
  }

  private toImage(event: PointerEvent): { x: number; y: number } {
    const bounds = this.display.getBoundingClientRect();
    const clamp = (value: number, max: number): number => Math.min(Math.max(value, 0), max);
    return {
      x: clamp(
        ((event.clientX - bounds.left) * this.display.width) / bounds.width,
        this.display.width,
      ),
      y: clamp(
        ((event.clientY - bounds.top) * this.display.height) / bounds.height,
        this.display.height,
      ),
    };
  }

  private update(from: { x: number; y: number }, to: { x: number; y: number }): void {
    const width = Math.abs(to.x - from.x);
    const height = Math.abs(to.y - from.y);
    if (width < MIN_SIDE || height < MIN_SIDE) {
      return;
    }
    this.region = {
      x: Math.floor(Math.min(from.x, to.x)),
      y: Math.floor(Math.min(from.y, to.y)),
      width: Math.floor(Math.min(width, this.display.width - Math.min(from.x, to.x))),
      height: Math.floor(Math.min(height, this.display.height - Math.min(from.y, to.y))),
    };
    this.draw();
  }

  private draw(): void {
    const ctx = this.display.getContext('2d');
    if (ctx === null) {
      return;
    }
    const { x, y, width, height } = this.region;
    ctx.drawImage(this.source, 0, 0);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
    ctx.fillRect(0, 0, this.display.width, y);
    ctx.fillRect(0, y + height, this.display.width, this.display.height - y - height);
    ctx.fillRect(0, y, x, height);
    ctx.fillRect(x + width, y, this.display.width - x - width, height);
    ctx.lineWidth = Math.max(3, this.display.width / 250);
    ctx.strokeStyle = '#f59e0b';
    ctx.strokeRect(x, y, width, height);
  }
}
