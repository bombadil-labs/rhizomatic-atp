import { encodeRecord, writesNeeded, type AtValue, type Writes } from "./atjson.js";
import { checkCid, isDid, isHandle, isNsid, isRkey, parseAtUri } from "./lexicon.js";
import { DEADLINE_MS, listCollection, normalizePdsUrl, readBounded, withDeadline } from "./poll.js";

export type HttpLike = (url: string, init?: RequestInit) => Promise<Response>;

export type FailureCode =
  | "bad_origin"
  | "login_rejected"
  | "redirect_refused"
  | "login_network"
  | "login_bad_response"
  | "login_echo"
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
  | "refresh_timeout"
  | "refused"
  | "adopt_failed";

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
  kind: "rejected" | "redirect" | "network" | "bad" | "timeout";
};
type Posted = { ok: true; value: Record<string, unknown> } | Refused;

async function post(
  ms: number,
  fetch: HttpLike,
  url: string,
  body: unknown,
  echoes: (s: string) => boolean,
  authorization?: string,
): Promise<Posted> {
  const r = await withDeadline(ms, (signal) =>
    send(signal, fetch, url, body, echoes, authorization),
  );
  return r === "timeout" ? { ok: false, kind: "timeout", expired: false } : r;
}

async function send(
  signal: AbortSignal,
  fetch: HttpLike,
  url: string,
  body: unknown,
  echoes: (s: string) => boolean,
  authorization?: string,
): Promise<Posted> {
  let res: Response;
  try {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (authorization !== undefined) headers.authorization = authorization;
    res = await fetch(url, {
      method: "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      signal,
    });
  } catch {
    return { ok: false, kind: "network", expired: false };
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      kind: "redirect",
      expired: false,
      ...(res.status === 0 ? {} : { status: res.status }),
    };
  }
  let obj: Record<string, unknown> | undefined;
  try {
    const text = await readBounded(res, MAX_RESPONSE_BYTES);
    const json: unknown = text === undefined ? undefined : text === "" ? {} : JSON.parse(text);
    if (typeof json === "object" && json !== null && !Array.isArray(json)) {
      obj = json as Record<string, unknown>;
    }
  } catch {
    obj = undefined;
  }
  if (!res.ok) {
    const name = obj?.error;
    const expired =
      res.status !== 429 &&
      (res.status === 401 || (typeof name === "string" && EXPIRED_NAMES.has(name)));
    const safe = typeof name === "string" && ERROR_NAME.test(name) && !echoes(name);
    return { ok: false, kind: "rejected", status: res.status, expired, ...(safe ? { name } : {}) };
  }
  if (obj === undefined) return { ok: false, kind: "bad", status: res.status, expired: false };
  return { ok: true, value: obj };
}

