import type { FetchedRecord } from "./lexicon.js";

export type FetchLike = (url: string) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}>;

export interface PollError {
  readonly stage: "listRepos" | "listRecords";
  readonly did?: string;
  readonly message: string;
}

export interface PollResult {
  readonly records: readonly FetchedRecord[];
  readonly errors: readonly PollError[];
}

export interface PollOptions {
  readonly fetch: FetchLike;
  readonly pdsUrl: string;
  readonly collection: string;
  readonly pageLimit?: number;
  readonly maxPages?: number;
}

type Page = { ok: true; body: Record<string, unknown> } | { ok: false; message: string };

async function getPage(fetch: FetchLike, url: string): Promise<Page> {
  try {
    const res = await fetch(url);
    if (!res.ok) return { ok: false, message: `HTTP ${res.status} from ${url}` };
    const body = await res.json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return { ok: false, message: `the page from ${url} is not a JSON object` };
    }
    return { ok: true, body: body as Record<string, unknown> };
  } catch (e) {
    return { ok: false, message: `${url}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function* pages(
  options: PollOptions,
  method: string,
  params: Record<string, string>,
  items: string,
): AsyncGenerator<{ items: unknown[] } | { error: string }> {
  const base = options.pdsUrl.replace(/\/+$/, "");
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let n = 0; n < (options.maxPages ?? 1000); n++) {
    const query = new URLSearchParams({ ...params, limit: String(options.pageLimit ?? 100) });
    if (cursor !== undefined) query.set("cursor", cursor);
    const page = await getPage(options.fetch, `${base}/xrpc/${method}?${query}`);
    if (!page.ok) return yield { error: page.message };
    const list = page.body[items];
    if (!Array.isArray(list)) return yield { error: `${method} page has no ${items} array` };
    yield { items: list };
    const next = page.body.cursor;
    if (next === undefined || list.length === 0) return;
    if (typeof next !== "string") return yield { error: `${method} cursor is not a string` };
    if (seen.has(next)) return yield { error: `${method} repeated cursor ${next}` };
    seen.add(next);
    cursor = next;
  }
  yield { error: `${method} stopped after ${options.maxPages ?? 1000} pages` };
}

export async function pollRepos(options: PollOptions): Promise<PollResult> {
  const records: FetchedRecord[] = [];
  const errors: PollError[] = [];
  const dids: string[] = [];
  for await (const page of pages(options, "com.atproto.sync.listRepos", {}, "repos")) {
    if ("error" in page) {
      errors.push({ stage: "listRepos", message: page.error });
      break;
    }
    for (const repo of page.items) {
      const did = (repo as { did?: unknown } | null)?.did;
      if (typeof did === "string") dids.push(did);
      else errors.push({ stage: "listRepos", message: "a repo entry has no did string" });
    }
  }
  for (const did of dids) {
    const params = { repo: did, collection: options.collection };
    for await (const page of pages(options, "com.atproto.repo.listRecords", params, "records")) {
      if ("error" in page) {
        errors.push({ stage: "listRecords", did, message: page.error });
        break;
      }
      for (const r of page.items) {
        const { uri, cid, value } = (r ?? {}) as Record<string, unknown>;
        if (typeof uri !== "string" || typeof cid !== "string" || value === undefined) {
          errors.push({
            stage: "listRecords",
            did,
            message: "a record entry lacks uri, cid or value",
          });
        } else if (!uri.startsWith(`at://${did}/`)) {
          errors.push({
            stage: "listRecords",
            did,
            message: `record ${uri} is not in repo ${did}`,
          });
        } else {
          records.push({ uri, cid, value });
        }
      }
    }
  }
  return { records, errors };
}
