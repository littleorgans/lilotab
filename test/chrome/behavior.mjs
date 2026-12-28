import { closedAs, pause, scrub, until } from './support.mjs';
import { HELD } from './chrome.mjs';
import { near } from './look.mjs';
import { MODIFIER_BITS } from '../key-input.ts';

export const SEARCH_CLOSE_MOD = process.platform === 'darwin' ? MODIFIER_BITS.meta : MODIFIER_BITS.ctrl;
export const state = (c, h) => c.inspect(h).catch(closedAs({ connected: false, shown: false }));
// The list once its close fade ends, or as it stands after a second: removal waits for the first frame past the fade,
// so a fixed pause races the frame clock.
export const closed = (c, h) => c.waitRemoved(h).catch(() => state(c, h));
export const probe = (c, h) =>
  c.probe(h).catch(closedAs({ closed: true, animations: [], events: [], intervals: [], activeSensors: [] }));
// A check that threw, as a harness FAIL with the last host as the error left it; a check that cleans up records this
// before its cleanup resets the host.
export const thrown = async (c, err) => ({
  pass: false,
  harnessError: scrub(err.message),
  measured: {
    error: scrub(err.message),
    lastHost: c.last ? await state(c, c.last) : null,
    probe: c.last ? await probe(c, c.last) : null,
  },
});
const intervals = (p) => (p.intervals ?? []).filter((t) => t.active && t.ms === 20000);
export const active = (c, windowId = c.source.windowId) =>
  c.workerEval(
    `(async()=>{const [t]=await chrome.tabs.query({windowId:${windowId},active:true});return {id:t.id,title:t.title,windowId:t.windowId}})()`,
  );
export const tabCount = (c, windowId = c.source.windowId) =>
  c.workerEval(`chrome.tabs.query({windowId:${windowId}}).then(t=>t.length)`);
async function opened(c, flavor, options = {}) {
  const h = await c.open(flavor, options),
    initial = await state(c, h);
  await c.release(h);
  await pause(25);
  return { h, initial, released: await state(c, h) };
}
const downEvents = (p) => p.events.filter((e) => e.kind === 'input' && e.key === 'ArrowDown');
const keptHint = (c, h) =>
  c.panelCall(h, function () {
    const span = [...this.querySelectorAll('.foot-hint > span')].find((s) => s.getClientRects().length);
    return span ? span.textContent : null;
  });
const footCount = (c, h) =>
  c.panelCall(h, function () {
    const el = this.querySelector('.foot-count');
    return el?.getClientRects().length ? el.textContent : null;
  });
const footGeom = (c, h) =>
  c.panelCall(h, function () {
    const foot = this.querySelector('.foot');
    const hint = this.querySelector('.foot-hint');
    const count = this.querySelector('.foot-count');
    const visible = [...this.querySelectorAll('.foot-hint > span')].find((s) => s.getClientRects().length);
    if (!foot || !hint || !count || !visible) return null;
    const fr = foot.getBoundingClientRect();
    const hr = visible.getBoundingClientRect();
    const cr = count.getBoundingClientRect();
    const br = hint.getBoundingClientRect();
    return {
      panelWidth: this.getBoundingClientRect().width,
      footHeight: fr.height,
      footWidth: fr.width,
      hintClass: visible.className,
      hintText: visible.textContent,
      countText: count.textContent,
      textGap: cr.left - hr.right,
      boxGap: cr.left - br.right,
      hintClips: hint.scrollWidth > hint.clientWidth,
      countClips: count.scrollWidth > count.clientWidth,
      sameLine: Math.abs(hr.top - cr.top) < 2 && hr.height < fr.height && cr.height < fr.height,
      placeholder: this.querySelector('.field')?.placeholder ?? null,
    };
  });
const listedTotals = (c) =>
  c.workerEval(
    `(async()=>{const ws=(await chrome.windows.getAll({populate:true,windowTypes:['normal']})).filter(w=>!w.incognito);return {windows:ws.length,tabs:ws.reduce((n,w)=>n+(w.tabs?.length??0),0)}})()`,
  );
const panelBadges = async (c, h) =>
  (await c.panelCall(h, function () {
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        hidden: el.getAttribute('aria-hidden'),
      };
    };
    const stripEl = this.querySelector('.strip');
    const strip = stripEl
      ? {
          clientWidth: stripEl.clientWidth,
          scrollWidth: stripEl.scrollWidth,
          right: stripEl.getBoundingClientRect().right,
          cells: [...stripEl.children].map((cell, index) => ({
            index,
            label: cell.getAttribute('aria-label'),
            rect: box(cell),
            fs: box(cell.querySelector('svg.fullscreen')),
            sound: box(cell.querySelector('svg.sound')),
          })),
        }
      : null;
    const rows = [...this.querySelectorAll('.list:not([aria-hidden="true"]) [role="option"]')].map((row) => ({
      title: row.querySelector('.title')?.textContent ?? null,
      label: row.getAttribute('aria-label'),
      fs: box(row.querySelector('svg.fullscreen')),
      sound: box(row.querySelector('svg.sound')),
    }));
    return { strip, rows };
  })) ?? { strip: null, rows: [] };
