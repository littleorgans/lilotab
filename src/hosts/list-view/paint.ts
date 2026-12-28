// Painting helpers the list view's parts share; no state of their own.

import type { IconSrc } from '../../core/protocol/index.ts';
import { sameRow, type RowRef } from '../../core/types.ts';
import { LIST_TEXT } from '../../strings.ts';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

const SVG = 'http://www.w3.org/2000/svg';

export const strokePath = (d: string) => ({
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.4',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  d,
});

// A speaker with two waves (C-HOLD-25).
export const SOUND = [
  { fill: 'currentColor', d: 'M2 6h2.5L8 3v10L4.5 10H2z' },
  strokePath('M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.5 6.5 0 0 1 0 9'),
];

// Four outward corner brackets (C-WIN-18).
export const FULLSCREEN = [strokePath('M2.5 6V2.5H6M10 2.5H13.5V6M13.5 10V13.5H10M6 13.5H2.5V10')];

// A row or cell glyph; the row's or cell's accessible name already says what it shows.
export function glyph(className: string, paths: readonly Record<string, string>[]): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  for (const attrs of paths) {
    const path = document.createElementNS(SVG, 'path');
    for (const [name, value] of Object.entries(attrs)) path.setAttribute(name, value);
    svg.append(path);
  }
  return svg;
}

// The 16 px icon slot of a row or a strip cell: the image, or the site's letter tile for none or one that fails to
// decode (C-ICON-03). A decoded icon shows as it is, in every theme (C-ICON-08). letter is letterOf the row.
export function iconSlot(src: IconSrc | null, letter: string): HTMLElement {
  const tile = () => {
    const span = el('span', 'icon letter');
    span.textContent = letter;
    return span;
  };
  if (src === null) return tile();
  const img = el('img', 'icon');
  img.alt = '';
  img.addEventListener(
    'error',
    () => {
      img.replaceWith(tile());
    },
    { once: true },
  );
  img.src = src;
  return img;
}

// The source window is window 0 (05-events 4.9).
export const windowName = (w: number) => (w === 0 ? LIST_TEXT.thisWindow : LIST_TEXT.window(w + 1));

export const sameRefs = (a: readonly RowRef[], b: readonly RowRef[]) =>
  a.length === b.length && a.every((r, i) => b[i] !== undefined && sameRow(r, b[i]));

export const sameOrder = (a: readonly number[] | null, b: readonly number[] | null) =>
  a === b || (a !== null && b !== null && a.length === b.length && a.every((r, i) => r === b[i]));

// Pure target scroll offset keeping [start - before, end + after] inside [scroll, scroll + view].
export function revealOffset(start: number, end: number, scroll: number, view: number, before = 0, after = 0): number {
  if (start - before < scroll) return start - before;
  if (end + after > scroll + view) return end + after - view;
  return scroll;
}

// Keeps a strip cell and its neighbours in view by scrolling its container horizontally, never the page (C-HOLD-19).
export function reveal(box: HTMLElement, child: HTMLElement): void {
  const near = (n: Element | null) => (n instanceof HTMLElement ? n : child);
  const next = near(child.nextElementSibling);
  const scroll = box.scrollLeft;
  const to = revealOffset(
    near(child.previousElementSibling).offsetLeft,
    next.offsetLeft + next.offsetWidth,
    scroll,
    box.clientWidth,
  );
  if (to !== scroll) box.scrollLeft = to;
}
