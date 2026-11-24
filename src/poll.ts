import { checkCid, isDid, isRkey, type FetchedRecord } from "./lexicon.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface PollError {
  readonly stage: "state" | "listRepos" | "listRecords";
  readonly source?: string;
  readonly did?: string;
  readonly message: string;
}

export interface RepoSnapshot {
  readonly rev: string;
  readonly records: readonly FetchedRecord[];
  readonly reread?: true;
}

export interface RepoFailure {
  readonly rev: string;
  readonly failures: number;
  readonly wait: number;
}

export interface PollState {
  readonly pdsUrl: string;
  readonly collection: string;
  readonly repos: { readonly [did: string]: RepoSnapshot };
  readonly failures: { readonly [did: string]: RepoFailure };
}

export const MAX_BACKOFF_CYCLES = 32;

export const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
const isCount = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;

export const MAX_FAILURES = 1_000_000;
export const DEADLINE_MS = 30_000;

const MAX_URI_CHARS = 8192;

export function isSnapshotRecord(did: string, collection: string, r: unknown): r is FetchedRecord {
  if (!isMap(r) || typeof r.uri !== "string" || !checkCid(r.cid).ok || !isMap(r.value))
    return false;
  const prefix = `at://${did}/${collection}/`;
  if (r.uri.length > MAX_URI_CHARS || !r.uri.startsWith(prefix)) return false;
  return isRkey(r.uri.slice(prefix.length)) && depthWithin(r.value, MAX_VALUE_DEPTH);
}

export const MAX_VALUE_DEPTH = 1_000;

function depthWithin(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [v, depth] = top;
    if (typeof v !== "object" || v === null) continue;
    if (depth > max) return false;
    for (const child of Object.values(v)) stack.push([child, depth + 1]);
  }
  return true;
}

const isRepoSnapshot = (did: string, collection: string, v: unknown) =>
  isMap(v) &&
  isText(v.rev) &&
  (v.reread === undefined || v.reread === true) &&
  Array.isArray(v.records) &&
  v.records.every((r) => isSnapshotRecord(did, collection, r));

const isRepoFailure = (v: unknown) =>
  isMap(v) &&
  isText(v.rev) &&
  isCount(v.failures) &&
  (v.failures as number) >= 1 &&
  (v.failures as number) <= MAX_FAILURES &&
  isCount(v.wait) &&
  (v.wait as number) <= MAX_BACKOFF_CYCLES;

export const isPollState = (v: unknown): v is PollState =>
  isMap(v) &&
  isText(v.pdsUrl) &&
  isText(v.collection) &&
  isMap(v.repos) &&
  isMap(v.failures) &&
  Object.entries(v.repos).every(
    ([did, r]) => isDid(did) && isRepoSnapshot(did, v.collection as string, r),
  ) &&
  Object.entries(v.failures).every(([did, f]) => isDid(did) && isRepoFailure(f));

