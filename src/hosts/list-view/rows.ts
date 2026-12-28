// The list view's rows: the listbox, its empty state, virtualized row painting, names and selection.

import { letterOf } from '../../core/icon.ts';
import { ageCapped, type IconSrc, type ListRow, type ListView, type StartView } from '../../core/protocol/index.ts';
import { titleRuns, type Run } from '../../core/title/runs.ts';
import { hasRow, sameRow, type RowRef } from '../../core/types.ts';
import { LIST_TEXT } from '../../strings.ts';
import { el, FULLSCREEN, glyph, iconSlot, revealOffset, sameRefs, SOUND, strokePath, windowName } from './paint.ts';
import type { Face, Strip } from './strip.ts';

export interface Fold {
  readonly ghost: HTMLElement;
  readonly moved: readonly { el: HTMLElement; dy: number }[];
}

export interface Rows {
  readonly list: HTMLUListElement;
  readonly empty: HTMLElement;
  start(view: ListView): void;
  icon(w: number, r: number, src: IconSrc | null): void; // the row half of an icon patch
  faces(): void; // the strip's faces changed: search markers follow
  setMode(mode: StartView['mode']): void; // entering search empties the results
  mode(): StartView['mode'];
  setGone(gone: readonly RowRef[]): void; // rows closed with the close key: left out in hold, and no longer copies
  // In the frame's order, gone ones left out. keep preserves scroll position (C-HOLD-39).
  placeWindow(w: number, order: readonly number[] | null, selection: RowRef | null, keep?: boolean): void;
  showResults(results: readonly RowRef[], highlight: number, query: string, keep?: boolean): void;
  select(ref: RowRef | null): void;
  scroll(deltaY: number): void; // wheel scroll keeping the virtualized window synced immediately (C-HOLD-19)
  // Measures a closed row currently in list and in view, runs change, and returns the fading clone and visible rows to
  // fold (C-HOLD-39); returns null when ref is not in list or out of view.
  fold(ref: RowRef, change: () => void): Fold | null;
  picture(): HTMLElement;
  rowAt(target: EventTarget | null): RowRef | null;
  pageRows(): number;
  dispose(): void;
}

const PIN = [
  {
    d: 'M10.5 1.5l4 4-1.3 1.3-.8-.4-2.5 2.5.4 3.2L9 13.4l-2.7-2.7-3.6 3.6-1-1 3.6-3.6L2.6 7l1.3-1.3 3.2.4 2.5-2.5-.4-.8z',
  },
];

// A clock with a turning back arrow: a recently closed row, in the window marker's place (C-SRCH-27).
const CLOSED = [strokePath('M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.5M2.5 2.5v3h3M8 5v3l2 1.5')];

// Spare rows mounted past each viewport edge: keeps close-fold incoming rows mounted (C-HOLD-39) and wheel scrolls
// seamless while keeping mounted DOM O(viewport) for hundreds or thousands of tabs.
const OVERSCAN = 6;
const PAD_BOTTOM = 8; // --pad in style.css

// Runs as nodes, never markup (C-SEC-03): marks in full ink, noise in the quiet colour (C-HOLD-34, C-SRCH-30).
function paintRuns(box: Element, runs: readonly Run[]): void {
  box.replaceChildren(
    ...runs.map((run) => {
      if (run.kind === 'plain') return run.text;
      const node = run.kind === 'mark' ? el('mark', '') : el('span', 'noise');
      node.textContent = run.text;
      return node;
    }),
  );
}

// A built row and the parts its painting touches, so painting never searches the row.
interface Built {
  readonly li: HTMLLIElement;
  readonly title: HTMLElement;
  readonly site: HTMLElement | null;
  readonly dup: HTMLElement;
  readonly marker: HTMLElement | null; // none on a closed row
  face: Face | undefined; // the face its marker shows
  iconSrc: IconSrc | null; // the last icon rendered in its slot
  copiesGen: number; // the copies table generation last applied
  painted: string; // the mode and query its text shows
  cutW: number; // the list width at which .site.cut was last measured (0 when stale)
  name: string; // the title as painted, which leads the accessible name
  label: string; // the accessible name last set
  setsize: number; // aria-setsize last set
  posinset: number; // aria-posinset last set
}

