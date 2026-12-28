// Service worker shell: composition root (03-components 3.2, 5.2). Registers every listener synchronously at top
// level, runs one init gate, steps ingress in order and initiates effects without awaiting them. Holds no rules.

import {
  PREP_BUDGET_MS,
  expiry,
  init,
  readSettings,
  step,
  type AttemptId,
  type Binding,
  type Effect,
  type Frame,
  type Interaction,
  type LiveFacts,
  type Millis,
  type Model,
  type SourceTab,
} from '../core/index.ts';
// The host link injects this file with scripting.executeScript({ files }); importing it here makes CRXJS bundle it as
// one classic self contained file, which needs no web accessible resource (C-SEC-05).
import overlayFile from '../hosts/overlay/index.ts?script&iife';
import { createBadge } from './adapters/badge/index.ts';
import { clock, createTimers, settleBy, type Settled } from './adapters/clock/index.ts';
import { registerEntry } from './adapters/entry/index.ts';
import { OVERLAY_LAUNCH_TIMEOUT_MS, createHostLink } from './adapters/host-link/index.ts';
import { createIcons, deliverIcons, type IconCoord } from './adapters/icons/index.ts';
import { createKeepWarm } from './adapters/keep-warm/index.ts';
import { recentlyClosed, restore } from './adapters/sessions/index.ts';
import { createSaver, registerClear, restrictLocal, sessionStore, settingsStore } from './adapters/storage/index.ts';
import { createTabs } from './adapters/tabs/index.ts';
import { fault, report, reportCode } from './diagnostics.ts';
import { createIngress } from './ingress.ts';
import { WELCOME_PAGE } from './names.ts';
import { timing } from './timing/index.ts';

const boot = crypto.randomUUID(); // new per evaluation; no ':' or '|' (core types BootId)
const BOOT_LIVE_FRESH_MS = 50;
const KEEP_WARM_DEBOUNCE_MS = 1_000;
let model: Model | null = null;
let bootLive: { promise: Promise<LiveFacts>; startedAt: Millis; settledAt: Millis | null } | null = null;
let bootLiveInvalidated = false;

function invalidateBootLive(): void {
  bootLive = null;
  bootLiveInvalidated = true;
}

const tabs = createTabs(invalidateBootLive);

function invalidateLive(): void {
  invalidateBootLive();
  tabs.invalidate();
}

// Reuses the init gate's live facts during boot and for a short freshness window (consumed once, cleared on any tab or
// window event) so cold wakes do not fire a second windows.getAll.
function liveFacts(): Promise<LiveFacts> {
  if (bootLive) {
    const entry = bootLive;
    const now = clock.now();
    bootLive = null;
    const fresh =
      entry.settledAt === null ? now - entry.startedAt < PREP_BUDGET_MS : now - entry.settledAt <= BOOT_LIVE_FRESH_MS;
    if (fresh) return entry.promise;
    if (entry.settledAt === null) tabs.invalidate();
  }
  return tabs.liveFacts();
}

const hostLink = createHostLink(overlayFile, OVERLAY_LAUNCH_TIMEOUT_MS);
const icons = createIcons();
const saver = createSaver(sessionStore);
const badge = createBadge(() => tabs.liveFacts(), invalidateLive);
const keepWarm = createKeepWarm(KEEP_WARM_DEBOUNCE_MS);

const PRIORITY_ROWS = 20;
const STRIP_VISIBLE = 12; // C-WIN-16: strip displays at most 12 cells
let iconDelivery: { attempt: AttemptId; controller: AbortController } | null = null;

function abortIcons(attempt?: AttemptId): void {
  if (!iconDelivery || (attempt !== undefined && iconDelivery.attempt !== attempt)) return;
  iconDelivery.controller.abort();
  iconDelivery = null;
}