export async function withDeadline<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | "timeout"> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((done) => {
    timer = setTimeout(() => {
      done("timeout");
      stop.abort();
    }, ms);
  });
  try {
    return await Promise.race([run(stop.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface PollResult {
  readonly records: readonly FetchedRecord[];
  readonly errors: readonly PollError[];
  readonly complete: boolean;
  readonly listed: readonly string[];
  readonly inactive: readonly string[];
  readonly skipped: { readonly [did: string]: unknown };
  readonly fresh: readonly string[];
  readonly stale: readonly string[];
  readonly halted?: "rate_limited" | "stopped";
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
  readonly shrink?: boolean;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly skip?: ReadonlySet<string>;
}

export const LIST_REPOS_LIMIT = 1000;
export const MAX_PAGE_BYTES = 4_000_000;
const DEFAULTS = {
  pageLimit: 100,
  maxPages: 1000,
  maxPageBytes: MAX_PAGE_BYTES,
  maxRecords: 10_000,
};

type Page =
  { ok: true; body: Record<string, unknown> } | { ok: false; message: string; status?: number };
type Listed = { items: unknown[]; error?: string; status?: number; pages?: number };

export async function readBounded(res: Response, max: number): Promise<string | undefined> {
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

export interface Answer {
  readonly status?: number;
  readonly text?: string;
  readonly error?: "network" | "redirect" | "timeout" | "too_large" | "read_failed" | "stopped";
}

export async function request(
  fetch: FetchLike,
  url: string,
  init: RequestInit,
  limits: { readonly deadlineMs: number; readonly maxBytes: number; readonly signal?: AbortSignal },
): Promise<Answer> {
  let status: number | undefined;
  const r = await withDeadline(limits.deadlineMs, async (deadline): Promise<Answer> => {
    const stop = limits.signal;
    const signal = stop === undefined ? deadline : AbortSignal.any([deadline, stop]);
    let res: Response;
    try {
      res = await fetch(url, { ...init, redirect: "manual", signal });
    } catch {
      return { error: stop?.aborted === true ? "stopped" : "network" };
    }
    status = res.status;
    if (res.type === "opaqueredirect" || (status >= 300 && status < 400)) {
      void res.body?.cancel().catch(() => undefined);
      return { status, error: "redirect" };
    }
    try {
      const text = await readBounded(res, limits.maxBytes);
      return text === undefined ? { status, error: "too_large" } : { status, text };
    } catch {
      return { status, error: stop?.aborted === true ? "stopped" : "read_failed" };
    }
  });
  return r === "timeout" ? { ...(status === undefined ? {} : { status }), error: "timeout" } : r;
}

const PAGE_ERRORS: Record<string, string> = {
  network: "network_error",
  redirect: "redirect_refused",
  too_large: "page_too_large",
};

async function getPage(options: ListOptions, url: string, maxBytes: number): Promise<Page> {
  const a = await request(
    options.fetch,
    url,
    {},
    {
      deadlineMs: options.deadlineMs ?? DEADLINE_MS,
      maxBytes,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  const status = a.status === undefined ? {} : { status: a.status };
  if (a.error !== "redirect" && a.status !== undefined && a.status !== 200) {
    return { ok: false, message: `http_${a.status}`, ...status };
  }
  if (a.error !== undefined)
    return { ok: false, message: PAGE_ERRORS[a.error] ?? a.error, ...status };
  let body: unknown;
  try {
    body = JSON.parse(a.text ?? "");
  } catch {
    return { ok: false, message: "not_json" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, message: "not_json_object" };
  }
  return { ok: true, body: body as Record<string, unknown> };
}

export type ListOptions = Omit<PollOptions, "state" | "skip">;

async function listAll(
  options: ListOptions,
  method: string,
  params: Record<string, string>,
  items: string,
  limit: number,
  maxItems: number,
): Promise<Listed> {
  const base = normalizePdsUrl(options.pdsUrl);
  const maxPages = options.maxPages ?? DEFAULTS.maxPages;
  const maxBytes = options.maxPageBytes ?? DEFAULTS.maxPageBytes;
  const seen = new Set<string>();
  const out: unknown[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < maxPages;) {
    if (options.signal?.aborted === true) return { items: out, error: "stopped" };
    const query = new URLSearchParams({ ...params, limit: String(limit) });
    if (cursor !== undefined) query.set("cursor", cursor);
    const page = await getPage(options, `${base}/xrpc/${method}?${query}`, maxBytes);
    if (!page.ok && options.shrink === true && page.message === "page_too_large" && limit > 1) {
      limit = Math.floor(limit / 2);
      continue;
    }
    n++;
    if (!page.ok) {
      return {
        items: out,
        error: page.message,
        ...(page.status === undefined ? {} : { status: page.status }),
      };
    }
    const list = page.body[items];
    if (!Array.isArray(list)) return { items: out, error: "no_items_array" };
    if (list.length > limit) return { items: out, error: "page_over_limit" };
    out.push(...list);
    if (out.length > maxItems) return { items: out, error: "too_many_items" };
    const next = page.body.cursor;
    if (next === undefined) return { items: out, pages: n };
    if (options.shrink === true && list.length === 0) return { items: out, error: "no_progress" };
    if (typeof next !== "string" || next === "") return { items: out, error: "bad_cursor" };
    if (seen.has(next)) return { items: out, error: "repeated_cursor" };
    seen.add(next);
    cursor = next;
  }
  return { items: out, error: "too_many_pages" };
}

export function listCollection(options: ListOptions, did: string): Promise<Listed> {
  return listAll(
    options,
    "com.atproto.repo.listRecords",
    { repo: did, collection: options.collection },
    "records",
    options.pageLimit ?? DEFAULTS.pageLimit,
    options.maxRecordsPerRepo ?? DEFAULTS.maxRecords,
  );
}

type Read =
  { records: FetchedRecord[]; rev: string } | { error: string; status?: number; uncounted?: true };

async function collect(
  options: ListOptions,
  did: string,
): Promise<{ records: FetchedRecord[]; pages: number } | { error: string; status?: number }> {
  const listed = await listCollection(options, did);
  const failed = {
    error: listed.error ?? "",
    ...(listed.status === undefined ? {} : { status: listed.status }),
  };
  if (listed.status === 429 || listed.error === "stopped") return failed;
  const records: FetchedRecord[] = [];
  for (const r of listed.items) {
    if (!isSnapshotRecord(did, options.collection, r)) {
      const uri = (r as { uri?: unknown } | null)?.uri;
      const outside =
        typeof uri === "string" && !uri.startsWith(`at://${did}/${options.collection}/`);
      return { error: outside ? "record_outside_repo" : "bad_record_entry" };
    }
    records.push({ uri: r.uri, cid: r.cid, value: r.value });
  }
  return listed.error === undefined ? { records, pages: listed.pages ?? 1 } : failed;
}

async function readRepo(options: ListOptions, did: string, rev: string): Promise<Read> {
  const first = await collect(options, did);
  if ("error" in first) return first;
  if (first.pages < 2) return { records: first.records, rev };
  const r2 = await latestRev(options, did);
  if (typeof r2 !== "string") return r2;
  if (r2 === rev) return { records: first.records, rev };
  const again = await collect(options, did);
  if ("error" in again) return again;
  const r3 = await latestRev(options, did);
  if (typeof r3 !== "string") return r3;
  if (r3 === r2) return { records: again.records, rev: r2 };
  return { error: "changed_during_read", uncounted: true };
}

async function latestRev(
  options: ListOptions,
  did: string,
): Promise<string | { error: string; status?: number }> {
  if (options.signal?.aborted === true) return { error: "stopped" };
  const query = new URLSearchParams({ did });
  const url = `${normalizePdsUrl(options.pdsUrl)}/xrpc/com.atproto.sync.getLatestCommit?${query}`;
  const page = await getPage(options, url, 65_536);
  if (!page.ok) {
    const stopped = page.message === "stopped" || Boolean(options.signal?.aborted);
    const status = page.status === 429 ? { status: 429 } : {};
    return { error: stopped ? "stopped" : page.message, ...status };
  }
  const rev = page.body.rev;
  return typeof rev === "string" && rev !== "" ? rev : { error: "bad_latest_commit" };
}

export function normalizePdsUrl(pdsUrl: string): string {
  const u = new URL(pdsUrl);
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

export async function pollRepos(options: PollOptions): Promise<PollResult> {
  if (!isText(options.collection)) throw new Error("refused: the collection is empty");
  const errors: PollError[] = [];
  const pdsUrl = normalizePdsUrl(options.pdsUrl);
  const bound = options.state?.pdsUrl === pdsUrl && options.state.collection === options.collection;
  if (options.state !== undefined && !bound) {
    errors.push({ stage: "state", message: "state_mismatch" });
  }
  const unskipped = <T>(m: { readonly [did: string]: T } | undefined) =>
    new Map(
      bound ? Object.entries(m ?? {}).filter(([did]) => options.skip?.has(did) !== true) : [],
    );
  const previous = unskipped(options.state?.repos);
  const failedBefore = unskipped(options.state?.failures);
  const failures = new Map<string, RepoFailure>();
  const listed = await listAll(
    options,
    "com.atproto.sync.listRepos",
    {},
    "repos",
    LIST_REPOS_LIMIT,
    Number.MAX_SAFE_INTEGER,
  );
  let enumerated = listed.error === undefined;
  let halted: PollResult["halted"] =
    listed.status === 429 ? "rate_limited" : listed.error === "stopped" ? "stopped" : undefined;
  const entries = new Map<string, { rev: unknown; active: boolean }>();
  const stale = new Set<string>();
  for (const repo of listed.items) {
    const { did, rev, active } = (repo ?? {}) as Record<string, unknown>;
    if (!isDid(did) || (active !== undefined && typeof active !== "boolean")) {
      errors.push({ stage: "listRepos", message: "bad_repo_entry" });
      enumerated = false;
      continue;
    }
    const entry = { rev, active: active !== false };
    const earlier = entries.get(did);
    if (earlier !== undefined && (earlier.rev !== entry.rev || earlier.active !== entry.active)) {
      if (!stale.has(did)) errors.push({ stage: "listRepos", did, message: "listed_twice" });
      stale.add(did);
      enumerated = false;
    }
    entries.set(did, entry);
  }
  if (listed.error !== undefined) errors.push({ stage: "listRepos", message: listed.error });
  const repos = new Map<string, RepoSnapshot>();
  const fresh = new Set<string>();
  for (const [did, snap] of previous) {
    if (!enumerated || stale.has(did)) repos.set(did, snap);
  }
  for (const did of enumerated ? [] : new Set([...previous.keys(), ...failedBefore.keys()])) {
    if (entries.has(did)) continue;
    stale.add(did);
    const failed = failedBefore.get(did);
    if (failed !== undefined) failures.set(did, failed);
  }
  const skipped = new Map<string, unknown>();
  for (const [did, { rev, active }] of entries) {
    if (options.skip?.has(did) === true) {
      skipped.set(did, rev);
      continue;
    }
    if (stale.has(did)) {
      const failed = failedBefore.get(did);
      if (failed !== undefined) failures.set(did, failed);
      continue;
    }
    const kept = previous.get(did);
    if (!active) {
      repos.delete(did);
      fresh.add(did);
      continue;
    }
    if (kept !== undefined && kept.rev === rev && kept.reread !== true) {
      repos.set(did, kept);
      fresh.add(did);
      continue;
    }
    const failed = failedBefore.get(did);
    if (halted === undefined && options.signal?.aborted === true) halted = "stopped";
    if (halted !== undefined) {
      stale.add(did);
      if (kept !== undefined) repos.set(did, kept);
      if (failed !== undefined) failures.set(did, failed);
      continue;
    }
    const again = failed !== undefined && failed.rev === rev;
    if (again && failed.wait > 0) {
      errors.push({ stage: "listRecords", did, message: "backoff_wait" });
      stale.add(did);
      failures.set(did, { ...failed, wait: failed.wait - 1 });
      if (kept !== undefined) repos.set(did, kept);
      continue;
    }
    const read =
      typeof rev === "string" && rev !== ""
        ? await readRepo(options, did, rev)
        : { error: "no_rev" };
    if ("error" in read) {
      const stopped = read.error === "stopped" || options.signal?.aborted === true;
      if (!stopped) errors.push({ stage: "listRecords", did, message: read.error });
      stale.add(did);
      if (kept !== undefined) repos.set(did, kept);
      if (stopped || read.status === 429) {
        halted = stopped ? "stopped" : "rate_limited";
        if (failed !== undefined) failures.set(did, failed);
      } else if (typeof rev !== "string" || rev === "" || "uncounted" in read) {
        if (failed !== undefined) failures.set(did, failed);
      } else {
        const n = again ? Math.min(failed.failures + 1, MAX_FAILURES) : 1;
        failures.set(did, { rev, failures: n, wait: Math.min(2 ** (n - 1), MAX_BACKOFF_CYCLES) });
      }
    } else {
      repos.set(did, { rev: read.rev, records: read.records });
      fresh.add(did);
    }
  }
  if (options.signal?.aborted === true) halted = "stopped";
  const dids = [...repos.keys()].sort();
  return {
    records: [...fresh].sort().flatMap((did) => repos.get(did)?.records ?? []),
    errors,
    complete: enumerated,
    listed: [...entries.keys()].sort(),
    inactive: [...entries]
      .filter(([, e]) => !e.active)
      .map(([did]) => did)
      .sort(),
    skipped: Object.fromEntries([...skipped].sort(([a], [b]) => (a < b ? -1 : 1))),
    fresh: [...fresh].sort(),
    stale: [...stale].sort(),
    ...(halted === undefined ? {} : { halted }),
    state: {
      pdsUrl,
      collection: options.collection,
      repos: Object.fromEntries(dids.map((did) => [did, repos.get(did) as RepoSnapshot])),
      failures: Object.fromEntries([...failures].sort(([a], [b]) => (a < b ? -1 : 1))),
    },
  };
}

export interface OneRead {
  readonly state: PollState;
  readonly fresh: boolean;
  readonly error?: PollError;
  readonly halted?: "rate_limited" | "stopped";
}

export async function readOneRepo(
  options: ListOptions,
  state: PollState,
  did: string,
  rev: unknown,
): Promise<OneRead> {
  const read =
    typeof rev === "string" && rev !== "" ? await readRepo(options, did, rev) : { error: "no_rev" };
  const sorted = <T>(m: { readonly [k: string]: T }) =>
    Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));
  if (!("error" in read)) {
    const failures = { ...state.failures };
    delete failures[did];
    return {
      state: {
        ...state,
        repos: sorted({ ...state.repos, [did]: { rev: read.rev, records: read.records } }),
        failures,
      },
      fresh: true,
    };
  }
  const stopped = read.error === "stopped" || options.signal?.aborted === true;
  const halted = stopped ? "stopped" : read.status === 429 ? "rate_limited" : undefined;
  const counted =
    halted === undefined && !("uncounted" in read) && typeof rev === "string" && rev !== "";
  return {
    state: counted
      ? { ...state, failures: sorted({ ...state.failures, [did]: { rev, failures: 1, wait: 1 } }) }
      : state,
    fresh: false,
    ...(stopped ? {} : { error: { stage: "listRecords", did, message: read.error } }),
    ...(halted === undefined ? {} : { halted }),
  };
}
