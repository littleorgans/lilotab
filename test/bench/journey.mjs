import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { BENCH_ARMED, BENCH_MARK, BENCH_OPEN, TAP_MARK, TIMING_KEY } from '../../src/browser/timing.ts';
import { POPUP_PAGE, WELCOME_PAGE } from '../../src/worker/names.ts';
import { closeTarget, evaluateCDP, extensionWorld } from '../chrome/browser.mjs';
import { within } from '../chrome/support.mjs';
import { MODIFIER_BITS, keyEvents } from '../key-input.ts';
import { MAX_CHROME_PROCESSES, countChromeProcesses, load } from './runtime.mjs';

export const SEARCH_KEYS = ['a', 'l', 'p', 'h'];
export const MOVES = 3;
// C-SRCH-25: Ctrl+Cmd+W on macOS; Ctrl+Alt+W elsewhere.
export const CLOSE_MODIFIERS =
  process.platform === 'darwin' ? MODIFIER_BITS.ctrl | MODIFIER_BITS.meta : MODIFIER_BITS.ctrl | MODIFIER_BITS.alt;
// C-SW-03: with no list open, the worker stops within 45 s without polling, alarms or keepalive.
export const IDLE_BUDGET_MS = 45_000;
export const IDLE_QUIET_MS = 1_500;
export const INPUT_FRAME_MARK = 'lilotab:input-frame';
export const OPEN_FRAME_MARK = 'lilotab:open-frame';
export const RENDER_TURN_MARK = 'lilotab:render-turn';
export const FRAME_BOUNDARIES = { [BENCH_MARK.frame]: INPUT_FRAME_MARK, [BENCH_MARK.listEnd]: OPEN_FRAME_MARK };
const BATCH_SIZE = 24;
const stamp = () => performance.timeOrigin + performance.now();
const deadline = 10_000;

// Runs in the worker or the isolated world. Observe the buffered marks too, so fast work can finish before CDP asks.
export function waitForMark(name, after = 0) {
  const stamp = (entry) => performance.timeOrigin + entry.startTime;
  const existing = performance.getEntriesByName(name, 'mark').findLast((entry) => stamp(entry) >= after);
  if (existing) return { at: stamp(existing), detail: existing.detail };
  return new Promise((resolve, reject) => {
    const observer = new PerformanceObserver((list) => {
      const entry = list.getEntriesByName(name).find((candidate) => stamp(candidate) >= after);
      if (!entry) return;
      clearTimeout(timer);
      observer.disconnect();
      resolve({ at: stamp(entry), detail: entry.detail });
    });
    const timer = setTimeout(() => {
      observer.disconnect();
      reject(new Error('Missing measurement mark ' + name));
    }, 10000);
    observer.observe({ type: 'mark', buffered: true });
  });
}

export function armPage(flag, keyMark, boundaries, renderTurn) {
  globalThis[flag] = true;
  if (boundaries) {
    const mark = performance.mark.bind(performance);
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => mark(data);
    performance.mark = (name, options) => {
      const entry = mark(name, options);
      const endpoint = boundaries[name];
      if (endpoint)
        requestAnimationFrame(() => {
          mark(renderTurn);
          // This task runs after the rendering turn that called the animation callback.
          channel.port2.postMessage(endpoint);
        });
      return entry;
    };
  }
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.isTrusted) performance.mark(keyMark, { detail: event.key });
    },
    { capture: true },
  );
}

export async function readOpenMarks(evaluate) {
  const marks = {};
  for (const name of ['startReceived', 'listStart', 'listEnd']) {
    marks[name] = (await evaluate(waitForMark, BENCH_MARK[name])).at;
  }
  marks.openRenderTurn = (await evaluate(waitForMark, RENDER_TURN_MARK, marks.listEnd)).at;
  marks.firstFrame = (await evaluate(waitForMark, OPEN_FRAME_MARK, marks.openRenderTurn)).at;
  return marks;
}

