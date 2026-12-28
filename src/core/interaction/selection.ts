// Selection within one interaction: the hold cursor, search results and highlight, the close key target and the repair
// after a row goes (04-state-machine 5 Steps, C-HOLD-14). Interaction values in and out; no effects, the snapshot never
// changes. Neither the hold cursor nor a search result is ever a gone row.

import type { HostInput } from '../protocol/index.ts';
import { byRecency, matchTier, titleKey, titleOrder, titleRanks } from '../ranking/index.ts';
import { normalize, words } from '../ranking/text.ts';
import { candidates, rowAt, type Snapshot } from '../snapshot/index.ts';
import { hasRow, listsRows, sameRow, type Cursor, type RowRef, type TabId } from '../types.ts';
import { urlParts } from '../url.ts';
import type { Interaction, SearchState } from './types.ts';

const wrap = (n: number, delta: number, length: number): number => (((n + delta) % length) + length) % length;

// The first of at + delta, at + 2 delta, ... around a ring of length that passes ok; at itself when none does.
function seek(at: number, delta: number, length: number, ok: (n: number) => boolean): number {
  for (let k = 1; k <= length; k++) {
    const n = wrap(at, delta * k, length);
    if (ok(n)) return n;
  }
  return at;
}

// ---- per-snapshot memoized index (immutable for one gesture; GC'd with the snapshot)

interface IndexedRow {
  readonly ref: RowRef;
  readonly rawTitle: string;
  readonly rawUrl: string;
  readonly closed: boolean;
  readonly fullscreen: boolean;
  title: string; // normalized lazily on first non-empty query
  url: string;
  titleRank: number; // equivalence-class rank, populated lazily on first title sort
}

interface SnapIndex {
  ordered: IndexedRow[] | null;
  openRefs: readonly RowRef[] | null;
  openTitleRefs: readonly RowRef[] | null;
  normalized: boolean;
  ranked: boolean;
  defaultOrders: (readonly number[] | undefined)[];
  titleOrders: (readonly number[] | undefined)[];
}

const snapIndex = new WeakMap<Snapshot, SnapIndex>();

function indexOf(s: Snapshot): SnapIndex {
  let idx = snapIndex.get(s);
  if (!idx) {
    idx = {
      ordered: null,
      openRefs: null,
      openTitleRefs: null,
      normalized: false,
      ranked: false,
      defaultOrders: [],
      titleOrders: [],
    };
    snapIndex.set(s, idx);
  }
  return idx;
}

function ensureOrdered(s: Snapshot, idx: SnapIndex): IndexedRow[] {
  if (!idx.ordered) {
    const ordered: IndexedRow[] = [];
    const openRefs: RowRef[] = [];
    for (const c of candidates(s).sort(byRecency)) {
      ordered.push({
        ref: c.ref,
        rawTitle: c.title,
        rawUrl: c.url,
        closed: c.closed,
        fullscreen: c.fullscreen,
        title: '',
        url: '',
        titleRank: 0,
      });
      if (!c.closed) openRefs.push(c.ref);
    }
    idx.ordered = ordered;
    idx.openRefs = openRefs;
  }
  return idx.ordered;
}

function ensureNormalized(ordered: readonly IndexedRow[], idx: SnapIndex): void {
  if (idx.normalized) return;
  for (const row of ordered) {
    row.title = normalize(row.rawTitle);
    row.url = normalize(row.rawUrl);
  }
  idx.normalized = true;
}

function ensureTitleRanks(ordered: readonly IndexedRow[], idx: SnapIndex): void {
  if (idx.ranked) return;
  const ranks = titleRanks(ordered, (row) => titleKey(row.rawTitle, urlParts(row.rawUrl).host));
  for (let k = 0; k < ordered.length; k++) {
    const row = ordered[k];
    const r = ranks[k];
    if (row && r !== undefined) row.titleRank = r;
  }
  idx.ranked = true;
}

// ---- the active order (C-HOLD-29, C-HOLD-31)

