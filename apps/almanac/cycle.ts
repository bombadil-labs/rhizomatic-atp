import {
  AtReader,
  CLAIM_NSID,
  VIEW_NSID,
  afterPublish,
  encodeRecord,
  parseAtUri,
  pollRepos,
  publishRecords,
  readCollection,
  writesNeeded,
  type AtValue,
  type HttpLike,
  type ObserveReport,
  type PollState,
  type PublishResult,
  type Session,
  type Writes,
} from "../../src/index.js";
import { almanac, viewRecords } from "./almanac.js";

export interface CycleState {
  readonly reader: AtReader;
  readonly poll?: PollState;
  readonly published?: ReadonlyMap<string, string>;
}

export interface CycleOptions {
  readonly fetch: HttpLike;
  readonly pdsUrl: string;
  readonly session: Session;
  readonly now: number;
  readonly aliasTrust?: readonly string[];
  readonly state?: CycleState;
}

export interface CycleResult {
  readonly state: CycleState;
  readonly requests: { readonly [method: string]: number };
  readonly reads: readonly string[];
  readonly writes: Writes;
  readonly publish: PublishResult;
  readonly observe: ObserveReport;
  readonly errors: readonly string[];
  readonly ms: { readonly poll: number; readonly compute: number; readonly publish: number };
}

const NOTHING: PublishResult = { put: [], deleted: [], failed: [] };

async function readPublished(
  fetch: HttpLike,
  pdsUrl: string,
  did: string,
): Promise<{ published: Map<string, string> } | { error: string }> {
  const read = await readCollection({ fetch, pdsUrl, collection: VIEW_NSID }, did);
  if ("error" in read) return read;
  const published = new Map<string, string>();
  for (const r of read.records) {
    const uri = parseAtUri(r.uri);
    if (!uri.ok) return { error: `${r.uri}: ${uri.reason}` };
    try {
      published.set(uri.value.rkey, encodeRecord(r.value as { [key: string]: AtValue }));
    } catch (e) {
      published.set(uri.value.rkey, `\0${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { published };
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
  const { pdsUrl, session } = options;
  const reader = options.state?.reader ?? new AtReader();
  const errors: string[] = [];
  const t0 = performance.now();
  const polled = await pollRepos({
    fetch,
    pdsUrl,
    collection: CLAIM_NSID,
    ...(options.state?.poll === undefined ? {} : { state: options.state.poll }),
  });
  for (const e of polled.errors) errors.push(`poll (${e.stage}): ${e.message}`);
  let published = options.state?.published;
  if (published === undefined) {
    const read = await readPublished(fetch, pdsUrl, session.did);
    if ("error" in read) errors.push(`reading the published views: ${read.error}`);
    else published = read.published;
  }
  const t1 = performance.now();
  const observe = reader.observe(polled.records, {
    complete: polled.complete,
    fresh: polled.fresh,
    stale: polled.stale,
  });
  const next = viewRecords(
    almanac(reader, {
      now: options.now,
      ...(options.aliasTrust === undefined ? {} : { aliasTrust: options.aliasTrust }),
    }),
  );
  const t2 = performance.now();
  const writes = published === undefined ? { put: [], delete: [] } : writesNeeded(published, next);
  let publish = NOTHING;
  if (published !== undefined && (writes.put.length > 0 || writes.delete.length > 0)) {
    publish = await publishRecords({
      fetch,
      pdsUrl,
      session,
      repo: session.did,
      collection: VIEW_NSID,
      writes,
    });
    if (publish.refused !== undefined) errors.push(`publish refused: ${publish.refused}`);
    for (const f of publish.failed) errors.push(`${f.op} ${f.rkey} failed: ${f.message}`);
    published = afterPublish(published, writes, publish);
  }
  const t3 = performance.now();
  return {
    state: {
      reader,
      poll: polled.state,
      ...(published === undefined ? {} : { published }),
    },
    requests,
    reads,
    writes,
    publish,
    observe,
    errors,
    ms: { poll: t1 - t0, compute: t2 - t1, publish: t3 - t2 },
  };
}
