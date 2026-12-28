// Favicon cache reads, bounded in memory, sent to hosts as icon patches (03-components 3.2, C-ICON).

import { ICON_MAX, ICON_PREFIX, iconSrc, type IconPatch, type IconSource, type IconSrc } from '../../../core/index.ts';

const LIMIT = 1000; // C-ICON-06
const SIZE = 32; // for 16 px display (C-ICON-05)
const NO_ICON_PAGE = 'about:blank'; // _favicon answers a page it has no icon for with this page's globe
const MAX_PNG_BYTES = Math.floor((ICON_MAX - ICON_PREFIX.length) / 4) * 3; // 12,270 B -> <= ICON_MAX chars
const CACHED_CHUNK = 24; // off-screen cached icons per yielded IPC batch
const FETCH_CHUNK = 16; // distinct uncached favIconUrl fetches per yielded batch
const YIELD_MS = 8; // pause between background chunks so typing and arrows never queue behind favicons

export interface IconCoord {
  readonly w: number;
  readonly r: number;
}

export interface IconDeliveryOptions {
  readonly priority?: readonly IconCoord[];
  readonly signal?: AbortSignal;
}

export interface WorkerIconSource extends IconSource {
  load(keys: readonly (string | null)[], signal?: AbortSignal): Promise<(string | null)[]>;
}

// A tab's icon key: its icon address and page, so a changed icon is a new key (C-ICON-07). null: no icon (C-ICON-03).
export const iconKeyOf = (tab: chrome.tabs.Tab): string | null =>
  tab.favIconUrl && tab.url ? `${tab.favIconUrl}\n${tab.url}` : null;

// Key the RAM cache and in-flight dedup by favIconUrl, falling back to the full key/page URL when absent (C-ICON-06).
const cacheKeyOf = (key: string): string => {
  const nl = key.indexOf('\n');
  return nl > 0 ? key.slice(0, nl) : key;
};

const pageOf = (key: string): string => {
  const nl = key.indexOf('\n');
  return nl >= 0 ? key.slice(nl + 1) : key;
};

type Base64Bytes = Uint8Array & { toBase64?: () => string };

function encodeBase64(bytes: Uint8Array): string {
  const native = bytes as Base64Bytes;
  if (typeof native.toBase64 === 'function') return native.toBase64();
  let binary = ''; // fallback for runtimes without Uint8Array.prototype.toBase64
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// The browser's own favicon cache through the favicon permission; contacts no site (C-ICON-01).
async function readFavicon(pageUrl: string, signal?: AbortSignal): Promise<IconSrc | null> {
  if (signal?.aborted) return null;
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', String(SIZE));
  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok || signal?.aborted) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (signal?.aborted || bytes.length === 0 || bytes.length > MAX_PNG_BYTES) return null;
  return iconSrc(`${ICON_PREFIX}${encodeBase64(bytes)}`); // _favicon sends PNG without a content type
}

// Only valid IconSrc values enter the cache; misses are read again next time. Least recently used leaves first.
export function createIcons(
  read: (pageUrl: string, signal?: AbortSignal) => Promise<IconSrc | null> = readFavicon,
): WorkerIconSource {
  const cache = new Map<string, IconSrc>();
  const inFlight = new Map<string, Promise<IconSrc | null>>();
  let globe: Promise<IconSrc | null> | null = null;

  const hit = (key: string | null): IconSrc | null => {
    if (key === null) return null;
    const ck = cacheKeyOf(key);
    const src = cache.get(ck);
    if (src === undefined) return null;
    // refresh its place
    cache.delete(ck);
    cache.set(ck, src);
    return src;
  };

  function loadOne(key: string | null, signal?: AbortSignal): Promise<IconSrc | null> {
    if (key === null || signal?.aborted) return Promise.resolve(null);
    const cached = hit(key);
    if (cached !== null) return Promise.resolve(cached);
    const ck = cacheKeyOf(key);
    const pending = inFlight.get(ck);
    if (pending) return pending;
    globe ??= read(NO_ICON_PAGE).catch(() => null);
    const promise = Promise.all([read(pageOf(key), signal).catch(() => null), globe]).then(([src, none]) => {
      if (signal?.aborted || src === null || src === none) return null;
      cache.delete(ck);
      cache.set(ck, src);
      if (cache.size > LIMIT) cache.delete(cache.keys().next().value ?? ck);
      return src;
    });
    const clear = () => {
      if (inFlight.get(ck) === promise) inFlight.delete(ck);
    };
    inFlight.set(ck, promise);
    signal?.addEventListener('abort', clear, { once: true });
    void promise.finally(() => {
      signal?.removeEventListener('abort', clear);
      clear();
    });
    return promise;
  }

  return {
    cached: (keys) => keys.map(hit),
    load: (keys, signal) => Promise.all(keys.map((key) => loadOne(key, signal))),
  };
}

