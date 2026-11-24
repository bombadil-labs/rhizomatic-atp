import { isDid, type FetchedRecord } from "./lexicon.js";
import {
  isMap,
  isPollState,
  isText,
  normalizePdsUrl,
  pollRepos,
  type PollError,
  type PollOptions,
  type PollResult,
  type PollState,
} from "./poll.js";

export interface SourcesState {
  readonly collection: string;
  readonly sources: { readonly [url: string]: PollState };
  readonly pins: { readonly [did: string]: string };
}

export interface SourceReport {
  readonly url: string;
  readonly status: string;
}

export interface SourcesOptions extends Omit<PollOptions, "pdsUrl" | "state"> {
  readonly sources: readonly string[];
  readonly state?: SourcesState;
}

export interface SourcesResult {
  readonly records: readonly FetchedRecord[];
  readonly errors: readonly PollError[];
  readonly complete: boolean;
  readonly fresh: readonly string[];
  readonly stale: readonly string[];
  readonly away: readonly string[];
  readonly halted?: "rate_limited" | "stopped";
  readonly sources: readonly SourceReport[];
  readonly claimedTwice: readonly string[];
  readonly state: SourcesState;
}

export const MAX_SOURCES = 32;
export const MOVED = "moved";
export const MAX_SOURCE_URL_BYTES = 512;

export function sourceList(sources: readonly string[]): string[] {
  const urls = sources.map(normalizePdsUrl);
  if (urls.length === 0) throw new Error("refused: no source is given");
  if (urls.length > MAX_SOURCES) throw new Error(`refused: more than ${MAX_SOURCES} sources`);
  if (urls.some((url) => Buffer.byteLength(url) > MAX_SOURCE_URL_BYTES)) {
    throw new Error(`refused: a source URL is longer than ${MAX_SOURCE_URL_BYTES} bytes`);
  }
  if (new Set(urls).size !== urls.length) throw new Error("refused: a source is given twice");
  return urls;
}

export const isSourcesState = (v: unknown): v is SourcesState =>
  isMap(v) &&
  isText(v.collection) &&
  isMap(v.sources) &&
  isMap(v.pins) &&
  Object.keys(v.sources).length > 0 &&
  Object.entries(v.sources).every(
    ([url, s]) => isPollState(s) && s.pdsUrl === url && s.collection === v.collection,
  ) &&
  Object.entries(v.pins).every(
    ([did, url]) =>
      isDid(did) && typeof url === "string" && Object.hasOwn(v.sources as object, url),
  );

export function boundTo(state: SourcesState, sources: readonly string[], collection: string) {
  const want = sourceList(sources).sort();
  const have = Object.keys(state.sources).sort();
  return state.collection === collection && want.join(" ") === have.join(" ");
}

function statusOf(r: PollResult | undefined): string {
  if (r === undefined) return "not_polled";
  if (r.halted !== undefined) return r.halted;
  if (r.complete) return "complete";
  return r.errors.find((e) => e.stage === "listRepos")?.message ?? "listing_incomplete";
}

interface Seen {
  readonly listed: Set<string>;
  readonly active: Set<string>;
  readonly fresh: Set<string>;
  readonly stale: Set<string>;
  readonly skipped: Set<string>;
}

function seen(r: PollResult): Seen {
  const off = new Set(r.inactive);
  return {
    listed: new Set(r.listed),
    active: new Set(r.listed.filter((did) => !off.has(did))),
    fresh: new Set(r.fresh),
    stale: new Set(r.stale),
    skipped: new Set(r.skipped),
  };
}

function merge(
  urls: readonly string[],
  results: Map<string, PollResult>,
  saved: Map<string, string>,
  stopped: boolean,
) {
  const views = new Map([...results].map(([url, r]) => [url, seen(r)]));
  const complete = results.size === urls.length && [...results.values()].every((r) => r.complete);
  const settled = complete && !stopped && [...results.values()].every((r) => !r.halted);
  const pins = new Map(saved);
  for (const [did, url] of settled ? pins : []) {
    if (views.get(url)?.active.has(did) !== true) pins.delete(did);
  }
  for (const url of settled ? urls : []) {
    for (const did of views.get(url)?.active ?? []) if (!pins.has(did)) pins.set(did, url);
  }
  const claimedTwice = new Set<string>();
  const fresh = new Set<string>();
  const stale = new Set<string>();
  const away = new Set<string>();
  const everyone = new Set(saved.keys());
  for (const [url, v] of views) {
    for (const did of v.listed) everyone.add(did);
    for (const did of v.active) if (pins.has(did) && pins.get(did) !== url) claimedTwice.add(did);
  }
  for (const did of everyone) {
    const url = pins.get(did);
    const v = url === undefined ? undefined : views.get(url);
    if (url === undefined) away.add(did);
    else if (v === undefined || v.skipped.has(did) || v.stale.has(did)) stale.add(did);
    else if (v.listed.has(did) && !v.active.has(did)) away.add(did);
    else if (v.fresh.has(did)) fresh.add(did);
  }
  return { pins, complete, claimedTwice, fresh, stale, away, views };
}

