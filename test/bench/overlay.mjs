import fs from 'node:fs';
import path from 'node:path';
import { fixtureServer } from '../chrome/fixtures.mjs';
import { IDLE_BUDGET_MS, IDLE_QUIET_MS, beginIdle, fixtureTabs, restoreAfterTrial, runTrial } from './journey.mjs';
import { BOOTS, measurements, rounded } from './results.mjs';
import { BENCH_CHROME_ARGS, RENDERER_PROCESS_LIMIT, closeFixtureServer, withBenchChrome } from './runtime.mjs';

export { BOOTS };
export const COLD_PROFILE = 'one reused profile per run';
export const AB_PROFILE = 'one reused profile per arm across interleaved blocks';

export function idleSpec(idleMode) {
  return idleMode === 'stop'
    ? {
        mode: 'stop',
        quietMs: IDLE_QUIET_MS,
        description:
          'extension worker closed via CDP and left absent for ' +
          IDLE_QUIET_MS +
          ' ms before the press (fast mode; does not wait out Chrome MV3 idle timer).',
      }
    : {
        mode: 'natural',
        budgetMs: IDLE_BUDGET_MS,
        quietMs: IDLE_QUIET_MS,
        description:
          'no list open, all worker CDP sessions detached, waited for Chrome native MV3 service worker shutdown within ' +
          IDLE_BUDGET_MS / 1000 +
          ' s (C-SW-03), then verified absent for ' +
          IDLE_QUIET_MS +
          ' ms with zero self-wakes before pressing.',
      };
}

export function chromeArgsForTabs(tabs, windows = 1) {
  const base = windows > 1 ? ['--run-all-compositor-stages-before-draw'] : BENCH_CHROME_ARGS;
  return tabs > 100 ? [...base, '--renderer-process-limit=' + RENDERER_PROCESS_LIMIT] : [...base];
}

export async function withOverlayFixture(executable, directory, tabs, extension, signal, run, options = {}) {
  const { windows = 1, chromeArgs = chromeArgsForTabs(tabs, windows) } = options;
  const server = await fixtureServer();
  try {
    return await withBenchChrome(
      executable,
      directory,
      signal,
      async (browser, version, profile) => {
        const fixture = await fixtureTabs(browser, server, tabs, extension, { windows, profile });
        return await run(browser, fixture, version);
      },
      chromeArgs,
    );
  } finally {
    await closeFixtureServer(server);
  }
}

export async function withOverlaySession(
  { executable, directory, tabs, windows = 1, extension, signal, idleMode = 'natural' },
  run,
) {
  signal.throwIfAborted();
  using scratch = fs.mkdtempDisposableSync(path.join(directory, 'overlay-chrome-'));
  return await withOverlayFixture(
    executable,
    scratch.path,
    tabs,
    extension,
    signal,
    async (browser, fixture, chrome) => {
      async function runPair(makeTrace, { prepareNextIdle = false } = {}) {
        const trials = [];
        const traces = [];
        for (const boot of BOOTS) {
          signal.throwIfAborted();
          const trace = makeTrace?.(fixture.root, boot);
          const { marks, gateWaited, loadBefore, closedFixture, target, idleInfo } = await runTrial(
            browser,
            fixture,
            boot,
            trace,
            signal,
            { idleMode },
          );
          if (trace) {
            traces.push({ ...trace.summary(), load: loadBefore, ...(idleInfo ? { idle: idleInfo } : {}) });
          } else {
            const trial = {
              boot,
              load: loadBefore,
              gateWaited,
              ms: measurements(boot, marks),
              ...(idleInfo
                ? { idle: { mode: idleInfo.mode, stopWaitMs: idleInfo.stopWaitMs, quietMs: idleInfo.quietMs } }
                : {}),
            };
            if (boot === 'idle') {
              trial.workerStartup = {
                requestToOriginMs: rounded(marks.workerOrigin - marks.request),
                originToEntryMs: rounded(marks.entry - marks.workerOrigin),
              };
            }
            trials.push(trial);
          }
          await restoreAfterTrial(browser, fixture, closedFixture, target);
        }
        if (prepareNextIdle) await beginIdle(browser, fixture, idleMode);
        return { trials, traces };
      }

      return await run({
        chrome,
        fixture,
        beginIdle: () => beginIdle(browser, fixture, idleMode),
        runPair,
        meta: () => ({
          chrome,
          tabState: fixture.tabState,
          chromeProcesses: fixture.chromeProcesses,
        }),
      });
    },
    { windows },
  );
}

export async function overlayPair(config, makeTrace) {
  return await withOverlaySession(config, async (session) => {
    const { trials, traces } = await session.runPair(makeTrace);
    return { ...session.meta(), trials, traces };
  });
}
