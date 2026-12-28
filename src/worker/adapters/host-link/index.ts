// Worker half of both hosts: launch, attempt registry and channels (03-components 3.2, 05-events 4.2 to 4.4).

import { clearOwnedPopup } from '../../../browser/action-popup.ts';
import { BENCH_MARK, benchMark } from '../../../browser/timing.ts';
import {
  admit,
  parseHostToWorker,
  parsePortName,
  portName,
  type AttemptId,
  type ChannelPhase,
  type CoreEvent,
  type HostLink,
  type HostStatus,
  type Millis,
  type Sink,
  type StartView,
} from '../../../core/index.ts';
import { reportCode } from '../../diagnostics.ts';
import { clock } from '../clock/index.ts';
import { POPUP_PAGE } from '../../names.ts';
import { timing } from '../../timing/index.ts';

export const OVERLAY_LAUNCH_TIMEOUT_MS = 150; // per-attempt overlay launch cap -> T-08 popup fallback inside HOST_DEADLINE_MS

interface Attempt {
  host: 'overlay' | 'popup';
  tabId: number;
  start: StartView;
  dwell: Millis | null; // the dwell due, overlay only: a visible popup page keeps the worker's timer on time
  phase: ChannelPhase;
  port: chrome.runtime.Port | null;
  cached: boolean; // repeat-connect to frame 0 tried before falling back to executeScript
  timer: ReturnType<typeof setTimeout> | undefined; // overlay launch timeout, cleared on handshake or retire
}

// A channel that ends or breaks the protocol: failed for an overlay before its handshake (fall back, T-08), else
// closed (cancel, T-20, T-30, T-44) (05 4.4).
const endStatus = (a: Attempt): HostStatus => (a.host === 'overlay' && a.phase !== 'open' ? 'failed' : 'closed');

// Sender is this extension, no tab, and exactly the popup page whose hash names the port's attempt (05 4.3).
// Compared as strings: getURL gives the extension origin and path on every URL parser.
const fromPopupPage = (sender: chrome.runtime.MessageSender | undefined, attempt: AttemptId): boolean =>
  sender?.id === chrome.runtime.id &&
  sender.tab === undefined &&
  sender.url === `${chrome.runtime.getURL(POPUP_PAGE)}#${attempt}`;

