import { isDid, type FetchedRecord } from "./lexicon.js";
import {
  isMap,
  isPollState,
  isText,
  normalizePdsUrl,
  pollRepos,
  readOneRepo,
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
  readonly saved: readonly FetchedRecord[];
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
    skipped: new Set(Object.keys(r.skipped)),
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
    else stale.add(did);
  }
  return { pins, complete, claimedTwice, fresh, stale, away, views };
}

export async function pollSources(options: SourcesOptions): Promise<SourcesResult> {
  const { sources: names, state: given, ...rest } = options;
  const urls = sourceList(names);
  const bound = given !== undefined && boundTo(given, urls, options.collection);
  const saved = new Map(Object.entries(bound ? given.pins : {}));
  const results = new Map<string, PollResult>();
  for (const url of urls) {
    const r = await pollRepos({
      ...rest,
      pdsUrl: url,
      skip: new Set([...saved].filter(([, at]) => at !== url).map(([did]) => did)),
      ...(bound ? { state: given.sources[url] as PollState } : {}),
    });
    results.set(url, r);
    if (r.halted !== undefined) break;
  }
  let m = merge(urls, results, saved, options.signal?.aborted === true);
  const errors: PollError[] = [];
  if (given !== undefined && !bound) errors.push({ stage: "state", message: "state_mismatch" });
  for (const [url, r] of results) for (const e of r.errors) errors.push({ ...e, source: url });
  const build = (pins: Map<string, string>) => {
    const states = new Map<string, PollState>();
    for (const url of urls) {
      const st = results.get(url)?.state ??
        (bound ? given.sources[url] : undefined) ?? {
          pdsUrl: url,
          collection: options.collection,
          repos: {},
          failures: {},
        };
      const repos = { ...st.repos };
      for (const [did, at] of pins) {
        const old = saved.get(did);
        if (at !== url || repos[did] !== undefined || old === undefined) continue;
        const snap = given?.sources[old]?.repos[did];
        if (snap !== undefined) repos[did] = old === url ? snap : { ...snap, reread: true };
      }
      states.set(url, { ...st, repos: sortedMap(repos) });
    }
    return states;
  };
  let states = build(m.pins);
  let stop =
    options.signal?.aborted === true
      ? "stopped"
      : [...results.values()].find((r) => r.halted)?.halted;
  for (const [did, url] of m.pins) {
    const r = results.get(url);
    if (stop !== undefined || r === undefined || !Object.hasOwn(r.skipped, did)) continue;
    const one = await readOneRepo(
      { ...rest, pdsUrl: url },
      states.get(url) as PollState,
      did,
      r.skipped[did],
    );
    states.set(url, one.state);
    if (one.error !== undefined) errors.push({ ...one.error, source: url });
    if (one.fresh) {
      m.stale.delete(did);
      m.fresh.add(did);
    }
    stop = one.halted;
  }
  if (options.signal?.aborted === true) stop = "stopped";
  if (stop !== undefined) {
    m = merge(urls, results, saved, true);
    states = build(m.pins);
  }
  const state: SourcesState = {
    collection: options.collection,
    sources: Object.fromEntries(urls.map((url) => [url, states.get(url) as PollState])),
    pins: sortedMap(Object.fromEntries(m.pins)),
  };
  const fresh = [...m.fresh].sort();
  const stale = [...m.stale].sort();
  const records: FetchedRecord[] = [];
  for (const did of [...fresh, ...stale]) {
    const url = m.pins.get(did) as string;
    for (const record of state.sources[url]?.repos[did]?.records ?? []) records.push(record);
  }
  const before: FetchedRecord[] = [];
  for (const [did, url] of saved) {
    for (const record of given?.sources[url]?.repos[did]?.records ?? []) before.push(record);
  }
  return {
    records,
    saved: before,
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

function sortedMap<T>(m: { readonly [k: string]: T }): { [k: string]: T } {
  return Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));
}