export async function pressKey(page, evaluate, key, expectFrame = true, { session, modifiers = 0 } = {}) {
  const after = await evaluate(stamp);
  if (modifiers) {
    assert(session, 'A CDP session is required to dispatch chorded key input');
    for (const event of keyEvents(key, { modifiers })) await session.send('Input.dispatchKeyEvent', event);
  } else {
    await page.keyboard.press(key);
  }
  const input = await evaluate(waitForMark, BENCH_MARK.key, after);
  assert.equal(input.detail.toLowerCase(), key.toLowerCase(), 'The overlay did not receive the expected trusted key');
  if (!expectFrame) return { key: input.at };
  const dom = (await evaluate(waitForMark, BENCH_MARK.frame, input.at)).at;
  const renderTurn = (await evaluate(waitForMark, RENDER_TURN_MARK, dom)).at;
  const frame = (await evaluate(waitForMark, INPUT_FRAME_MARK, renderTurn)).at;
  return { key: input.at, dom, renderTurn, frame };
}

export function requestCommand(mark, message) {
  performance.mark(mark);
  return globalThis.chrome.runtime.sendMessage(message);
}

function readList() {
  const root = globalThis.chrome.dom.openOrClosedShadowRoot(document.activeElement);
  const list = root?.querySelector('ul.search:not(.copy)');
  // Ignore inert .fading close-fold clones (C-HOLD-39), matching test/chrome/.
  const options = Array.from(list?.querySelectorAll(':scope > [role="option"]') ?? []);
  const hasAriaSize = options.length > 0 && options[0].hasAttribute('aria-setsize');
  const setSizes = options.map((row) => Number(row.getAttribute('aria-setsize')));
  const posInSets = options.map((row) => Number(row.getAttribute('aria-posinset')));
  const total = hasAriaSize ? setSizes[0] : options.length;
  const selectedIdx = options.findIndex((row) => row.getAttribute('aria-selected') === 'true');
  const selected = selectedIdx >= 0 ? (hasAriaSize ? posInSets[selectedIdx] - 1 : selectedIdx) : -1;
  const rowH = options[0]?.getBoundingClientRect().height ?? 0;
  const style = list ? getComputedStyle(list) : null;
  const pad = style ? parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) : 0;
  return {
    titles: options.map((row) => row.querySelector('.title')?.textContent),
    selected,
    selectedTitle: selectedIdx >= 0 ? options[selectedIdx].querySelector('.title')?.textContent : null,
    total,
    mounted: options.length,
    ariaValid:
      !hasAriaSize ||
      (setSizes.every((n) => n === total) &&
        posInSets.every((pos, i) => pos >= 1 && pos <= total && (i === 0 || pos === posInSets[i - 1] + 1))),
    scrollHeight: list?.scrollHeight ?? 0,
    expectedScrollHeight: list && rowH > 0 ? Math.max(list.clientHeight, total * rowH + pad) : 0,
    query: root?.activeElement?.value,
    shown: !!list?.closest('.panel.shown'),
  };
}

// Runs in the service worker. Creates tabs (when windowId is set) or new normal windows (when windowId is null)
// and waits until every created tab reports status === 'complete'.
function loadTargets(items) {
  return new Promise((resolve, reject) => {
    const complete = new Set();
    const created = [];
    const finish = (error) => {
      globalThis.chrome.tabs.onUpdated.removeListener(updated);
      clearTimeout(timer);
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(created);
    };
    const check = () => {
      if (created.length === items.length && created.every(({ tabId }) => complete.has(tabId))) finish();
    };
    const updated = (id, change) => {
      if (change.status !== 'complete') return;
      complete.add(id);
      check();
    };
    const timer = setTimeout(() => {
      finish(new Error('Local fixture tabs did not load'));
    }, 45000);
    globalThis.chrome.tabs.onUpdated.addListener(updated);
    void (async () => {
      for (const { url, windowId } of items) {
        let tab;
        if (windowId === null) {
          const win = await globalThis.chrome.windows.create({
            url,
            focused: false,
            type: 'normal',
            width: 1440,
            height: 900,
          });
          tab = win.tabs?.[0];
          created.push({ windowId: win.id, tabId: tab.id });
        } else {
          tab = await globalThis.chrome.tabs.create({ url, windowId, active: false });
          created.push({ windowId, tabId: tab.id });
        }
        if (tab?.status === 'complete') complete.add(tab.id);
        check();
      }
    })().catch(finish);
  });
}

