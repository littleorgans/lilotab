// Chrome's key tokens that are not a letter or digit, and modifier helpers used by hosts and parsers (05-events 2.4, 4.9).
// Letters and digits stand for themselves in every form.

import type { Binding } from './messages.ts';

// Modifiers in contract display order, primary first (C-KEY-01 to C-KEY-03).
export const MODIFIERS = ['meta', 'ctrl', 'alt', 'shift'] as const;

interface NamedKey {
  key: string; // KeyboardEvent key
  code: string; // KeyboardEvent code
}

export const NAMED_KEYS: Readonly<Record<string, NamedKey>> = {
  Comma: { key: ',', code: 'Comma' },
  Period: { key: '.', code: 'Period' },
  Space: { key: ' ', code: 'Space' },
  Home: { key: 'Home', code: 'Home' },
  End: { key: 'End', code: 'End' },
  PageUp: { key: 'PageUp', code: 'PageUp' },
  PageDown: { key: 'PageDown', code: 'PageDown' },
  Insert: { key: 'Insert', code: 'Insert' },
  Delete: { key: 'Delete', code: 'Delete' },
  Up: { key: 'ArrowUp', code: 'ArrowUp' },
  Down: { key: 'ArrowDown', code: 'ArrowDown' },
  Left: { key: 'ArrowLeft', code: 'ArrowLeft' },
  Right: { key: 'ArrowRight', code: 'ArrowRight' },
};

// Primary modifier: Cmd, else Ctrl (MacCtrl on macOS), else Alt (C-KEY-03).
export const heldOf = (m: Binding['mods']): Binding['held'] | null =>
  m.meta ? 'meta' : m.ctrl ? 'ctrl' : m.alt ? 'alt' : null;
