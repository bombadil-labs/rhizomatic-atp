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

export async function pollSources(options: SourcesOptions): Promise<SourcesResult> {
  const { sources: names, state: given, ...rest } = options;
  const urls = sourceList(names);
  const bound = given !== undefined && boundTo(given, urls, options.collection);
  const errors: PollError[] = [];
  if (given !== undefined && !bound) errors.push({ stage: "state", message: "state_mismatch" });
  const results = new Map<string, PollResult>();
  for (const url of urls) {
    const r = await pollRepos({
      ...rest,
      pdsUrl: url,
      ...(bound ? { state: given.sources[url] as PollState } : {}),
    });
    results.set(url, r);
    errors.push(...r.errors.map((e) => ({ ...e, source: url })));
    if (r.halted !== undefined) break;
  }
  const all = [...results.values()];
  const complete = results.size === urls.length && all.every((r) => r.complete);
  const listed = new Map([...results].map(([url, r]) => [url, new Set(r.listed)]));
  const pins = new Map(Object.entries(bound ? given.pins : {}));
  for (const [did, url] of pins) {
    if (results.get(url)?.complete === true && listed.get(url)?.has(did) !== true) pins.delete(did);
  }
  for (const url of complete ? urls : []) {
    for (const did of results.get(url)?.listed ?? []) if (!pins.has(did)) pins.set(did, url);
  }
  const claimedTwice = new Set<string>();
  const fresh: string[] = [];
  const stale: string[] = [];
  for (const [url, r] of results) {
    for (const did of r.listed) if (pins.has(did) && pins.get(did) !== url) claimedTwice.add(did);
    fresh.push(...r.fresh.filter((did) => pins.get(did) === url));
    stale.push(...r.stale.filter((did) => pins.get(did) === url));
  }
  for (const [did, url] of pins) if (!results.has(url)) stale.push(did);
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
    pins: Object.fromEntries([...pins].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  const halted = options.signal?.aborted === true ? "stopped" : all.find((r) => r.halted)?.halted;
  return {
    records: fresh.sort().flatMap((did) => {
      const url = pins.get(did) as string;
      return state.sources[url]?.repos[did]?.records ?? [];
    }),
    errors,
    complete,
    fresh,
    stale: stale.sort(),
    ...(halted === undefined ? {} : { halted }),
    sources: urls.map((url) => ({ url, status: statusOf(results.get(url)) })),
    claimedTwice: [...claimedTwice].sort(),
    state,
  };
}
