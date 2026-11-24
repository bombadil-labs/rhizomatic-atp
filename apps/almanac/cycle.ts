import {
  AtReader,
  CLAIM_NSID,
  Publisher,
  VIEW_NSID,
  describeFailure,
  isDid,
  sourceList,
  pollSources,
  writesNeeded,
  type Dangling,
  type HttpLike,
  type ReconcileResult,
  type Rejection,
  type Session,
  type SourceReport,
  type SourcesState,
  type Writes,
} from "../../src/index.js";
import { almanac, buildViewRecords, withheldCount } from "./almanac.js";

export interface CycleState {
  readonly reader: AtReader;
  readonly readerFor?: string;
  readonly poll?: SourcesState;
  readonly rejections: ReadonlyMap<string, number>;
  readonly planned?: ReadonlyMap<string, string>;
}

export interface CycleOptions {
  readonly fetch: HttpLike;
  readonly session?: Session;
  readonly sources: readonly string[];
  readonly now: number;
  readonly signal?: AbortSignal;
  readonly aliasTrust?: readonly string[];
  readonly maxRecordBytes?: number;
  readonly state?: Omit<CycleState, "reader"> & { readonly reader?: AtReader };
}

export type Skipped = "listing_incomplete" | "session_expired" | "rate_limited" | "stopped";

export interface CycleResult {
  readonly state: CycleState;
  readonly requests: { readonly [method: string]: number };
  readonly reads: readonly string[];
  readonly publish?: ReconcileResult;
  readonly planned?: Writes;
  readonly skipped?: Skipped;
  readonly rejected: readonly Rejection[];
  readonly dangling: readonly Dangling[];
  readonly stale: readonly string[];
  readonly sources: readonly SourceReport[];
  readonly claimedTwice: readonly string[];
  readonly truncated: readonly { readonly rkey: string; readonly count: number }[];
  readonly answersOmitted: readonly { readonly rkey: string; readonly count: number }[];
  readonly subjectsOmitted: number;
  readonly errors: readonly string[];
  readonly ms: { readonly poll: number; readonly compute: number; readonly publish: number };
}

export async function runCycle(options: CycleOptions): Promise<CycleResult> {
  const requests: Record<string, number> = {};
  const reads: string[] = [];
  const fetch: HttpLike = (url, init) => {
    const u = new URL(url);
    const method = u.pathname.replace(/^.*\/xrpc\//, "");
    requests[method] = (requests[method] ?? 0) + 1;
    const repo = u.searchParams.get("repo");
    if (method === "com.atproto.repo.listRecords" && repo !== null) {
      reads.push(`${repo} ${u.searchParams.get("collection") ?? ""}`);
    }
    return options.fetch(url, init);
  };
  const { session, sources } = options;
  const readerFor = sourceList(sources).sort().join(" ");
  const kept = options.state?.readerFor === readerFor ? options.state.reader : undefined;
  const reader = kept ?? new AtReader();
  const publisher = session === undefined ? undefined : new Publisher(session, VIEW_NSID);
  const rejections = new Map(options.state?.rejections ?? []);
  const errors: string[] = [];
  const t0 = performance.now();
  const polled = await pollSources({
    fetch,
    sources,
    collection: CLAIM_NSID,
    ...(options.state?.poll === undefined ? {} : { state: options.state.poll }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  for (const e of polled.errors) {
    const did = e.did !== undefined && isDid(e.did) ? ` ${e.did}` : "";
    errors.push(`poll_${e.stage}_failed${e.source === undefined ? "" : ` ${e.source}`}${did}`);
  }
  const t1 = performance.now();
  if (kept === undefined) reader.observe(polled.saved, { complete: false });
  const observe = reader.observe(polled.records, {
    complete: false,
    fresh: polled.fresh,
    stale: polled.stale,
    away: polled.away,
  });
  const rejected = observe.rejected.filter((r) => {
    const key = `${r.uri} ${r.cid}`;
    const n = rejections.get(key) ?? 0;
    rejections.set(key, n + 1);
    return n === 0;
  });
  const views = buildViewRecords(
    almanac(reader, {
      now: options.now,
      ...(options.aliasTrust === undefined ? {} : { aliasTrust: options.aliasTrust }),
    }),
    {
      staleRepos: polled.stale.filter(isDid),
      withheld: withheldCount(reader, options.now),
      sources: polled.sources.map((x) => x.url),
      claimedTwice: polled.claimedTwice,
    },
    options.maxRecordBytes,
  );
  for (const rkey of views.tooLarge) errors.push(`view_too_large ${rkey}`);
  for (const rkey of views.unfit) errors.push(`view_unfit ${rkey}`);
  for (const rkey of views.skipped) errors.push(`view_skipped ${rkey}`);
  const t2 = performance.now();
  let publish: ReconcileResult | undefined;
  let planned: Writes | undefined;
  let plannedMap = options.state?.planned;
  let skipped: Skipped | undefined =
    polled.halted ??
    (options.signal?.aborted === true
      ? "stopped"
      : polled.complete
        ? undefined
        : "listing_incomplete");
  if (skipped !== undefined) {
    errors.push(`publish skipped: ${skipped}`);
  } else if (publisher === undefined) {
    const all = writesNeeded(plannedMap ?? new Map(), views.records);
    const keep = new Set(views.skipped);
    planned = {
      put: all.put.filter((w) => !keep.has(w.rkey)),
      delete: all.delete.filter((k) => !keep.has(k)),
    };
    plannedMap = views.records;
  } else if (publisher.session.expired) {
    skipped = "session_expired";
    errors.push(`publish skipped: ${skipped}`);
  } else {
    publish = await publisher.reconcile(
      fetch,
      views.records,
      new Set(views.skipped),
      options.signal,
    );
    if (publish.refused !== undefined) errors.push(`publish ${describeFailure(publish.refused)}`);
    for (const f of publish.failed) errors.push(`publish ${describeFailure(f)}`);
    if (publish.pending.length > 0) errors.push(`publish pending: ${publish.pending.join(" ")}`);
  }
  const t3 = performance.now();
  return {
    state: {
      reader,
      readerFor,
      poll: polled.state,
      rejections,
      ...(plannedMap === undefined ? {} : { planned: plannedMap }),
    },
    requests,
    reads,
    ...(publish === undefined ? {} : { publish }),
    ...(planned === undefined ? {} : { planned }),
    ...(skipped === undefined ? {} : { skipped }),
    rejected,
    dangling: observe.dangling,
    stale: polled.stale,
    sources: polled.sources,
    claimedTwice: polled.claimedTwice,
    truncated: views.truncated,
    answersOmitted: views.answersOmitted,
    subjectsOmitted: views.subjectsOmitted,
    errors,
    ms: { poll: t1 - t0, compute: t2 - t1, publish: t3 - t2 },
  };
}
