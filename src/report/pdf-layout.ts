import {
  PDFDocument,
  StandardFonts,
  rgb,
  type Color,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from 'pdf-lib';

export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;
const MARGIN = 48;
const FOOTER_SPACE = 36;
const CAPTION_SIZE = 8;
const MIN_CAPTION_WIDTH = 150;
const COLUMN_GAP = 14;
export const CONTENT_WIDTH = PAGE_WIDTH - 2 * MARGIN;

export const COLORS = {
  text: rgb(0.06, 0.09, 0.16),
  muted: rgb(0.39, 0.45, 0.55),
  accent: rgb(0.05, 0.58, 0.53),
  accentDeep: rgb(0.07, 0.31, 0.29),
  cyan: rgb(0.03, 0.57, 0.7),
  indigo: rgb(0.39, 0.4, 0.95),
  rule: rgb(0.89, 0.91, 0.94),
  headerFill: rgb(0.05, 0.58, 0.53),
  zebra: rgb(0.973, 0.98, 0.988),
  tint: rgb(0.92, 0.99, 0.97),
  indigoTint: rgb(0.93, 0.94, 1),
  pass: rgb(0.09, 0.5, 0.24),
  passTint: rgb(0.86, 0.99, 0.91),
  warn: rgb(0.71, 0.33, 0.04),
  warnTint: rgb(1, 0.95, 0.8),
  fail: rgb(0.73, 0.11, 0.11),
  failTint: rgb(1, 0.9, 0.9),
  white: rgb(1, 1, 1),
  glass: rgb(0.58, 0.64, 0.72),
} as const;

export type Tone = 'pass' | 'warn' | 'fail' | 'info' | 'neutral';

const TONES: Readonly<Record<Tone, { readonly ink: Color; readonly tint: Color }>> = {
  pass: { ink: COLORS.pass, tint: COLORS.passTint },
  warn: { ink: COLORS.warn, tint: COLORS.warnTint },
  fail: { ink: COLORS.fail, tint: COLORS.failTint },
  info: { ink: COLORS.indigo, tint: COLORS.indigoTint },
  neutral: { ink: COLORS.accentDeep, tint: COLORS.tint },
};

/** Teal -> cyan -> indigo (the app's brand gradient) sampled at t in 0..1. */
export const gradientColor = (t: number): Color => {
  const stops = [
    [13, 148, 136],
    [8, 145, 178],
    [99, 102, 241],
  ] as const;
  const position = Math.min(Math.max(t, 0), 1) * (stops.length - 1);
  const index = Math.min(Math.floor(position), stops.length - 2);
  const from = stops[index] ?? stops[0];
  const to = stops[index + 1] ?? stops[2];
  const local = position - index;
  const mix = (a: number, b: number): number => (a + (b - a) * local) / 255;
  return rgb(mix(from[0], to[0]), mix(from[1], to[1]), mix(from[2], to[2]));
};

// Quarter circles as cubic Beziers (k = 4/3 * (sqrt(2) - 1)), for SVG paths in pdf-lib (y grows down).
const K = 0.5523;
const n = (value: number): string => value.toFixed(2);

export const roundedRectPath = (width: number, height: number, radius: number): string => {
  const r = Math.min(radius, width / 2, height / 2);
  const c = r * (1 - K);
  return [
    `M ${n(r)} 0 H ${n(width - r)}`,
    `C ${n(width - c)} 0 ${n(width)} ${n(c)} ${n(width)} ${n(r)}`,
    `V ${n(height - r)}`,
    `C ${n(width)} ${n(height - c)} ${n(width - c)} ${n(height)} ${n(width - r)} ${n(height)}`,
    `H ${n(r)}`,
    `C ${n(c)} ${n(height)} 0 ${n(height - c)} 0 ${n(height - r)}`,
    `V ${n(r)}`,
    `C 0 ${n(c)} ${n(c)} 0 ${n(r)} 0 Z`,
  ].join(' ');
};

/** A test-tube outline (open top, round bottom), optionally starting at from for the liquid. */
const tubePath = (width: number, height: number, from = 0): string => {
  const r = width / 2;
  const c = r * (1 - K);
  return [
    `M 0 ${n(from)} H ${n(width)} V ${n(height - r)}`,
    `C ${n(width)} ${n(height - c)} ${n(width - c)} ${n(height)} ${n(r)} ${n(height)}`,
    `C ${n(c)} ${n(height)} 0 ${n(height - c)} 0 ${n(height - r)} Z`,
  ].join(' ');
};

const REPLACEMENTS: Readonly<Record<string, string>> = {
  Δ: 'Delta',
  '≥': '>=',
  '≤': '<=',
  '→': '->',
  '✓': 'OK',
  '\t': ' ',
};

const CP1252_EXTRAS = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');

/** Keeps characters the standard PDF fonts can encode (WinAnsi) and swaps or drops the rest. */
export const toPdfText = (text: string): string =>
  Array.from(text)
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      if (
        (code >= 0x20 && code <= 0x7e) ||
        (code >= 0xa0 && code <= 0xff) ||
        CP1252_EXTRAS.has(character)
      ) {
        return character;
      }
      return REPLACEMENTS[character] ?? (character === '\n' ? '\n' : '?');
    })
    .join('');