// A window's rows in the active order, gone ones included: the frozen tab order, or title order (T-81).
export function shownOrder(i: Pick<Interaction, 'snapshot' | 'sort'>, window: number): readonly number[] {
  const rows = i.snapshot.windows[window]?.rows;
  if (!rows) return [];
  const idx = indexOf(i.snapshot);
  const cache = i.sort === 'title' ? idx.titleOrders : idx.defaultOrders;
  let order = cache[window];
  if (!order) {
    const indices = rows.map((_, row) => row);
    order =
      i.sort === 'title'
        ? titleOrder(indices, (row) => {
            const r = rows[row];
            return r ? titleKey(r.title, urlParts(r.url).host) : '';
          })
        : indices;
    cache[window] = order;
  }
  return order;
}

// ---- search results

function rankSnapshot(i: Pick<Interaction, 'snapshot' | 'gone' | 'sort'>, query: string): readonly RowRef[] {
  const idx = indexOf(i.snapshot);
  const ordered = ensureOrdered(i.snapshot, idx);
  const hasGone = i.gone.length > 0;
  const q = query ? words(query) : [];
  if (!q.length) {
    if (i.sort === 'title') {
      if (!idx.openTitleRefs) {
        ensureTitleRanks(ordered, idx);
        idx.openTitleRefs = ordered
          .filter((row) => !row.closed)
          .sort((a, b) => a.titleRank - b.titleRank)
          .map((row) => row.ref);
      }
      return hasGone ? idx.openTitleRefs.filter((ref) => !hasRow(i.gone, ref)) : idx.openTitleRefs;
    }
    const open = idx.openRefs ?? [];
    return hasGone ? open.filter((ref) => !hasRow(i.gone, ref)) : open;
  }
  ensureNormalized(ordered, idx);
  if (i.sort === 'title') {
    ensureTitleRanks(ordered, idx);
    const hits: { ref: RowRef; t: 0 | 1 | 2; titleRank: number }[] = [];
    for (const row of ordered) {
      if (hasGone && hasRow(i.gone, row.ref)) continue;
      const t = matchTier(q, row.title, row.url, row.fullscreen);
      if (t !== null) hits.push({ ref: row.ref, t, titleRank: row.titleRank });
    }
    hits.sort((a, b) => a.titleRank - b.titleRank || a.t - b.t);
    return hits.map((h) => h.ref);
  }
  const t0: RowRef[] = [];
  const t1: RowRef[] = [];
  const t2: RowRef[] = [];
  for (const row of ordered) {
    if (hasGone && hasRow(i.gone, row.ref)) continue;
    const t = matchTier(q, row.title, row.url, row.fullscreen);
    if (t === 0) t0.push(row.ref);
    else if (t === 1) t1.push(row.ref);
    else if (t === 2) t2.push(row.ref);
  }
  return t1.length || t2.length ? t0.concat(t1, t2) : t0;
}

// Search over every listed row not gone, in the active order, highlighting the given row when it is a result (T-18,
// T-31, T-35, T-55, T-79, T-82, C-SRCH-08, C-SRCH-29).
export function searchOf(i: Pick<Interaction, 'snapshot' | 'gone' | 'sort'>, query: string, highlight: Cursor | null) {
  const results = rankSnapshot(i, query);
  return { query, results, highlight: Math.max(0, highlight ? results.findIndex((r) => sameRow(r, highlight)) : 0) };
}

// The highlighted result; none with no results (T-38, T-40, C-SRCH-26).
export const highlightOf = (search: SearchState): RowRef | undefined => search.results[search.highlight];

// ---- hold cursor: every move returns a new value except a window step that changes nothing (T-25)

// Whether a row of this window still shows: rows closed with the close key leave the hold list (C-HOLD-14).
const visible = (i: Interaction, window: number) => (row: number) => !hasRow(i.gone, { window, row });

// The source window's current row, which the close key never closes (C-SRCH-25).
const home = (i: Interaction): Cursor => ({ window: 0, row: i.snapshot.windows[0]?.current ?? 0 });

