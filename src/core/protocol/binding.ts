// The shortcut parser: commands.getAll's shortcut string, in both forms, into a Binding (05-events 2.4, 4.9).

import { heldOf } from './keys.ts';
import type { Binding } from './messages.ts';

type Mods = Binding['mods'];

const NAMED: Readonly<Record<string, keyof Mods>> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  macctrl: 'ctrl',
  alt: 'alt',
  option: 'alt',
  shift: 'shift',
  command: 'meta',
  cmd: 'meta',
  search: 'meta',
};

const SYMBOLS: Readonly<Record<string, keyof Mods>> = { '⌃': 'ctrl', '⌥': 'alt', '⇧': 'shift', '⌘': 'meta' };

// macOS symbol forms in a commands.getAll shortcut back to Chrome's key token.
const SYMBOL_TOKENS: Readonly<Record<string, string>> = {
  ',': 'Comma',
  '.': 'Period',
  ' ': 'Space',
  '↖': 'Home',
  '↘': 'End',
  '⇞': 'PageUp',
  '⇟': 'PageDown',
  '⌦': 'Delete',
  '↑': 'Up',
  '↓': 'Down',
  '←': 'Left',
  '→': 'Right',
};

// Contract display form when it is not Chrome's key token (C-KEY-01).
const KEY_TEXT: Readonly<Record<string, string>> = { Comma: ',', Period: '.' };

// A shortcut's key part, in either form, as Chrome's key token.
export const keyToken = (key: string): string => SYMBOL_TOKENS[key] ?? (key.length === 1 ? key.toUpperCase() : key);

// A key token in the contract display form: "," for Comma, "." for Period, otherwise the token itself.
export const keyText = (token: string): string => KEY_TEXT[token] ?? token;

// "Ctrl+Shift+E" or the macOS symbol form "⇧⌘E"; null when empty or without Cmd, Ctrl or Alt (C-KEY-11).
export function parseBinding(shortcut: string): Binding | null {
  const s = shortcut.trim();
  if (!s) return null;
  const mods: Mods = { meta: false, ctrl: false, alt: false, shift: false };
  let key: string;
  if (s.length > 1 && s.includes('+')) {
    const parts = s.split('+').map((p) => p.trim());
    key = parts.pop() ?? '';
    for (const part of parts) {
      const mod = NAMED[part.toLowerCase()];
      if (!mod) return null;
      mods[mod] = true;
    }
  } else {
    let i = 0;
    for (let mod = SYMBOLS[s.charAt(i)]; mod; mod = SYMBOLS[s.charAt(++i)]) mods[mod] = true;
    key = s.slice(i);
  }
  const held = heldOf(mods);
  return key && held ? { held, mods, key: keyToken(key) } : null;
}
