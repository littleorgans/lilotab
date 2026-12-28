Written by tm/generalist (GPT-6).

# Lilotab overlay benchmark

```sh
mise exec -- just bench
mise exec -- just bench --tabs 324 --windows 9 --runs 20
mise exec -- just bench --tabs 25 --runs 20
mise exec -- just bench compare .bench/runs/BEFORE/results.json .bench/runs/AFTER/results.json
mise exec -- just bench ab BASE CANDIDATE --tabs 324 --windows 9 --runs 20
```

The defaults are 100 tabs in one window and 20 pairs of after-idle and warm trials. `--tabs` accepts 3 to 500 tabs (at least two `Alpha` tabs remain for closing and switching after filtering); `--windows` defaults to 1 up to 100 tabs and 9 above 100 tabs (for example `--tabs 324` opens 324 tabs across 9 normal windows, 36 per window, leaving every window's active home tab non-`Alpha` so closing and switching always hit inactive tabs). `--idle` accepts `natural` (default) or `stop`. A further after-idle and warm pair captures CPU and renderer traces outside the latency statistics.

The recipe uses `just build-timing` and the pinned Chrome for Testing and loopback fixture from `test/chrome/`. It needs an absolute `TMPDIR` and either Linux `flock` or macOS `lockf` with file descriptor support. First use downloads the pinned browser, while the workload loads pages solely from the fixture server.

The runner holds a file lock on `lilotab-bench.lock.guard` through Chrome shutdown and publishes its PID in `lilotab-bench.lock`. The guard file stays in place so waiters share one inode. A waiter checks once a minute for up to 30 minutes and can replace a reservation whose owner PID is gone. An older lock directory has no PID and stays reserved until it is removed. Chrome uses a disposable profile under `TMPDIR`.

Standalone runs reuse one headless browser profile across all `runs` pairs plus the traced pair, and `ab` reuses one profile per arm across interleaved blocks (relaunching 324 tabs across 9 windows per pair would exceed the 20/40 minute time budgets and is less realistic than keeping tabs open while Lilotab goes idle). Between trials, the runner recreates the closed fixture tab in its original window, restores any switched window's home tab, returns focus to the source tab and verifies the exact tab and window counts. Above 100 tabs, Chrome launches with `--renderer-process-limit=24` so same-origin tabs share renderers instead of spawning hundreds of processes; ramp-up also checks Chrome for Testing process counts and stops before 400. Results record the live/discarded tab counts and peak profile and total Chrome for Testing process counts.

An unmeasured toolbar action grants the source tab access during setup. The probe requests Search tabs from the active source tab's extension isolated world with `chrome.runtime.sendMessage`. In the timing build, `registerEntry` calls the registered `chrome.commands.onCommand` callback with `search-tabs` and Chrome's sender tab.

Each pair runs an **after-idle** trial followed by a **warm** trial:

- **After-idle (`--idle natural`, default):** after reloading and arming the source tab with no list open, the runner detaches every CDP session from the extension service worker and leaves Lilotab alone with no polling, alarms or keepalive. It waits for Chrome's native MV3 idle shutdown to destroy the worker target within 45 s (verifying contract C-SW-03), then waits a further 1.5 s confirming the worker stays absent with zero self-wakes before pressing. In `ab`, the waiting arm begins its idle countdown immediately after finishing its turn so both arms reach native MV3 idle without doubling wall time. `--idle stop` closes the worker immediately over CDP plus 1.5 s quiet settle for fast diagnostic runs. After the request, the runner verifies a new worker started (`workerOrigin >= request` and `firstOfBoot === true`).
- **Warm:** uses the same live worker (`workerOrigin` unchanged, `firstOfBoot === false`).

Each trial reloads the source document. The visible list starts with all rows, then the harness sends A, L, P, H, three Down presses, the platform close chord (`Ctrl+Cmd+W` on macOS, `Ctrl+Alt+W` elsewhere, over CDP `Input.dispatchKeyEvent`), and Enter. The runner checks each list and highlight before sending the next key, verifies the closed row leaves the rendered list and Chrome closes that tab, verifies the active destination tab in its window, and checks the gesture timing record.

Single-window headless benchmarks (`--windows 1`, `scale`, `tap`) pass `--disable-frame-rate-limit`, `--disable-gpu-vsync` and `--run-all-compositor-stages-before-draw`. Multi-window runs (`--windows > 1`) keep `--run-all-compositor-stages-before-draw` and omit `--disable-frame-rate-limit` and `--disable-gpu-vsync` so background headless windows do not spin compositors across CPU cores. A DOM update schedules an animation callback (`lilotab:render-turn`), which posts a `MessageChannel` task (`lilotab:open-frame` / `lilotab:input-frame`) after the rendering turn. To avoid 60 Hz vsync phase-lock hiding sub-frame improvements across multi-window runs, primary visual rows (`Press to list`, `Arrow`, `Search letter`, `Close`) report **active time to frame**: `(input → DOM update) + (rAF callback → post-paint frame proxy)`, which includes all worker IPC, core work, DOM updates, forced layouts, Blink style/layout/prepaint/paint and commit while excluding pure idle vsync wait between DOM completion and the next 60 Hz tick. Both full wall-to-frame (including 60 Hz vsync) and keydown-to-DOM rows are also reported in the diagnostic breakdown. Each search, arrow and close starts at trusted keydown in window capture. The switch boundary is Chrome's `tabs.onActivated` event (`Enter to switch`), with `Enter to switch settled` (including cross-window `windows.update`) in diagnostics. Native shortcut and hardware key latency, real display presentation, OS focus and the hold dwell path remain unmeasured in the search trials.

Each run writes `results.json`, `summary.md`, `idle.trace.json` and `warm.trace.json` under the ignored `.bench/runs/` directory. The JSON includes the measured commit, the tracked tree's dirty flag, logical CPU count, Chrome flags, tab state (live/discarded), peak process counts, idle settings, and the 1, 5 and 15 minute system load averages for each trial. The median averages the middle values for an even sample count; p95 uses nearest rank; worst is the maximum. Every step a person feels has its own primary row for both `after idle` and `warm` (`Press to list`, `Arrow`, `Search letter`, `Close`, `Enter to switch`). With the default `--runs 20`, single-event steps (`Press to list`, `Close`, `Enter to switch`) have 20 samples per condition (nearest-rank p95 is rank 19 of 20, strictly distinct from worst at rank 20), `Arrow` has 60 samples (3 moves × 20; p95 = rank 57), and `Search letter` has 80 samples (4 letters × 20; p95 = rank 76). Diagnostic rows report worker wake/dispatch, tab query (`liveFacts`), overlay prep, host message, initial list render, first paint, individual search keys A/L/P/H to frame, and keydown-to-DOM spans separately by condition. `compare` uses the primary rows and expects matching schema, tab count and window count. Trace summaries record the wait from DOM update to animation callback and the completed renderer events from DOM update to frame marker. The frame entries are ordered as initial render followed by the input sequence. Chrome browser and compositor work outside those JavaScript threads is visible in the trace.

## Shortcut tap

```sh
mise exec -- just bench tap --tabs 100 --padding 400
```

The tap probe compares zero padding with the given number of synthetic rows. It runs the 0, 30, 60, 120 and 250 ms keyup cases on a live target in the source window, plus a case that holds injection until the page records a trusted Meta keyup. `--delays` accepts a comma separated list in milliseconds. The four activation controls send Meta keyup after the overlay shows and use live and discarded targets in the same window and a second window. The second window takes two existing tabs, and the worker callback seeds the inactive target's recency before measurement. The headless fixture supplies the Command+E binding.

The timing build and browser are disposable under `TMPDIR`. Each invocation uses one fresh profile and the same Chrome launch switches as the search probe. The runner waits for the shared bench lock up to 30 minutes and writes results under `.bench/tap/`. Results include a load sample per case, the worker's timer events and timestamps for the visible list update, listener installation, trusted keyup, release post, overlay cut and removal, tab activation, focus request and final API result. Native shortcuts, hardware key release and macOS window raising are unverified.

## Synthetic scale

```sh
mise exec -- just bench scale
mise exec -- just bench scale compare test/bench/scale-baseline.json .bench/scale/RUN/results.json
mise exec -- just bench scale ab BASE CANDIDATE
```

The scale probe shares the bench lock. It writes each run's results, samples, Markdown summary and two CPU traces to `.bench/scale/`. The committed scale baseline includes the aggregate results and trace summaries.

Node measures 100 rows in 1 window, 324 in 9, 1,000 in 10 and 3,000 in 30. The fixtures have mixed title and address matches, shuffled recency, and unique favicon keys. Message sizes are compact UTF-8 JSON. Start, Arrow Down and Close encode, decode and validation costs are separate. The arrow and close stages operate on the full, unfiltered result set. Search timing rebuilds candidates and ranks each successive prefix. Favicon delivery uses the real adapter with in-memory PNGs supplied in place of cache reads. Synthetic patch entries are about 2.3 KB each.

The first three sizes (100, 324 and 1,000) also run in one headless Chrome tab. The fixture bundles the real overlay in timing mode for its existing marks and keeps minification disabled for readable CPU samples. Its local runtime adapter sends core-generated messages and checks trusted Arrow Down, A, L, P, H and close key input. Each trial mounts a fresh overlay, moves three times through the full list, types the four filters, applies the favicon patch, moves off the source row and closes the next row. Each search, arrow and close has a DOM span and a frame span. The patch span includes validation and image assignment through the DOM update. The fixture checks image decode after the timed span. Counts include the connected list rows and the elements inside the closed shadow root. Browser launch and the setup that supplies synthetic data are outside the stage timings.

## Interleaved comparisons

`ab` archives each commit into its own temporary tree, installs its locked dependencies and builds there. Both sides use the same probes and pinned Chrome settings. The regular bench accepts `--tabs`, `--windows`, `--runs` and `--idle` after the refs. It reuses one headless profile per arm across interleaved blocks and verifies shutdown of both browsers on exit. Scale alternates individual Node and Chrome trials within each size and environment, with one headless profile and tab per Chrome arm.

Each block runs both sides in random order. The JSON under `.bench/ab/` or `.bench/scale-ab/` records block order, both sets of samples and load before each measured trial. Scale A/B also takes separate Chrome traces for both arms at each size. The comparison shows medians, p95s and worst values, plus paired bootstrap intervals from 2,000 resamples of whole blocks. Use `just bench ab HEAD HEAD --tabs 324 --windows 9 --runs 20` to measure the noise with identical builds.

For a search, selection, close or open change, the keep rule uses the primary user-felt rows. A target median needs at least a 5% and 0.30 ms gain, with its bootstrap interval entirely below zero. Each other scored stage must hold its median and p95 within the guardrail, which flags a regression above both 10% and 0.50 ms. The A/B table marks eligible target gains, guardrail regressions and the diagnostic rows.