export interface Fonts {
  readonly regular: PDFFont;
  readonly bold: PDFFont;
}

export interface TextStyle {
  readonly size?: number;
  readonly bold?: boolean;
  readonly color?: Color;
}

export interface DocumentInfo {
  readonly title: string;
  readonly subject: string;
  readonly footer: string;
  readonly createdAt: Date;
}

export const wrapText = (text: string, font: PDFFont, size: number, maxWidth: number): string[] => {
  const lines: string[] = [];
  for (const paragraph of toPdfText(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      const candidate = line === '' ? word : `${line} ${word}`;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line !== '') {
        lines.push(line);
      }
      line = word;
      while (font.widthOfTextAtSize(line, size) > maxWidth && line.length > 1) {
        let cut = line.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > maxWidth) {
          cut -= 1;
        }
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    lines.push(line);
  }
  return lines;
};

/** Flowing A4 layout with automatic page breaks, used to compose reports top to bottom. */
export class PdfLayout {
  private page: PDFPage;
  private cursor = PAGE_HEIGHT - MARGIN;
  private columnLeft = MARGIN;
  private columnWidth = CONTENT_WIDTH;

  private constructor(
    private readonly doc: PDFDocument,
    readonly fonts: Fonts,
    private readonly footer: string,
  ) {
    this.page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  }

  static async create(info: DocumentInfo): Promise<PdfLayout> {
    const doc = await PDFDocument.create();
    doc.setTitle(toPdfText(info.title));
    doc.setSubject(toPdfText(info.subject));
    doc.setCreator('Amylase Sensor');
    doc.setProducer('Amylase Sensor (pdf-lib)');
    doc.setCreationDate(info.createdAt);
    const fonts = {
      regular: await doc.embedFont(StandardFonts.Helvetica),
      bold: await doc.embedFont(StandardFonts.HelveticaBold),
    };
    return new PdfLayout(doc, fonts, info.footer);
  }

  get currentPage(): PDFPage {
    return this.page;
  }

  /** Reserves "height" points (starting a new page if needed) and returns the top y of the reserved box. */
  reserve(height: number): number {
    this.ensureSpace(height);
    const top = this.cursor;
    this.cursor -= height;
    return top;
  }

  newPage(): void {
    this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    this.cursor = PAGE_HEIGHT - MARGIN;
  }

  private ensureSpace(height: number): void {
    if (this.cursor - height < MARGIN + FOOTER_SPACE) {
      this.newPage();
    }
  }

  spacer(height: number): void {
    this.cursor -= height;
  }

  embedJpeg(bytes: Uint8Array): Promise<PDFImage> {
    return this.doc.embedJpg(bytes);
  }

  text(text: string, style: TextStyle = {}, indent = 0): void {
    const size = style.size ?? 10;
    const font = style.bold === true ? this.fonts.bold : this.fonts.regular;
    for (const line of wrapText(text, font, size, this.columnWidth - indent)) {
      const top = this.reserve(size * 1.35);
      this.page.drawText(line, {
        x: this.columnLeft + indent,
        y: top - size,
        size,
        font,
        color: style.color ?? COLORS.text,
      });
    }
  }

