import assert from 'node:assert/strict';
import path from 'node:path';
import { benchmarkAB, interleave } from './ab.mjs';
import { AB_PROFILE, chromeArgsForTabs, idleSpec, withOverlaySession } from './overlay.mjs';
import { STAGES } from './results.mjs';
import { build, chromeExecutable } from './runtime.mjs';

export async function overlayAB(refs, { tabs, windows, runs, idleMode }) {
  assert(runs >= 2, 'A/B needs at least two blocks');
  await benchmarkAB(
    'overlay',
    refs,
    async (directory, log, signal) => {
      await build('just', ['build-timing'], log, signal, directory);
      return path.join(directory, 'dist-timing');
    },
    async (arms, scratch, signal) => {
      const executable = await chromeExecutable();
      const openArm = (side, run) =>
        withOverlaySession(
          { executable, directory: scratch, tabs, windows, extension: arms[side], signal, idleMode },
          run,
        );
      return await openArm('base', (base) =>
        openArm('candidate', async (candidate) => {
          assert.equal(base.chrome, candidate.chrome, 'Chrome changed during A/B');
          const sessions = { base, candidate };
          // Start both arms idling immediately so while one arm runs its block turn, the other arm's MV3 worker
          // naturally counts down to idle in parallel.
          await Promise.all([base.beginIdle(), candidate.beginIdle()]);
          let completed = 0;
          const remainingBySide = { base: runs, candidate: runs };
          const blocks = await interleave(runs, 0, signal, async (side) => {
            remainingBySide[side]--;
            const pair = await sessions[side].runPair(undefined, { prepareNextIdle: remainingBySide[side] > 0 });
            completed++;
            if (completed % 10 === 0 || completed === runs * 2)
              console.log('Completed ' + completed + ' of ' + runs * 2 + ' A/B after-idle and warm pairs.');
            return pair.trials;
          });
          return {
            chrome: base.chrome,
            chromeArgs: chromeArgsForTabs(tabs, windows),
            coldProfile: AB_PROFILE,
            idle: idleSpec(idleMode),
            realTabs: tabs,
            windows,
            tabState: { base: base.meta().tabState, candidate: candidate.meta().tabState },
            chromeProcesses: { base: base.meta().chromeProcesses, candidate: candidate.meta().chromeProcesses },
            chromeShutdownVerified: true,
            sections: [
              {
                label: tabs + ' tabs / ' + windows + ' window' + (windows === 1 ? '' : 's') + ' in Chrome',
                stages: STAGES,
                blocks,
                digits: 2,
              },
            ],
          };
        }),
      );
    },
  );
}