export function waitForGesture(key, after, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const finish = (error, record) => {
      globalThis.chrome.storage.onChanged.removeListener(changed);
      clearTimeout(timer);
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(record);
    };
    const read = (value) => {
      const record = JSON.parse(value ?? '[]').findLast((entry) => entry.epoch >= after - 1);
      if (record) finish(null, record);
    };
    const changed = (changes, area) => {
      if (area === 'local' && changes[key]) read(changes[key].newValue);
    };
    const timer = setTimeout(() => {
      finish(new Error('Gesture timing record did not reach storage'));
    }, timeout);
    globalThis.chrome.storage.onChanged.addListener(changed);
    globalThis.chrome.storage.local.get(key).then((stored) => {
      read(stored[key]);
    }, finish);
  });
}

async function stopWorker(browser, target) {
  if (!browser.targets().includes(target)) return;
  let destroyed;
  try {
    await within(
      deadline,
      async () => {
        const gone = new Promise((resolve) => {
          destroyed = (closed) => {
            if (closed === target) resolve();
          };
          browser.on('targetdestroyed', destroyed);
        });
        await (await target.worker()).close();
        await gone;
      },
      'Stop extension worker',
    );
  } finally {
    browser.off('targetdestroyed', destroyed);
  }
}

async function readTabState(worker) {
  return await worker.evaluate(async () => {
    const wins = await globalThis.chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
    const tabs = wins.flatMap((w) => w.tabs ?? []);
    const discarded = tabs.filter((t) => t.discarded).length;
    return {
      windows: wins.length,
      total: tabs.length,
      live: tabs.length - discarded,
      discarded,
    };
  });
}