// Visible rows first (plus strip icons for the window bar / search markers) so wave 0 covers the viewport immediately.
function priorityIcons(interaction: Interaction | null, frame: Frame | null): IconCoord[] {
  if (!interaction) return [];
  const out: IconCoord[] = [];
  const { windows } = interaction.snapshot;
  if (interaction.search) {
    const { results, highlight } = interaction.search;
    const start = highlight < 17 ? 0 : Math.max(0, highlight - 17);
    const end = Math.min(results.length, start + PRIORITY_ROWS);
    for (let idx = start; idx < end; idx++) {
      const ref = results[idx];
      if (!ref) continue;
      out.push({ w: ref.window, r: ref.row });
      const win = windows[ref.window];
      if (win && ref.window > 0) out.push({ w: ref.window, r: win.current });
    }
    for (let w = 0; w < Math.min(windows.length, STRIP_VISIBLE); w++) {
      const win = windows[w];
      if (win) out.push({ w, r: win.current });
    }
    return out;
  }
  const { window: w, row } = interaction.cursor;
  for (let i = 0; i < Math.min(windows.length, STRIP_VISIBLE); i++) {
    const win = windows[i];
    if (win) out.push({ w: i, r: win.current });
  }
  const shown = windows[w];
  if (shown) {
    out.push({ w, r: shown.current });
    const order = frame?.mode === 'hold' && frame.order ? frame.order : null;
    const len = order ? order.length : shown.rows.length;
    const pos = order ? Math.max(0, order.indexOf(row)) : row;
    const start = pos < 17 ? 0 : Math.max(0, pos - 17);
    const end = Math.min(len, start + PRIORITY_ROWS);
    for (let idx = start; idx < end; idx++) {
      const r = order ? order[idx] : idx;
      if (r !== undefined) out.push({ w, r });
    }
  }
  return out;
}

// Effects in list order, each initiated and never awaited (03 4.1).
function perform(effects: readonly Effect[], initialLive?: LiveFacts): void {
  let lastFrame: Frame | null = null;
  for (const effect of effects) {
    try {
      if (effect.kind === 'render') lastFrame = effect.frame;
      initiate(effect, lastFrame, initialLive);
    } catch (error) {
      fault(error);
    }
  }
}

function initiate(e: Effect, lastFrame: Frame | null, initialLive?: LiveFacts): void {
  switch (e.kind) {
    case 'startTimer':
      timers.start(e.id, e.timer, e.due);
      break;
    case 'cancelTimer':
      timers.cancel(e.id, e.timer);
      break;
    case 'mountOverlay':
      hostLink.mountOverlay(e.attempt, e.tabId, e.start, e.dwell);
      break;
    case 'openPopup':
      hostLink.openPopup(e.attempt, e.tabId, e.windowId, e.start);
      break;
    case 'render':
      hostLink.send(e.attempt, { t: 'frame', frame: e.frame });
      break;
    case 'loadIcons': {
      abortIcons();
      const controller = new AbortController();
      iconDelivery = { attempt: e.attempt, controller };
      deliverIcons(
        icons,
        e.keys,
        (patch) => {
          hostLink.send(e.attempt, { t: 'icons', icons: patch });
        },
        { priority: priorityIcons(model?.interaction ?? null, lastFrame), signal: controller.signal },
      );
      break;
    }
    case 'closeHost':
      abortIcons(e.attempt);
      hostLink.close(e.attempt, e.outcome);
      break;
    case 'activate':
      tabs.activate(e.op, e.target, e.focusWindow);
      break;
    case 'closeTab':
      // Yield a macrotask so the preceding render frame flushes over the port ahead of browser tab teardown.
      setTimeout(() => {
        tabs.remove(e.tabId);
      }, 0);
      break;
    case 'restoreTab':
      restore(e.sessionId);
      break;
    case 'checkpoint':
      saver.checkpoint(e.envelope, e.reply);
      break;
    case 'showBadge':
      badge.show(e.on, initialLive);
      break;
    case 'saveSettings': // a failed write back changes nothing at run time; the next boot migrates again (06 4.3)
      settingsStore.save(e.settings).catch(() => {
        reportCode('settingsSaveFailed');
      });
      break;
    case 'diagnostic':
      report(e.entry);
      break;
  }
}

