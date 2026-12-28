import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { scrub } from '../chrome/support.mjs';
import { COLD_PROFILE, chromeArgsForTabs, idleSpec, withOverlaySession } from './overlay.mjs';
import { RESULT_SCHEMA, compare, summarize, summaryMarkdown } from './results.mjs';
import { traceRun } from './trace.mjs';
import { benchSignal, build, chromeExecutable, command, load, utc, withBenchLock } from './runtime.mjs';

function options(args) {
  let tabs = 100,
    windows = null,
    runs = 20,
    idleMode = 'natural';
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    if (flag === '--idle') {
      assert(value === 'natural' || value === 'stop', 'Expected --idle natural or --idle stop');
      idleMode = value;
      continue;
    }
    const count = Number(value);
    assert(
      /^\d+$/.test(value ?? '') && Number.isSafeInteger(count),
      'Expected a whole number for --tabs, --windows or --runs',
    );
    if (flag === '--tabs') tabs = count;
    else if (flag === '--windows') windows = count;
    else if (flag === '--runs') runs = count;
    else throw new Error('Usage: just bench [--tabs N] [--windows N] [--runs N] [--idle natural|stop]');
  }
  assert(tabs >= 3 && tabs <= 500, 'Benchmark tab count must be between 3 and 500');
  windows ??= tabs <= 100 ? 1 : Math.min(9, Math.floor(tabs / 2));
  assert(windows >= 1 && (windows === 1 || windows * 2 <= tabs), 'Window count must leave at least 2 tabs per window');
  assert(runs >= 1, 'At least one sample per worker condition is required');
  return { tabs, windows, runs, idleMode };
}

async function measure({ tabs, windows, runs, idleMode }, output, directory, signal) {
  const start = load();
  const executable = await chromeExecutable();
  const config = {
    executable,
    directory,
    tabs,
    windows,
    extension: path.resolve('dist-timing'),
    signal,
    idleMode,
  };
  return await withOverlaySession(config, async (session) => {
    const trials = [];
    await session.beginIdle();
    for (let i = 0; i < runs; i++) {
      const pair = await session.runPair(undefined, { prepareNextIdle: true });
      trials.push(...pair.trials);
      if ((i + 1) % 5 === 0 || i + 1 === runs)
        console.log('Completed ' + (i + 1) + ' of ' + runs + ' after-idle and warm pairs.');
    }
    const { traces } = await session.runPair((root, boot) => traceRun(root, output, boot), {
      prepareNextIdle: false,
    });
    const { chrome, tabState, chromeProcesses } = session.meta();
    return {
      chrome,
      coldProfile: COLD_PROFILE,
      idle: idleSpec(idleMode),
      tabState,
      chromeProcesses,
      load: { start, end: load() },
      trials,
      traces,
      stages: summarize(trials),
      chromeShutdownVerified: true,
    };
  });
}

async function bench(config) {
  const signal = benchSignal();
  await withBenchLock(signal, async (scratch) => {
    const now = new Date();
    const commit = command('git', ['rev-parse', 'HEAD']);
    const dirty = Boolean(command('git', ['status', '--porcelain', '--untracked-files=no']));
    const output = path.join('.bench', 'runs', now.toISOString().replace(/[:.]/g, '-'));
    await build('just', ['build-timing'], path.join(scratch, 'build.log'), signal);
    fs.mkdirSync(output, { recursive: true, mode: 0o700 });
    let data;
    try {
      data = await measure(config, output, scratch, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
    const result = {
      schema: RESULT_SCHEMA,
      commit,
      dirty,
      started: utc(now),
      tabs: config.tabs,
      windows: config.windows,
      runsPerBoot: config.runs,
      logicalCpus: cpus().length,
      chromeArgs: chromeArgsForTabs(config.tabs, config.windows),
      ...data,
    };
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    fs.writeFileSync(path.join(output, 'summary.md'), summaryMarkdown(result), { flag: 'wx' });
    console.log('Results and traces saved in ' + output + '. Chrome shutdown verified.');
  });
}

try {
  const args = process.argv.slice(2);
  if (args[0] === 'scale') {
    const { scale } = await import('./scale/run.mjs');
    await scale(args.slice(1));
  } else if (args[0] === 'tap') {
    const { tap } = await import('./tap.mjs');
    await tap(args.slice(1));
  } else if (args[0] === 'compare') {
    assert(args.length === 3, 'Usage: just bench compare BEFORE AFTER');
    console.log(compare(args[1], args[2]));
  } else if (args[0] === 'ab') {
    assert(
      args.length >= 3,
      'Usage: just bench ab BASE CANDIDATE [--tabs N] [--windows N] [--runs N] [--idle natural|stop]',
    );
    const { overlayAB } = await import('./overlay-ab.mjs');
    await overlayAB(args.slice(1, 3), options(args.slice(3)));
  } else {
    await bench(options(args));
  }
} catch (error) {
  const detail = scrub(error.message);
  console.error(
    'Benchmark failed. ' + (process.env.TMPDIR ? detail.replaceAll(process.env.TMPDIR, '[temp]/') : detail),
  );
  process.exitCode = error.exitCode ?? 1;
}
