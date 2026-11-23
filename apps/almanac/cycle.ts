import {
  AtReader,
  CLAIM_NSID,
  Publisher,
  VIEW_NSID,
  describeFailure,
  isDid,
  pollRepos,
  type Dangling,
  type HttpLike,
  type PollState,
  type ReconcileResult,
  type Rejection,
  type Session,
} from "../../src/index.js";
import { almanac, buildViewRecords, withheldCount } from "./almanac.js";

export interface CycleState {
  readonly reader: AtReader;
  readonly poll?: PollState;
  readonly publisher?: Publisher;
  readonly rejections: ReadonlyMap<string, number>;
}

export interface CycleOptions {
  readonly fetch: HttpLike;
  readonly session: Session;
  readonly now: number;
  readonly aliasTrust?: readonly string[];
  readonly state?: CycleState;
}

export type Skipped = "listing_incomplete" | "session_expired";

export interface CycleResult {
  readonly state: CycleState;
  readonly requests: { readonly [method: string]: number };
  readonly reads: readonly string[];
  readonly publish?: ReconcileResult;
  readonly skipped?: Skipped;
  readonly rejected: readonly Rejection[];
  readonly dangling: readonly Dangling[];
  readonly stale: readonly string[];
  readonly truncated: readonly { readonly rkey: string; readonly count: number }[];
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
  const { session } = options;
  const reader = options.state?.reader ?? new AtReader();
  const kept = options.state?.publisher;
  const publisher = kept?.session === session ? kept : new Publisher(session, VIEW_NSID);
  const rejections = new Map(options.state?.rejections ?? []);
  const errors: string[] = [];
  const t0 = performance.now();
  const polled = await pollRepos({
    fetch,
    pdsUrl: session.origin,
    collection: CLAIM_NSID,
    ...(options.state?.poll === undefined ? {} : { state: options.state.poll }),
  });
  for (const e of polled.errors) {
    errors.push(`poll_${e.stage}_failed${e.did !== undefined && isDid(e.did) ? ` ${e.did}` : ""}`);
  }
  const t1 = performance.now();
  const observe = reader.observe(polled.records, {
    complete: polled.complete,
    fresh: polled.fresh,
    stale: polled.stale,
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
    { staleRepos: polled.stale.filter(isDid), withheld: withheldCount(reader, options.now) },
  );
  for (const rkey of views.tooLarge) errors.push(`view_too_large ${rkey}`);
  for (const rkey of views.skipped) errors.push(`view_skipped ${rkey}`);
  const t2 = performance.now();
  let publish: ReconcileResult | undefined;
  let skipped: Skipped | undefined;
  if (!polled.complete) skipped = "listing_incomplete";
  else if (session.expired) skipped = "session_expired";
  else {
    publish = await publisher.reconcile(fetch, views.records, new Set(views.skipped));
    if (publish.refused !== undefined) errors.push(`publish ${describeFailure(publish.refused)}`);
    for (const f of publish.failed) errors.push(`publish ${describeFailure(f)}`);
    if (publish.pending.length > 0) errors.push(`publish pending: ${publish.pending.join(" ")}`);
  }
  if (skipped !== undefined) errors.push(`publish skipped: ${skipped}`);
  const t3 = performance.now();
  return {
    state: { reader, poll: polled.state, publisher, rejections },
    requests,
    reads,
    ...(publish === undefined ? {} : { publish }),
    ...(skipped === undefined ? {} : { skipped }),
    rejected,
    dangling: observe.dangling,
    stale: polled.stale,
    truncated: views.truncated,
    errors,
    ms: { poll: t1 - t0, compute: t2 - t1, publish: t3 - t2 },
  };
}