// The init gate (03 5.2): envelope, settings and live facts, each counted as rejected 250 ms after the gate starts.
function valueOr<T>(settled: Settled<T>, failure: Parameters<typeof reportCode>[0]): T | undefined {
  if (settled.ok) return settled.value;
  reportCode(failure, settled.cause);
  return undefined;
}

const bootUntil = clock.now() + PREP_BUDGET_MS;
const bootSettings = settleBy(settingsStore.load(), bootUntil);
const bootClosedTabs = bootSettings.then(
  (settled) => settled.ok && readSettings(settled.value).settings.closedTabs === 'on',
);

async function initGate(): Promise<void> {
  const startedAt = clock.now();
  const rawLive = tabs.liveFacts();
  bootLive = { promise: rawLive, startedAt, settledAt: null };
  void rawLive.then(
    () => {
      if (bootLive?.promise === rawLive) bootLive.settledAt = clock.now();
    },
    () => {
      if (bootLive?.promise === rawLive) bootLive = null;
    },
  );
  const [stored, settings, live] = await Promise.all([
    settleBy(sessionStore.load(), bootUntil),
    bootSettings,
    settleBy(rawLive, bootUntil),
  ]);
  if (!live.ok) invalidateLive();
  const booted = init(
    boot,
    valueOr(stored, 'envelopeReadFailed'),
    valueOr(settings, 'settingsReadFailed'),
    valueOr(live, 'liveFactsFailed') ?? null,
  );
  model = booted.model;
  perform(booted.effects, live.ok && !bootLiveInvalidated ? live.value : undefined);
  void keepWarm.update(model);
}

// Wake the worker to seed history (C-REC-09) and clear ownership from the previous browser session (06 3).
chrome.runtime.onStartup.addListener(() => {
  void keepWarm.onStartup();
});
const gate = initGate().catch(fault);
if (timing) {
  void gate.then(() => {
    timing?.gate();
  });
}

// One step per event, in seq order, never two at once (03 3.2).
const ingress = createIngress(clock, gate, (event) => {
  if (!model) return; // the gate failed outright: nothing can step this boot
  const before = model;
  const next = step(model, event);
  model = next.model;
  perform(next.effects);
  if (model.recents !== before.recents || model.settings !== before.settings) {
    void keepWarm.update(model, 'source' in event ? event.source.windowId : undefined);
  }
  timing?.stepped(before, event, next);
});
const timers = createTimers(ingress);

// ---- top level listeners: MV3 wakes the worker for an event only if its listener exists at first evaluation

// Recently closed tabs only while Include recently closed tabs is On (C-SRCH-27); the adapter reads none without
// permission (C-SET-29). A search that wakes the worker waits only for the stored setting (overlapping gateLive),
// within its preparation budget (C-SW-01); a switch press never waits on the gate for this read, so on wake it carries
// none.
function liveStep(source: SourceTab, at: Millis): Binding | null {
  if (!model || !ingress.idle()) return null;
  const active = expiry(model, at).interaction;
  if (!active?.binding) return null;
  return active.source.tabId === source.tabId && active.source.windowId === source.windowId ? active.binding : null;
}

registerEntry(
  ingress,
  liveFacts,
  async (entry) => {
    const enabled = model !== null ? model.settings.closedTabs === 'on' : entry === 'search' && (await bootClosedTabs);
    return enabled ? recentlyClosed() : [];
  },
  liveStep,
);
tabs.onEvent(ingress);
hostLink.onEvent(ingress);
badge.onEvent();
settingsStore.onChanged(ingress);
registerClear(ingress, saver, liveFacts);
restrictLocal();

// Install opens the welcome tab once; update and reload open nothing: the init gate already ran (05 3.1, C-KEY-10).
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') {
    void chrome.tabs.create({ url: chrome.runtime.getURL(WELCOME_PAGE) }).catch(fault);
  }
});
