import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SEARCH_KEYS, MOVES } from './journey.mjs';

export const RESULT_SCHEMA = 4;
export const BOOTS = ['idle', 'warm'];
const BOOT_LABEL = { idle: 'after idle', warm: 'warm' };
const BOOT_SUFFIX = { idle: 'Idle', warm: 'Warm' };

const CLOSE_INDEX = SEARCH_KEYS.length + MOVES;
const ENTER_INDEX = CLOSE_INDEX + 1;
const CLOCK_SKEW_MS = 1;

const stage = (id, label, spec, boot, diagnostic = false) => ({
  id,
  label,
  ...spec,
  ...(boot ? { boot } : {}),
  ...(diagnostic ? { diagnostic: true } : {}),
});
const byBoot = (build) => BOOTS.flatMap((boot) => build(boot, BOOT_SUFFIX[boot], BOOT_LABEL[boot]));

export const inputStages = (id, label, i) => [
  stage(id + 'Frame', label + ' to frame', { start: ['keys', i], end: ['frameProxies', i] }),
  stage(id, label + ' to DOM', { start: ['keys', i], end: ['frames', i] }, undefined, true),
];

const activeInputParts = (i) => [
  [
    ['keys', i],
    ['frames', i],
  ],
  [
    ['renderTurns', i],
    ['frameProxies', i],
  ],
];
const activeInput = (i) => ({ parts: activeInputParts(i) });
const inputSpan = (endKey) => (i) => ({ start: ['keys', i], end: [endKey, i] });
const searchSamples = (build) => SEARCH_KEYS.map((_, i) => build(i));
const moveSamples = (build) => Array.from({ length: MOVES }, (_, i) => build(SEARCH_KEYS.length + i));

export const STAGES = [
  // Primary user-felt steps: each has its own row, both after idle and warm.
  // Visual steps measure active time to frame: (input -> DOM) + (rAF render turn -> post-paint frame proxy),
  // excluding idle 60 Hz vsync wait on multi-window runs; full wall-to-frame (incl. vsync) is in diagnostics.
  ...byBoot((boot, suffix, name) => [
    stage(
      'open' + suffix,
      'Press to list (' + name + ')',
      {
        parts: [
          ['request', 'listEnd'],
          ['openRenderTurn', 'firstFrame'],
        ],
      },
      boot,
    ),
  ]),
  ...byBoot((boot, suffix, name) => [
    stage('move' + suffix, 'Arrow (' + name + ')', { samples: moveSamples(activeInput) }, boot),
  ]),
  ...byBoot((boot, suffix, name) => [
    stage('search' + suffix, 'Search letter (' + name + ')', { samples: searchSamples(activeInput) }, boot),
  ]),
  ...byBoot((boot, suffix, name) => [stage('close' + suffix, 'Close (' + name + ')', activeInput(CLOSE_INDEX), boot)]),
  ...byBoot((boot, suffix, name) => [
    stage(
      'switch' + suffix,
      'Enter to switch (' + name + ')',
      { start: ['keys', ENTER_INDEX], end: 'activated' },
      boot,
    ),
  ]),

  // Diagnostic breakdowns by boot condition.
  stage('wakeIdle', 'Service worker wake (after idle)', { start: 'request', end: 'entry' }, 'idle', true),
  stage('wakeWarm', 'Service worker dispatch (warm)', { start: 'request', end: 'entry' }, 'warm', true),
  ...byBoot((boot, suffix, name) => [
    stage('tabQuery' + suffix, 'Tab query (' + name + ')', { start: 'queryStart', end: 'queryEnd' }, boot, true),
    stage(
      'prepareOverlay' + suffix,
      'Query complete to overlay start send (' + name + ')',
      { start: 'queryEnd', end: 'startSent' },
      boot,
      true,
    ),
    stage(
      'hostMessage' + suffix,
      'Worker message to content script (' + name + ')',
      { start: 'startSent', end: 'startReceived' },
      boot,
      true,
    ),
    stage(
      'listRender' + suffix,
      'Initial list render (' + name + ')',
      { start: 'listStart', end: 'listEnd' },
      boot,
      true,
    ),
    stage(
      'firstPaint' + suffix,
      'Overlay receive to first frame proxy (' + name + ')',
      {
        parts: [
          ['startReceived', 'listEnd'],
          ['openRenderTurn', 'firstFrame'],
        ],
      },
      boot,
      true,
    ),
  ]),
  ...SEARCH_KEYS.flatMap((key, i) =>
    byBoot((boot, suffix, name) => [
      stage(
        'search' + (i + 1) + 'Frame' + suffix,
        'Search key ' + key.toUpperCase() + ' to frame (' + name + ')',
        activeInput(i),
        boot,
        true,
      ),
    ]),
  ),
  ...byBoot((boot, suffix, name) => [
    stage(
      'searchDom' + suffix,
      'Search letter to DOM (' + name + ')',
      { samples: searchSamples(inputSpan('frames')) },
      boot,
      true,
    ),
    stage('moveDom' + suffix, 'Arrow to DOM (' + name + ')', { samples: moveSamples(inputSpan('frames')) }, boot, true),
    stage('closeDom' + suffix, 'Close to DOM (' + name + ')', inputSpan('frames')(CLOSE_INDEX), boot, true),
    stage(
      'openWall' + suffix,
      'Press to list wall incl. vsync (' + name + ')',
      { start: 'request', end: 'firstFrame' },
      boot,
      true,
    ),
    stage(
      'moveWall' + suffix,
      'Arrow wall incl. vsync (' + name + ')',
      { samples: moveSamples(inputSpan('frameProxies')) },
      boot,
      true,
    ),
    stage(
      'searchWall' + suffix,
      'Search letter wall incl. vsync (' + name + ')',
      { samples: searchSamples(inputSpan('frameProxies')) },
      boot,
      true,
    ),
    stage(
      'closeWall' + suffix,
      'Close wall incl. vsync (' + name + ')',
      inputSpan('frameProxies')(CLOSE_INDEX),
      boot,
      true,
    ),
    stage(
      'switchSettled' + suffix,
      'Enter to switch settled (' + name + ')',
      { start: ['keys', ENTER_INDEX], end: 'switchSettled' },
      boot,
      true,
    ),
  ]),
];

