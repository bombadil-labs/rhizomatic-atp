import {
  MAX_RECORD_BYTES,
  encodeRecord,
  writesNeeded,
  type AtValue,
  type Writes,
} from "./atjson.js";
import { checkCid, isDid, isHandle, isNsid, isRkey } from "./lexicon.js";
import { DEADLINE_MS, MAX_PAGE_BYTES, listCollection, normalizePdsUrl, request } from "./poll.js";

export type HttpLike = (url: string, init?: RequestInit) => Promise<Response>;

export type FailureCode =
  | "bad_origin"
  | "login_rejected"
  | "redirect_refused"
  | "login_network"
  | "login_bad_response"
  | "login_echo"
  | "login_wrong_did"
  | "write_rejected"
  | "write_network"
  | "write_bad_response"
  | "session_expired"
  | "refresh_rejected"
  | "refresh_network"
  | "refresh_bad_response"
  | "refresh_echo"
  | "login_timeout"
  | "write_timeout"
  | "write_stopped"
  | "swap_refused"
  | "refresh_timeout"
  | "refused"
  | "list_failed";

export interface Failure {
  readonly code: FailureCode;
  readonly status?: number;
  readonly name?: string;
  readonly op?: "put" | "delete";
  readonly rkey?: string;
  readonly reason?: string;
}

export function describeFailure(f: Failure): string {
  return [
    f.code,
    f.status === undefined ? "" : `HTTP ${f.status}`,
    f.name ?? "",
    f.op === undefined ? "" : `${f.op} ${f.rkey ?? ""}`,
    f.reason ?? "",
  ]
    .filter((x) => x !== "")
    .join(" ");
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ERROR_NAME = /^[A-Za-z]{1,64}$/;
const MAX_RESPONSE_BYTES = 65_536;
const MAX_TOKEN_CHARS = 16_384;
const EXPIRED_NAMES = new Set(["ExpiredToken", "InvalidToken"]);

export function checkOrigin(pdsUrl: string): string | undefined {
  let u: URL;
  try {
    u = new URL(pdsUrl);
  } catch {
    return undefined;
  }
  if (u.username !== "" || u.password !== "") return undefined;
  if (u.protocol === "https:") return normalizePdsUrl(pdsUrl);
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return normalizePdsUrl(pdsUrl);
  return undefined;
}

interface Secrets {
  readonly origin: string;
  readonly password: string;
  readonly retired: string[];
  readonly deadlineMs: number;
  access: string;
  refresh: string;
  gen: number;
  expired: boolean;
  renewing?: { readonly gen: number; readonly done: Promise<Failure | undefined> };
}

const SECRETS = new WeakMap<Session, Secrets>();
const MINT = Symbol("mint");

export class Session {
  constructor(
    mint: typeof MINT,
    readonly did: string,
    readonly handle: string,
    secrets: Secrets,
  ) {
    if (mint !== MINT) throw new Error("refused: a Session comes only from createSession");
    SECRETS.set(this, secrets);
    Object.freeze(this);
  }
  get origin(): string {
    const s = SECRETS.get(this);
    if (s === undefined) throw new Error("refused: a Session comes only from createSession");
    return s.origin;
  }
  authorization(): string {
    const s = SECRETS.get(this);
    if (s === undefined || s.expired) throw new Error("session_expired");
    return `Bearer ${s.access}`;
  }
  get expired(): boolean {
    return SECRETS.get(this)?.expired ?? true;
  }
  echoes(text: string): boolean {
    const s = SECRETS.get(this);
    if (s === undefined) return true;
    return [s.access, s.refresh, s.password, ...s.retired].some((x) => text.includes(x));
  }
  toJSON(): { origin: string; did: string; handle: string } {
    return { origin: this.origin, did: this.did, handle: this.handle };
  }
}

type Refused = {
  ok: false;
  status?: number;
  name?: string;
  expired: boolean;
  kind: "rejected" | "redirect" | "network" | "bad" | "timeout" | "stopped" | "swap";
};
type Posted = { ok: true; value: Record<string, unknown> } | Refused;

async function post(
  ms: number,
  fetch: HttpLike,
  url: string,
  body: unknown,
  echoes: (s: string) => boolean,
  authorization?: string,
  signal?: AbortSignal,
): Promise<Posted> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (authorization !== undefined) headers.authorization = authorization;
  const a = await request(
    fetch,
    url,
    { method: "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
    { deadlineMs: ms, maxBytes: MAX_RESPONSE_BYTES, ...(signal === undefined ? {} : { signal }) },
  );
  const status = a.status === undefined || a.status === 0 ? {} : { status: a.status };
  if (a.error === "redirect") return { ok: false, kind: "redirect", expired: false, ...status };
  if (a.status === undefined) {
    const kind = a.error === "timeout" || a.error === "stopped" ? a.error : "network";
    return { ok: false, kind, expired: false };
  }
  let obj: Record<string, unknown> | undefined;
  try {
    const json: unknown =
      a.text === undefined ? undefined : a.text === "" ? {} : JSON.parse(a.text);
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      obj = json as Record<string, unknown>;
    }
  } catch {
    obj = undefined;
  }
  if (a.status < 200 || a.status >= 300) {
    const name = obj?.error;
    const expired =
      a.status !== 429 &&
      (a.status === 401 || (typeof name === "string" && EXPIRED_NAMES.has(name)));
    const safe = typeof name === "string" && ERROR_NAME.test(name) && !echoes(name);
    const kind = a.status === 400 && name === "InvalidSwap" ? "swap" : "rejected";
    return { ok: false, kind, status: a.status, expired, ...(safe ? { name } : {}) };
  }
  if (obj === undefined) {
    return {
      ok: false,
      kind: a.error === "timeout" ? "timeout" : "bad",
      expired: false,
      ...status,
    };
  }
  return { ok: true, value: obj };
}