async function stepToTitle(c, host, key, title, limit) {
  let cur = (await state(c, host)).selected?.title ?? null;
  for (let k = 0; k < limit && cur && cur !== title; k++) {
    const prev = cur;
    await c.key(host, key, HELD.modifier);
    cur = await until(async () => {
      const t = (await state(c, host)).selected?.title ?? null;
      return t && t !== prev ? t : null;
    }, 1500).catch(async () => (await state(c, host)).selected?.title ?? null);
    if (cur === prev) break;
  }
  return cur === title;
}
export function behaviorScenarios(c, e, add) {
  for (const flavor of ['overlay', 'popup']) {
    add(
      `10-quick-tap-${flavor}`,
      'Quick tap shows current tab at once despite 200 ms hold delay, stays open, and takes list focus (AC-16; C-TAP-10, C-HOLD-24)',
      async () => {
        const started = Date.now(),
          { h, initial, released } = await opened(c, flavor, { holdDelayMs: 200 });
        const measured = {
          initial,
          released,
          active: await active(c),
          timers: await c.workerTimers(),
          probe: await probe(c, h),
          elapsedMs: Date.now() - started,
          hostReadyWall: h.readyAt,
          visibleWall: h.visibleAt,
          readyToVisibleMs: h.readyAt === null ? null : h.visibleAt - h.readyAt,
        };
        return {
          pass:
            initial.selected?.title === 'H1 Source' &&
            released.shown &&
            released.selected?.title === 'H1 Source' &&
            released.listFocused &&
            measured.active.id === c.source.id &&
            measured.timers.some((t) => Math.abs(t.ms - 300000) < 200) &&
            measured.readyToVisibleMs !== null &&
            measured.readyToVisibleMs < 100,
          measured,
        };
      },
    );
    add(
      `10-missed-release-down-${flavor}`,
      'First unheld Down infers release and moves once; paired keydown and keyup are swallowed (AC-16; C-HOLD-12, C-TAP-11)',
      async () => {
        const h = await c.open(flavor),
          before = await state(c, h);
        await c.resetProbe(h);
        await c.key(h, 'ArrowDown');
        await pause(30);
        const after = await state(c, h),
          p = await probe(c, h);
        const expected = before.rows?.[(before.rows.findIndex((r) => r.selected) + 1) % before.rows.length]?.title;
        const events = downEvents(p),
          downstream = p.events.filter((e) => e.kind === 'downstream' && e.key === 'ArrowDown');
        return {
          pass:
            after.shown &&
            after.listFocused &&
            after.selected?.title === expected &&
            (await active(c)).id === c.source.id &&
            events.length === 2 &&
            events.every((e) => e.trusted && e.prevented) &&
            downstream.length === 0,
          measured: { before, after, expected, events, downstream, probe: p },
        };
      },
    );
    add(
      `10-search-return-${flavor}`,
      'F then held F restores open hold and list focus; exactly one original ping interval survives (AC-16; C-SRCH-20, C-SW-03)',
      async () => {
        const { h, released } = await opened(c, flavor),
          before = await probe(c, h);
        await c.key(h, 'f');
        await pause(110);
        const search = await state(c, h),
          during = await probe(c, h);
        await c.key(h, 'f', HELD.modifier);
        await pause(110);
        const back = await state(c, h),
          after = await probe(c, h);
        const old = intervals(before),
          mid = intervals(during),
          end = intervals(after);
        return {
          pass:
            released.shown &&
            search.search &&
            search.fieldFocused &&
            back.listFocused &&
            !back.search &&
            old.length === 1 &&
            mid.length === 1 &&
            end.length === 1 &&
            old[0].token === mid[0].token &&
            old[0].token === end[0].token,
          measured: { released, search, back, before, during, after },
        };
      },
    );
    add(
      `10-command-release-enter-${flavor}`,
      'Another command steps; a subsequent release is ignored; Enter commits that selected tab (AC-16; C-TAP-11)',
      async () => {
        const { h, released } = await opened(c, flavor);
        await c.command();
        await pause(30);
        const stepped = await state(c, h);
        await c.release(h);
        await pause(25);
        const ignored = await state(c, h);
        await c.key(h, 'Enter');
        await pause(100);
        const ended = await state(c, h),
          target = await active(c);
        return {
          pass:
            released.shown &&
            stepped.selected?.title !== released.selected?.title &&
            ignored.shown &&
            ignored.selected?.title === stepped.selected?.title &&
            !ended.connected &&
            target.title === stepped.selected?.title,
          measured: { released, stepped, ignored, ended, target, probe: await probe(c, h) },
        };
      },
    );
    add(
      `10-keep-open-${flavor}`,
      'Keep list open: release preserves focus and the hint after held Down or F; unheld Home and End reach the ends unseen by the page; Enter commits in hold and Esc closes typed search (C-TAP-12, C-SET-30, C-HOLD-37)',
      async () => {
        const settings = { quickTap: 'flip', onRelease: 'keep' };
        const h = await c.open(flavor, settings);
        await c.key(h, 'ArrowDown', HELD.modifier);
        await pause(30);
        const moved = await state(c, h);
        await c.release(h);
        await pause(30);
        const released = await state(c, h),
          holdHint = await keptHint(c, h),
          stayed = await active(c);
        await c.resetProbe(h);
        await c.key(h, 'Home');
        await pause(30);
        const first = await state(c, h);
        await c.key(h, 'End');
        await pause(30);
        const last = await state(c, h),
          ends = (await probe(c, h)).events.filter((e) => e.kind === 'downstream');
        await c.key(h, 'Enter');
        await pause(100);
        const ended = await state(c, h),
          target = await active(c),
          holdProbe = await probe(c, h);

        const searchHost = await c.open(flavor, settings);
        await c.key(searchHost, 'f', HELD.modifier);
        await c.release(searchHost);
        await c.type(searchHost, 'source');
        const search = await state(c, searchHost),
          searchHint = await keptHint(c, searchHost);
        await c.key(searchHost, 'Escape');
        const cancelled = await closed(c, searchHost),
          afterCancel = await active(c);
        const expectedHoldHint = 'Enter switches, X closes the tab, Esc closes the list';
        const expectedSearchHint = `Enter switches, ${process.platform === 'darwin' ? 'Cmd+X' : 'Ctrl+X'} closes the tab, Esc closes the list`;
        return {
          pass:
            moved.shown &&
            released.shown &&
            released.listFocused &&
            released.selected?.title === moved.selected?.title &&
            stayed.id === c.source.id &&
            holdHint === expectedHoldHint &&
            first.selected?.title === released.rows?.[0]?.title &&
            last.selected?.title === released.rows?.at(-1)?.title &&
            last.selected?.title !== first.selected?.title &&
            ends.length === 0 &&
            !ended.connected &&
            target.title === last.selected?.title &&
            search.fieldFocused &&
            search.fieldText === 'source' &&
            searchHint === expectedSearchHint &&
            !cancelled.connected &&
            afterCancel.id === c.source.id,
          measured: {
            moved,
            released,
            holdHint,
            stayed,
            first,
            last,
            ends,
            ended,
            target,
            holdProbe,
            search,
            searchHint,
            cancelled,
            afterCancel,
          },
        };
      },
    );
    add(
      `10-row-pick-${flavor}`,
      'Trusted primary row click in open hold commits the clicked tab (AC-16; C-HOLD-22)',
      async () => {
        const { h, released } = await opened(c, flavor),
          row = released.rows?.find((r) => r.title === 'H1 Other');
        if (row) await c.click(h, row.rect.x + row.rect.width / 2, row.rect.y + row.rect.height / 2);
        await pause(110);
        const after = await state(c, h),
          target = await active(c);
        return {
          pass: released.shown && !!row && !after.connected && target.id === c.other.id,
          measured: { released, row: row ?? null, after, target },
        };
      },
    );
    add(
      `10-tab-focus-${flavor}`,
      'Tab and its paired keyup are swallowed; focus stays on the open list (AC-16; C-TAP-11)',
      async () => {
        const { h, released } = await opened(c, flavor);
        await c.resetProbe(h);
        await c.key(h, 'Tab');
        await pause(20);
        const after = await state(c, h),
          p = await probe(c, h),
          events = p.events.filter((x) => x.kind === 'input' && x.key === 'Tab');
        return {
          pass:
            released.listFocused &&
            after.listFocused &&
            after.shown &&
            events.length === 2 &&
            events.every((x) => x.trusted && x.prevented),
          measured: { released, after, events, probe: p },
        };
      },
    );
    add(
      `10-outside-press-${flavor}`,
      flavor === 'popup'
        ? 'Outside page press plus native window blur substitute cancels popup and preserves source; OS outside dismissal unverified (AC-16; C-POP-04)'
        : 'A press outside the list cancels and preserves the source tab (AC-16; C-TAP-11)',
      async () => {
        const { h, released } = await opened(c, flavor);
        const stimulus = { method: 'CDP pointer press at page corner', coverage: 'direct' };
        if (flavor === 'overlay') await c.click(h, 4, 4);
        else {
          await c.sourcePage.bringToFront();
          await c.click(c.overlay, 4, 4);
          await pause(20);
          stimulus.afterTargetedPress = await state(c, h);
          stimulus.method =
            'CDP press on source page; minimize and restore source browser window if headless popup retains focus';
          if (stimulus.afterTargetedPress.connected) {
            stimulus.coverage = 'native window blur substitute';
            stimulus.osOutsideDismissalUnverified = true;
            try {
              await c.workerEval(`chrome.windows.update(${c.source.windowId},{state:'minimized'})`);
              await pause(35);
              stimulus.window = await c.workerEval(
                `(async()=>{const w=await chrome.windows.get(${c.source.windowId});return {state:w.state,focused:w.focused}})()`,
              );
              stimulus.afterNativeBlur = await state(c, h);
            } finally {
              await c.workerEval(`chrome.windows.update(${c.source.windowId},{state:'normal'})`);
            }
          }
        }
        await pause(110);
        const after = await state(c, h),
          target = await active(c);
        return {
          pass:
            released.shown &&
            !after.connected &&
            target.id === c.source.id &&
            (stimulus.coverage === 'direct' ||
              (stimulus.window?.state === 'minimized' && stimulus.window.focused === false)),
          coverage: stimulus.coverage,
          measured: { released, after, target, stimulus },
        };
      },
    );
    add(
      `10-list-blur-${flavor}`,
      'Native list blur cancels; source focus returns and interval is cleared (AC-16; C-HOLD-11, C-SW-02)',
      async () => {
        const { h, released } = await opened(c, flavor);
        const blur = await c
          .panelCall(h, function () {
            const root = this.getRootNode(),
              a = root.activeElement;
            const before = a?.className;
            a?.blur();
            return { before, rootFocusAfterBlur: root.activeElement?.className ?? null };
          })
          .catch(() => null);
        await pause(110);
        const after = await state(c, h),
          p = await probe(c, h),
          page = await c.sourcePage.evaluate(() => ({
            focused: document.activeElement?.id,
            tag: document.activeElement?.tagName,
            hasFocus: document.hasFocus(),
          }));
        return {
          pass:
            released.listFocused &&
            blur?.before === 'list' &&
            !after.connected &&
            intervals(p).length === 0 &&
            (flavor === 'popup' || page.focused === 'page-input'),
          measured: { released, blur, after, page, probe: p },
        };
      },
    );
    add(
      `10-ping-idle-${flavor}`,
      'One 20 second interval sends a ping after search return; the same five minute worker idle deadline remains (AC-16; C-SW-03, C-TAP-11)',
      async () => {
        const { h, released } = await opened(c, flavor);
        await c.key(h, 'f');
        await pause(100);
        await c.key(h, 'f', HELD.modifier);
        await pause(100);
        const before = await probe(c, h),
          timersBefore = await c.workerTimers(),
          messagesBefore = await c.workerMessages();
        const tick = await c
          .own(
            h,
            '(()=>{const rows=__h1.intervals.filter(x=>x.active&&x.ms===20000);for(const x of rows)x.call();return {count:rows.length,visible:document.visibilityState,focused:document.hasFocus()}})()',
          )
          .catch(() => null);
        await pause(35);
        const after = await probe(c, h),
          timersAfter = await c.workerTimers(),
          messages = (await c.workerMessages()).slice(messagesBefore.length);
        const idleBefore = timersBefore.find((x) => Math.abs(x.ms - 300000) < 200),
          idleAfter = timersAfter.find((x) => x.token === idleBefore?.token);
        return {
          pass:
            released.shown &&
            intervals(before).length === 1 &&
            intervals(after).length === 1 &&
            tick?.count === 1 &&
            tick.focused &&
            idleBefore &&
            idleAfter &&
            idleBefore.due === idleAfter.due &&
            intervals(after)[0].fires === intervals(before)[0].fires + 1 &&
            messages.filter((m) => m.input?.kind === 'ping').length === 1,
          measured: { released, tick, before, after, timersBefore, timersAfter, messages },
        };
      },
    );
    add(
      `10-release-switch-${flavor}`,
      'Before latching, stepping then releasing switches immediately to another tab (AC-16; C-HOLD-24)',
      async () => {
        const h = await c.open(flavor),
          initial = await state(c, h);
        await c.key(h, 'ArrowDown', HELD.modifier);
        await pause(30);
        const stepped = await state(c, h);
        await c.release(h);
        await pause(30);
        const after = await state(c, h),
          target = await active(c);
        return {
          pass:
            initial.shown &&
            stepped.selected?.title !== 'H1 Source' &&
            !after.connected &&
            target.title === stepped.selected?.title,
          measured: { initial, stepped, after, target },
        };
      },
    );
    add(
      `10-close-from-search-${flavor}`,
      'Held X closes in the list without reaching the page, Cmd+X / Ctrl+X closes six tabs in search keeping the query, the hint names each key, and whole rows fit above the hint (C-SRCH-25, C-HOLD-38, C-KEY-06)',
      async () => {
        const urls = Array.from({ length: 18 }, (_, i) => `${c.base}/?name=CloseTab${String(i + 1).padStart(2, '0')}`);
        await c.scenario.tabs(urls, c.source.windowId);
        const tabsStart = await tabCount(c);
        const h = await c.open(flavor, { quickTap: 'flip', holdDelayMs: 0 });
        await pause(120);
        // Move off fixture tabs (H1 Audio / H1 Other) onto a scenario CloseTab before closing in hold.
        for (let k = 0; k < 5 && !(await state(c, h)).selected?.title?.startsWith('H1 CloseTab'); k++) {
          await c.key(h, 'ArrowDown', HELD.modifier);
          await pause(20);
        }
        const beforeHold = await state(c, h);
        const holdHint = await keptHint(c, h);
        const geom = await c.panelCall(h, function () {
          const list = this.querySelector('.list');
          const foot = this.querySelector('.foot');
          const row = list?.querySelector('[role="option"]');
          if (!list || !foot || !row) return null;
          const s = getComputedStyle(list);
          const inner = list.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom);
          const rowH = row.getBoundingClientRect().height;
          return {
            overflows: list.scrollHeight > list.clientHeight,
            inner,
            rowH,
            remainder: inner % rowH,
            footHeight: foot.getBoundingClientRect().height,
            gap: Math.abs(foot.getBoundingClientRect().top - list.getBoundingClientRect().bottom),
          };
        });
        await c.sourcePage.evaluate(() => (window.__h1Page = []));
        await c.key(h, 'x', HELD.modifier);
        const afterHold = await until(async () => {
          const s = await state(c, h);
          return s.rows?.length === beforeHold.rows.length - 1 ? s : null;
        }, 2000).catch(() => state(c, h));
        const tabsAfterHold = await until(async () => {
          const n = await tabCount(c);
          return n === tabsStart - 1 ? n : null;
        }, 2000).catch(() => tabCount(c));
        const pageX = await c.sourcePage.evaluate(() => window.__h1Page.filter((ev) => ev.key?.toLowerCase() === 'x'));

        await c.key(h, 'f', HELD.modifier);
        await until(async () => (await state(c, h)).fieldFocused, 2000);
        await c.release(h);
        await c.type(h, 'CloseTab');
        const beforeSearch = await until(async () => {
          const s = await state(c, h);
          return s.fieldText === 'CloseTab' && s.rows?.length >= 8 ? s : null;
        }, 2000).catch(() => state(c, h));
        const searchHint = await keptHint(c, h);
        for (let k = 0; k < 6; k++) {
          await c.key(h, 'x', SEARCH_CLOSE_MOD);
          await pause(25);
        }
        const afterSearch = await until(async () => {
          const s = await state(c, h);
          return s.rows?.length === beforeSearch.rows.length - 6 ? s : null;
        }, 2000).catch(() => state(c, h));
        const tabsAfterSearch = await until(async () => {
          const n = await tabCount(c);
          return n === tabsAfterHold - 6 ? n : null;
        }, 2000).catch(() => tabCount(c));
        await c.cancel(h);
        const expectedSearchHint = `${process.platform === 'darwin' ? 'Cmd+X' : 'Ctrl+X'} closes the tab`;
        return {
          pass:
            holdHint === 'X closes the tab' &&
            !!geom?.overflows &&
            geom.remainder < 0.6 &&
            Math.abs(geom.footHeight - 22) < 0.6 &&
            geom.gap < 0.6 &&
            afterHold.shown &&
            !afterHold.search &&
            afterHold.rows?.length === beforeHold.rows.length - 1 &&
            afterHold.selected?.title !== beforeHold.selected?.title &&
            tabsAfterHold === tabsStart - 1 &&
            pageX.length === 0 &&
            searchHint === expectedSearchHint &&
            afterSearch.shown &&
            afterSearch.search &&
            afterSearch.fieldText === 'CloseTab' &&
            afterSearch.rows?.length === beforeSearch.rows.length - 6 &&
            tabsAfterSearch === tabsAfterHold - 6,
          measured: {
            holdHint,
            geom,
            tabsStart,
            tabsAfterHold,
            tabsAfterSearch,
            pageX,
            searchHint,
            beforeHoldSelected: beforeHold.selected?.title,
            afterHoldSelected: afterHold.selected?.title,
            beforeSearchRows: beforeSearch.rows?.length,
            afterSearchRows: afterSearch.rows?.length,
            fieldText: afterSearch.fieldText,
          },
        };
      },
    );
    add(
      `10-window-count-${flavor}`,
      'Footer shows live X / Y windows · N tabs in hold and Y windows · N tabs in search across 14+ windows, updates on window step, tab close, window empty, search close + placeholder, leaveSearch after emptying pre-search window, solo start, and Y: 2 -> 1 (AC-25; C-HOLD-38)',
      async () => {
        const [, loneA, loneB] = await c.scenario.tabs([
          `${c.base}/?name=CountExtra`,
          `${c.base}/?name=CountLoneA`,
          `${c.base}/?name=CountLoneB`,
        ]);
        await c.workerEval(`chrome.windows.create({tabId:${loneA.id},focused:false,type:'normal'})`);
        await c.workerEval(`chrome.windows.create({tabId:${loneB.id},focused:false,type:'normal'})`);
        await c.focus(c.source.id);
        const totals = await listedTotals(c);
        const expStart = `1 / ${totals.windows} windows · ${totals.tabs} tabs`;
        const expStep2 = `2 / ${totals.windows} windows · ${totals.tabs} tabs`;
        const expWrapped = `${totals.windows} / ${totals.windows} windows · ${totals.tabs} tabs`;
        const expTabClose = `1 / ${totals.windows} windows · ${totals.tabs - 1} tabs`;
        const expEmptyHold = `1 / ${totals.windows - 1} windows · ${totals.tabs - 2} tabs`;
        const expWrappedAfterEmpty = `${totals.windows - 1} / ${totals.windows - 1} windows · ${totals.tabs - 2} tabs`;
        const expSearchStart = `${totals.windows - 1} windows · ${totals.tabs - 2} tabs`;
        const expSearchClose = `${totals.windows - 2} windows · ${totals.tabs - 3} tabs`;
        const expLeaveSearch = `1 / ${totals.windows - 2} windows · ${totals.tabs - 3} tabs`;

        const waitCount = (host, expected) =>
          until(async () => ((await footCount(c, host)) === expected ? expected : null), 1500).catch(() =>
            footCount(c, host),
          );

        const stepTo = (host, key, title, limit) => stepToTitle(c, host, key, title, limit);

        const h = await c.open(flavor, { quickTap: 'flip', holdDelayMs: 0, reduceMotion: 'always' });
        const startGeom = await footGeom(c, h);

        // Step right, back left, wrap left to last, back right to 1.
        await c.key(h, 'ArrowRight', HELD.modifier);
        const step2 = await waitCount(h, expStep2);
        await c.key(h, 'ArrowLeft', HELD.modifier);
        await waitCount(h, expStart);
        await c.key(h, 'ArrowLeft', HELD.modifier);
        const wrapped = await waitCount(h, expWrapped);
        await c.key(h, 'ArrowRight', HELD.modifier);
        await waitCount(h, expStart);

        // Close a tab in the source window: N decrements.
        const onExtra = await stepTo(h, 'ArrowDown', 'H1 CountExtra', 6);
        if (onExtra) await c.key(h, 'x', HELD.modifier);
        const afterTabClose = onExtra ? await waitCount(h, expTabClose) : await footCount(c, h);

        // Navigate to LoneA's 1-tab window and empty it: Y decrements and X reflects live rank.
        const atLoneA = await stepTo(h, 'ArrowLeft', 'H1 CountLoneA', totals.windows);
        const onLoneA = await footCount(c, h);
        if (atLoneA) await c.key(h, 'x', HELD.modifier);
        const afterEmptyHold = atLoneA ? await waitCount(h, expEmptyHold) : await footCount(c, h);
        await c.key(h, 'ArrowLeft', HELD.modifier);
        const wrappedAfterEmpty = await waitCount(h, expWrappedAfterEmpty);

        // Navigate to LoneB's 1-tab window, enter search, close LoneB in search, verify counter + placeholder,
        // then leaveSearch() (pre-search window emptied during search).
        const atLoneB = await stepTo(h, 'ArrowLeft', 'H1 CountLoneB', totals.windows);
        const onLoneB = await footCount(c, h);
        await c.key(h, 'f', HELD.modifier);
        await until(async () => (await state(c, h)).fieldFocused, 1500);
        await c.release(h);
        const searchStart = await footGeom(c, h);
        await c.type(h, 'CountLoneB');
        const searchOnLoneB = await until(
          async () => (await state(c, h)).selected?.title === 'H1 CountLoneB',
          1500,
        ).catch(() => false);
        if (searchOnLoneB) await c.key(h, 'x', SEARCH_CLOSE_MOD);
        const searchAfterClose = searchOnLoneB
          ? await until(async () => {
              const g = await footGeom(c, h);
              return g?.countText === expSearchClose ? g : null;
            }, 1500).catch(() => footGeom(c, h))
          : await footGeom(c, h);
        await c.key(h, 'f', HELD.modifier);
        await until(async () => {
          const s = await state(c, h);
          return s.shown && !s.search;
        }, 1500).catch(() => null);
        const afterLeaveSearch = await waitCount(h, expLeaveSearch);
        await c.cancel(h);

        // Live Y: 2 -> 1 transition on closing the other window's only tab.
        const sourceTabs = await tabCount(c);
        const expSolo = `1 window · ${sourceTabs} tabs`;
        const expTwoStart = `1 / 2 windows · ${sourceTabs + 1} tabs`;
        const expTwoOther = `2 / 2 windows · ${sourceTabs + 1} tabs`;
        const [dropTab] = await c.scenario.tabs([`${c.base}/?name=CountDrop`]);
        const dropWin = await c.workerEval(`chrome.windows.create({tabId:${dropTab.id},focused:false,type:'normal'})`);
        await c.focus(c.source.id);
        await c.scenario.singleWindow([c.source.windowId, dropWin.id]);
        const twoHost = await c.open(flavor, { quickTap: 'flip', holdDelayMs: 0 });
        const twoStart = await footCount(c, twoHost);
        await c.key(twoHost, 'ArrowRight', HELD.modifier);
        const twoOther = await waitCount(twoHost, expTwoOther);
        const onDrop = twoOther === expTwoOther && (await state(c, twoHost)).selected?.title === 'H1 CountDrop';
        if (onDrop) await c.key(twoHost, 'x', HELD.modifier);
        const twoToOne = onDrop ? await waitCount(twoHost, expSolo) : await footCount(c, twoHost);
        const twoToOneNoStrip = !(await state(c, twoHost)).strip;
        await c.cancel(twoHost);

        // Solo mode via reversible singleWindow(): 1 window · N tabs in both hold and search.
        await c.scenario.singleWindow();
        const soloHost = await c.open(flavor, { quickTap: 'flip', holdDelayMs: 0 });
        const soloHold = await footCount(c, soloHost);
        const soloNoStrip = !(await state(c, soloHost)).strip;
        await c.key(soloHost, 'f', HELD.modifier);
        await until(async () => (await state(c, soloHost)).fieldFocused, 1500);
        const soloSearch = await footCount(c, soloHost);
        await c.cancel(soloHost);

        return {
          pass:
            totals.windows >= 14 &&
            !!startGeom &&
            near(startGeom.footHeight, 22) &&
            startGeom.sameLine &&
            startGeom.textGap >= 8 &&
            !startGeom.hintClips &&
            !startGeom.countClips &&
            startGeom.countText === expStart &&
            step2 === expStep2 &&
            wrapped === expWrapped &&
            onExtra &&
            afterTabClose === expTabClose &&
            atLoneA &&
            Boolean(onLoneA?.endsWith(` / ${totals.windows} windows · ${totals.tabs - 1} tabs`)) &&
            afterEmptyHold === expEmptyHold &&
            wrappedAfterEmpty === expWrappedAfterEmpty &&
            atLoneB &&
            Boolean(onLoneB?.endsWith(` / ${totals.windows - 1} windows · ${totals.tabs - 2} tabs`)) &&
            searchStart?.countText === expSearchStart &&
            searchStart?.placeholder === `Search ${totals.tabs - 2} tabs` &&
            searchAfterClose?.countText === expSearchClose &&
            searchAfterClose?.placeholder === `Search ${totals.tabs - 3} tabs` &&
            afterLeaveSearch === expLeaveSearch &&
            soloHold === expSolo &&
            soloNoStrip &&
            soloSearch === expSolo &&
            twoStart === expTwoStart &&
            twoOther === expTwoOther &&
            onDrop &&
            twoToOne === expSolo &&
            twoToOneNoStrip,
          measured: {
            totals,
            startGeom,
            step2,
            wrapped,
            onExtra,
            afterTabClose,
            atLoneA,
            onLoneA,
            afterEmptyHold,
            wrappedAfterEmpty,
            atLoneB,
            onLoneB,
            searchStart,
            searchAfterClose,
            afterLeaveSearch,
            soloHold,
            soloNoStrip,
            soloSearch,
            twoStart,
            twoOther,
            onDrop,
            twoToOne,
            twoToOneNoStrip,
          },
        };
      },
    );
    add(
      `10-window-count-fit-${flavor}`,
      'Kept-open + Large text (and narrow overlay 500/480 px) shows compact .foot-short at fixed height with >= 8 px gap and zero clipping for both standard and X-shortcut chord (AC-25; C-HOLD-38, C-TAP-12)',
      async () => {
        const totals = await listedTotals(c);
        const mac = process.platform === 'darwin';
        const standardSearchKey = mac ? 'Cmd+X' : 'Ctrl+X';
        const chordKey = mac ? 'Ctrl+Cmd+W' : 'Ctrl+Alt+W';
        const xShortcut = mac ? '⌘X' : 'Alt+X';
        const widths = flavor === 'overlay' ? [500, 480] : [1440];
        const cases = [];

        const checkCase = async ({ width, textSize, chord }) => {
          const expectedH = textSize === 'large' ? 25 : 22;
          const expectedHoldHint = `Enter, ${chord ? chordKey : 'X'} closes, Esc`;
          const expectedSearchHint = `Enter, ${chord ? chordKey : standardSearchKey} closes, Esc`;
          const expHoldCount = `1 / ${totals.windows} windows · ${totals.tabs} tabs`;
          const expSearchCount = `${totals.windows} windows · ${totals.tabs} tabs`;
          const h = await c.open(flavor, {
            quickTap: 'flip',
            onRelease: 'keep',
            textSize,
            width,
            reduceMotion: 'always',
          });
          await c.key(h, 'ArrowDown', HELD.modifier);
          await pause(25);
          await c.release(h);
          await until(async () => (await keptHint(c, h)) === expectedHoldHint, 1500).catch(() => null);
          const hold = await footGeom(c, h);
          await c.key(h, 'f', HELD.modifier);
          await until(async () => (await state(c, h)).fieldFocused, 1500);
          const search = await footGeom(c, h);
          await c.cancel(h);

          const ok = (g, hint, count) =>
            !!g &&
            near(g.footHeight, expectedH) &&
            g.hintClass === 'foot-short' &&
            g.hintText === hint &&
            g.countText === count &&
            g.sameLine &&
            g.textGap >= 8 &&
            !g.hintClips &&
            !g.countClips;
          const pass = ok(hold, expectedHoldHint, expHoldCount) && ok(search, expectedSearchHint, expSearchCount);
          cases.push({ width, textSize, chord, pass, hold, search });
        };

        for (const width of widths) await checkCase({ width, textSize: 'large', chord: false });
        if (flavor === 'overlay') await checkCase({ width: 480, textSize: 'default', chord: false });
        await c.scenario.shortcut(xShortcut);
        for (const width of widths) await checkCase({ width, textSize: 'large', chord: true });

        return {
          pass: cases.length > 0 && cases.every((x) => x.pass),
          measured: { totals, cases },
        };
      },
    );
    add(
      `10-fullscreen-badges-${flavor}`,
      'Browser fullscreen and HTML5 <video>.requestFullscreen() show 10 px top-left strip glyph + 12 px active-row glyph with "Fullscreen" aria-label in hold and search, coexist with audio without overlap, exclude background tabs and maximized windows, and remove badges after exiting fullscreen (AC-22, AC-23; C-WIN-18, C-A11Y-02)',
      async () => {
        // Temporary windows only (cleaned via c.scenario.tabs); never mutate baseline c.windows[1..13].
        c.scenario.reorders();
        const [fsActive, fsBg, videoTab, maxTab] = await c.scenario.tabs([
          `${c.base}/?name=FsActive`,
          `${c.base}/?name=FsBackground`,
          `${c.base}/?name=VideoStream`,
          `${c.base}/?name=MaxOnly`,
        ]);
        const fsWin = await c.workerEval(`chrome.windows.create({tabId:${fsActive.id},focused:false,type:'normal'})`);
        await c.workerEval(`chrome.tabs.move(${fsBg.id},{windowId:${fsWin.id},index:-1})`);
        await c.workerEval(`chrome.tabs.update(${fsActive.id},{active:true})`);
        const videoWin = await c.workerEval(
          `chrome.windows.create({tabId:${videoTab.id},focused:false,type:'normal'})`,
        );
        const maxWin = await c.workerEval(`chrome.windows.create({tabId:${maxTab.id},focused:false,type:'normal'})`);
        await c.workerEval(`chrome.windows.update(${fsWin.id},{state:'fullscreen'})`);
        await c.workerEval(`chrome.windows.update(${maxWin.id},{state:'maximized'})`);
        const videoPage = await c.pageFor(videoTab.id);
        const videoCdp = await videoPage.createCDPSession();
        const pre = {
          domFullscreen: /** @type {string | null} */ (null),
          states: /** @type {{ fs: string; video: string; max: string } | null} */ (null),
        };
        try {
          // Coexistence check (Done test 4): mark the browser-fullscreen window's active tab audible.
          await c.scenario.audible(fsActive.id);
          const h = await c.open(flavor, {
            quickTap: 'flip',
            holdDelayMs: 0,
            reduceMotion: 'always',
            beforePress: async () => {
              const r = await videoCdp.send('Runtime.evaluate', {
                expression: `(async()=>{
                  let v=document.querySelector('#h1-video');
                  if(!v){v=document.createElement('video');v.id='h1-video';v.muted=true;document.body.append(v);}
                  if(document.fullscreenElement!==v)await v.requestFullscreen();
                  return document.fullscreenElement?.id??null;
                })()`,
                awaitPromise: true,
                userGesture: true,
                returnByValue: true,
              });
              if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
              pre.domFullscreen = r.result?.value ?? null;
              pre.states = await until(async () => {
                const [fw, vw, mw] = await c.workerEval(
                  `Promise.all([chrome.windows.get(${fsWin.id}),chrome.windows.get(${videoWin.id}),chrome.windows.get(${maxWin.id})])`,
                );
                return fw.state === 'fullscreen' && vw.state === 'fullscreen' && mw.state === 'maximized'
                  ? { fs: fw.state, video: vw.state, max: mw.state }
                  : null;
              }, 2500).catch(() => null);
            },
          });
          const { strip: stripBefore } = await panelBadges(c, h);
          const fsCells = stripBefore?.cells.filter((x) => x.fs !== null) ?? [];
          const audioFsCell = fsCells.find((x) => x.sound !== null) ?? null;
          const videoFsCell = fsCells.find((x) => x.sound === null) ?? null;

          // Navigate in hold mode to browser-fullscreen, video-fullscreen, and maximized windows.
          const totalWindows = stripBefore?.cells.length ?? 20;
          const onFsWin = await stepToTitle(c, h, 'ArrowLeft', 'H1 FsActive', totalWindows);
          const holdFsRows = onFsWin ? (await panelBadges(c, h)).rows : [];
          const onVideoWin = await stepToTitle(c, h, 'ArrowLeft', 'H1 VideoStream', totalWindows);
          const holdVideoRows = onVideoWin ? (await panelBadges(c, h)).rows : [];
          const onMaxWin = await stepToTitle(c, h, 'ArrowLeft', 'H1 MaxOnly', totalWindows);
          const holdMaxRows = onMaxWin ? (await panelBadges(c, h)).rows : [];

          // Search mode: inspect active/background rows of browser-fullscreen window and video-fullscreen row.
          await c.key(h, 'f', HELD.modifier);
          await until(async () => (await state(c, h)).fieldFocused, 1500);
          await c.release(h);
          await c.type(h, 'Fs');
          const searchFsRows = await until(async () => {
            const { rows } = await panelBadges(c, h);
            return rows.some((r) => r.title === 'H1 FsActive') && rows.some((r) => r.title === 'H1 FsBackground')
              ? rows
              : null;
          }, 1500).catch(async () => (await panelBadges(c, h)).rows);
          await c.cancel(h);

          // Done test 2: exit both browser fullscreen and DOM video fullscreen, verify badges disappear on next open.
          await c.workerEval(`chrome.windows.update(${fsWin.id},{state:'normal'})`);
          await videoCdp.send('Runtime.evaluate', {
            expression: `document.fullscreenElement?document.exitFullscreen().then(()=>true):true`,
            awaitPromise: true,
            returnByValue: true,
          });
          const exitedStates = await until(async () => {
            const [fw, vw] = await c.workerEval(
              `Promise.all([chrome.windows.get(${fsWin.id}),chrome.windows.get(${videoWin.id})])`,
            );
            return fw.state === 'normal' && vw.state === 'normal' ? { fs: fw.state, video: vw.state } : null;
          }, 2500).catch(() => null);
          const h2 = await c.open(flavor, { quickTap: 'flip', holdDelayMs: 0, reduceMotion: 'always' });
          const { strip: stripAfter } = await panelBadges(c, h2);
          await c.key(h2, 'f', HELD.modifier);
          await until(async () => (await state(c, h2)).fieldFocused, 1500);
          await c.release(h2);
          await c.type(h2, 'FsActive');
          const searchAfter = await until(async () => {
            const { rows } = await panelBadges(c, h2);
            return rows.some((r) => r.title === 'H1 FsActive') ? rows : null;
          }, 1500).catch(async () => (await panelBadges(c, h2)).rows);
          await c.cancel(h2);

          const holdActive = holdFsRows.find((r) => r.title === 'H1 FsActive') ?? null;
          const holdBg = holdFsRows.find((r) => r.title === 'H1 FsBackground') ?? null;
          const holdVideo = holdVideoRows.find((r) => r.title === 'H1 VideoStream') ?? null;
          const holdMax = holdMaxRows.find((r) => r.title === 'H1 MaxOnly') ?? null;
          const searchActive = searchFsRows.find((r) => r.title === 'H1 FsActive') ?? null;
          const searchBg = searchFsRows.find((r) => r.title === 'H1 FsBackground') ?? null;
          const afterActive = searchAfter.find((r) => r.title === 'H1 FsActive') ?? null;

          const cellCoexists =
            !!audioFsCell?.fs &&
            !!audioFsCell.sound &&
            near(audioFsCell.fs.width, 10) &&
            near(audioFsCell.sound.width, 10) &&
            audioFsCell.fs.hidden === 'true' &&
            audioFsCell.sound.hidden === 'true' &&
            audioFsCell.fs.right <= audioFsCell.sound.left &&
            audioFsCell.fs.left >= audioFsCell.rect.left &&
            audioFsCell.fs.top >= audioFsCell.rect.top &&
            audioFsCell.fs.bottom <= audioFsCell.rect.bottom &&
            audioFsCell.sound.right <= audioFsCell.rect.right &&
            audioFsCell.sound.top >= audioFsCell.rect.top &&
            audioFsCell.sound.bottom <= audioFsCell.rect.bottom &&
            Boolean(audioFsCell.label?.includes('Playing sound, Fullscreen'));
          const videoCellOk =
            !!videoFsCell?.fs &&
            near(videoFsCell.fs.width, 10) &&
            videoFsCell.fs.hidden === 'true' &&
            Boolean(videoFsCell.label?.includes('Fullscreen'));
          const rowCoexists = (r) =>
            !!r?.fs &&
            !!r.sound &&
            near(r.fs.width, 12) &&
            near(r.sound.width, 12) &&
            r.fs.hidden === 'true' &&
            r.sound.hidden === 'true' &&
            r.sound.right <= r.fs.left &&
            Boolean(r.label?.includes('Playing sound, Fullscreen'));
          const videoRowOk =
            !!holdVideo?.fs &&
            near(holdVideo.fs.width, 12) &&
            holdVideo.fs.hidden === 'true' &&
            Boolean(holdVideo.label?.includes('Fullscreen'));

          return {
            pass:
              pre.domFullscreen === 'h1-video' &&
              pre.states?.fs === 'fullscreen' &&
              pre.states.video === 'fullscreen' &&
              pre.states.max === 'maximized' &&
              fsCells.length === 2 &&
              cellCoexists &&
              videoCellOk &&
              stripBefore.cells.filter((x) => x.label?.includes('Fullscreen')).length === 2 &&
              onFsWin &&
              rowCoexists(holdActive) &&
              !!holdBg &&
              holdBg.fs === null &&
              !holdBg.label?.includes('Fullscreen') &&
              onVideoWin &&
              videoRowOk &&
              onMaxWin &&
              !!holdMax &&
              holdMax.fs === null &&
              !holdMax.label?.includes('Fullscreen') &&
              rowCoexists(searchActive) &&
              !!searchBg &&
              searchBg.fs === null &&
              !searchBg.label?.includes('Fullscreen') &&
              exitedStates?.fs === 'normal' &&
              exitedStates.video === 'normal' &&
              stripAfter?.cells.every((x) => x.fs === null && !x.label?.includes('Fullscreen')) &&
              !!afterActive &&
              afterActive.fs === null &&
              !afterActive.label?.includes('Fullscreen'),
            measured: {
              domFullscreen: pre.domFullscreen,
              states: pre.states,
              audioFsCell,
              videoFsCell,
              fsCellCount: fsCells.length,
              holdActive,
              holdBg,
              holdVideo,
              holdMax,
              searchActive,
              searchBg,
              exitedStates,
              afterFsCells: stripAfter?.cells.filter((x) => x.fs !== null).length ?? null,
              afterActive,
            },
          };
        } finally {
          await videoCdp.detach().catch(() => {});
        }
      },
    );
    add(
      `10-fullscreen-search-${flavor}`,
      'Off-screen fullscreen window (past the 12 visible strip cells) is matched by "full" above "-fully" and by "fullscreen" alone with badge visible, and Enter activates that tab and requests window focus (AC-22, AC-23; C-WIN-18, C-SRCH-09, C-SRCH-10)',
      async () => {
        c.scenario.reorders();
        const [offscreenTab] = await c.scenario.tabs([
          `${c.base}/?name=OffscreenFs`,
          `${c.base}/?name=SuccessfullyBuilt`,
        ]);
        const offscreenWin = await c.workerEval(
          `chrome.windows.create({tabId:${offscreenTab.id},focused:false,type:'normal'})`,
        );
        await c.workerEval(`chrome.windows.update(${offscreenWin.id},{state:'fullscreen'})`);
        const offscreenState = await until(
          () => c.workerEval(`chrome.windows.get(${offscreenWin.id}).then(w=>w.state==='fullscreen'&&w.state)`),
          2500,
        ).catch(() => null);

        const h = await c.open(flavor, { quickTap: 'flip', holdDelayMs: 0, reduceMotion: 'always' });
        const { strip } = await panelBadges(c, h);
        const offscreenCell = strip?.cells.find((x) => x.fs !== null) ?? null;

        await c.key(h, 'f', HELD.modifier);
        await until(async () => (await state(c, h)).fieldFocused, 1500);
        await c.release(h);
        await c.type(h, 'full');
        const afterFull = await until(async () => {
          const s = await state(c, h);
          return s.fieldText === 'full' && s.rows?.[0]?.title === 'H1 OffscreenFs' ? s : null;
        }, 1500).catch(() => state(c, h));
        const { rows: fullRows } = await panelBadges(c, h);

        await c.type(h, 'screen');
        const afterFullscreen = await until(async () => {
          const s = await state(c, h);
          return s.fieldText === 'fullscreen' && s.rows?.length === 1 && s.rows[0]?.title === 'H1 OffscreenFs'
            ? s
            : null;
        }, 1500).catch(() => state(c, h));
        const { rows: fullscreenRows } = await panelBadges(c, h);

        const focusBefore = (await c.focusRequests()).length;
        await c.key(h, 'Enter');
        const ended = await closed(c, h);
        const focusAfter = await until(async () => {
          const reqs = (await c.focusRequests()).slice(focusBefore);
          return reqs.some((req) => req.windowId === offscreenWin.id) ? reqs : null;
        }, 1500).catch(async () => (await c.focusRequests()).slice(focusBefore));
        const targetActive = await active(c, offscreenWin.id);
        const focusRequested = focusAfter.some((req) => req.windowId === offscreenWin.id);

        const fullHit = fullRows[0] ?? null;
        const fsHit = fullscreenRows[0] ?? null;
        return {
          pass:
            offscreenState === 'fullscreen' &&
            !!offscreenCell &&
            offscreenCell.index >= 12 &&
            offscreenCell.rect.right > strip.right &&
            afterFull.fieldText === 'full' &&
            fullHit?.title === 'H1 OffscreenFs' &&
            fullRows.some((r) => r.title === 'H1 SuccessfullyBuilt') &&
            near(fullHit?.fs?.width, 12) &&
            fullHit?.fs?.hidden === 'true' &&
            Boolean(fullHit?.label?.includes('Fullscreen')) &&
            afterFullscreen.fieldText === 'fullscreen' &&
            fullscreenRows.length === 1 &&
            fsHit?.title === 'H1 OffscreenFs' &&
            near(fsHit?.fs?.width, 12) &&
            !ended.connected &&
            targetActive.id === offscreenTab.id &&
            focusRequested,
          measured: {
            offscreenState,
            offscreenCell,
            stripRight: strip?.right ?? null,
            fullRows,
            fullscreenRows,
            ended: { connected: ended.connected, shown: ended.shown },
            targetActive,
            focusAfter,
          },
        };
      },
    );
  }
}