export function createHostLink(overlayFile: string, launchTimeoutMs: Millis | null = null): HostLink {
  const live = new Map<AttemptId, Attempt>(); // registered attempts; a retired one is gone, so it stays silent
  const injected = new Set<number>(); // tabs with an injected frame-0 overlay for repeat-connect
  let sink: Sink | null = null;

  const status = (attempt: AttemptId, s: HostStatus) => {
    sink?.((at) => (live.has(attempt) ? { kind: 'hostStatus', at, attempt, status: s } : null));
  };

  function clearTimer(a: Attempt): void {
    clearTimeout(a.timer);
    a.timer = undefined;
  }

  // Unregister and close the channel: the worker's disconnect is the host's close (05 4.4).
  function retire(attempt: AttemptId, a: Attempt): void {
    clearTimer(a);
    live.delete(attempt);
    a.port?.disconnect();
    if (a.host === 'popup') clearPopup(a.tabId, attempt);
  }

  // A host disconnect, timeout or violation retires the attempt here, then reports it by host and phase.
  function end(attempt: AttemptId, a: Attempt, at: Millis): CoreEvent {
    if (a.host === 'overlay' && a.phase === 'opening') injected.delete(a.tabId);
    retire(attempt, a);
    return { kind: 'hostStatus', at, attempt, status: endStatus(a) };
  }

  // Parsed inside prepare, so a violation is ordered with everything else (05 2.1); the attempt comes from the port.
  function onMessage(attempt: AttemptId, port: chrome.runtime.Port, raw: unknown, at: Millis): CoreEvent | null {
    const a = live.get(attempt);
    if (a?.port !== port) return null;
    const m = parseHostToWorker(raw);
    const phase = m ? admit(a.host, a.phase, m) : 'violation';
    if (!m || phase === 'violation') {
      reportCode('protocolViolation', m?.t ?? 'shape');
      return end(attempt, a, at);
    }
    a.phase = phase;
    if (phase !== 'opening') {
      clearTimer(a);
      a.cached = false;
    }
    if (m.t === 'input') return { kind: 'host', at, attempt, input: m.input };
    if (m.t === 'declined') {
      reportCode('hostDeclined', m.reason);
      timing?.declined(attempt, m.reason);
    }
    return { kind: 'hostStatus', at, attempt, status: m.t === 'ready' ? 'ready' : 'declined' };
  }

  // Fallback from a failed cached frame-0 repeat-connect to a fresh executeScript for the same attempt.
  function fallbackInject(attempt: AttemptId, a: Attempt): void {
    injected.delete(a.tabId);
    a.cached = false;
    const stale = a.port;
    a.port = null;
    stale?.disconnect();
    launchInject(attempt, a.tabId);
  }

  // Binds a port to its attempt and sends the start view as the channel's first message. The wake is the time left to
  // the dwell due as it posts, so injection time counts (05-events 2.3, 4.5).
  function open(attempt: AttemptId, a: Attempt, port: chrome.runtime.Port): void {
    a.port = port;
    port.onMessage.addListener((raw) => {
      sink?.((at) => onMessage(attempt, port, raw, at));
    });
    port.onDisconnect.addListener(() => {
      if (chrome.runtime.lastError) {
        // read, so Chrome logs no unchecked error; the cause is the host's, reported by phase below
      }
      const now = live.get(attempt);
      if (now?.port !== port) return;
      if (now.cached && now.phase === 'opening') {
        fallbackInject(attempt, now);
        return;
      }
      sink?.((at) => {
        const cur = live.get(attempt);
        return cur?.port === port ? end(attempt, cur, at) : null;
      });
    });
    const wake = a.dwell === null ? null : Math.max(0, a.dwell - clock.now());
    if (import.meta.env.MODE === 'timing' && a.host === 'overlay') benchMark(BENCH_MARK.startSent);
    try {
      port.postMessage({ t: 'start', start: a.start, wake });
    } catch {
      if (a.cached && a.phase === 'opening') {
        fallbackInject(attempt, a);
      } else {
        sink?.((at) => {
          const cur = live.get(attempt);
          return cur?.port === port ? end(attempt, cur, at) : null;
        });
      }
    }
  }

  // A side branch, measurement builds only: the launch's failure, for the gesture log.
  function watchLaunch(attempt: AttemptId, launch: Promise<void>): void {
    launch.catch((error: unknown) => {
      timing?.failed(attempt, error);
    });
  }

  function clearPopup(tabId: number, attempt: AttemptId): void {
    clearOwnedPopup(tabId, attempt).catch(() => undefined); // the tab may have closed
  }

  // 05 4.3: every check passes, else the port is refused and the popup closes on disconnect.
  function acceptPopup(port: chrome.runtime.Port): void {
    const attempt = parsePortName(port.name);
    const a = attempt === null ? undefined : live.get(attempt);
    if (attempt === null || a?.host !== 'popup' || a.port !== null || !fromPopupPage(port.sender, attempt)) {
      reportCode('portRefused', a ? 'sender' : 'attempt');
      port.disconnect();
      return;
    }
    open(attempt, a, port);
  }

  // 05 4.2: inject the self contained overlay file into frame 0, then connect to that very document. Rejected, or
  // no frame 0 result with a documentId: failed.
  async function inject(attempt: AttemptId, tabId: number): Promise<void> {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: [overlayFile],
      world: 'ISOLATED',
      injectImmediately: true,
    });
    timing?.launched(attempt);
    const a = live.get(attempt);
    if (!a) return; // retired meanwhile: the injected script stays dormant
    const documentId = results.find((r) => r.frameId === 0)?.documentId;
    if (!documentId) throw new Error('no document');
    const port = chrome.tabs.connect(tabId, { documentId, name: portName(attempt) });
    injected.add(tabId);
    open(attempt, a, port);
  }

  function launchInject(attempt: AttemptId, tabId: number): void {
    const launch = inject(attempt, tabId);
    if (timing) watchLaunch(attempt, launch);
    launch.catch(() => {
      const a = live.get(attempt);
      if (a) clearTimer(a);
      status(attempt, 'failed');
    });
  }

  // 05 4.3: set the tab's popup to this attempt, open it, then clear it, so a later click reaches onClicked.
  async function launchPopup(attempt: AttemptId, tabId: number, windowId: number): Promise<void> {
    try {
      await chrome.action.setPopup({ tabId, popup: `${POPUP_PAGE}#${attempt}` });
      if (live.has(attempt)) {
        await chrome.action.openPopup({ windowId });
        timing?.launched(attempt);
      }
    } finally {
      clearPopup(tabId, attempt);
    }
  }

  return {
    mountOverlay(attempt, tabId, start, dwell) {
      const cached = injected.has(tabId);
      const a: Attempt = {
        host: 'overlay',
        tabId,
        start,
        dwell,
        phase: 'opening',
        port: null,
        cached,
        timer: undefined,
      };
      if (launchTimeoutMs !== null) {
        a.timer = setTimeout(() => {
          sink?.((at) => {
            const cur = live.get(attempt);
            if (cur !== a || cur.phase !== 'opening') return null;
            timing?.failed(attempt, new Error('launchTimeout'));
            return end(attempt, cur, at);
          });
        }, launchTimeoutMs);
      }
      live.set(attempt, a);
      if (cached) {
        try {
          // Connect to frameId 0 (the active primary main frame), never a cached documentId: a navigated-away document
          // in BFCache keeps its documentId alive and stalls tabs.connect until launchTimeout instead of disconnecting.
          const port = chrome.tabs.connect(tabId, { frameId: 0, name: portName(attempt) });
          timing?.launched(attempt);
          open(attempt, a, port);
          return;
        } catch {
          injected.delete(tabId);
          a.cached = false;
        }
      }
      launchInject(attempt, tabId);
    },
    openPopup(attempt, tabId, windowId, start) {
      live.set(attempt, {
        host: 'popup',
        tabId,
        start,
        dwell: null,
        phase: 'opening',
        port: null,
        cached: false,
        timer: undefined,
      });
      const launch = launchPopup(attempt, tabId, windowId);
      if (timing) watchLaunch(attempt, launch);
      launch.catch(() => {
        status(attempt, 'failed');
      });
    },
    send(attempt, msg) {
      try {
        live.get(attempt)?.port?.postMessage(msg);
      } catch {
        // the host went away; its disconnect reports it
      }
    },
    close(attempt) {
      const a = live.get(attempt);
      if (a) retire(attempt, a);
    },
    onEvent(s) {
      sink = s;
      chrome.runtime.onConnect.addListener(acceptPopup);
      chrome.tabs.onRemoved.addListener((tabId) => {
        injected.delete(tabId);
      });
      chrome.tabs.onReplaced.addListener((_added, removed) => {
        injected.delete(removed);
      });
      // Measurement builds: the popup page's probe trace; no answer, so the page's send settles at once.
      if (timing) {
        const t = timing;
        chrome.runtime.onMessage.addListener((message: unknown, sender) => {
          t.probe(message, (attempt) => fromPopupPage(sender, attempt));
        });
      }
    },
  };
}
