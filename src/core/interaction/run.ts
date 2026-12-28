// One step's working state and the helpers every row shares: ids, recents updates, timers, frames and the exits.

import type { Frame, SortName, StartView } from '../protocol/index.ts';
import { words } from '../ranking/text.ts';
import { project, record, sameEnvelope, type Recents } from '../recents/index.ts';
import { copyText, iconKeys, listView, rowOf } from '../snapshot/index.ts';
import { diagnostic, hasRow, type Millis, type RequestId, type RowRef } from '../types.ts';
import { highlightOf, shownOrder } from './selection.ts';
import { HOLD_IDLE_MS, SEARCH_IDLE_MS, type Effect, type Interaction, type Model, type TimerKind } from './types.ts';

// Mutable only inside one step; step returns its final values.
export interface Run {
  model: Model;
  effects: Effect[];
}

export function emit(run: Run, ...effects: Effect[]): void {
  run.effects.push(...effects);
}

export function nextId(run: Run): string {
  const counter = run.model.counter + 1;
  run.model = { ...run.model, counter };
  return `${run.model.boot}:${String(counter)}`;
}

export function setInteraction(run: Run, i: Interaction | null): void {
  run.model = { ...run.model, interaction: i };
}

// One checkpoint per change to the projected envelope (03 5.4); clear always answers its request (T-50).
export function setRecents(run: Run, next: Recents, reply: RequestId | null = null): void {
  const prev = run.model.recents;
  run.model = { ...run.model, recents: next };
  if (next === prev && reply === null) return;
  const envelope = project(next);
  if (reply !== null || !sameEnvelope(project(prev), envelope)) emit(run, { kind: 'checkpoint', envelope, reply });
}

export const TIMER_KINDS: readonly TimerKind[] = ['dwell', 'hostDeadline', 'idle'];

export function startTimer(run: Run, i: Interaction, timer: TimerKind, due: Millis): Interaction {
  emit(run, { kind: 'startTimer', id: i.id, timer, due });
  return { ...i, due: { ...i.due, [timer]: due } };
}

export function cancelTimer(run: Run, i: Interaction, timer: TimerKind): Interaction {
  if (i.due[timer] === null) return i;
  emit(run, { kind: 'cancelTimer', id: i.id, timer });
  return { ...i, due: { ...i.due, [timer]: null } };
}

// The default order's name: Best match with a word in the query, else Recent, since tab order never applies to search
// (C-SET-05); in hold the frozen tab order (C-HOLD-30).
function sortName(i: Interaction): SortName {
  if (i.sort === 'title') return 'title';
  if (!i.search) return i.snapshot.tabOrder;
  return i.search.query && words(i.search.query).length ? 'best' : 'recent';
}

// copy is the highlighted row's, and none while the hold list is hidden: a quick tap puts no address in the page
// (C-SRCH-26, C-HOLD-20). A hold frame names the shown window's title order; the host only paints it (C-HOLD-29).
export function frameOf(i: Interaction, visible: boolean): Frame {
  const sort = sortName(i);
  if (i.search) {
    const target = highlightOf(i.search);
    return { mode: 'search', ...i.search, copy: target ? copyText(i.snapshot, target) : null, sort, gone: i.gone };
  }
  const { cursor } = i;
  const copy = visible ? copyText(i.snapshot, cursor) : null;
  const order = i.sort === 'title' ? shownOrder(i, cursor.window) : null;
  return {
    mode: 'hold',
    visible,
    open: i.open,
    window: cursor.window,
    row: cursor.row,
    gone: i.gone,
    copy,
    sort,
    order,
  };
}

export const startView = (i: Interaction): StartView => ({
  mode: i.search ? 'search' : 'hold',
  binding: i.binding,
  quickTap: i.quickTap,
  onRelease: i.onRelease,
  look: i.look,
  view: listView(i.snapshot),
  // Open tab list has no dwell: deliver visible state on start instead of waiting for a ready -> show round-trip.
  frame: frameOf(i, !i.search && i.quickTap === 'list'),
});

// Publish a live change: start or restart idle with the mode's length, 5 min for search and the open list (04 4.1,
// T-68), replace the interaction, then render its visible frame when paint asks. An ordinary popup hold runs no idle
// and clears one left from search (C-HOLD-13, T-67). Rows that only restart idle (T-26, T-40, T-42, T-61, T-66) pass
// paint false; so does T-25, except that with history stepping on it ends it and redraws once, an identical frame (D9).
export function publish(run: Run, i: Interaction, at: Millis, paint: boolean): void {
  const timed = i.search || i.open;
  const next =
    timed || i.attempt.host !== 'popup'
      ? startTimer(run, i, 'idle', at + (timed ? SEARCH_IDLE_MS : HOLD_IDLE_MS))
      : cancelTimer(run, i, 'idle');
  setInteraction(run, next);
  if (paint) emit(run, { kind: 'render', attempt: next.attempt.id, frame: frameOf(next, true) });
}

export function loadIcons(run: Run, i: Interaction): void {
  emit(run, { kind: 'loadIcons', attempt: i.attempt.id, keys: iconKeys(i.snapshot) });
}

// ---- exits (04 4.3): cancel every live due, close the host once, clear the slot, in one step

function close(run: Run, i: Interaction, outcome: 'commit' | 'cancel'): void {
  let next = i;
  for (const timer of TIMER_KINDS) next = cancelTimer(run, next, timer);
  emit(run, { kind: 'closeHost', attempt: i.attempt.id, outcome });
  setInteraction(run, null);
}

// T-49
export function cancel(run: Run, i: Interaction): void {
  close(run, i, 'cancel');
}

// T-47: the source tab switches nothing. T-59: closed or moved meanwhile, nothing switches. T-48: activate and record.
// T-78: a recently closed row reopens, with no activation and no recents write.
export function commit(run: Run, i: Interaction, target: RowRef): void {
  close(run, i, 'commit');
  if (hasRow(i.gone, target)) return;
  const named = rowOf(i.snapshot, target);
  if (named?.closed) {
    emit(run, { kind: 'restoreTab', sessionId: named.row.sessionId });
    return;
  }
  if (!named || named.row.tabId === i.source.tabId) return;
  const { window: w, row } = named;
  if (run.model.recents.tabs.get(row.tabId)?.windowId !== w.windowId) return;
  const op = nextId(run);
  const tab = { tabId: row.tabId, windowId: w.windowId };
  const focusWindow = w.windowId !== i.source.windowId;
  emit(run, { kind: 'activate', op, target: tab, focusWindow });
  const { recents, overflow } = record(run.model.recents, op, tab, focusWindow);
  if (overflow) emit(run, { kind: 'diagnostic', entry: diagnostic('pendingOverflow') });
  setRecents(run, recents);
}