// The first row not gone from row, delta steps at a time along the window's active order, wrapping; row itself when
// none is.
function seekRow(i: Interaction, window: number, row: number, delta: number): number {
  const order = shownOrder(i, window);
  const shows = visible(i, window);
  return order[seek(order.indexOf(row), delta, order.length, (n) => shows(order[n] ?? row))] ?? row;
}

// Within the shown window in its visible order; an arrow here ends history stepping for the hold (D6).
const moveCursor = (i: Interaction, delta: number): Interaction => {
  const { window } = i.cursor;
  return { ...i, history: false, cursor: { window, row: seekRow(i, window, i.cursor.row, delta) } };
};

// Shortcut presses: in history, one step along the global stack from the highlighted row, the shown window following
// (D1, D4); else as an arrow.
export const stepCursor = (i: Interaction, delta: number): Interaction => {
  const { stack } = i.snapshot;
  if (!i.history || !stack) return moveCursor(i, delta);
  const at = stack.findIndex((c) => sameRow(c, i.cursor));
  const shows = (n: number) => stack[n] !== undefined && !hasRow(i.gone, stack[n]);
  return { ...i, cursor: stack[seek(at, delta, stack.length, shows)] ?? i.cursor };
};

// Shown window steps past windows whose rows are all gone, row = its current row, else its first row not gone (T-24),
// ending history stepping (D6); with one window shown nothing moves (T-25, C-WIN-10).
function stepWindow(i: Interaction, delta: number): Interaction {
  const { windows } = i.snapshot;
  const window = seek(i.cursor.window, delta, windows.length, (w) => listsRows(windows, i.gone, w));
  if (window === i.cursor.window) return i.history ? { ...i, history: false } : i;
  const current = windows[window]?.current ?? 0;
  const row = visible(i, window)(current) ? current : seekRow(i, window, current, 1);
  return { ...i, history: false, cursor: { window, row } };
}

type Jump = Extract<HostInput, { kind: 'jump' | 'page' }>;

// Home, End and the page keys: the first or last index, or at plus or minus rows, clamped to 0..last without
// wrapping (T-77, T-84).
const jumpIndex = (at: number, input: Jump, last: number): number =>
  Math.max(0, Math.min(input.kind === 'page' ? at + input.delta * input.rows : input.to === 'first' ? 0 : last, last));

// Within the shown window's rows not gone, in the active order; it ends history stepping as an arrow does (T-84).
function jumpCursor(i: Interaction, input: Jump): Interaction {
  const { window, row } = i.cursor;
  const order = shownOrder(i, window).filter(visible(i, window));
  const to = order[jumpIndex(order.indexOf(row), input, order.length - 1)] ?? row;
  return { ...i, history: false, cursor: { window, row: to } };
}

type HoldMove = Extract<HostInput, { kind: 'step' | 'move' | 'window' | 'jump' | 'page' }>;
const HOLD_MOVES: ReadonlySet<HostInput['kind']> = new Set(['step', 'move', 'window', 'jump', 'page']);
export const isHoldMove = (input: HostInput): input is HoldMove => HOLD_MOVES.has(input.kind);

export function holdMove(i: Interaction, input: HoldMove): Interaction {
  if (input.kind === 'step') return stepCursor(i, input.delta);
  if (input.kind === 'move') return moveCursor(i, input.delta);
  return input.kind === 'window' ? stepWindow(i, input.delta) : jumpCursor(i, input);
}

// ---- search highlight: i itself with no results, else a new value (T-40, T-77)

// A press, or a step or move: highlight ±1, wrapping (T-36, T-37).
export const moveHighlight = (i: Interaction, delta: number): Interaction => {
  const { search } = i;
  if (!search?.results.length) return i;
  return { ...i, search: { ...search, highlight: wrap(search.highlight, delta, search.results.length) } };
};

type SearchMove = Extract<HostInput, { kind: 'step' | 'move' | 'jump' | 'page' }>;

// Step and move wrap (T-36); Home, End and the page keys clamp to the results without wrapping (T-77).
export function searchMove(i: Interaction, input: SearchMove): Interaction {
  if (input.kind === 'step' || input.kind === 'move') return moveHighlight(i, input.delta);
  const { search } = i;
  if (!search?.results.length) return i;
  return { ...i, search: { ...search, highlight: jumpIndex(search.highlight, input, search.results.length - 1) } };
}