export async function fixtureTabs(
  browser,
  server,
  count,
  extensionPath = path.resolve('dist-timing'),
  { windows = 1, profile } = {},
) {
  assert(windows >= 1 && windows <= count, 'Window count must be between 1 and tab count');
  const root = await browser.target().createCDPSession();
  const [page] = await browser.pages();
  const base = 'http://127.0.0.1:' + server.address().port;
  const groups = ['Atlas', 'Alpha', 'Alpha', 'Algebra'];
  // Index within each window starts at 0 (Atlas), so every window's active home tab is non-Alpha and every Alpha tab
  // is inactive; closing or activating an Alpha tab never closes a window or targets an already-active tab.
  const perWindow = [];
  const fixtures = [];
  let globalIndex = 0;
  for (let w = 0; w < windows; w++) {
    const start = Math.floor((w * count) / windows);
    const end = Math.floor(((w + 1) * count) / windows);
    const bucket = [];
    for (let j = 0; j < end - start; j++) {
      const name = groups[j % groups.length] + ' ' + String(globalIndex++).padStart(3, '0');
      const item = { name, title: 'H1 ' + name, url: base + '/?name=' + encodeURIComponent(name) };
      bucket.push(item);
      fixtures.push(item);
    }
    perWindow.push(bucket);
  }
  assert(
    fixtures.filter((it) => it.name.toLowerCase().includes(SEARCH_KEYS.join(''))).length >= 2,
    'Fixture requires at least two Alpha tabs for closing and switching',
  );

  await page.goto(fixtures[0].url);
  const { id } = await root.send('Extensions.loadUnpacked', { path: extensionPath });
  const extension = 'chrome-extension://' + id + '/';
  const isWorker = (target) => target.type() === 'service_worker' && target.url().startsWith(extension);
  const workerTarget = () => browser.waitForTarget(isWorker, { timeout: deadline });
  const welcome = await browser.waitForTarget((target) => target.url() === extension + WELCOME_PAGE, {
    timeout: deadline,
  });
  await closeTarget(root, welcome);
  await page.bringToFront();
  const worker = await (await workerTarget()).worker();
  const source = await worker.evaluate(
    async (url) => (await globalThis.chrome.tabs.query({})).find((tab) => tab.url === url),
    fixtures[0].url,
  );
  assert(source?.active, 'Source fixture is not the active tab');

  // A real toolbar action grants activeTab, as in the smoke harness. Close its unmeasured setup popup before filling tabs.
  const { targetInfos } = await root.send('Target.getTargets', { filter: [{ type: 'tab' }, { exclude: true }] });
  const targetId = targetInfos.find((target) => target.url === fixtures[0].url)?.targetId;
  assert(targetId, 'Source tab CDP target missing');
  const [popup] = await Promise.all([
    browser.waitForTarget((target) => target.url().startsWith(extension + POPUP_PAGE + '#'), { timeout: deadline }),
    root.send('Extensions.triggerAction', { id, targetId }),
  ]);
  await closeTarget(root, popup);
  await page.bringToFront();
  const openTabs = await worker.evaluate(async () => (await globalThis.chrome.tabs.query({})).map(({ id }) => id));
  assert.deepEqual(openTabs, [source.id], 'Expected only the source tab before filling the fixture');

  const windowIds = [source.windowId];
  const windowHomes = new Map([[source.windowId, source.id]]);
  fixtures[0].tabId = source.id;
  fixtures[0].windowId = source.windowId;

  let peakProfile = 0;
  let peakTotal = 0;
  const checkProcesses = () => {
    const procs = countChromeProcesses(profile);
    peakProfile = Math.max(peakProfile, procs.profile);
    peakTotal = Math.max(peakTotal, procs.total);
    assert(
      procs.total < MAX_CHROME_PROCESSES,
      'Stopped ramp-up at ' + procs.total + ' Chrome for Testing processes (limit ' + MAX_CHROME_PROCESSES + ')',
    );
    return procs;
  };
  checkProcesses();

  for (let w = 1; w < windows; w++) {
    checkProcesses();
    const [created] = await within(
      35000,
      () => worker.evaluate(loadTargets, [{ url: perWindow[w][0].url, windowId: null }]),
      'Create window',
    );
    windowIds.push(created.windowId);
    windowHomes.set(created.windowId, created.tabId);
    perWindow[w][0].tabId = created.tabId;
    perWindow[w][0].windowId = created.windowId;
  }

  const remaining = [];
  for (let w = 0; w < windows; w++) {
    for (const fixture of perWindow[w].slice(1)) remaining.push({ fixture, windowId: windowIds[w] });
  }
  for (let i = 0; i < remaining.length; i += BATCH_SIZE) {
    checkProcesses();
    const batch = remaining.slice(i, i + BATCH_SIZE);
    const created = await within(
      50000,
      () =>
        worker.evaluate(
          loadTargets,
          batch.map(({ fixture, windowId }) => ({ url: fixture.url, windowId })),
        ),
      'Create local tabs batch',
    );
    for (const [idx, { tabId }] of created.entries()) {
      batch[idx].fixture.tabId = tabId;
      batch[idx].fixture.windowId = batch[idx].windowId;
    }
  }

  await worker.evaluate(
    async (windowId, tabId) => {
      await globalThis.chrome.windows.update(windowId, { focused: true });
      await globalThis.chrome.tabs.update(tabId, { active: true });
    },
    source.windowId,
    source.id,
  );
  await page.bringToFront();

  const loaded = await worker.evaluate(async () =>
    (await globalThis.chrome.tabs.query({})).map(({ id, title, status }) => ({ id, title, status })),
  );
  assert.equal(loaded.length, count, 'Unexpected total tab count');
  for (const fixture of fixtures)
    assert(
      loaded.some((tab) => tab.id === fixture.tabId && tab.title === fixture.title && tab.status === 'complete'),
      'Fixture did not load',
    );
  const tabState = await readTabState(worker);
  assert.equal(tabState.windows, windows, 'Unexpected normal window count');
  const currentProcs = checkProcesses();
  return {
    root,
    page,
    id,
    source,
    fixtures,
    windows,
    windowHomes,
    profile,
    isWorker,
    workerTarget,
    tabState,
    chromeProcesses: { ...currentProcs, peakProfile, peakTotal },
    pendingIdle: null,
  };
}

async function prepareSource(browser, fixture) {
  const { page, id, source, workerTarget } = fixture;
  await page.bringToFront();
  await page.reload({ waitUntil: 'load' });
  const target = await workerTarget();
  const worker = await target.worker();
  const origin = await worker.evaluate(async (tabId) => {
    await globalThis.chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'ISOLATED',
      func: () => 0,
    });
    return performance.timeOrigin;
  }, source.id);
  const session = await page.createCDPSession();
  try {
    const context = await extensionWorld(session, id);
    const own = (fn, ...args) =>
      evaluateCDP(session, '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')', context);
    await own(armPage, BENCH_ARMED, BENCH_MARK.key, FRAME_BOUNDARIES, RENDER_TURN_MARK);
  } finally {
    await session.detach();
  }
  return { target, worker, origin };
}