export function stageSpans(stages, marks) {
  const read = (ref) => (typeof ref === 'string' ? marks[ref] : marks[ref[0]]?.[ref[1]]);
  const pair = (id, start, end) => {
    const from = read(start),
      to = read(end);
    assert(
      Number.isFinite(from) && Number.isFinite(to) && to >= from - CLOCK_SKEW_MS,
      'Missing or unordered timing markers for ' + id,
    );
    return { from, to: Math.max(from, to) };
  };
  const resolve = (id, spec) =>
    spec.parts ? { parts: spec.parts.map(([start, end]) => pair(id, start, end)) } : pair(id, spec.start, spec.end);
  return stages.map((item) =>
    item.samples
      ? { id: item.id, samples: item.samples.map((sample) => resolve(item.id, sample)) }
      : { id: item.id, ...resolve(item.id, item) },
  );
}

export const spans = (boot, marks) =>
  stageSpans(
    STAGES.filter((item) => !item.boot || item.boot === boot),
    marks,
  );

export const rounded = (ms) => Number(ms.toFixed(2));
export const display = (ms) => ms.toFixed(2);
const durationOf = (entry) =>
  entry.parts ? entry.parts.reduce((sum, { from, to }) => sum + (to - from), 0) : entry.to - entry.from;

export const measurements = (boot, marks) =>
  Object.fromEntries(
    spans(boot, marks).map((item) => [
      item.id,
      item.samples ? item.samples.map((sample) => rounded(durationOf(sample))) : rounded(durationOf(item)),
    ]),
  );

export function sampleStats(samples, round = rounded) {
  const values = samples.toSorted((a, b) => a - b);
  const count = values.length;
  assert(count > 0, 'Expected benchmark samples');
  const median = (values[Math.floor((count - 1) / 2)] + values[Math.floor(count / 2)]) / 2;
  return {
    count,
    medianMs: round(median),
    p95Ms: round(values[Math.ceil(count * 0.95) - 1]),
    worstMs: round(values.at(-1)),
  };
}

export function summarize(trials) {
  return Object.fromEntries(
    STAGES.map(({ id }) => {
      const values = trials.flatMap((trial) => {
        if (!Object.hasOwn(trial.ms, id)) return [];
        const raw = trial.ms[id];
        return Array.isArray(raw) ? raw : [raw];
      });
      return [id, sampleStats(values)];
    }),
  );
}

function stageRows(stages, statsById) {
  return stages.map(({ id, label }) => {
    const stats = statsById[id];
    return (
      '| ' +
      [label, stats.count, display(stats.medianMs), display(stats.p95Ms), display(stats.worstMs)].join(' | ') +
      ' |'
    );
  });
}