// Back to hold: the query goes and history stays (04 5 Steps); the highlighted tab stays when the shown window lists
// it, else the initial cursor, or the current tab once that row is gone (T-67).
export function unlatched(i: Interaction, search: SearchState): Interaction {
  const target = highlightOf(search);
  const cursor = target?.window === i.cursor.window ? target : i.snapshot.initial;
  return { ...i, search: null, cursor: hasRow(i.gone, cursor) ? home(i) : cursor };
}

// ---- the close key

// An open tab other than the source and not gone (T-74 to T-76). A recently closed row has no rowAt, so it never
// closes and never goes (03 4.6).
function closableTab(i: Interaction, ref: RowRef | undefined): TabId | null {
  const row = ref && !hasRow(i.gone, ref) ? rowAt(i.snapshot, ref) : undefined;
  return row && row.tabId !== i.source.tabId ? row.tabId : null;
}

// The highlighted row when it can be closed (T-74, T-75); else null (T-76).
export function closable(i: Interaction): { ref: RowRef; tabId: TabId } | null {
  const ref = i.search ? highlightOf(i.search) : i.cursor;
  const tabId = closableTab(i, ref);
  return ref && tabId !== null ? { ref, tabId } : null;
}

// The first index from at down the order whose item passes ok, else the last above it, else -1.
function nearest(length: number, at: number, ok: (n: number) => boolean): number {
  for (let n = Math.max(at, 0); n < length; n++) if (ok(n)) return n;
  for (let n = Math.min(at, length) - 1; n >= 0; n--) if (ok(n)) return n;
  return -1;
}

// The selection on the nearest row the close key can close: the first from where it stands down the order, else the
// last above it; i itself when there is none (T-74 to T-76, C-SRCH-25).
export function toClosable(i: Interaction): Interaction {
  if (i.search) {
    const { search } = i;
    const hit = nearest(search.results.length, search.highlight, (n) => closableTab(i, search.results[n]) !== null);
    return hit < 0 || hit === search.highlight ? i : { ...i, search: { ...search, highlight: hit } };
  }
  const { window, row } = i.cursor;
  const order = shownOrder(i, window);
  const hit = nearest(order.length, order.indexOf(row), (n) => {
    const r = order[n];
    return r !== undefined && closableTab(i, { window, row: r }) !== null;
  });
  const next = hit < 0 ? undefined : order[hit];
  return next === undefined || next === row ? i : { ...i, cursor: { window, row: next } };
}

// T-81 to T-83: the other order, which ends history stepping as an arrow does (C-WIN-06). Search ranks its query again
// and highlights the first result (C-SRCH-29); hold highlights the shown window's first row in the new order
// (C-HOLD-29).
export function toggleSort(i: Interaction): Interaction {
  const next: Interaction = { ...i, sort: i.sort === 'title' ? 'default' : 'title', history: false };
  if (next.search) return { ...next, search: searchOf(next, next.search.query, null) };
  const { window, row } = next.cursor;
  return { ...next, cursor: { window, row: shownOrder(next, window).find(visible(next, window)) ?? row } };
}

// The only way a row goes: it leaves the list and the selection lands safely, then moves to the nearest closable row
// in the same value (T-74, T-75). In hold, emptying a window falls back to window 0's source tab without skipping it
// in the same step (C-HOLD-14, C-SRCH-25).
export function withGone(i: Interaction, ref: RowRef): Interaction {
  const next: Interaction = { ...i, gone: [...i.gone, ref] };
  if (next.search) {
    const results = next.search.results.filter((r) => !sameRow(r, ref));
    const highlight = Math.max(0, Math.min(next.search.highlight, results.length - 1));
    return toClosable({ ...next, search: { ...next.search, results, highlight } });
  }
  const landed = toClosable(next);
  return hasRow(landed.gone, landed.cursor) ? { ...landed, cursor: home(landed) } : landed;
}