export async function pollSources(options: SourcesOptions): Promise<SourcesResult> {
  const { sources: names, state: given, ...rest } = options;
  const urls = sourceList(names);
  const bound = given !== undefined && boundTo(given, urls, options.collection);
  const saved = new Map(Object.entries(bound ? given.pins : {}));
  const results = new Map<string, PollResult>();
  const seeded = (url: string, st: PollState | undefined, pins: Map<string, string>) => {
    if (st === undefined || !bound) return st;
    const repos = { ...st.repos };
    for (const [did, at] of pins) {
      if (at !== url || repos[did] !== undefined) continue;
      const old = saved.get(did);
      const snap = old === undefined ? undefined : given.sources[old]?.repos[did];
      if (snap !== undefined) repos[did] = old === url ? snap : { ...snap, rev: MOVED };
    }
    return {
      ...st,
      repos: Object.fromEntries(Object.entries(repos).sort(([a], [b]) => (a < b ? -1 : 1))),
    };
  };
  const poll = (url: string, skip: Set<string>, state: PollState | undefined) =>
    pollRepos({ ...rest, pdsUrl: url, skip, ...(state === undefined ? {} : { state }) });
  const skipFor = (url: string) =>
    new Set([...saved].filter(([, at]) => at !== url).map(([did]) => did));
  for (const url of urls) {
    const r = await poll(url, skipFor(url), bound ? given.sources[url] : undefined);
    results.set(url, r);
    if (r.halted !== undefined) break;
  }
  let m = merge(urls, results, saved, options.signal?.aborted === true);
  const halted = () =>
    options.signal?.aborted === true
      ? "stopped"
      : [...results.values()].find((r) => r.halted)?.halted;
  for (const url of halted() === undefined ? urls : []) {
    const skip = skipFor(url);
    const moved = [...m.pins].filter(
      ([did, at]) => at === url && m.views.get(url)?.skipped.has(did),
    );
    if (moved.length === 0) continue;
    for (const [did] of moved) skip.delete(did);
    const r = await poll(url, skip, seeded(url, results.get(url)?.state, m.pins));
    results.set(url, r);
    if (r.halted !== undefined) break;
  }
  if (results.size > 0) m = merge(urls, results, saved, options.signal?.aborted === true);
  const errors: PollError[] = [];
  if (given !== undefined && !bound) errors.push({ stage: "state", message: "state_mismatch" });
  for (const [url, r] of results) for (const e of r.errors) errors.push({ ...e, source: url });
  const empty = (url: string): PollState => ({
    pdsUrl: url,
    collection: options.collection,
    repos: {},
    failures: {},
  });
  const state: SourcesState = {
    collection: options.collection,
    sources: Object.fromEntries(
      urls.map((url) => [
        url,
        seeded(url, results.get(url)?.state, m.pins) ??
          (bound ? given.sources[url] : undefined) ??
          empty(url),
      ]),
    ),
    pins: Object.fromEntries([...m.pins].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  const stop = halted();
  const fresh = [...m.fresh].sort();
  const stale = [...m.stale].sort();
  const records: FetchedRecord[] = [];
  for (const did of [...fresh, ...stale]) {
    const url = m.pins.get(did) as string;
    for (const record of state.sources[url]?.repos[did]?.records ?? []) records.push(record);
  }
  return {
    records,
    errors,
    complete: m.complete,
    fresh,
    stale,
    away: [...m.away].sort(),
    ...(stop === undefined ? {} : { halted: stop }),
    sources: urls.map((url) => ({ url, status: statusOf(results.get(url)) })),
    claimedTwice: [...m.claimedTwice].sort(),
    state,
  };
}
