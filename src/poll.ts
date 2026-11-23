import type { FetchedRecord } from "./lexicon.js";

export type FetchLike = (url: string) => Promise<Response>;

export interface PollError {
  readonly stage: "listRepos" | "listRecords";
  readonly did?: string;
  readonly message: string;
}

export interface RepoSnapshot {
  readonly rev: string;
  readonly records: readonly FetchedRecord[];
}

export interface PollState {
  readonly repos: { readonly [did: string]: RepoSnapshot };
}

export interface PollResult {
  readonly records: readonly FetchedRecord[];
  readonly errors: readonly PollError[];
  readonly complete: boolean;
  readonly state: PollState;
}

export interface PollOptions {
  readonly fetch: FetchLike;
  readonly pdsUrl: string;
  readonly collection: string;
  readonly state?: PollState;
  readonly pageLimit?: number;
  readonly maxPages?: number;
  readonly maxPageBytes?: number;
  readonly maxRecordsPerRepo?: number;
}

export const LIST_REPOS_LIMIT = 1000;
const DEFAULTS = { pageLimit: 100, maxPages: 1000, maxPageBytes: 4_000_000, maxRecords: 10_000 };

type Page = { ok: true; body: Record<string, unknown> } | { ok: false; message: string };

async function readBounded(res: Response, max: number): Promise<string | undefined> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

async function getPage(fetch: FetchLike, url: string, maxBytes: number): Promise<Page> {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, message: `HTTP ${res.status} from ${url}` };
    }
    const text = await readBounded(res, maxBytes);
    if (text === undefined)
      return { ok: false, message: `a page is larger than ${maxBytes} bytes` };
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { ok: false, message: `the page at ${url} is not JSON` };
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return { ok: false, message: `the page at ${url} is not a JSON object` };
    }
    return { ok: true, body: body as Record<string, unknown> };
  } catch (e) {
    return { ok: false, message: `${url}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function listAll(
  options: PollOptions,
  method: string,
  params: Record<string, string>,
  items: string,
  limit: number,
  maxItems: number,
): Promise<{ items: unknown[]; error?: string }> {
  const base = options.pdsUrl.replace(/\/+$/, "");
  const maxPages = options.maxPages ?? DEFAULTS.maxPages;
  const maxBytes = options.maxPageBytes ?? DEFAULTS.maxPageBytes;
  const seen = new Set<string>();
  const out: unknown[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < maxPages; n++) {
    const query = new URLSearchParams({ ...params, limit: String(limit) });
    if (cursor !== undefined) query.set("cursor", cursor);
    const page = await getPage(options.fetch, `${base}/xrpc/${method}?${query}`, maxBytes);
    if (!page.ok) return { items: out, error: page.message };
    const list = page.body[items];
    if (!Array.isArray(list)) return { items: out, error: `${method} page has no ${items} array` };
    if (list.length > limit) {
      return {
        items: out,
        error: `${method} page has ${list.length} items; the limit is ${limit}`,
      };
    }
    out.push(...list);
    if (out.length > maxItems) {
      return { items: out, error: `${method} gave more than ${maxItems} items` };
    }
    const next = page.body.cursor;
    if (next === undefined) return { items: out };
    if (typeof next !== "string" || next === "") {
      return { items: out, error: `${method} cursor is not a non-empty string` };
    }
    if (seen.has(next)) return { items: out, error: `${method} repeated cursor ${next}` };
    seen.add(next);
    cursor = next;
  }
  return { items: out, error: `${method} stopped after ${maxPages} pages` };
}

async function readRepo(
  options: PollOptions,
  did: string,
): Promise<{ records: FetchedRecord[] } | { error: string }> {
  const listed = await listAll(
    options,
    "com.atproto.repo.listRecords",
    { repo: did, collection: options.collection },
    "records",
    options.pageLimit ?? DEFAULTS.pageLimit,
    options.maxRecordsPerRepo ?? DEFAULTS.maxRecords,
  );
  const records: FetchedRecord[] = [];
  for (const r of listed.items) {
    const { uri, cid, value } = (r ?? {}) as Record<string, unknown>;
    if (typeof uri !== "string" || typeof cid !== "string" || value === undefined) {
      return { error: "a record entry lacks uri, cid or value" };
    }
    if (!uri.startsWith(`at://${did}/`)) return { error: `record ${uri} is not in repo ${did}` };
    records.push({ uri, cid, value });
  }
  return listed.error === undefined ? { records } : { error: listed.error };
}

export async function pollRepos(options: PollOptions): Promise<PollResult> {
  const errors: PollError[] = [];
  const previous = new Map(Object.entries(options.state?.repos ?? {}));
  const listed = await listAll(
    options,
    "com.atproto.sync.listRepos",
    {},
    "repos",
    LIST_REPOS_LIMIT,
    Number.MAX_SAFE_INTEGER,
  );
  let enumerated = listed.error === undefined;
  const active = new Map<string, unknown>();
  const inactive = new Set<string>();
  for (const repo of listed.items) {
    const { did, rev, active: isActive } = (repo ?? {}) as Record<string, unknown>;
    if (typeof did !== "string") {
      errors.push({ stage: "listRepos", message: "a repo entry has no did string" });
      enumerated = false;
    } else if (isActive === false) {
      inactive.add(did);
    } else {
      active.set(did, rev);
    }
  }
  if (listed.error !== undefined) errors.push({ stage: "listRepos", message: listed.error });
  const repos = new Map<string, RepoSnapshot>();
  if (!enumerated) {
    for (const [did, snap] of previous) if (!inactive.has(did)) repos.set(did, snap);
  }
  let reads = true;
  for (const [did, rev] of active) {
    const kept = previous.get(did);
    if (kept !== undefined && kept.rev === rev) {
      repos.set(did, kept);
      continue;
    }
    const read =
      typeof rev === "string" && rev !== ""
        ? await readRepo(options, did)
        : { error: "the repo entry has no rev string" };
    if ("error" in read) {
      errors.push({ stage: "listRecords", did, message: read.error });
      reads = false;
      if (kept !== undefined) repos.set(did, kept);
    } else {
      repos.set(did, { rev: rev as string, records: read.records });
    }
  }
  const dids = [...repos.keys()].sort();
  return {
    records: dids.flatMap((did) => repos.get(did)?.records ?? []),
    errors,
    complete: enumerated && reads,
    state: { repos: Object.fromEntries(dids.map((did) => [did, repos.get(did) as RepoSnapshot])) },
  };
}