  /** Draws a heading; it moves to a new page unless "keepWithNext" points of what follows fit below it. */
  heading(text: string, level: 1 | 2 | 3 = 2, keepWithNext = 60): void {
    const size = level === 1 ? 18 : level === 2 ? 13.5 : 11;
    this.spacer(level === 1 ? 0 : level === 2 ? 12 : 8);
    this.ensureSpace(size * 1.35 + 8 + keepWithNext);
    if (level === 1) {
      this.text(text, { size, bold: true, color: COLORS.accentDeep });
      this.spacer(4);
      return;
    }

    const indent = level === 2 ? 12 : 10;
    const lines = wrapText(text, this.fonts.bold, size, this.columnWidth - indent);
    const top = this.reserve(lines.length * size * 1.35 + 2);
    if (level === 2) {
      this.page.drawSvgPath(roundedRectPath(4, size + 2, 2), {
        x: this.columnLeft,
        y: top,
        color: COLORS.accent,
      });
    } else {
      this.page.drawCircle({
        x: this.columnLeft + 3,
        y: top - size / 2 + 0.5,
        size: 2.6,
        color: COLORS.cyan,
      });
    }

    lines.forEach((line, index) => {
      this.page.drawText(line, {
        x: this.columnLeft + indent,
        y: top - size + 1 - index * size * 1.35,
        size,
        font: this.fonts.bold,
        color: level === 2 ? COLORS.accentDeep : COLORS.text,
      });
    });
    this.spacer(level === 2 ? 6 : 4);
  }

  /** Label/value rows; a row with a tone shows its value as a coloured status pill. */
  keyValues(
    rows: readonly (readonly [string, string, Tone?])[],
    keyWidth = Math.min(150, Math.round(this.columnWidth * 0.44)),
  ): void {
    const size = 9.5;
    for (const [key, value, tone] of rows) {
      if (tone !== undefined) {
        const top = this.reserve(19);
        this.drawKey(key, top, size);
        const label = toPdfText(value);
        const width = Math.min(
          this.fonts.bold.widthOfTextAtSize(label, 8.5) + 18,
          this.columnWidth - keyWidth,
        );
        this.page.drawSvgPath(roundedRectPath(width, 15, 7.5), {
          x: this.columnLeft + keyWidth,
          y: top + 2,
          color: TONES[tone].tint,
        });
        this.page.drawCircle({
          x: this.columnLeft + keyWidth + 8,
          y: top - 5.5,
          size: 2.2,
          color: TONES[tone].ink,
        });
        this.page.drawText(label, {
          x: this.columnLeft + keyWidth + 13,
          y: top - 8.5,
          size: 8.5,
          font: this.fonts.bold,
          color: TONES[tone].ink,
        });
        continue;
      }

      const lines = wrapText(value, this.fonts.regular, size, this.columnWidth - keyWidth);
      const top = this.reserve(lines.length * size * 1.35 + 2);
      this.drawKey(key, top, size);
      lines.forEach((line, index) => {
        this.page.drawText(line, {
          x: this.columnLeft + keyWidth,
          y: top - size - index * size * 1.35,
          size,
          font: this.fonts.regular,
          color: COLORS.text,
        });
      });
    }
    this.spacer(4);
  }

  private drawKey(key: string, top: number, size: number): void {
    this.page.drawText(toPdfText(key), {
      x: this.columnLeft,
      y: top - size,
      size,
      font: this.fonts.bold,
      color: COLORS.muted,
    });
  }