interface Slot {
  readonly w: number;
  readonly r: number;
  readonly key: string;
  readonly cacheKey: string;
}

function orderSlots(
  keys: readonly (readonly (string | null)[])[],
  priority: readonly IconCoord[] | undefined,
): { slots: Slot[]; priorityCount: number } {
  const seen = keys.map((row) => new Uint8Array(row.length));
  const slots: Slot[] = [];
  const add = (w: number, r: number) => {
    const mark = seen[w];
    const key = keys[w]?.[r] ?? null;
    if (!mark || key === null || mark[r]) return;
    mark[r] = 1;
    slots.push({ w, r, key, cacheKey: cacheKeyOf(key) });
  };
  if (priority) {
    for (const { w, r } of priority) add(w, r);
  }
  const priorityCount = slots.length;
  for (let w = 0; w < keys.length; w++) {
    const row = keys[w];
    if (!row) continue;
    for (let r = 0; r < row.length; r++) add(w, r);
  }
  return { slots, priorityCount };
}

const wait = (ms: number, signal?: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

// Text first, icons after (C-ICON-04): cached priority (visible + strip) icons go at once; uncached priority icons and
// remaining off-screen icons (both cached and uncached) stream in bounded yielded chunks and abort immediately on close.
// A patch never carries null and is sent only when it holds an icon (05-events 4.5).
export function deliverIcons(
  source: WorkerIconSource,
  keys: readonly (readonly (string | null)[])[],
  send: (icons: IconPatch[]) => void,
  options?: IconDeliveryOptions,
): void {
  const signal = options?.signal;
  if (signal?.aborted) return;
  const { slots, priorityCount } = orderSlots(keys, options?.priority);
  if (!slots.length) return;

  const waveEnd = options?.priority ? priorityCount : Math.min(slots.length, CACHED_CHUNK);
  const missed = new Set<string>();

  const wave0 = slots.slice(0, waveEnd);
  const wave0Cached = wave0.length ? source.cached(wave0.map((s) => s.key)) : [];
  const immediate: IconPatch[] = [];
  const wave0Misses: Slot[] = [];
  for (let i = 0; i < wave0.length; i++) {
    const slot = wave0[i];
    if (!slot) continue;
    const src = wave0Cached[i];
    if (src) immediate.push({ w: slot.w, r: slot.r, src });
    else wave0Misses.push(slot);
  }
  if (immediate.length) send(immediate);

  if (!wave0Misses.length && waveEnd >= slots.length) return;

  async function streamChunks(queue: readonly Slot[], yieldBeforeFirst: boolean): Promise<void> {
    let cursor = 0;
    let first = true;
    while (cursor < queue.length) {
      if (signal?.aborted) return;
      if ((!first || yieldBeforeFirst) && !(await wait(YIELD_MS, signal))) return;
      first = false;
      const chunk = queue.slice(cursor, cursor + CACHED_CHUNK);
      const hits = source.cached(chunk.map((s) => s.key));
      const toLoad: Slot[] = [];
      const uniqueFetch = new Set<string>();
      const patch: IconPatch[] = [];
      for (let j = 0; j < chunk.length; j++) {
        const slot = chunk[j];
        if (!slot) break;
        if (missed.has(slot.cacheKey)) {
          cursor++;
          continue;
        }
        const src = hits[j];
        if (src) {
          patch.push({ w: slot.w, r: slot.r, src });
          cursor++;
          continue;
        }
        if (!uniqueFetch.has(slot.cacheKey) && uniqueFetch.size >= FETCH_CHUNK) break;
        uniqueFetch.add(slot.cacheKey);
        toLoad.push(slot);
        cursor++;
      }
      if (toLoad.length) {
        const srcs = await source.load(
          toLoad.map((s) => s.key),
          signal,
        );
        if (signal?.aborted) return;
        for (let j = 0; j < toLoad.length; j++) {
          const slot = toLoad[j];
          if (!slot) continue;
          const src = srcs[j];
          if (src) patch.push({ w: slot.w, r: slot.r, src });
          else missed.add(slot.cacheKey);
        }
      }
      if (patch.length && !signal?.aborted) send(patch);
    }
  }

  void (async () => {
    if (wave0Misses.length) await streamChunks(wave0Misses, false);
    if (waveEnd < slots.length) await streamChunks(slots.slice(waveEnd), true);
  })().catch(() => undefined);
}