function failureOf(prefix: "login" | "write" | "refresh", p: Refused): Failure {
  const code =
    p.kind === "redirect"
      ? "redirect_refused"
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
    return failed({ code: "login_bad_response", reason: "the DID is not the identifier" });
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

export interface PublishResult {
  readonly put: readonly string[];
  readonly deleted: readonly string[];
  readonly failed: readonly Failure[];
  readonly pending: readonly string[];
  readonly refused?: Failure;
}

export interface ReconcileResult extends PublishResult {
  readonly writes: Writes;
  readonly adopted?: { readonly records: number; readonly ignored: number };
}

const EMPTY: Writes = { put: [], delete: [] };
const NOTHING = { put: [], deleted: [], failed: [], pending: [] } as const;

export class Publisher {
  #known: Map<string, string> | undefined;
  readonly #owned = new Set<string>();

  constructor(
    readonly session: Session,
    readonly collection: string,
  ) {
    if (!isNsid(collection)) throw new Error("refused: the collection is not an NSID");
  }

  get adopted(): boolean {
    return this.#known !== undefined;
  }

  async adopt(fetch: HttpLike): Promise<{ records: number; ignored: number } | Failure> {
    const { did } = this.session;
    const listed = await listCollection(
      { fetch, pdsUrl: this.session.origin, collection: this.collection },
      did,
    );
    if (listed.error !== undefined) return { code: "adopt_failed" };
    const known = new Map<string, string>();
    let ignored = 0;
    for (const item of listed.items) {
      const { uri, value } = (item ?? {}) as Record<string, unknown>;
      const parsed = typeof uri === "string" ? parseAtUri(uri) : undefined;
      const rkey = parsed?.ok === true ? parsed.value.rkey : "";
      const mine =
        uri === `at://${did}/${this.collection}/${rkey}` && isRkey(rkey) && !known.has(rkey);
      if (!mine) {
        ignored++;
        continue;
      }
      let json: string;
      try {
        json = encodeRecord(value as { [key: string]: AtValue });
      } catch {
        json = "\0unencodable";
      }
      known.set(rkey, json);
    }
    this.#known = known;
    for (const rkey of known.keys()) this.#owned.add(rkey);
    return { records: known.size, ignored };
  }

  refusal(writes: Writes): string | undefined {
    if (this.session.expired) return "session_expired";
    const rkeys = [...writes.put.map((w) => w.rkey), ...writes.delete];
    if (new Set(rkeys).size !== rkeys.length) return "duplicate rkey in one batch";
    if (!rkeys.every(isRkey)) return "an rkey is not valid";
    if (!writes.delete.every((k) => this.#owned.has(k))) {
      return "a delete names an rkey this publisher does not own";
    }
    for (const w of writes.put) {
      let value: unknown;
      try {
        value = JSON.parse(w.json);
      } catch {
        return "a record is not JSON";
      }
      if ((value as { $type?: unknown } | null)?.$type !== this.collection) {
        return "a record's $type is not the publisher's collection";
      }
    }
    return undefined;
  }

  async publish(fetch: HttpLike, writes: Writes): Promise<PublishResult> {
    const reason = this.refusal(writes);
    if (reason !== undefined) {
      const code = reason === "session_expired" ? "session_expired" : "refused";
      return { ...NOTHING, refused: { code, reason } };
    }
    const repo = this.session.did;
    const collection = this.collection;
    const put: string[] = [];
    const deleted: string[] = [];
    const failures: Failure[] = [];
    const ops = [
      ...writes.put.map((w) => ({ op: "put" as const, rkey: w.rkey, json: w.json })),
      ...writes.delete.map((rkey) => ({ op: "delete" as const, rkey, json: "" })),
    ];
    let limited = false;
    for (let i = 0; i < ops.length; i++) {
      const { op, rkey, json } = ops[i] as (typeof ops)[number];
      if (this.session.expired || limited) {
        return { put, deleted, failed: failures, pending: ops.slice(i).map((o) => o.rkey) };
      }
      const body =
        op === "put"
          ? { repo, collection, rkey, record: JSON.parse(json) as unknown }
          : { repo, collection, rkey };
      const method = op === "put" ? "putRecord" : "deleteRecord";
      const r = await call(this.session, fetch, `com.atproto.repo.${method}`, body);
      if (!r.ok) {
        limited = r.failure.status === 429;
        failures.push({ ...r.failure, op, rkey });
        continue;
      }
      if (op === "put") {
        if (r.value.uri !== `at://${repo}/${collection}/${rkey}` || !checkCid(r.value.cid).ok) {
          failures.push({ code: "write_bad_response", op, rkey });
          continue;
        }
        put.push(rkey);
        this.#owned.add(rkey);
      } else {
        deleted.push(rkey);
        this.#owned.delete(rkey);
      }
    }
    return { put, deleted, failed: failures, pending: [] };
  }

  async reconcile(
    fetch: HttpLike,
    next: ReadonlyMap<string, string>,
    keep: ReadonlySet<string> = new Set(),
  ): Promise<ReconcileResult> {
    if (this.session.expired) {
      return { writes: EMPTY, ...NOTHING, refused: { code: "session_expired" } };
    }
    let adopted: { records: number; ignored: number } | undefined;
    if (this.#known === undefined) {
      const a = await this.adopt(fetch);
      if ("code" in a) return { writes: EMPTY, ...NOTHING, refused: a };
      adopted = a;
    }
    const known = this.#known as Map<string, string>;
    const all = writesNeeded(known, next);
    const writes = {
      put: all.put.filter((w) => !keep.has(w.rkey)),
      delete: all.delete.filter((k) => !keep.has(k)),
    };
    const extra = adopted === undefined ? {} : { adopted };
    if (writes.put.length === 0 && writes.delete.length === 0) {
      return { writes, ...NOTHING, ...extra };
    }
    const result = await this.publish(fetch, writes);
    if (result.refused !== undefined || result.failed.length > 0 || result.pending.length > 0) {
      this.#known = undefined;
    } else {
      for (const w of writes.put) known.set(w.rkey, w.json);
      for (const rkey of writes.delete) known.delete(rkey);
    }
    return { writes, ...result, ...extra };
  }
}