function failureOf(prefix: "login" | "write" | "refresh", p: Refused): Failure {
  const code =
    p.kind === "redirect" || p.kind === "swap"
      ? (`${p.kind}_refused` as const)
      : (`${prefix}_${p.kind === "bad" ? "bad_response" : p.kind}` as FailureCode);
  return {
    code,
    ...(p.status === undefined ? {} : { status: p.status }),
    ...(p.name === undefined ? {} : { name: p.name }),
  };
}

export interface SessionOptions {
  readonly fetch: HttpLike;
  readonly pdsUrl: string;
  readonly identifier: string;
  readonly password: string;
  readonly deadlineMs?: number;
}

export type SessionResult =
  { ok: true; session: Session } | { ok: false; failure: Failure; message: string };

const failed = (failure: Failure): SessionResult => ({
  ok: false,
  failure,
  message: describeFailure(failure),
});

const isToken = (v: unknown): v is string =>
  typeof v === "string" && v.length <= MAX_TOKEN_CHARS && /^[\x21-\x7e]+$/.test(v);

type Pair = { did: string; handle: string; access: string; refresh: string };

function pairOf(
  v: Record<string, unknown>,
  password: string,
  shown: string[],
): Pair | "bad" | "echo" {
  const { did, handle, accessJwt, refreshJwt } = v;
  if (!isToken(accessJwt) || !isToken(refreshJwt) || !isDid(did) || !isHandle(handle)) return "bad";
  const fields = [did, handle, ...shown];
  if ([accessJwt, refreshJwt, password].some((x) => fields.some((f) => f.includes(x)))) {
    return "echo";
  }
  return { did, handle, access: accessJwt, refresh: refreshJwt };
}

export async function createSession(options: SessionOptions): Promise<SessionResult> {
  const origin = checkOrigin(options.pdsUrl);
  if (origin === undefined) {
    return failed({ code: "bad_origin", reason: "use https, or http on a loopback host" });
  }
  if (options.password === "") return failed({ code: "refused", reason: "empty password" });
  const password = options.password;
  const deadlineMs = options.deadlineMs ?? DEADLINE_MS;
  const r = await post(
    deadlineMs,
    options.fetch,
    `${origin}/xrpc/com.atproto.server.createSession`,
    { identifier: options.identifier, password },
    (s) => s.includes(password),
  );
  if (!r.ok) return failed(failureOf("login", r));
  const pair = pairOf(r.value, password, []);
  if (pair === "bad") return failed({ code: "login_bad_response" });
  if (pair === "echo") return failed({ code: "login_echo" });
  if (options.identifier.startsWith("did:") && pair.did !== options.identifier) {
    return failed({ code: "login_wrong_did" });
  }
  const session = new Session(MINT, pair.did, pair.handle, {
    origin,
    password,
    retired: [],
    deadlineMs,
    access: pair.access,
    refresh: pair.refresh,
    gen: 0,
    expired: false,
  });
  return { ok: true, session };
}