  /** Table with a brand-coloured header, zebra rows and an optional highlighted row. */
  table(
    headers: readonly string[],
    rows: readonly (readonly string[])[],
    widths: readonly number[],
    options: {
      readonly size?: number;
      readonly highlightRow?: number;
      readonly cellColor?: (row: number, column: number) => Color | undefined;
    } = {},
  ): void {
    const size = options.size ?? 8.5;
    const columns = widths.map((width) => width * this.columnWidth);
    const lineHeight = size * 1.3;
    const drawRow = (cells: readonly string[], row: number | 'header'): void => {
      const header = row === 'header';
      const font = header ? this.fonts.bold : this.fonts.regular;
      const wrapped = cells.map((cell, index) =>
        wrapText(cell, font, size, (columns[index] ?? 40) - 8),
      );
      const height = Math.max(...wrapped.map((lines) => lines.length)) * lineHeight + 8;
      if (this.cursor - height < MARGIN + FOOTER_SPACE) {
        this.newPage();
        if (!header) {
          drawRow(headers, 'header');
        }
      }
      const top = this.reserve(height);
      const highlighted = !header && row === options.highlightRow;
      const fill = header
        ? COLORS.headerFill
        : highlighted
          ? COLORS.tint
          : row % 2 === 1
            ? COLORS.zebra
            : undefined;
      if (fill !== undefined) {
        this.page.drawRectangle({
          x: this.columnLeft,
          y: top - height,
          width: this.columnWidth,
          height,
          color: fill,
        });
      }
      if (highlighted) {
        this.page.drawRectangle({
          x: this.columnLeft,
          y: top - height,
          width: 3,
          height,
          color: COLORS.accent,
        });
      }

      let x = this.columnLeft;
      wrapped.forEach((lines, index) => {
        const color = header
          ? COLORS.white
          : (options.cellColor?.(row, index) ?? (highlighted ? COLORS.accentDeep : COLORS.text));
        lines.forEach((line, lineIndex) => {
          this.page.drawText(line, {
            x: x + 4 + (highlighted && index === 0 ? 2 : 0),
            y: top - 4 - size - lineIndex * lineHeight,
            size,
            font: highlighted ? this.fonts.bold : font,
            color,
          });
        });
        x += columns[index] ?? 0;
      });
      if (!header) {
        this.page.drawLine({
          start: { x: this.columnLeft, y: top - height },
          end: { x: this.columnLeft + this.columnWidth, y: top - height },
          thickness: 0.4,
          color: COLORS.rule,
        });
      }
    };

    drawRow(headers, 'header');
    rows.forEach((row, index) => {
      drawRow(row, index);
    });
    this.spacer(8);
  }

  /**
   * Draws a photo with its caption, then lays out "beside" in the column to its right, so tall
   * tube photos do not leave most of the page width empty.
   */
  imageBeside(
    image: PDFImage,
    box: { readonly maxWidth: number; readonly maxHeight: number },
    caption: string,
    beside: () => void,
  ): void {
    const scale = Math.min(box.maxWidth / image.width, box.maxHeight / image.height, 1);
    const width = image.width * scale;
    const height = image.height * scale;
    const pictureWidth = Math.max(width, MIN_CAPTION_WIDTH);
    const captionLines = wrapText(caption, this.fonts.regular, CAPTION_SIZE, pictureWidth);
    const blockHeight = height + 6 + captionLines.length * CAPTION_SIZE * 1.3;
    const top = this.reserve(blockHeight);
    const page = this.page;
    page.drawSvgPath(roundedRectPath(width + 6, height + 6, 6), {
      x: this.columnLeft - 3,
      y: top + 3,
      color: COLORS.white,
      borderColor: COLORS.rule,
      borderWidth: 0.8,
    });
    page.drawImage(image, { x: this.columnLeft, y: top - height, width, height });
    captionLines.forEach((line, index) => {
      page.drawText(line, {
        x: this.columnLeft,
        y: top - height - 4 - CAPTION_SIZE - index * CAPTION_SIZE * 1.3,
        size: CAPTION_SIZE,
        font: this.fonts.regular,
        color: COLORS.muted,
      });
    });

    const outer = { left: this.columnLeft, width: this.columnWidth };
    this.columnLeft = outer.left + pictureWidth + COLUMN_GAP;
    this.columnWidth = outer.width - pictureWidth - COLUMN_GAP;
    this.cursor = top;
    beside();
    this.columnLeft = outer.left;
    this.columnWidth = outer.width;
    if (this.page === page) {
      this.cursor = Math.min(this.cursor, top - blockHeight - 6);
    }
  }