// Arms the source tab and transitions the extension worker to idle: in 'natural' mode, detaches every CDP session
// from the worker so Chrome's native MV3 idle timer stops it within 45 s (C-SW-03); in 'stop' mode, closes the worker
// via CDP immediately.
export async function beginIdle(browser, fixture, idleMode = 'natural') {
  if (fixture.pendingIdle) return;
  const { target, worker, origin } = await prepareSource(browser, fixture);
  const startedAt = performance.now();
  const state = { origin, target, startedAt, stoppedAt: 0, woke: false, cleanup: null };
  state.stopped = new Promise((resolve) => {
    const onDestroyed = (closed) => {
      if (closed !== target) return;
      state.stoppedAt = performance.now();
      browser.off('targetdestroyed', onDestroyed);
      resolve();
    };
    const onCreated = (created) => {
      if (state.stoppedAt > 0 && fixture.isWorker(created)) state.woke = true;
    };
    browser.on('targetdestroyed', onDestroyed);
    browser.on('targetcreated', onCreated);
    state.cleanup = () => {
      browser.off('targetdestroyed', onDestroyed);
      browser.off('targetcreated', onCreated);
    };
    if (!browser.targets().includes(target)) {
      state.stoppedAt = performance.now();
      browser.off('targetdestroyed', onDestroyed);
      resolve();
    }
  });
  if (idleMode === 'stop') {
    await stopWorker(browser, target);
    if (state.stoppedAt === 0) state.stoppedAt = performance.now();
  } else {
    // Detaching the worker CDP session lets Chrome's native MV3 idle timer stop the service worker.
    await worker.client.detach().catch(() => {});
  }
  fixture.pendingIdle = state;
}

export async function finishIdle(browser, fixture, idleMode, signal) {
  if (!fixture.pendingIdle) await beginIdle(browser, fixture, idleMode);
  const state = fixture.pendingIdle;
  fixture.pendingIdle = null;
  try {
    signal.throwIfAborted();
    if (idleMode === 'stop') {
      const quietLeft = IDLE_QUIET_MS - (performance.now() - state.stoppedAt);
      if (quietLeft > 0) await pause(Math.ceil(quietLeft), undefined, { signal });
    } else {
      const remaining = IDLE_BUDGET_MS - (performance.now() - state.startedAt);
      if (state.stoppedAt === 0) {
        assert(remaining > 0, 'Worker did not stop naturally within ' + IDLE_BUDGET_MS + ' ms (C-SW-03)');
        await within(remaining, () => state.stopped, 'Natural worker idle shutdown (C-SW-03)');
      }
      const quietLeft = IDLE_QUIET_MS - (performance.now() - state.stoppedAt);
      if (quietLeft > 0) await pause(Math.ceil(quietLeft), undefined, { signal });
    }
    signal.throwIfAborted();
    assert(
      !state.woke && !browser.targets().some(fixture.isWorker),
      'Extension worker woke by itself during idle (C-SW-03)',
    );
    return {
      mode: idleMode,
      previousOrigin: state.origin,
      stopWaitMs: Math.round(state.stoppedAt - state.startedAt),
      quietMs: Math.round(performance.now() - state.stoppedAt),
    };
  } finally {
    state.cleanup?.();
  }
}

export async function restoreAfterTrial(browser, fixture, closedFixture, target) {
  const { source, fixtures, windows, windowHomes, workerTarget, profile } = fixture;
  const worker = await (await workerTarget()).worker();
  const [replacement] = await within(
    30000,
    () => worker.evaluate(loadTargets, [{ url: closedFixture.url, windowId: closedFixture.windowId }]),
    'Restore closed fixture tab',
  );
  closedFixture.tabId = replacement.tabId;
  const targetHome = target.windowId !== source.windowId ? windowHomes.get(target.windowId) : null;
  await worker.evaluate(
    async (homeId, sourceWindowId, sourceTabId) => {
      if (homeId !== null && homeId !== undefined) await globalThis.chrome.tabs.update(homeId, { active: true });
      await globalThis.chrome.windows.update(sourceWindowId, { focused: true });
      await globalThis.chrome.tabs.update(sourceTabId, { active: true });
    },
    targetHome,
    source.windowId,
    source.id,
  );
  const tabState = await readTabState(worker);
  assert.equal(tabState.total, fixtures.length, 'Restored tab count does not match fixture');
  assert.equal(tabState.windows, windows, 'Restored window count does not match fixture');
  fixture.tabState = tabState;
  const procs = countChromeProcesses(profile);
  fixture.chromeProcesses = {
    ...procs,
    peakProfile: Math.max(fixture.chromeProcesses.peakProfile, procs.profile),
    peakTotal: Math.max(fixture.chromeProcesses.peakTotal, procs.total),
  };
}