function renew(session: Session, s: Secrets, fetch: HttpLike, gen: number) {
  if (s.renewing?.gen === gen) return s.renewing.done;
  if (s.gen !== gen) return (s.renewing?.done ?? Promise.resolve()).then(() => undefined);
  const done = Promise.resolve().then(async (): Promise<Failure | undefined> => {
    if (s.expired) return { code: "session_expired" };
    const r = await post(
      s.deadlineMs,
      fetch,
      `${s.origin}/xrpc/com.atproto.server.refreshSession`,
      undefined,
      (x) => session.echoes(x),
      `Bearer ${s.refresh}`,
    );
    const pair = r.ok ? pairOf(r.value, s.password, [session.did, session.handle]) : "bad";
    const failure: Failure | undefined = !r.ok
      ? failureOf("refresh", r)
      : pair === "echo"
        ? { code: "refresh_echo" }
        : pair === "bad" || pair.did !== session.did
          ? { code: "refresh_bad_response" }
          : undefined;
    if (s.expired) return { code: "session_expired" };
    if (failure !== undefined || typeof pair === "string") {
      s.expired = true;
      return failure;
    }
    s.retired.push(s.access, s.refresh);
    s.retired.splice(0, s.retired.length - 8);
    s.access = pair.access;
    s.refresh = pair.refresh;
    s.gen = gen + 1;
    return undefined;
  });
  s.renewing = { gen, done };
  return done;
}

export function refreshSession(session: Session, fetch: HttpLike): Promise<Failure | undefined> {
  const s = SECRETS.get(session);
  if (s === undefined || s.expired) return Promise.resolve({ code: "session_expired" });
  return renew(session, s, fetch, s.gen);
}

export type Called = { ok: true; value: Record<string, unknown> } | { ok: false; failure: Failure };