export function summaryMarkdown(result) {
  const open = result.load.start.join(', ');
  const close = result.load.end.join(', ');
  const primary = STAGES.filter(({ diagnostic }) => !diagnostic);
  const diagnostics = STAGES.filter(({ diagnostic }) => diagnostic);
  const slowest = primary.toSorted((a, b) => result.stages[b.id].medianMs - result.stages[a.id].medianMs).slice(0, 5);
  const hotspots = slowest.map(({ id, label }) => {
    const perBoot = result.traces
      .filter((trace) => trace.stages[id])
      .map((trace) => {
        const functions = trace.stages[id].top.map(({ name, selfMs }) => name + ' (' + display(selfMs) + ' ms)');
        return trace.boot + ' ' + (functions.join(', ') || 'had no attributed JavaScript samples');
      });
    return '- **' + label + '**. ' + perBoot.join('. ') + '.';
  });
  const paints = result.traces.map(({ boot, rendererPaints, firstRendererPaintMs }) =>
    firstRendererPaintMs === null
      ? 'the ' + boot + ' trace had zero renderer Paint events within the bracket'
      : 'the ' +
        boot +
        ' trace had ' +
        rendererPaints +
        ' renderer Paint events, first at ' +
        display(firstRendererPaintMs) +
        ' ms from start receipt',
  );
  const tabSummary = result.tabState
    ? result.tabState.live + ' live, ' + result.tabState.discarded + ' discarded'
    : 'all live';
  const procSummary = result.chromeProcesses
    ? 'Peak Chrome processes: ' +
      result.chromeProcesses.peakProfile +
      ' in this profile (' +
      result.chromeProcesses.peakTotal +
      ' Chrome for Testing total on the Mac). '
    : '';
  const idleSummary = result.idle ? 'After-idle condition: ' + result.idle.description + ' ' : '';
  return [
    'Written by tm/generalist (GPT-6).',
    '',
    '# Lilotab headless benchmark',
    '',
    result.started +
      '. ' +
      result.tabs +
      ' local tabs across ' +
      (result.windows ?? 1) +
      ' window' +
      ((result.windows ?? 1) === 1 ? '' : 's') +
      ' (' +
      tabSummary +
      '), ' +
      result.runsPerBoot +
      ' trials per condition, ' +
      result.coldProfile +
      ', Chrome for Testing ' +
      result.chrome +
      '.',
    '',
    'Measured commit `' +
      result.commit +
      '`. ' +
      (result.dirty ? 'Tracked working tree had changes. ' : '') +
      result.logicalCpus +
      ' logical CPUs. ' +
      procSummary +
      idleSummary +
      'The 1, 5 and 15 minute load averages were ' +
      open +
      ' at entry and ' +
      close +
      ' at exit.',
    '',
    '## User-felt steps',
    '',
    '| Step | Samples | Median (ms) | p95 (ms) | Worst (ms) |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...stageRows(primary, result.stages),
    '',
    '## Diagnostic breakdown',
    '',
    '| Stage | Samples | Median (ms) | p95 (ms) | Worst (ms) |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...stageRows(diagnostics, result.stages),
    '',
    '## CDP trace hot spots',
    '',
    'The five user-felt steps with the largest medians, using sampled JavaScript self time from one separate trace per condition. Stages overlap.',
    '',
    ...hotspots,
    '',
    'Between the list render and the frame proxy, ' + paints.join(', and ') + '.',
    '',
    'The overlay frame proxy is a task posted from the animation callback after the DOM update. Primary visual rows (Press to list, Arrow, Search letter, Close) report active time to frame — (input to DOM) + (rAF callback to post-paint frame proxy) — which includes worker IPC, core work, DOM updates and Blink style/layout/paint/commit while excluding pure idle 60 Hz vsync sleep; full wall-to-frame (including vsync) and keydown-to-DOM rows are in the diagnostic breakdown. The run measures Chrome tab activation and trusted in-page key dispatch. Native shortcut delivery, display presentation and OS focus are unmeasured.',
    '',
  ].join('\n');
}

export function compare(beforePath, afterPath) {
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const before = read(beforePath),
    after = read(afterPath);
  assert(
    before.schema === RESULT_SCHEMA &&
      after.schema === RESULT_SCHEMA &&
      before.tabs === after.tabs &&
      (before.windows ?? 1) === (after.windows ?? 1),
    'Compare current benchmark results with the same tab and window count',
  );
  return compareStages(STAGES, before.stages, after.stages);
}

export function compareStages(stages, before, after, format = display) {
  const signed = (ms) => (ms > 0 ? '+' : '') + format(ms);
  const lines = ['Stage | Before median → after (Δ ms) | Before p95 → after (Δ ms) | Before worst → after (Δ ms)'];
  for (const { id, label } of stages.filter(({ diagnostic }) => !diagnostic)) {
    const old = before[id],
      current = after[id];
    assert(
      [old?.medianMs, current?.medianMs, old?.p95Ms, current?.p95Ms].every(Number.isFinite),
      'Missing stage ' + id,
    );
    const pair = (field) =>
      Number.isFinite(old[field]) && Number.isFinite(current[field])
        ? format(old[field]) + ' → ' + format(current[field]) + ' (' + signed(current[field] - old[field]) + ')'
        : 'n/a';
    lines.push([label, pair('medianMs'), pair('p95Ms'), pair('worstMs')].join(' | '));
  }
  return lines.join('\n');
}
