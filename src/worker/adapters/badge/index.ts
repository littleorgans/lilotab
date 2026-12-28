// Tab count badge on the toolbar icon, outside ingress: the core's showBadge turns it on and off, tab events
// recount (C-SET-27; 05-events 3.1).

import { badgeText, type LiveFacts } from '../../../core/index.ts';
import { fault, reportCode } from '../../diagnostics.ts';

const BACKGROUND = '#6e6e73'; // neutral grey
const TEXT = '#ffffff';
const RECOUNT_DEBOUNCE_MS = 150;

export function createBadge(liveFacts: () => Promise<LiveFacts>, onTabCreated?: () => void) {
  let on = false;
  let wired = false;
  let reading = false;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const setText = (text: string): void => {
    void chrome.action.setBadgeText({ text }).catch(fault);
  };

  // One read in flight; an event during it reruns once after it (05-events 3.1).
  async function recount(): Promise<void> {
    dirty = true;
    if (reading) return;
    reading = true;
    try {
      while (dirty) {
        dirty = false;
        const live = await liveFacts();
        if (on) setText(badgeText(live));
      }
    } catch (error) {
      reportCode('liveFactsFailed', String(error)); // the badge keeps its last count until the next event
    } finally {
      reading = false;
    }
  }

  const schedule = (): void => {
    if (!on) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (on) void recount();
    }, RECOUNT_DEBOUNCE_MS);
  };

  const onCreated = (): void => {
    onTabCreated?.();
    schedule();
  };

  const onRemoved = (_tabId: number, { isWindowClosing }: { isWindowClosing: boolean }): void => {
    if (!isWindowClosing) schedule();
  };

  return {
    show(next: boolean, initial?: LiveFacts | null): void {
      on = next;
      clearTimeout(timer);
      timer = undefined;
      if (!on) {
        dirty = false;
        // Drop tabs.onCreated while Off so background tab opens do not wake a sleeping MV3 worker (C-SW-03, C-SET-27).
        if (wired) chrome.tabs.onCreated.removeListener(onCreated);
        setText('');
        return;
      }
      if (wired && !chrome.tabs.onCreated.hasListener(onCreated)) chrome.tabs.onCreated.addListener(onCreated);
      void chrome.action.setBadgeBackgroundColor({ color: BACKGROUND }).catch(fault);
      void chrome.action.setBadgeTextColor({ color: TEXT }).catch(fault);
      if (initial) setText(badgeText(initial));
      else void recount();
    },
    // Registered synchronously at top level, so each event wakes the worker while enabled (C-SW-03, C-SET-27).
    onEvent(): void {
      wired = true;
      chrome.tabs.onCreated.addListener(onCreated);
      chrome.tabs.onRemoved.addListener(onRemoved);
      chrome.tabs.onAttached.addListener(schedule);
      chrome.tabs.onDetached.addListener(schedule);
      chrome.windows.onRemoved.addListener(schedule);
    },
  };
}