// What a row reference outside the view paints as.
const BLANK: ListRow = {
  title: '',
  site: '',
  pinned: false,
  audible: false,
  sleeping: false,
  icon: null,
  noise: { lead: 0, tail: null },
  age: null,
  dup: null,
};

function makeSpacer(): HTMLLIElement {
  const li = el('li', 'spacer');
  li.setAttribute('role', 'presentation');
  li.setAttribute('aria-hidden', 'true');
  return li;
}

const skipFading = (node: Element | null): Element | null => {
  while (node?.classList.contains('fading')) node = node.nextElementSibling;
  return node;
};

// panel takes the none class and the picture; field mirrors the active row; the strip says one window is listed and
// gives each window's face.
export function createRows(panel: HTMLElement, field: HTMLInputElement, strip: Pick<Strip, 'solo' | 'face'>): Rows {
  const list = el('ul', 'list');
  list.id = 'list';
  list.tabIndex = -1;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', LIST_TEXT.tabs);
  const empty = el('div', 'empty');
  empty.setAttribute('role', 'status');
  const topSpacer = makeSpacer();
  const bottomSpacer = makeSpacer();

  let windows: ListView['windows'] = [];
  let closed: ListView['closed'] = []; // the closed window, after the listed ones (05-events 4.9)
  let icons: (IconSrc | null)[][] = [];
  let mode: StartView['mode'] = 'hold';
  let query = ''; // the search frame's, which the rows' marks follow
  let results: readonly RowRef[] = [];
  let resultsPlaced = false;
  let items: readonly RowRef[] = []; // the logical rows currently represented by list
  let gone: readonly RowRef[] = [];
  const copies = new Map<number, number>(); // duplicate group to its rows still listed (C-HOLD-33)
  let copiesGen = 0;
  let selected: Built | null = null;
  let selectedIndex = -1;
  const built: Built[][] = [];
  const refs = new WeakMap<Element, RowRef>();
  const moveBefore = (list as { moveBefore?: HTMLUListElement['moveBefore'] }).moveBefore;

  // Virtualized window state and cached layout geometry (zero forced sync layouts on arrows/search/open).
  let winStart = 0;
  let winEnd = 0;
  let pinnedPos: -1 | 0 | 1 = 0; // -1: selected mounted before topSpacer, 1: after bottomSpacer, 0: inside window
  let scrollTop = 0;
  let appliedScrollTop = 0;
  let viewH = 0;
  let viewW = 0;
  let widthGen = 1;

  const isClosed = (ref: RowRef) => ref.window === windows.length;
  const isFullscreen = (ref: RowRef) => {
    const w = windows[ref.window];
    return w ? w.fullscreen && ref.row === w.current : false;
  };
  const dataOf = (ref: RowRef) => (isClosed(ref) ? closed[ref.row] : windows[ref.window]?.rows[ref.row]) ?? BLANK;
  const iconAt = (ref: RowRef, src: IconSrc | null) => iconSlot(src, letterOf(dataOf(ref)));
  // Fixed heights from style.css (--row: 32px normal, 40px .large; --top: 4px under .head, 8px solo).
  const rowH = () => (panel.classList.contains('large') ? 40 : 32);
  const padTop = () => (list.previousElementSibling ? 4 : 8);
  const viewHeight = () => viewH || (panel.classList.contains('popup') ? 512 : 560);
  const maxScroll = () => Math.max(0, items.length * rowH() + padTop() + PAD_BOTTOM - viewHeight());
  const builtAt = (ref: RowRef | undefined) => (ref ? built[ref.window]?.[ref.row] : undefined);

  // A domain cut by its width fades (C-HOLD-35). Measured in a one-shot ResizeObserver after Blink's own layout so it
  // never forces a synchronous layout or flushes a mutating host page DOM.
  function cut(sites: readonly Element[]): void {
    const over = sites.map((site) => site.scrollWidth > site.clientWidth);
    sites.forEach((site, i) => site.classList.toggle('cut', over[i]));
  }

  const siteRo = new ResizeObserver((entries) => {
    const sites: Element[] = [];
    for (const entry of entries) {
      const target = entry.target;
      siteRo.unobserve(target);
      if (!target.isConnected || !(entry.borderBoxSize[0]?.inlineSize ?? 0)) continue;
      const row = target.parentElement ? builtAt(refs.get(target.parentElement)) : undefined;
      if (row) row.cutW = widthGen;
      sites.push(target);
    }
    if (sites.length) cut(sites);
  });

  const scheduleCut = (row: Built): void => {
    if (row.site && row.cutW !== widthGen) siteRo.observe(row.site);
  };

  // The title and domain as this mode and query show them, repainted only when those change (C-HOLD-34, C-SRCH-30,
  // C-SRCH-31); an empty title shows the host, else "Untitled" (C-HOLD-17).
  function paintText(row: Built, data: ListRow): void {
    const key = mode === 'search' ? `search\n${query}` : 'hold';
    if (row.painted === key) return;
    row.painted = key;
    const runs = titleRuns(data, query, mode);
    if (runs.title.length) paintRuns(row.title, runs.title);
    else row.title.textContent = LIST_TEXT.untitled;
    row.name = runs.title.length ? runs.title.map((run) => run.text).join('') : LIST_TEXT.untitled;
    if (row.site) {
      paintRuns(row.site, runs.site);
      row.cutW = 0;
    }
  }

  // Another window's marker repeats its strip icon at 12 px, numbered where two cells show the same one (C-SRCH-07).
  function paintMarker(row: Built, w: number): void {
    const face = w ? strip.face(w) : undefined;
    if (!row.marker || face === row.face) return;
    row.face = face;
    if (face) row.marker.replaceChildren(iconSlot(face[0], face[1]), face[2] ? String(face[2]) : '');
  }

  // Copies still listed and the age, shown in the right column and spoken as the description (C-HOLD-32, C-HOLD-33,
  // C-A11Y-02); a copy left alone shows none.
  function paintExtras(row: Built, data: ListRow): void {
    if (row.copiesGen === copiesGen) return;
    row.copiesGen = copiesGen;
    const n = data.dup === null ? 0 : (copies.get(data.dup) ?? 0);
    const nextDup = n > 1 ? LIST_TEXT.copies(n) : '';
    if (row.dup.textContent !== nextDup) row.dup.textContent = nextDup;
    const said = [
      n > 1 ? LIST_TEXT.copiesName(n) : '',
      data.age ? LIST_TEXT.ageName(data.age, ageCapped(data.age)) : '',
    ].filter(Boolean);
    if (said.length) row.li.setAttribute('aria-description', LIST_TEXT.rowName(said));
    else row.li.removeAttribute('aria-description');
  }

  // Text first; the icon box is already there, so a late icon moves nothing (C-ICON-04). The age box is on every
  // row, so ages hold one x; the 2x box shows only with copies (C-HOLD-32, C-HOLD-33).
  function rowOf(ref: RowRef): Built {
    const { window: w, row: r } = ref;
    const known = built[w]?.[r];
    if (known) return known;
    const data = dataOf(ref);
    const li = el('li', isClosed(ref) ? 'row past' : data.sleeping ? 'row asleep' : 'row');
    li.id = `row-${String(w)}-${String(r)}`;
    li.setAttribute('role', 'option');
    const title = el('span', 'title');
    const src = icons[w]?.[r] ?? null;
    li.append(iconAt(ref, src), title);
    // In hold the host the highlight shows sits right after the title and takes room from it alone, so no mark moves;
    // search orders it after the marks and the 2x, so the host ends at one x there (style.css, C-SRCH-21).
    const site = data.title && data.site ? el('span', 'site') : null;
    if (site) li.append(site);
    if (data.pinned) li.append(glyph('pin', PIN)); // C-HOLD-16
    if (data.audible) li.append(glyph('sound', SOUND)); // read at the press, never updated (C-HOLD-25)
    if (isFullscreen(ref)) li.append(glyph('fullscreen', FULLSCREEN)); // read at the press, never updated (C-WIN-18)
    const dup = el('span', 'dup');
    dup.setAttribute('aria-hidden', 'true');
    li.append(dup);
    const marker = isClosed(ref) ? null : el('span', w ? 'marker' : 'marker current');
    if (marker) {
      marker.setAttribute('aria-hidden', 'true');
      li.append(marker);
    } else li.append(glyph('closed', CLOSED));
    const ago = el('span', 'ago');
    ago.setAttribute('aria-hidden', 'true');
    ago.textContent = data.age ? LIST_TEXT.age(data.age, ageCapped(data.age)) : '';
    li.append(ago);
    const row: Built = {
      li,
      title,
      site,
      dup,
      marker,
      face: undefined,
      iconSrc: src,
      copiesGen: -1,
      painted: '',
      cutW: 0,
      name: '',
      label: '',
      setsize: 0,
      posinset: 0,
    };
    paintExtras(row, data);
    (built[w] ??= [])[r] = row;
    refs.set(li, { window: w, row: r });
    return row;
  }

  function paintIcon(row: Built, ref: RowRef, src: IconSrc | null): void {
    if (row.iconSrc === src) return;
    row.iconSrc = src;
    row.li.firstElementChild?.replaceWith(iconAt(ref, src));
  }

  // Prepares one row for mounting in the current window: text, icon, marker, copies, accessible name and ARIA set
  // coordinates (C-A11Y-01, C-A11Y-02, C-SRCH-27).
  function prepareRow(ref: RowRef, index: number, total: number): Built {
    const row = rowOf(ref);
    const data = dataOf(ref);
    paintIcon(row, ref, icons[ref.window]?.[ref.row] ?? null);
    paintText(row, data);
    paintExtras(row, data);
    if (mode === 'search') paintMarker(row, ref.window);
    const parts = [row.name];
    if (mode === 'search' && data.title && data.site) parts.push(data.site);
    if (data.audible) parts.push(LIST_TEXT.audible);
    if (isFullscreen(ref)) parts.push(LIST_TEXT.fullscreen);
    if (data.sleeping) parts.push(LIST_TEXT.sleeping);
    if (data.pinned) parts.push(LIST_TEXT.pinned);
    if (isClosed(ref)) parts.push(LIST_TEXT.closed);
    else if (mode === 'search' && !strip.solo()) parts.push(windowName(ref.window));
    const label = LIST_TEXT.rowName(parts);
    if (row.label !== label) row.li.setAttribute('aria-label', (row.label = label));
    if (row.setsize !== total) row.li.setAttribute('aria-setsize', String((row.setsize = total)));
    const pos = index + 1;
    if (row.posinset !== pos) row.li.setAttribute('aria-posinset', String((row.posinset = pos)));
    if (mode === 'search') scheduleCut(row);
    return row;
  }

  function windowRange(total: number, r: number, top: number): readonly [number, number] {
    if (total === 0) return [0, 0];
    const inner = Math.max(r, viewHeight() - top - PAD_BOTTOM);
    const visible = Math.ceil(inner / r);
    if (total <= visible + 2 * OVERSCAN) return [0, total];
    const contentTop = Math.max(0, scrollTop - top);
    let start = Math.max(0, Math.floor(contentTop / r) - OVERSCAN);
    let end = Math.min(total, Math.ceil((contentTop + inner) / r) + OVERSCAN);
    if (start === 1) start = 0;
    if (end === total - 1) end = total;
    return [start, end];
  }

  // Keep already-mounted rows attached in order while leaving any in-flight .fading close-fold clone untouched.
  function reconcile(wanted: readonly HTMLLIElement[]): void {
    if (!list.firstElementChild) {
      if (wanted.length) list.append(...wanted);
      return;
    }
    const keep = new Set<Element>(wanted);
    for (let node: Element | null = list.firstElementChild; node;) {
      const next: Element | null = node.nextElementSibling;
      if (!keep.has(node) && !node.classList.contains('fading')) {
        const site = builtAt(refs.get(node))?.site;
        if (site) siteRo.unobserve(site);
        node.remove();
      }
      node = next;
    }
    let cursor = skipFading(list.firstElementChild);
    for (const node of wanted) {
      if (node === cursor) cursor = skipFading(cursor.nextElementSibling);
      else if (moveBefore && node.parentElement === list) moveBefore.call(list, node, cursor);
      else list.insertBefore(node, cursor);
    }
  }

  function syncWindow(force = false): void {
    const total = items.length;
    const r = rowH();
    const top = padTop();
    const [start, end] = windowRange(total, r, top);
    const nextPinned: -1 | 0 | 1 =
      selectedIndex >= 0 && selectedIndex < total ? (selectedIndex < start ? -1 : selectedIndex >= end ? 1 : 0) : 0;
    if (!force && start === winStart && end === winEnd && nextPinned === pinnedPos) return;
    winStart = start;
    winEnd = end;
    pinnedPos = nextPinned;

    const wanted: HTMLLIElement[] = [];
    const pushIndex = (i: number) => {
      const ref = items[i];
      if (ref) wanted.push(prepareRow(ref, i, total).li);
    };
    const pushSpacer = (spacer: HTMLLIElement, count: number) => {
      if (count <= 0) return;
      const h = `${String(count * r)}px`;
      if (spacer.style.height !== h) spacer.style.height = h;
      wanted.push(spacer);
    };
    if (nextPinned === -1) pushIndex(selectedIndex);
    pushSpacer(topSpacer, start - (nextPinned === -1 ? 1 : 0));
    for (let i = start; i < end; i++) pushIndex(i);
    pushSpacer(bottomSpacer, total - end - (nextPinned === 1 ? 1 : 0));
    if (nextPinned === 1) pushIndex(selectedIndex);
    reconcile(wanted);
  }

  function forEachMounted(fn: (ref: RowRef, row: Built) => void): void {
    for (let i = winStart; i < winEnd; i++) {
      const ref = items[i];
      const row = builtAt(ref);
      if (ref && row) fn(ref, row);
    }
    if (pinnedPos !== 0) {
      const ref = items[selectedIndex];
      const row = builtAt(ref);
      if (ref && row) fn(ref, row);
    }
  }

  // Pure index-math vertical reveal matching paint.ts's neighbour rule with zero DOM layout reads (C-HOLD-19).
  function revealTarget(index: number, fromTop: boolean): number {
    const total = items.length;
    if (total === 0) return 0;
    const r = rowH();
    const top = padTop();
    const view = viewHeight();
    const max = Math.max(0, total * r + top + PAD_BOTTOM - view);
    const to = revealOffset(
      top + Math.max(0, index - 1) * r,
      top + (Math.min(total - 1, index + 1) + 1) * r,
      fromTop ? 0 : Math.min(scrollTop, max),
      view,
      top,
      PAD_BOTTOM,
    );
    return Math.max(0, Math.min(max, to));
  }

  function applyScroll(to: number): void {
    if (to === appliedScrollTop) return;
    list.scrollTop = to;
    appliedScrollTop = to;
  }

  const indexOf = (ref: RowRef | null): number => (ref ? items.findIndex((r) => sameRow(r, ref)) : -1);

  // Hold shows the domain on the highlighted row only, telling apart tabs that share a title (C-SRCH-21).
  function mark(next: Built | null): void {
    if (next === selected) return;
    selected?.li.setAttribute('aria-selected', 'false');
    selected = next;
    if (next) {
      next.li.setAttribute('aria-selected', 'true');
      if (mode === 'hold') scheduleCut(next);
      list.setAttribute('aria-activedescendant', next.li.id);
      field.setAttribute('aria-activedescendant', next.li.id);
    } else {
      list.removeAttribute('aria-activedescendant');
      field.removeAttribute('aria-activedescendant');
    }
  }

  function focusIndex(index: number, fromTop: boolean, force: boolean): void {
    selectedIndex = index;
    const to = index >= 0 ? revealTarget(index, fromTop) : fromTop ? 0 : Math.min(scrollTop, maxScroll());
    if (force || to !== scrollTop || (index >= 0 && (index < winStart || index >= winEnd)) || pinnedPos !== 0) {
      scrollTop = to;
      syncWindow(force);
      applyScroll(to);
    }
    const ref = index >= 0 ? items[index] : undefined;
    mark(ref ? rowOf(ref) : null);
  }

  function place(nextItems: readonly RowRef[], selection: RowRef | null, selectionIdx: number, keep: boolean): void {
    items = nextItems;
    const none = items.length === 0;
    panel.classList.toggle('none', none);
    const status = none ? LIST_TEXT.noResults : ''; // C-SRCH-16
    if (empty.textContent !== status) empty.textContent = status;
    focusIndex(selectionIdx >= 0 ? selectionIdx : indexOf(selection), !keep, true);
  }

  // Live copy counts across windows: open rows only, gone ones left out (C-HOLD-33).
  function count(next: readonly RowRef[]): void {
    gone = next;
    copies.clear();
    windows.forEach((w, window) => {
      w.rows.forEach(({ dup }, row) => {
        if (dup !== null && !hasRow(gone, { window, row })) copies.set(dup, (copies.get(dup) ?? 0) + 1);
      });
    });
    copiesGen++;
    forEachMounted((ref, row) => {
      paintExtras(row, dataOf(ref));
    });
  }

  const syncScroll = () => {
    const actual = list.scrollTop;
    appliedScrollTop = actual;
    if (actual === scrollTop) return;
    scrollTop = actual;
    syncWindow();
  };
  list.addEventListener('scroll', syncScroll, { passive: true });

  const listRo = new ResizeObserver((entries) => {
    const box = entries.at(-1)?.borderBoxSize[0];
    if (!box || box.blockSize <= 0) return;
    const nextH = Math.round(box.blockSize);
    const nextW = Math.round(box.inlineSize);
    const prevH = viewHeight();
    const widthChanged = viewW > 0 && nextW !== viewW;
    viewH = nextH;
    viewW = nextW;
    if (widthChanged) {
      widthGen++;
      if (mode === 'search') {
        forEachMounted((_ref, row) => {
          scheduleCut(row);
        });
      } else if (selected) scheduleCut(selected);
    }
    if (nextH !== prevH && items.length > 0) {
      const to = selectedIndex >= 0 ? revealTarget(selectedIndex, false) : Math.min(scrollTop, maxScroll());
      scrollTop = to;
      syncWindow();
      applyScroll(to);
    }
  });
  listRo.observe(list);

  return {
    list,
    empty,
    start(view) {
      ({ windows, closed } = view);
      icons = [...windows, { rows: closed }].map((w) => w.rows.map((r) => r.icon));
      count([]);
    },
    icon(w, r, src) {
      const row = icons[w];
      if (!row || row[r] === src) return;
      row[r] = src;
      const item = built[w]?.[r];
      if (item && item.li.parentElement === list) paintIcon(item, { window: w, row: r }, src);
    },
    faces() {
      if (mode !== 'search') return;
      forEachMounted((ref, row) => {
        paintMarker(row, ref.window);
      });
    },
    setMode(next) {
      mode = next;
      if (next === 'search') {
        results = [];
        query = '';
        resultsPlaced = false;
      }
      list.classList.toggle('search', next === 'search');
    },
    mode: () => mode,
    setGone: count,
    placeWindow(w, order, selection, keep = false) {
      resultsPlaced = false;
      const rows = order ?? windows[w]?.rows.map((_, row) => row) ?? [];
      place(
        rows.map((row) => ({ window: w, row })).filter((ref) => !hasRow(gone, ref)),
        selection,
        -1,
        keep,
      );
    },
    // A new query repaints its marks even when the results stay (C-SRCH-30).
    showResults(next, highlight, text, keep = false) {
      const selection = next[highlight] ?? null;
      const idx = selection ? highlight : -1;
      if (!resultsPlaced || !sameRefs(results, next) || text !== query) {
        results = next;
        query = text;
        resultsPlaced = true;
        place(results, selection, idx, keep);
      } else {
        focusIndex(idx, false, false);
      }
    },
    select(ref) {
      focusIndex(indexOf(ref), false, false);
    },
    scroll(deltaY) {
      list.scrollTop += deltaY;
      syncScroll();
    },
    // Computes closed-row geometry from index * rowH and cached viewport height only while the row is mounted and in
    // view, runs change so the DOM reaches its final state, then returns the fading clone and visible rows to translate
    // from their pre-close positions (C-HOLD-39).
    fold(ref, change) {
      const closedIdx = indexOf(ref);
      const item = builtAt(ref);
      if (closedIdx < winStart || closedIdx >= winEnd || !item || item.li.parentElement !== list) {
        change();
        return null;
      }
      const height = rowH();
      const pad = padTop();
      const top = pad + closedIdx * height;
      const scrollBefore = scrollTop;
      const view = viewHeight();
      if (top + height <= scrollBefore || top >= scrollBefore + view) {
        change();
        return null;
      }
      const ghost = item.li.cloneNode(true) as HTMLLIElement;
      for (const attr of ['id', 'role', 'aria-selected', 'aria-setsize', 'aria-posinset']) ghost.removeAttribute(attr);
      ghost.setAttribute('aria-hidden', 'true');
      ghost.inert = true;
      ghost.classList.add('fading');
      change();
      const scrollAfter = scrollTop;
      const dScroll = scrollAfter - scrollBefore;
      const viewTop = scrollAfter;
      const viewBottom = scrollAfter + viewHeight();
      const moved: { el: HTMLElement; dy: number }[] = [];
      for (let i = winStart; i < winEnd; i++) {
        const y = pad + i * height;
        if (y + height <= viewTop) continue;
        if (y >= viewBottom) break;
        const dy = (y >= top ? height : 0) + dScroll;
        const movedEl = dy !== 0 ? builtAt(items[i])?.li : undefined;
        if (movedEl) moved.push({ el: movedEl, dy });
      }
      ghost.style.top = `${String(top + dScroll)}px`;
      list.prepend(ghost);
      return { ghost, moved };
    },
    // An inert picture of the shown mounted rows or empty state, outside layout over the live one: no ids, references,
    // selection state or row cache of its own.
    picture() {
      const none = panel.classList.contains('none');
      const shown = none ? empty : list;
      const copy = shown.cloneNode(true) as HTMLElement;
      for (const node of [copy, ...copy.querySelectorAll('[id]')]) node.removeAttribute('id');
      copy.removeAttribute('aria-activedescendant');
      copy.removeAttribute('role');
      copy.setAttribute('aria-hidden', 'true');
      copy.inert = true;
      copy.classList.add('copy');
      Object.assign(copy.style, {
        top: `${String(shown.offsetTop)}px`,
        left: `${String(shown.offsetLeft)}px`,
        width: `${String(shown.offsetWidth)}px`,
        height: `${String(shown.offsetHeight)}px`,
      });
      panel.append(copy);
      copy.scrollTop = none ? 0 : scrollTop;
      return copy;
    },
    rowAt(target) {
      const row = target instanceof Element ? target.closest('.row') : null;
      return row ? (refs.get(row) ?? null) : null;
    },
    pageRows() {
      return Math.max(1, Math.floor((viewHeight() - padTop() - PAD_BOTTOM) / rowH()));
    },
    dispose() {
      list.removeEventListener('scroll', syncScroll);
      listRo.disconnect();
      siteRo.disconnect();
    },
  };
}
