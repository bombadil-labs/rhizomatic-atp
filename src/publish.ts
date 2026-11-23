import type { Writes } from "./atjson.js";
import { normalizePdsUrl } from "./poll.js";

export type HttpLike = (url: string, init?: RequestInit) => Promise<Response>;

const NSID = /^[a-zA-Z]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/;
const RKEY = /^[A-Za-z0-9._:~-]{1,512}$/;
const MAX_ERROR_CHARS = 300;

export class Session {
  readonly #accessJwt: string;
  constructor(
    readonly did: string,
    readonly handle: string,
    accessJwt: string,
  ) {
    this.#accessJwt = accessJwt;
  }
  authorization(): string {
    return `Bearer ${this.#accessJwt}`;
  }
  scrub(text: string): string {
    return this.#accessJwt === "" ? text : text.split(this.#accessJwt).join("<redacted>");
  }
}

type Outcome<T> = { ok: true; value: T } | { ok: false; message: string };

function scrubAll(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s !== "") out = out.split(s).join("<redacted>");
  return out.length > MAX_ERROR_CHARS ? `${out.slice(0, MAX_ERROR_CHARS)}...` : out;
}

async function xrpcPost(
  fetch: HttpLike,
  url: string,
  body: unknown,
  authorization?: string,
): Promise<Outcome<Record<string, unknown>>> {
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (authorization !== undefined) headers.authorization = authorization;
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await res.text();
    let json: unknown;
    try {
      json = text === "" ? {} : JSON.parse(text);
    } catch {
      json = undefined;
    }
    const obj =
      typeof json === "object" && json !== null && !Array.isArray(json)
        ? (json as Record<string, unknown>)
        : undefined;
    if (!res.ok) {
      const detail =
        obj === undefined
          ? ""
          : `: ${String(obj.error ?? "")} ${String(obj.message ?? "")}`.trimEnd();
      return { ok: false, message: `HTTP ${res.status}${detail}` };
    }
    if (obj === undefined) return { ok: false, message: "the response is not a JSON object" };
    return { ok: true, value: obj };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

export interface SessionOptions {
  readonly fetch: HttpLike;
  readonly pdsUrl: string;
  readonly identifier: string;
  readonly password: string;
}

export async function createSession(options: SessionOptions): Promise<Outcome<Session>> {
  const url = `${normalizePdsUrl(options.pdsUrl)}/xrpc/com.atproto.server.createSession`;
  const r = await xrpcPost(options.fetch, url, {
    identifier: options.identifier,
    password: options.password,
  });
  if (!r.ok) {
    return {
      ok: false,
      message: `createSession failed: ${scrubAll(r.message, [options.password])}`,
    };
  }
  const { did, handle, accessJwt } = r.value;
  if (typeof did !== "string" || typeof accessJwt !== "string" || accessJwt === "") {
    return { ok: false, message: "createSession failed: the response lacks did or accessJwt" };
  }
  return { ok: true, value: new Session(did, typeof handle === "string" ? handle : "", accessJwt) };
}

export interface PublishOptions {
  readonly fetch: HttpLike;
  readonly pdsUrl: string;
  readonly session: Session;
  readonly repo: string;
  readonly collection: string;
  readonly writes: Writes;
}

export interface PublishFailure {
  readonly op: "put" | "delete";
  readonly rkey: string;
  readonly message: string;
}

export interface PublishResult {
  readonly put: readonly string[];
  readonly deleted: readonly string[];
  readonly failed: readonly PublishFailure[];
  readonly refused?: string;
}

function refusal(options: PublishOptions): string | undefined {
  if (!NSID.test(options.collection)) return `${options.collection} is not an NSID`;
  if (options.repo !== options.session.did) {
    return `the session is for ${options.session.did}, not ${options.repo}`;
  }
  const rkeys = [...options.writes.put.map((w) => w.rkey), ...options.writes.delete];
  const bad = rkeys.find((k) => !RKEY.test(k) || k === "." || k === "..");
  if (bad !== undefined) return `${JSON.stringify(bad)} is not a valid rkey`;
  for (const w of options.writes.put) {
    let value: unknown;
    try {
      value = JSON.parse(w.json);
    } catch {
      return `the record for ${w.rkey} is not JSON`;
    }
    const type = (value as { $type?: unknown } | null)?.$type;
    if (type !== options.collection) {
      return `the record for ${w.rkey} has $type ${String(type)}, not ${options.collection}`;
    }
  }
  return undefined;
}

export async function publishRecords(options: PublishOptions): Promise<PublishResult> {
  const refused = refusal(options);
  if (refused !== undefined) return { put: [], deleted: [], failed: [], refused };
  const base = `${normalizePdsUrl(options.pdsUrl)}/xrpc/com.atproto.repo.`;
  const auth = options.session.authorization();
  const fail = (op: PublishFailure["op"], rkey: string, message: string): PublishFailure => ({
    op,
    rkey,
    message: scrubAll(options.session.scrub(message), []),
  });
  const put: string[] = [];
  const deleted: string[] = [];
  const failed: PublishFailure[] = [];
  const { repo, collection } = options;
  for (const w of options.writes.put) {
    const record = JSON.parse(w.json) as unknown;
    const r = await xrpcPost(
      options.fetch,
      `${base}putRecord`,
      { repo, collection, rkey: w.rkey, record },
      auth,
    );
    if (!r.ok) failed.push(fail("put", w.rkey, r.message));
    else if (r.value.uri !== `at://${repo}/${collection}/${w.rkey}`) {
      failed.push(fail("put", w.rkey, `putRecord answered for ${String(r.value.uri)}`));
    } else put.push(w.rkey);
  }
  for (const rkey of options.writes.delete) {
    const r = await xrpcPost(
      options.fetch,
      `${base}deleteRecord`,
      { repo, collection, rkey },
      auth,
    );
    if (r.ok) deleted.push(rkey);
    else failed.push(fail("delete", rkey, r.message));
  }
  return { put, deleted, failed };
}

export function afterPublish(
  published: ReadonlyMap<string, string>,
  writes: Writes,
  result: PublishResult,
): Map<string, string> {
  const out = new Map(published);
  const done = new Set(result.put);
  for (const w of writes.put) if (done.has(w.rkey)) out.set(w.rkey, w.json);
  for (const rkey of result.deleted) out.delete(rkey);
  return out;
}