  swatches(items: readonly { readonly label: string; readonly color: Color }[]): void {
    const size = 26;
    const top = this.reserve(size + 8);
    const step = Math.min(170, this.columnWidth / Math.max(items.length, 1));
    items.forEach((item, index) => {
      const x = this.columnLeft + index * step;
      this.page.drawSvgPath(roundedRectPath(size, size, 7), {
        x,
        y: top,
        color: item.color,
        borderColor: COLORS.rule,
        borderWidth: 0.8,
      });
      wrapText(item.label, this.fonts.regular, 8.5, step - size - 12)
        .slice(0, 2)
        .forEach((line, lineIndex, lines) => {
          this.page.drawText(line, {
            x: x + size + 7,
            y: top - (lines.length === 1 ? 16 : 11) - lineIndex * 10,
            size: 8.5,
            font: this.fonts.regular,
            color: COLORS.text,
          });
        });
    });
    this.spacer(4);
  }

  /** Full-width brand-gradient banner across the top of the current (first) page. */
  banner(title: string, subtitle: string, meta: string): void {
    const height = 132;
    const strips = 60;
    for (let index = 0; index < strips; index += 1) {
      this.page.drawRectangle({
        x: (PAGE_WIDTH / strips) * index,
        y: PAGE_HEIGHT - height,
        width: PAGE_WIDTH / strips + 0.6,
        height,
        color: gradientColor(index / (strips - 1)),
      });
    }
    this.page.drawCircle({
      x: PAGE_WIDTH - 60,
      y: PAGE_HEIGHT - 26,
      size: 118,
      color: COLORS.white,
      opacity: 0.08,
    });
    this.page.drawCircle({
      x: PAGE_WIDTH - 150,
      y: PAGE_HEIGHT - 120,
      size: 42,
      color: COLORS.white,
      opacity: 0.07,
    });

    const line = (text: string, y: number, size: number, bold: boolean, opacity = 1): void => {
      this.page.drawText(toPdfText(text), {
        x: MARGIN,
        y,
        size,
        font: bold ? this.fonts.bold : this.fonts.regular,
        color: COLORS.white,
        opacity,
      });
    };
    line('AMYLASE SENSOR', PAGE_HEIGHT - 42, 9, true, 0.85);
    line(title, PAGE_HEIGHT - 74, 25, true);
    line(subtitle, PAGE_HEIGHT - 96, 11.5, false);
    line(meta, PAGE_HEIGHT - 115, 8.5, false, 0.85);
    this.cursor = PAGE_HEIGHT - height - 22;
  }

  /** A row of rounded summary cards with a big value and a small label. */
  statCards(
    items: readonly { readonly value: string; readonly label: string; readonly tone?: Tone }[],
  ): void {
    const gap = 10;
    const height = 58;
    const width = (this.columnWidth - gap * (items.length - 1)) / Math.max(items.length, 1);
    const top = this.reserve(height + 12);
    items.forEach((item, index) => {
      const x = this.columnLeft + index * (width + gap);
      const tone = TONES[item.tone ?? 'neutral'];
      this.page.drawSvgPath(roundedRectPath(width, height, 10), {
        x,
        y: top,
        color: COLORS.white,
        borderColor: COLORS.rule,
        borderWidth: 0.8,
      });
      this.page.drawSvgPath(roundedRectPath(20, 3.5, 1.75), {
        x: x + 11.5,
        y: top - 11,
        color: tone.ink,
      });
      const value = toPdfText(item.value);
      let size = 15;
      while (size > 8 && this.fonts.bold.widthOfTextAtSize(value, size) > width - 22) {
        size -= 0.5;
      }
      this.page.drawText(value, {
        x: x + 11.5,
        y: top - 33,
        size,
        font: this.fonts.bold,
        color: tone.ink,
      });
      this.page.drawText(toPdfText(item.label.toUpperCase()), {
        x: x + 11.5,
        y: top - 48,
        size: 6.8,
        font: this.fonts.bold,
        color: COLORS.muted,
      });
    });
  }

  /** Tinted, rounded note box with a coloured edge. */
  callout(text: string, tone: Tone = 'info', style: TextStyle = {}): void {
    const size = style.size ?? 9;
    const font = style.bold === true ? this.fonts.bold : this.fonts.regular;
    const padding = 10;
    const lines = wrapText(text, font, size, this.columnWidth - padding * 2 - 6);
    const height = lines.length * size * 1.35 + padding * 2 - 3;
    const top = this.reserve(height + 8);
    const colors = TONES[tone];
    this.page.drawSvgPath(roundedRectPath(this.columnWidth, height, 8), {
      x: this.columnLeft,
      y: top,
      color: colors.tint,
    });
    this.page.drawSvgPath(roundedRectPath(4, height, 2), {
      x: this.columnLeft,
      y: top,
      color: colors.ink,
    });
    lines.forEach((line, index) => {
      this.page.drawText(line, {
        x: this.columnLeft + padding + 4,
        y: top - padding - size + 2 - index * size * 1.35,
        size,
        font,
        color: style.color ?? colors.ink,
      });
    });
  }

