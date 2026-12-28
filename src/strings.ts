// English user facing strings shared by the manifest, hosts and pages (01-overview, C-PERF-02).

import { displayName as NAME } from '../package.json';
import type { Age, CloseKeyKind, SortName } from './core/index.ts';

// Held key names, as the contract writes them (C-KEY-03).
export const KEY_NAMES = { meta: 'Cmd', ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift' } as const;

// Platform modifier names: Cmd / Ctrl+Cmd on macOS, Ctrl / Ctrl+Alt elsewhere (C-SRCH-25, C-SRCH-26, C-SET-21).
export const platformKeys = (mac: boolean) => ({
  mod: mac ? KEY_NAMES.meta : KEY_NAMES.ctrl,
  chord: `${KEY_NAMES.ctrl}+${mac ? KEY_NAMES.meta : KEY_NAMES.alt}`,
  held: mac ? KEY_NAMES.meta : KEY_NAMES.alt,
});

// The close key label for the hint line (C-HOLD-38, C-SRCH-25).
export function closeKeyText(kind: CloseKeyKind, mac: boolean): string {
  if (kind === 'letter') return 'X';
  const { mod, chord } = platformKeys(mac);
  return kind === 'platform' ? `${mod}+X` : `${chord}+W`;
}

// The Tab order setting's value names, which the list's sort notice names too (C-SET-05, C-HOLD-30).
export const TAB_ORDER_NAMES = { recent: 'Recent', window: 'Window order' } as const;

export const PRODUCT = NAME; // package.json is the one home of the product name

// The switch command's description on the shortcuts page.
export const COMMAND_TEXT = 'Switch to the last used tab; hold for the tab list';
export const SEARCH_COMMAND_TEXT = 'Search all your tabs'; // C-KEY-12

const tabCount = (n: number) => (n === 1 ? '1 tab' : `${String(n)} tabs`);
const winCount = (n: number) => (n === 1 ? '1 window' : `${String(n)} windows`);

const AGE_WORDS = { m: 'minute', h: 'hour', d: 'day', w: 'week' } as const;

// The list view, in both hosts.
export const LIST_TEXT = {
  untitled: 'Untitled', // C-HOLD-17
  noResults: 'No matching tabs', // C-SRCH-16
  search: 'Search tabs', // C-SRCH-02, the field's name
  searchIn: (n: number) => `Search ${tabCount(n)}`, // the field's placeholder: the tabs still listed
  tabs: 'Tabs', // the listbox name (C-A11Y-01)
  windows: 'Windows', // the strip's tab list name (C-A11Y-01)
  thisWindow: 'This window', // the source window (C-SRCH-07)
  window: (n: number) => `Window ${String(n)}`,
  tabCount, // a strip cell's name: "Window 3, 13 tabs" (C-WIN-17)
  pinned: 'Pinned', // C-A11Y-02
  sleeping: 'Sleeping', // a discarded tab, which reloads on switching (C-A11Y-02)
  audible: 'Playing sound', // C-HOLD-25, named right after the title (C-A11Y-02)
  fullscreen: 'Fullscreen', // C-WIN-18, named after Playing sound (C-A11Y-02)
  rowName: (parts: readonly string[]) => parts.join(', '), // title, sound, pinned state, window; a row's copies and age (C-A11Y-02)
  notCopied: 'Could not copy', // C-SRCH-26
  closed: 'Recently closed', // a recently closed row's accessible name (C-SRCH-27)
  closeHint: (key: string) => `${key} closes the tab`, // the hint line (C-HOLD-38)
  kept: (key: string) => `Enter switches, ${key} closes the tab, Esc closes the list`, // kept list hint (C-TAP-12, C-HOLD-38)
  keptShort: (key: string) => `Enter, ${key} closes, Esc`, // compact kept list hint for Large and narrow panels (C-TAP-12, C-HOLD-38)
  windowSummary: (y: number, n: number) => `${winCount(y)} · ${tabCount(n)}`, // search and solo footer counter (C-HOLD-38)
  windowPosition: (x: number, y: number, n: number) =>
    y > 1 ? `${String(x)} / ${String(y)} windows · ${tabCount(n)}` : `${winCount(y)} · ${tabCount(n)}`, // hold footer counter (C-HOLD-38)
  // The active order's name (C-HOLD-30); the default orders are the Tab order setting's names.
  sort: { ...TAB_ORDER_NAMES, best: 'Best match', title: 'Title' } satisfies Record<SortName, string>,
  sorted: (name: string) => `Sorted by ${name}`, // the notice on a sort toggle
  copies: (n: number) => `${String(n)}x`, // the duplicate mark (C-HOLD-33)
  copiesName: (n: number) => `${String(n)} copies`,
  // 4m, 3h, 6d, 3w, and 4w+ at the cap (C-HOLD-32)
  age: ({ n, unit }: Age, capped: boolean) => `${String(n)}${unit}${capped ? '+' : ''}`,
  ageName: ({ n, unit }: Age, capped: boolean) =>
    `${capped ? 'over ' : ''}${String(n)} ${AGE_WORDS[unit]}${n === 1 ? '' : 's'} ago`,
} as const;
