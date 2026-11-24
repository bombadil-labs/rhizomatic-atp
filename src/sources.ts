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
  readonly halted?: "rate_limited" | "stopped";
  readonly sources: readonly SourceReport[];
  readonly claimedTwice: readonly string[];
  readonly state: SourcesState;
}

export function sourceList(sources: readonly string[]): string[] {
  const urls = sources.map(normalizePdsUrl);
  if (urls.length === 0) throw new Error("refused: no source is given");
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

export const pinnedRecords = (state: SourcesState): FetchedRecord[] =>
  Object.entries(state.pins).flatMap(([did, url]) => state.sources[url]?.repos[did]?.records ?? []);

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
) {
  const views = new Map([...results].map(([url, r]) => [url, seen(r)]));
  const complete = results.size === urls.length && [...results.values()].every((r) => r.complete);
  const pins = new Map(saved);
  for (const [did, url] of pins) {
    const v = views.get(url);
    if (v === undefined || v.active.has(did)) continue;
    const absent = !v.listed.has(did);
    if ((absent && results.get(url)?.complete === true) || (!absent && complete)) pins.delete(did);
  }
  for (const url of complete ? urls : []) {
    for (const did of views.get(url)?.active ?? []) if (!pins.has(did)) pins.set(did, url);
  }
  const claimedTwice = new Set<string>();
  const fresh = new Set<string>();
  const stale = new Set<string>();
  for (const [url, v] of views) {
    for (const did of v.active) if (pins.has(did) && pins.get(did) !== url) claimedTwice.add(did);
    for (const did of complete ? v.listed : []) if (!pins.has(did)) fresh.add(did);
  }
  for (const [did, url] of pins) {
    const v = views.get(url);
    const held =
      v !== undefined && !v.skipped.has(did) && (v.active.has(did) || !v.listed.has(did));
    if (!held || v.stale.has(did)) stale.add(did);
    else if (v.fresh.has(did)) fresh.add(did);
  }
  return { pins, complete, claimedTwice, fresh, stale, views };
}

export async function pollSources(options: SourcesOptions): Promise<SourcesResult> {
  const { sources: names, state: given, ...rest } = options;
  const urls = sourceList(names);
  const bound = given !== undefined && boundTo(given, urls, options.collection);
  const saved = new Map(Object.entries(bound ? given.pins : {}));
  const results = new Map<string, PollResult>();
  const poll = (url: string, skip: Set<string>, state: PollState | undefined) =>
    pollRepos({ ...rest, pdsUrl: url, skip, ...(state === undefined ? {} : { state }) });
  const skipFor = (url: string) =>
    new Set([...saved].filter(([, at]) => at !== url).map(([did]) => did));
  for (const url of urls) {
    const r = await poll(url, skipFor(url), bound ? given.sources[url] : undefined);
    results.set(url, r);
    if (r.halted !== undefined) break;
  }
  let m = merge(urls, results, saved);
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
    const r = await poll(url, skip, results.get(url)?.state);
    results.set(url, r);
    if (r.halted !== undefined) break;
  }
  if (results.size > 0) m = merge(urls, results, saved);
  const errors: PollError[] = [];
  if (given !== undefined && !bound) errors.push({ stage: "state", message: "state_mismatch" });
  for (const [url, r] of results) errors.push(...r.errors.map((e) => ({ ...e, source: url })));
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
        results.get(url)?.state ?? (bound ? given.sources[url] : undefined) ?? empty(url),
      ]),
    ),
    pins: Object.fromEntries([...m.pins].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  const stop = halted();
  const fresh = [...m.fresh].sort();
  return {
    records: fresh.flatMap((did) => {
      const url = m.pins.get(did);
      return url === undefined ? [] : (state.sources[url]?.repos[did]?.records ?? []);
    }),
    errors,
    complete: m.complete,
    fresh,
    stale: [...m.stale].sort(),
    ...(stop === undefined ? {} : { halted: stop }),
    sources: urls.map((url) => ({ url, status: statusOf(results.get(url)) })),
    claimedTwice: [...m.claimedTwice].sort(),
    state,
  };
}
