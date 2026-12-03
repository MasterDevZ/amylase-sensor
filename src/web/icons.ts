const SVG_NS = 'http://www.w3.org/2000/svg';

const PATHS = {
  camera: [
    'M4 8.5h3.2L9 6h6l1.8 2.5H20a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5a1 1 0 0 1 1-1z',
    'M12 16.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z',
  ],
  upload: [
    'M12 15V4.5',
    'M7.5 9 12 4.5 16.5 9',
    'M4.5 15.5V18a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-2.5',
  ],
  download: [
    'M12 4.5V15',
    'M7.5 10.5 12 15l4.5-4.5',
    'M4.5 15.5V18a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-2.5',
  ],
  check: ['M5 12.5 9.5 17 19 7.5'],
  lock: [
    'M7.5 11V8a4.5 4.5 0 0 1 9 0v3',
    'M6 11h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z',
  ],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7.5V12l3 2'],
  file: [
    'M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z',
    'M14 3v5h5',
    'M9.5 13h5',
    'M9.5 16.5h5',
  ],
  restart: [
    'M4.5 12a7.5 7.5 0 0 1 13-5.1L19.5 9',
    'M19.5 4.5V9H15',
    'M19.5 12a7.5 7.5 0 0 1-13 5.1L4.5 15',
    'M4.5 19.5V15H9',
  ],
  paper: [
    'M6.5 3h11a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z',
    'M9 8h6',
    'M9 12h6',
    'M9 16h3.5',
  ],
  tube: ['M9 3h6', 'M10 3v13.5a2 2 0 0 0 4 0V3', 'M10 11.5h4'],
  flask: [
    'M9 3h6',
    'M10 3v6.2L5.2 17.4A2.4 2.4 0 0 0 7.3 21h9.4a2.4 2.4 0 0 0 2.1-3.6L14 9.2V3',
    'M7.2 15h9.6',
  ],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v5', 'M12 7.8h.01'],
  alert: [
    'M10.3 4.3 2.8 17.5A2 2 0 0 0 4.5 20.5h15a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z',
    'M12 9.5v4',
    'M12 17h.01',
  ],
  arrow: ['M5 12h14', 'M13.5 6.5 19 12l-5.5 5.5'],
  sparkle: ['M12 3.5 13.8 10.2 20.5 12l-6.7 1.8L12 20.5l-1.8-6.7L3.5 12l6.7-1.8z'],
  shield: ['M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6z', 'M9 12l2 2 4-4'],
  logout: ['M14.5 4.5h3.5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-3.5', 'M10 16l4-4-4-4', 'M14 12H4.5'],
} as const;

export type IconName = keyof typeof PATHS;

const svgElement = <K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: Readonly<Record<string, string>>,
): SVGElementTagNameMap[K] => {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, value);
  }
  return element;
};

/** Decorative line icon in the current text colour (hidden from screen readers). */
export const icon = (name: IconName, className = 'icon'): SVGSVGElement => {
  const svg = svgElement('svg', {
    viewBox: '0 0 24 24',
    class: className,
    'aria-hidden': 'true',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  svg.append(...PATHS[name].map((d) => svgElement('path', { d })));
  return svg;
};

/** A small test tube filled with "fill" (a CSS colour), used on the completion page. */
export const tubeFigure = (fill: string): SVGSVGElement => {
  const svg = svgElement('svg', {
    viewBox: '0 0 40 100',
    class: 'tube-figure',
    'aria-hidden': 'true',
  });
  const glass = 'M9 10h22v70a11 11 0 0 1-22 0z';
  svg.append(
    svgElement('path', { d: glass, class: 'tube-glass' }),
    svgElement('path', { d: 'M9 42h22v38a11 11 0 0 1-22 0z', fill, class: 'tube-liquid' }),
    svgElement('path', { d: glass, class: 'tube-outline' }),
    svgElement('path', { d: 'M14.5 18v54', class: 'tube-shine' }),
    svgElement('rect', { x: '5', y: '5', width: '30', height: '7', rx: '3.5', class: 'tube-rim' }),
  );
  return svg;
};

/** Circle-and-tick mark whose strokes are drawn in by CSS animation. */
export const checkMark = (): SVGSVGElement => {
  const svg = svgElement('svg', {
    viewBox: '0 0 52 52',
    class: 'check-mark',
    'aria-hidden': 'true',
  });
  svg.append(
    svgElement('circle', { cx: '26', cy: '26', r: '23', class: 'check-circle' }),
    svgElement('path', { d: 'M15 27l7 7 15-15', class: 'check-tick' }),
  );
  return svg;
};

/** Ring that empties as time runs out; "setRemaining(0..1)" updates it. */
export const countdownRing = (): {
  readonly element: SVGSVGElement;
  readonly setRemaining: (fraction: number) => void;
} => {
  const circumference = 2 * Math.PI * 18;
  const svg = svgElement('svg', {
    viewBox: '0 0 44 44',
    class: 'countdown-ring',
    'aria-hidden': 'true',
  });
  const track = svgElement('circle', { cx: '22', cy: '22', r: '18', class: 'ring-track' });
  const bar = svgElement('circle', {
    cx: '22',
    cy: '22',
    r: '18',
    class: 'ring-bar',
    'stroke-dasharray': circumference.toFixed(2),
    'stroke-dashoffset': '0',
  });
  svg.append(track, bar);
  return {
    element: svg,
    setRemaining: (fraction) => {
      const clamped = Math.min(Math.max(fraction, 0), 1);
      bar.setAttribute('stroke-dashoffset', ((1 - clamped) * circumference).toFixed(2));
    },
  };
};