export async function call(
  session: Session,
  fetch: HttpLike,
  nsid: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Called> {
  if (!isNsid(nsid)) throw new Error("refused: the method is not an NSID");
  const s = SECRETS.get(session);
  for (let retry = false; ; retry = true) {
    while (s !== undefined && !s.expired && s.renewing?.gen === s.gen) await s.renewing.done;
    if (s === undefined || s.expired) return { ok: false, failure: { code: "session_expired" } };
    const gen = s.gen;
    const r = await post(
      s.deadlineMs,
      fetch,
      `${s.origin}/xrpc/${nsid}`,
      body,
      (x) => session.echoes(x),
      `Bearer ${s.access}`,
      signal,
    );
    if (r.ok) return r;
    const failure = failureOf("write", r);
    if (!r.expired) return { ok: false, failure };
    const renewed = retry ? "expired again after a refresh" : await renew(session, s, fetch, gen);
    if (renewed !== undefined) {
      if (s.gen === gen) s.expired = true;
      const reason = typeof renewed === "string" ? renewed : describeFailure(renewed);
      return { ok: false, failure: { ...failure, code: "session_expired", reason } };
    }
  }
}

export interface ReconcileResult {
  readonly writes: Writes;
  readonly put: readonly string[];
  readonly deleted: readonly string[];
  readonly failed: readonly Failure[];
  readonly pending: readonly string[];
  readonly refused?: Failure;
}

const NOTHING = { writes: { put: [], delete: [] }, put: [], deleted: [], failed: [], pending: [] };

export interface PublishBounds {
  readonly recordBytes: number;
  readonly pageBytes: number;
  readonly records: number;
}

export const PUBLISH_BOUNDS: PublishBounds = {
  recordBytes: MAX_RECORD_BYTES,
  pageBytes: MAX_PAGE_BYTES,
  records: 10_000,
};

export function listingFor(b: PublishBounds) {
  const maxRecordsPerRepo = 2 * b.records + 100;
  return {
    pageLimit: 50,
    shrink: true,
    maxPageBytes: b.pageBytes,
    maxRecordsPerRepo,
    maxPages: maxRecordsPerRepo + 1,
  };
}

export class Publisher {
  constructor(
    readonly session: Session,
    readonly collection: string,
    readonly bounds: PublishBounds = PUBLISH_BOUNDS,
  ) {
    if (!isNsid(collection)) throw new Error("refused: the collection is not an NSID");
  }

  async #held(
    fetch: HttpLike,
    signal?: AbortSignal,
  ): Promise<Map<string, { cid: string; json: string }> | undefined> {
    const prefix = `at://${this.session.did}/${this.collection}/`;
    const listed = await listCollection(
      {
        fetch,
        pdsUrl: this.session.origin,
        collection: this.collection,
        ...listingFor(this.bounds),
        deadlineMs: SECRETS.get(this.session)?.deadlineMs ?? DEADLINE_MS,
        ...(signal === undefined ? {} : { signal }),
      },
      this.session.did,
    );
    if (listed.error !== undefined) return undefined;
    const held = new Map<string, { cid: string; json: string }>();
    for (const item of listed.items) {
      const { uri, cid, value } = (item ?? {}) as Record<string, unknown>;
      const rkey =
        typeof uri === "string" && uri.startsWith(prefix) ? uri.slice(prefix.length) : "";
      if (!isRkey(rkey) || typeof cid !== "string" || cid === "" || held.has(rkey)) continue;
      let json: string;
      try {
        json = encodeRecord(value as { [key: string]: AtValue });
      } catch {
        json = "\0unencodable";
      }
      held.set(rkey, { cid, json });
    }
    return held;
  }

  async reconcile(
    fetch: HttpLike,
    next: ReadonlyMap<string, string>,
    keep: ReadonlySet<string> = new Set(),
    signal?: AbortSignal,
  ): Promise<ReconcileResult> {
    if (this.session.expired) return { ...NOTHING, refused: { code: "session_expired" } };
    if (next.size > this.bounds.records) {
      return { ...NOTHING, refused: { code: "refused", reason: "more records than the bound" } };
    }
    for (const [rkey, json] of next) {
      let type: unknown;
      try {
        type = (JSON.parse(json) as { $type?: unknown } | null)?.$type;
      } catch {
        type = undefined;
      }
      if (!isRkey(rkey) || type !== this.collection) {
        return {
          ...NOTHING,
          refused: { code: "refused", reason: "a record is not of this collection" },
        };
      }
      if (Buffer.byteLength(json) > this.bounds.recordBytes) {
        return { ...NOTHING, refused: { code: "refused", reason: "a record is over the bound" } };
      }
    }
    const held = await this.#held(fetch, signal);
    if (held === undefined) return { ...NOTHING, refused: { code: "list_failed" } };
    const all = writesNeeded(new Map([...held].map(([k, v]) => [k, v.json])), next);
    const writes = {
      put: all.put.filter((w) => !keep.has(w.rkey)),
      delete: all.delete.filter((k) => !keep.has(k)),
    };
    const repo = this.session.did;
    const collection = this.collection;
    const ops = [
      ...writes.delete.map((rkey) => ({ op: "delete" as const, rkey, json: "" })),
      ...writes.put.map((w) => ({ op: "put" as const, rkey: w.rkey, json: w.json })),
    ];
    const put: string[] = [];
    const deleted: string[] = [];
    const failed: Failure[] = [];
    for (const [i, { op, rkey, json }] of ops.entries()) {
      if (signal?.aborted === true) {
        const pending = ops.slice(i).map((o) => o.rkey);
        return { writes, put, deleted, failed, pending, refused: { code: "write_stopped" } };
      }
      const swapRecord = held.get(rkey)?.cid ?? null;
      const r =
        op === "put"
          ? await call(
              this.session,
              fetch,
              "com.atproto.repo.putRecord",
              {
                repo,
                collection,
                rkey,
                record: JSON.parse(json) as unknown,
                swapRecord,
              },
              signal,
            )
          : await call(
              this.session,
              fetch,
              "com.atproto.repo.deleteRecord",
              {
                repo,
                collection,
                rkey,
                swapRecord,
              },
              signal,
            );
      const failure: Failure | undefined = !r.ok
        ? r.failure
        : op === "put" &&
            (r.value.uri !== `at://${repo}/${collection}/${rkey}` || !checkCid(r.value.cid).ok)
          ? { code: "write_bad_response" }
          : undefined;
      if (failure !== undefined) failed.push({ ...failure, op, rkey });
      if (failure?.code === "swap_refused") continue;
      if (failure !== undefined) {
        return { writes, put, deleted, failed, pending: ops.slice(i + 1).map((o) => o.rkey) };
      }
      (op === "put" ? put : deleted).push(rkey);
    }
    return { writes, put, deleted, failed, pending: [] };
  }
}
