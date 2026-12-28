// Key classification and host sensor rules, run inside hosts (04-state-machine 7, 03-components 4.9).
// Hosts read keys and paint; these rules decide what each trusted event means and whether the page may see it.

import {
  NAMED_KEYS,
  PAGE_MAX,
  QUERY_MAX,
  fitText,
  type Binding,
  type HostInput,
  type HostMode,
  type StartView,
} from '../protocol/index.ts';

export interface KeyFacts {
  type: 'keydown' | 'keyup' | 'pointermove' | 'pointerdown';
  key: string;
  code: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  trusted: boolean;
  composing: boolean;
  repeat: boolean;
}

// binding null (toolbar search only): no key is the held letter or its Shift form (C-POP-09). origin: the start view's
// mode; a list that started in search (toolbar) has no hold mode to go back to. open survives a search latch (T-68,
// T-80); onRelease distinguishes a kept list (C-TAP-12).
// field: whether the focused search field holds text (K-11, K-30) and a selection (K-14, K-34); null without it.
// mac: the close and copy keys' modifiers (K-33, K-34). pageRows: the whole rows the list shows (K-32).
export interface KeyContext {
  binding: Binding | null;
  mode: HostMode;
  origin: HostMode;
  open: boolean;
  onRelease: StartView['onRelease'];
  field: { text: boolean; selected: boolean } | null;
  mac: boolean;
  pageRows: number;
}

// copy: the host copies the painted row's address, or its title and address, in the key handler (K-34).
export type CopyKind = 'url' | 'titleUrl';
// Which close key to show in the list hint (C-HOLD-38): X in hold, Cmd+X / Ctrl+X in search, or Ctrl+Cmd+W /
// Ctrl+Alt+W when the shortcut's own letter is X.
export type CloseKeyKind = 'letter' | 'platform' | 'chord';
export interface Classified {
  input: HostInput | null;
  swallow: boolean;
  copy?: CopyKind;
}

export const HELD_KEY: Readonly<Record<Binding['held'], string>> = { meta: 'Meta', ctrl: 'Control', alt: 'Alt' };

const PRINTABLE = /^[A-Za-z0-9]$/;

// The produced character decides when it is a plain letter or digit; otherwise (Alt on macOS changes it, a
// non Latin layout) the physical code does. Layouts beyond US are a round 3 check (05-events 10).
function isToken(f: KeyFacts, token: string): boolean {
  const named = NAMED_KEYS[token];
  if (named) return f.key === named.key || f.code === named.code;
  if (PRINTABLE.test(f.key)) return f.key.toUpperCase() === token;
  return f.code === (/^\d$/.test(token) ? `Digit${token}` : `Key${token}`);
}

const isHeld = (f: KeyFacts, b: Binding | null): b is Binding => b !== null && f[b.held];

const sameMods = (f: KeyFacts, m: Binding['mods']) =>
  f.meta === m.meta && f.ctrl === m.ctrl && f.alt === m.alt && f.shift === m.shift;

// Held letter with the binding's exact modifiers steps down (K-04, K-12); its Shift form steps up only when Shift
// is not part of the shortcut (K-05, C-KEY-05).
function letterMove(f: KeyFacts, b: Binding | null): 1 | -1 | null {
  if (!isHeld(f, b) || !isToken(f, b.key)) return null;
  if (sameMods(f, b.mods)) return 1;
  return !b.mods.shift && sameMods(f, { ...b.mods, shift: true }) ? -1 : null;
}

const ARROWS: Readonly<Record<string, 1 | -1>> = { ArrowDown: 1, ArrowUp: -1 };
const SIDES: Readonly<Record<string, 1 | -1>> = { ArrowRight: 1, ArrowLeft: -1 };

const send = (input: HostInput | null, swallow: boolean): Classified => ({ input, swallow });
const NOTHING = send(null, false);

// The close key chord with a letter: Ctrl+Cmd on macOS; elsewhere Ctrl+Alt, only when the produced key is the letter,
// so an AltGr layout keeps the character it types (K-33, K-34, C-SRCH-25, C-SRCH-26).
const isChord = (f: KeyFacts, mac: boolean, letter: string, shift: boolean): boolean =>
  sameMods(f, { meta: mac, ctrl: true, alt: !mac, shift }) &&
  (mac ? isToken(f, letter) : f.key.toUpperCase() === letter);

const xCloses = (b: Binding | null): boolean => b?.key !== 'X';

