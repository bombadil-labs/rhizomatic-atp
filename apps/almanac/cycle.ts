import {
  AtReader,
  CLAIM_NSID,
  Publisher,
  VIEW_NSID,
  describeFailure,
  encodeRecord,
  isDid,
  pollRepos,
  type AtValue,
  type Dangling,
  type FetchedRecord,
  type HttpLike,
  type PollResult,
  type PollState,
  type ReconcileResult,
  type Rejection,
  type Session,
} from "../../src/index.js";
import { almanac, viewRecords, withheldCount } from "./almanac.js";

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
  readonly echoes: number;
  readonly errors: readonly string[];
  readonly ms: { readonly poll: number; readonly compute: number; readonly publish: number };
}

const CONTROL = /[\u0000-\u001f\u007f]/g;

function textOf(r: FetchedRecord): string {
  let value: string;
  try {
    value = encodeRecord(r.value as { [k: string]: AtValue });
  } catch {
    value = JSON.stringify(r.value) ?? "";
  }
  return `${String(r.uri)} ${String(r.cid)} ${value}`;
}

function clean(session: Session, polled: PollResult): { polled: PollResult; echoes: number } {
  const dropped = new Set<string>();
  const safeRecord = (r: FetchedRecord): boolean => {
    const text = textOf(r);
    if (!session.echoes(text)) return true;
    dropped.add(text);
    return false;
  };
  const safeDid = (did: string) => isDid(did) && !session.echoes(did);
  const repos = Object.fromEntries(
    Object.entries(polled.state.repos)
      .filter(([did, snap]) => safeDid(did) && !session.echoes(snap.rev))
      .map(([did, snap]) => [did, { rev: snap.rev, records: snap.records.filter(safeRecord) }]),
  );
  const failures = Object.fromEntries(
    Object.entries(polled.state.failures).filter(
      ([did, f]) => safeDid(did) && !session.echoes(f.rev),
    ),
  );
  const records = polled.records.filter(safeRecord);
  return {
    echoes: dropped.size,
    polled: {
      ...polled,
      records,
      fresh: polled.fresh.filter(safeDid),
      stale: polled.stale.filter(safeDid),
      errors: polled.errors.map((e) => ({
        stage: e.stage,
        ...(e.did !== undefined && safeDid(e.did) ? { did: e.did } : {}),
        message: session.echoes(e.message)
          ? "the message is withheld: it holds a credential"
          : e.message.replace(CONTROL, " ").slice(0, 300),
      })),
      state: { ...polled.state, repos, failures },
    },
  };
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
  const raw = await pollRepos({
    fetch,
    pdsUrl: session.origin,
    collection: CLAIM_NSID,
    ...(options.state?.poll === undefined ? {} : { state: options.state.poll }),
  });
  const { polled, echoes } = clean(session, raw);
  for (const e of polled.errors) {
    errors.push(`poll ${e.stage}${e.did === undefined ? "" : ` ${e.did}`}: ${e.message}`);
  }
  if (echoes > 0) errors.push(`dropped ${echoes} records that hold a credential`);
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
  const next = viewRecords(
    almanac(reader, {
      now: options.now,
      ...(options.aliasTrust === undefined ? {} : { aliasTrust: options.aliasTrust }),
    }),
    { staleRepos: polled.stale, withheld: withheldCount(reader) },
  );
  const t2 = performance.now();
  let publish: ReconcileResult | undefined;
  let skipped: Skipped | undefined;
  if (!polled.complete) skipped = "listing_incomplete";
  else if (session.expired) skipped = "session_expired";
  else {
    publish = await publisher.reconcile(fetch, next);
    if (publish.refused !== undefined) errors.push(`publish ${describeFailure(publish.refused)}`);
    for (const f of publish.failed) errors.push(`publish ${describeFailure(f)}`);
    if (publish.pending.length > 0) errors.push(`publish pending: ${publish.pending.join(" ")}`);
  }
  if (skipped !== undefined) errors.push(`publish skipped: ${skipped}`);
  const t3 = performance.now();
  return {
    state: { reader, poll: polled.state, publisher, rejections },
    requests,
    reads: reads.filter((x) => !session.echoes(x)),
    ...(publish === undefined ? {} : { publish }),
    ...(skipped === undefined ? {} : { skipped }),
    rejected,
    dangling: observe.dangling,
    stale: polled.stale,
    echoes,
    errors,
    ms: { poll: t1 - t0, compute: t2 - t1, publish: t3 - t2 },
  };
}