export async function runTrial(browser, fixture, boot, trace, signal, { idleMode = 'natural' } = {}) {
  const { page, id, source, fixtures, windows, workerTarget } = fixture;
  let origin;
  let idleInfo = null;
  if (boot === 'idle') {
    idleInfo = await finishIdle(browser, fixture, idleMode, signal);
    origin = idleInfo.previousOrigin;
  } else {
    const prepared = await prepareSource(browser, fixture);
    origin = prepared.origin;
    await prepared.worker.evaluate(() => {
      performance.clearMarks();
    });
  }

  const session = await page.createCDPSession();
  try {
    const context = await extensionWorld(session, id);
    const own = (fn, ...args) =>
      evaluateCDP(session, '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')', context);
    if (boot === 'idle') {
      assert(!browser.targets().some(fixture.isWorker), 'Extension worker woke before the after-idle request');
    }
    const loadBefore = load();
    await trace?.start();
    assert.equal(
      await own(requestCommand, BENCH_MARK.request, BENCH_OPEN),
      true,
      'The search entry did not accept the fixture message',
    );
    const worker = await (await workerTarget()).worker();
    const marks = await readOpenMarks(own);
    marks.request = (await own(waitForMark, BENCH_MARK.request)).at;
    let view = await own(readList);
    assert(
      view.shown &&
        view.query === '' &&
        view.selected >= 0 &&
        view.total === fixtures.length &&
        view.mounted > 0 &&
        view.mounted <= fixtures.length &&
        view.ariaValid &&
        Math.abs(view.scrollHeight - view.expectedScrollHeight) <= 1,
      'The visible unfiltered overlay did not contain all fixture tabs',
    );

    const keys = [];
    const frames = [];
    const renderTurns = [];
    const frameProxies = [];
    async function keypress(key, expectFrame, modifiers = 0) {
      signal.throwIfAborted();
      const input = await pressKey(page, own, key, expectFrame, { session, modifiers });
      keys.push(input.key);
      if (expectFrame) {
        frames.push(input.dom);
        renderTurns.push(input.renderTurn);
        frameProxies.push(input.frame);
      }
      return input;
    }

    let query = '';
    for (const key of SEARCH_KEYS) {
      await keypress(key, true);
      query += key;
      const next = await own(readList);
      const titles = fixtures.filter((it) => it.name.toLowerCase().includes(query)).map((it) => it.title);
      const allowed = new Set(titles);
      assert(next.shown && next.query === query, 'The overlay did not show the expected query');
      assert.equal(next.total, titles.length, 'Rendered result count does not match the fixture query');
      assert(next.mounted > 0 && next.mounted <= titles.length && next.ariaValid, 'Mounted options are invalid');
      assert(
        Math.abs(next.scrollHeight - next.expectedScrollHeight) <= 1,
        'List scrollHeight does not match total search results',
      );
      if (next.mounted === titles.length) {
        assert.deepEqual(next.titles.toSorted(), titles.toSorted(), 'Rendered rows do not match the fixture query');
      } else {
        assert(
          next.titles.every((t) => allowed.has(t)) && new Set(next.titles).size === next.titles.length,
          'Rendered rows do not match the fixture query',
        );
      }
      assert.equal(next.selected, 0, 'Search did not highlight the first result');
      view = next;
    }
    for (let i = 0; i < MOVES; i++) {
      await keypress('ArrowDown', true);
      const next = await own(readList);
      assert(next.shown && next.query === query, 'The overlay lost the search view');
      assert.equal(next.total, view.total, 'A selection move changed the search result count');
      assert.deepEqual(next.titles, view.titles, 'A selection move changed the search results');
      assert.equal(next.selected, (view.selected + 1) % view.total, 'The selection did not move one row');
      view = next;
    }

    // Closing step (C-SRCH-25): close the highlighted row in the open list and verify the frame without it.
    const closingTitle = view.selectedTitle;
    const closedFixture = fixtures.find((it) => it.title === closingTitle);
    assert(closedFixture && closedFixture.tabId !== source.id, 'A closable non-source tab must be selected');
    await keypress('w', true, CLOSE_MODIFIERS);
    const afterClose = await own(readList);
    assert(afterClose.shown && afterClose.query === query, 'The overlay did not stay open after close');
    assert.equal(afterClose.total, view.total - 1, 'Closed row did not leave the list');
    assert(afterClose.ariaValid, 'Mounted options have invalid ARIA positions after close');
    assert(
      Math.abs(afterClose.scrollHeight - afterClose.expectedScrollHeight) <= 1,
      'List scrollHeight did not shrink after close',
    );
    assert(!afterClose.titles.includes(closingTitle), 'Closed row is still rendered in the list');
    assert.equal(
      afterClose.selected,
      Math.min(view.selected, afterClose.total - 1),
      'Close did not move selection to the adjacent row',
    );
    view = afterClose;

    const target = fixtures.find((it) => it.title === view.selectedTitle);
    assert(
      target && target.tabId !== source.id && target.tabId !== closedFixture.tabId,
      'A different tab must be selected at commit',
    );
    const enter = await keypress('Enter', false);
    marks.activated = (await worker.evaluate(waitForMark, BENCH_MARK.activated, enter.key - 1)).at;
    marks.switchSettled = (await worker.evaluate(waitForMark, TAP_MARK.switchSettled, enter.key - 1)).at;
    await trace?.stop();

    const workerMarks = await worker.evaluate(
      (names) =>
        Object.fromEntries(
          Object.entries(names).map(([name, mark]) => {
            const last = performance.getEntriesByName(mark, 'mark').at(-1);
            return [name, last ? performance.timeOrigin + last.startTime : null];
          }),
        ),
      {
        entry: BENCH_MARK.entry,
        queryStart: BENCH_MARK.queryStart,
        queryEnd: BENCH_MARK.queryEnd,
        startSent: BENCH_MARK.startSent,
      },
    );
    const record = await worker.evaluate(waitForGesture, TIMING_KEY, marks.request);
    const workerOrigin = await worker.evaluate(() => performance.timeOrigin);
    assert.equal(workerOrigin !== origin, boot === 'idle', 'Unexpected worker lifetime');
    if (boot === 'idle')
      assert(workerOrigin >= marks.request - 1, 'The worker restarted before the after-idle request');
    assert.equal(record.firstOfBoot, boot === 'idle', 'Timing log disagrees with worker lifetime');
    assert(
      record.entry === 'search' &&
        record.tabs === fixtures.length &&
        record.windows === windows &&
        record.attempts.length === 1 &&
        record.attempts[0].host === 'overlay' &&
        record.attempts[0].ready !== null,
      'Gesture timing log did not see the expected overlay route',
    );
    assert(
      record.reason === 'enter' &&
        record.switched &&
        record.target?.tabId === target.tabId &&
        record.target.result === 'done',
      'Gesture did not commit to the selected tab',
    );
    const closedGone = await worker.evaluate(
      (tabId) =>
        globalThis.chrome.tabs.get(tabId).then(
          () => false,
          () => true,
        ),
      closedFixture.tabId,
    );
    assert.equal(closedGone, true, 'Chrome did not close the tab removed by the close key');
    const active = await worker.evaluate(
      async (windowId) => (await globalThis.chrome.tabs.query({ active: true, windowId }))[0]?.id,
      target.windowId,
    );
    assert.equal(active, target.tabId, 'Chrome did not activate the selected fixture tab');
    return {
      marks: { ...marks, ...workerMarks, workerOrigin, keys, frames, renderTurns, frameProxies },
      gateWaited: record.gateWaited,
      loadBefore,
      closedFixture,
      target,
      idleInfo,
    };
  } finally {
    await session.detach();
  }
}