// The close key to name in the list hint (C-HOLD-38, C-SRCH-25).
export function closeKeyKind(binding: Binding | null, mode: HostMode): CloseKeyKind {
  if (!xCloses(binding)) return 'chord';
  return mode === 'hold' ? 'letter' : 'platform';
}

// A list letter key (S for sort, X for close): held in closed hold and held or not in an open list (K-35, K-36, K-38);
// in search held plus letter, or the platform chord Cmd+letter on macOS and Ctrl+letter elsewhere, whatever the binding
// (K-37, K-38, C-POP-09). Off macOS search takes only a produced letter, so an AltGr character still types (K-33).
function isListKey(f: KeyFacts, c: KeyContext, letter: string): boolean {
  if (c.mode === 'hold') return isToken(f, letter);
  const match = c.mac ? isToken(f, letter) : f.key.toUpperCase() === letter;
  return match && (isHeld(f, c.binding) || sameMods(f, { meta: c.mac, ctrl: !c.mac, alt: false, shift: false }));
}

// K-33, K-38: Ctrl+Cmd+W (Ctrl+Alt+W elsewhere), or X unless the shortcut's letter is X or search text is selected.
const isCloseKey = (f: KeyFacts, c: KeyContext): boolean =>
  isChord(f, c.mac, 'W', false) || (xCloses(c.binding) && !c.field?.selected && isListKey(f, c, 'X'));

// Cmd+C or Ctrl+Cmd+C, with Shift for the title too; Ctrl+C or Ctrl+Alt+C off macOS (K-34, C-SRCH-26).
function copyKind(f: KeyFacts, mac: boolean): CopyKind | null {
  const plain = sameMods(f, { meta: mac, ctrl: !mac, alt: false, shift: f.shift }) && isToken(f, 'C');
  if (!plain && !isChord(f, mac, 'C', f.shift)) return null;
  return f.shift ? 'titleUrl' : 'url';
}

const ENDS = [
  ['Home', 'first'],
  ['End', 'last'],
] as const;
const PAGES = [
  ['PageDown', 1],
  ['PageUp', -1],
] as const;
const tokenIn = <T>(f: KeyFacts, table: readonly (readonly [string, T])[]): T | undefined =>
  table.find(([token]) => isToken(f, token))?.[1];

// Home, End and the page keys, a page being the whole rows the list shows; search and the shown hold list (K-31, K-32).
function endsOrPage(f: KeyFacts, c: KeyContext): HostInput | null {
  const to = tokenIn(f, ENDS);
  if (to) return { kind: 'jump', to };
  const delta = tokenIn(f, PAGES);
  return delta ? { kind: 'page', delta, rows: Math.min(Math.max(c.pageRows, 1), PAGE_MAX) } : null;
}

// A keydown in hold, open or not. Cancel comes first, so Esc and Backspace still cancel after a missed release; only
// closed hold reads a key without the held key as that release. letterMove comes before the close and copy keys and
// F, also for a binding whose letter is W, C or F; the sort key follows F, so a binding whose letter is S steps. The
// open list is latched like search: no key is a release, and the list keeps every key (C-TAP-11).
function classifyHoldKeydown(f: KeyFacts, c: KeyContext): Classified {
  const { binding: b, open } = c;
  if (f.key === 'Escape' || f.key === 'Backspace') return send({ kind: 'cancel', cause: 'key' }, true); // K-02, K-27
  if (!open && !isHeld(f, b)) return send({ kind: 'release', inferred: true }, false); // K-03
  const step = letterMove(f, b);
  if (step) return send({ kind: 'step', delta: step }, true); // K-04, K-05, K-23
  const arrow = ARROWS[f.key];
  if (arrow) return send({ kind: 'move', delta: arrow }, true); // K-04, K-05, K-23
  const side = SIDES[f.key];
  if (side) return send({ kind: 'window', delta: side }, true); // K-06, K-24, swallowed even with one window
  const end = f.composing ? null : endsOrPage(f, c);
  if (end) return send(end, true); // K-31, K-32: no composition active
  if (isCloseKey(f, c)) return send(f.repeat ? null : { kind: 'close' }, true); // K-33, K-38
  const copy = copyKind(f, c.mac);
  if (copy) return { input: { kind: 'activity' }, swallow: true, copy }; // K-34
  if (open && f.key === 'Enter') return send({ kind: 'enter' }, true); // K-25
  // K-07, K-26; a held down F toggles once
  if (isToken(f, 'F')) return send(f.repeat ? null : { kind: 'latchSearch' }, true);
  if (isListKey(f, c, 'S')) return send(f.repeat ? null : { kind: 'sort' }, true); // K-35, K-36, a repeat swallowed
  return send({ kind: 'activity' }, open); // K-08; K-29, Tab included: focus stays on the list
}