  /** A rack of test tubes filled with the given colours, labelled underneath. */
  tubes(
    items: readonly { readonly label: string; readonly sublabel: string; readonly color: Color }[],
  ): void {
    const tubeWidth = 22;
    const tubeHeight = 72;
    const cell = 66;
    const perRow = Math.max(1, Math.floor(this.columnWidth / cell));
    for (let start = 0; start < items.length; start += perRow) {
      const row = items.slice(start, start + perRow);
      const top = this.reserve(tubeHeight + 42);
      const offset = this.columnLeft + (this.columnWidth - row.length * cell) / 2;
      row.forEach((item, index) => {
        const center = offset + index * cell + cell / 2;
        const x = center - tubeWidth / 2;
        const y = top - 8;
        this.page.drawSvgPath(tubePath(tubeWidth, tubeHeight), { x, y, color: COLORS.zebra });
        this.page.drawSvgPath(tubePath(tubeWidth, tubeHeight, tubeHeight * 0.28), {
          x,
          y,
          color: item.color,
        });
        this.page.drawSvgPath(tubePath(tubeWidth, tubeHeight), {
          x,
          y,
          borderColor: COLORS.glass,
          borderWidth: 0.9,
        });
        this.page.drawLine({
          start: { x: x + 5, y: y - 8 },
          end: { x: x + 5, y: y - tubeHeight + 14 },
          thickness: 1.8,
          color: COLORS.white,
          opacity: 0.6,
        });
        this.page.drawSvgPath(roundedRectPath(tubeWidth + 8, 6, 3), {
          x: x - 4,
          y: top - 4,
          color: COLORS.white,
          borderColor: COLORS.glass,
          borderWidth: 0.8,
        });
        const centred = (text: string, offsetY: number, size: number, bold: boolean): void => {
          const font = bold ? this.fonts.bold : this.fonts.regular;
          let value = toPdfText(text);
          while (value.length > 1 && font.widthOfTextAtSize(value, size) > cell - 6) {
            value = `${value.slice(0, -2)}…`;
          }
          this.page.drawText(value, {
            x: center - font.widthOfTextAtSize(value, size) / 2,
            y: top - tubeHeight - offsetY,
            size,
            font,
            color: bold ? COLORS.text : COLORS.muted,
          });
        };
        centred(item.label, 22, 7.5, true);
        centred(item.sublabel, 31, 6.5, false);
      });
    }
  }

  async save(): Promise<Uint8Array> {
    const pages = this.doc.getPages();
    pages.forEach((page, index) => {
      const strips = 40;
      for (let strip = 0; strip < strips; strip += 1) {
        page.drawRectangle({
          x: MARGIN + (CONTENT_WIDTH / strips) * strip,
          y: MARGIN - 8,
          width: CONTENT_WIDTH / strips + 0.4,
          height: 1.4,
          color: gradientColor(strip / (strips - 1)),
        });
      }
      const pageLabel = `Page ${String(index + 1)} of ${String(pages.length)}`;
      const labelWidth = this.fonts.bold.widthOfTextAtSize(pageLabel, 7.5);
      let footer = toPdfText(this.footer);
      while (
        footer.length > 1 &&
        this.fonts.regular.widthOfTextAtSize(footer, 7.5) > CONTENT_WIDTH - labelWidth - 16
      ) {
        footer = `${footer.slice(0, -2)}…`;
      }
      page.drawText(footer, {
        x: MARGIN,
        y: MARGIN - 20,
        size: 7.5,
        font: this.fonts.regular,
        color: COLORS.muted,
      });
      page.drawText(pageLabel, {
        x: MARGIN + CONTENT_WIDTH - labelWidth,
        y: MARGIN - 20,
        size: 7.5,
        font: this.fonts.bold,
        color: COLORS.accent,
      });
    });
    return this.doc.save();
  }
}