function classifyHold(f: KeyFacts, c: KeyContext): Classified {
  const b = c.binding;
  const held = isHeld(f, b);
  if (f.type === 'pointermove' || f.type === 'pointerdown') {
    return send(held ? { kind: 'activity' } : { kind: 'release', inferred: true }, false); // K-08, K-03
  }
  if (f.type === 'keyup') {
    if (b && f.key === HELD_KEY[b.held]) return send({ kind: 'release', inferred: false }, false); // K-01
    return held ? send({ kind: 'activity' }, false) : NOTHING;
  }
  return classifyHoldKeydown(f, c);
}

function classifyOpen(f: KeyFacts, c: KeyContext): Classified {
  if (f.type !== 'keydown') return NOTHING; // K-28; the host swallows a keyup whose keydown it swallowed
  return classifyHoldKeydown(f, c);
}

// Esc with text clears the field (K-30) or closes a kept list (C-TAP-12). Shift with Home, End or a page key
// selects in the field, and the copy key with text selected copies it (K-14).
function classifySearch(f: KeyFacts, c: KeyContext): Classified {
  const b = c.binding;
  if (f.type !== 'keydown' || f.composing) return NOTHING; // K-14, K-18; K-20 reports presses at keyup
  if (f.key === 'Enter') return send({ kind: 'enter' }, true); // K-10
  if (f.key === 'Escape') {
    const clear = c.field?.text && !(c.onRelease === 'keep' && c.open);
    return send(clear ? { kind: 'query', text: '' } : { kind: 'cancel', cause: 'key' }, true); // K-30, K-11
  }
  const step = ARROWS[f.key] ?? letterMove(f, b);
  if (step) return send({ kind: 'move', delta: step }, true); // K-12
  if (isHeld(f, b) && isToken(f, 'F')) {
    return send(c.origin === 'hold' && !f.repeat ? { kind: 'leaveSearch' } : null, true); // K-22, else K-14
  }
  const end = f.shift ? null : endsOrPage(f, c);
  if (end) return send(end, true); // K-31, K-32
  if (isCloseKey(f, c)) return send(f.repeat ? null : { kind: 'close' }, true); // K-33, K-38
  const copy = c.field?.selected ? null : copyKind(f, c.mac);
  if (copy) return { input: null, swallow: true, copy }; // K-34; K-20 reports the press
  if (isListKey(f, c, 'S')) return send(f.repeat ? null : { kind: 'sort' }, true); // K-37, so Option+S types no ß
  return NOTHING; // editing keys belong to the field (C-SRCH-15)
}

// Untrusted events never mean anything (K-16, C-SEC-01).
export function classify(f: KeyFacts, c: KeyContext): Classified {
  if (!f.trusted) return NOTHING;
  if (c.mode === 'search') return classifySearch(f, c);
  return c.open ? classifyOpen(f, c) : classifyHold(f, c);
}

// The full text, only when it changed and no composition is active (K-09, K-19, C-SRCH-11).
export function queryInput(value: string, lastSent: string, composing: boolean): HostInput | null {
  const text = fitText(value, QUERY_MAX);
  return composing || text === lastSent ? null : { kind: 'query', text };
}

// K-20: codes of search key presses seen at keydown that have sent nothing yet.
export type Presses = ReadonlySet<string>;
export const NO_PRESSES: Presses = new Set();

// Call with each trusted search key event and what classify sent for it; a query sent meanwhile resets to NO_PRESSES.
export function trackPress(
  p: Presses,
  f: KeyFacts,
  sent: HostInput | null,
): { presses: Presses; input: HostInput | null } {
  if (f.type === 'keydown') {
    const next = new Set(p);
    if (sent) next.delete(f.code);
    else next.add(f.code);
    return { presses: next, input: null };
  }
  if (f.type === 'keyup' && p.has(f.code)) {
    const next = new Set(p);
    next.delete(f.code);
    return { presses: next, input: { kind: 'activity' } };
  }
  return { presses: p, input: null };
}
