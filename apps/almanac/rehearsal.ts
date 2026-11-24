import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { Server as NetServer, type AddressInfo } from "node:net";
import { TestPds, TestPlc, mockNetworkUtilities } from "@atproto/dev-env";
import {
  CLAIM_NSID,
  VIEW_NSID,
  checkCid,
  createSession,
  encodeRecord,
  parseAtUri,
  type AtValue,
  type HttpLike,
  type SourcesState,
  type Session,
  type SessionResult,
  type StrongRef,
} from "../../src/index.js";
import { INDEX_RKEY, rkeyFor } from "./almanac.js";
import { runCycle, type CycleResult, type CycleState } from "./cycle.js";
import { loadState, rateLimit, saveState, serveLoop, type Sleep } from "./loop.js";
import { writeSeeds, type SeedResult } from "./seeder.js";

export interface Agent {
  readonly handle: string;
  readonly did: string;
  readonly session: Session;
}

export interface Written extends StrongRef {
  readonly rkey: string;
  readonly at: number;
  readonly validationStatus?: "valid" | "unknown";
  readonly commitRev?: string;
}

export interface Fetched {
  readonly status: number;
  readonly error?: string;
  readonly uri?: string;
  readonly cid?: string;
  readonly json?: string;
}

const ERROR_NAME = /^[A-Za-z]{1,64}$/;
const TID = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;

type Fault = (url: URL) => Response | undefined;

export interface Ports {
  readonly plc: number;
  readonly one: number;
  readonly two: number;
  readonly appview: number;
}

const port = (n: number | undefined) => (n === undefined ? {} : { port: n });

const LOOPBACK = "127.0.0.1";
let wrapping = false;

function loopbackArgs(args: unknown[]): unknown[] {
  const [first, ...rest] = args;
  if (first === undefined || typeof first === "function") return [0, LOOPBACK, ...args];
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    return [first, LOOPBACK, ...(typeof rest[0] === "string" ? rest.slice(1) : rest)];
  }
  const plainObject =
    typeof first === "object" &&
    first !== null &&
    Object.getPrototypeOf(first) === Object.prototype;
  if (plainObject && !("path" in first) && !("fd" in first) && !("handle" in first)) {
    return [{ ...first, host: LOOPBACK }, ...rest];
  }
  return args;
}

export async function onLoopback<T>(run: () => Promise<T>): Promise<T> {
  if (wrapping) throw new Error("local_net_start_in_progress: one start at a time per process");
  wrapping = true;
  const listen = NetServer.prototype.listen;
  const plain = listen as (this: NetServer, ...args: unknown[]) => NetServer;
  NetServer.prototype.listen = function (this: NetServer, ...args: unknown[]) {
    return plain.apply(this, loopbackArgs(args));
  } as typeof listen;
  try {
    return await run();
  } finally {
    NetServer.prototype.listen = listen;
    wrapping = false;
  }
}

const closeServer = (s: Server) =>
  new Promise<void>((ok, no) => s.close((e) => (e === undefined ? ok() : no(e))));

async function closeAll(closers: readonly (() => Promise<void>)[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const close of closers) {
    try {
      await close();
    } catch (e) {
      errors.push(e);
    }
  }
  return errors;
}

interface Raw {
  readonly status: number;
  readonly error?: string;
  readonly body: Record<string, unknown>;
}

export class LocalNet {
  private state: CycleState | undefined;
  private faults: Fault[] = [];
  readonly one: LocalPds;
  readonly two: LocalPds;
  private constructor(
    private readonly plc: TestPlc,
    private readonly first: TestPds,
    private readonly second: TestPds,
    private readonly appview: Server,
    private readonly dir: string,
    readonly forwarded: string[],
  ) {
    this.one = new LocalPds(first.url, this.fetch);
    this.two = new LocalPds(second.url, this.fetch);
  }

  static start(ports?: Ports): Promise<LocalNet> {
    return onLoopback(async () => {
      const dir = mkdtempSync(join(tmpdir(), "rhizomatic-atp-rehearsal-"));
      const forwarded: string[] = [];
      const appview = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://appview.invalid");
        const auth = req.headers.authorization === undefined ? "absent" : "present";
        const keys = [...u.searchParams.keys()].join(",");
        forwarded.push(`${req.method} ${u.pathname} ${keys}; authorization ${auth}`);
        res.destroy();
      });
      const closers: (() => Promise<void>)[] = [];
      const before = process.env.TMPDIR;
      process.env.TMPDIR = dir;
      try {
        await new Promise<void>((ok, no) => {
          appview.once("error", no);
          appview.listen(ports?.appview ?? 0, ok);
        });
        closers.push(() => closeServer(appview));
        const bskyAppViewUrl = `http://${LOOPBACK}:${(appview.address() as AddressInfo).port}`;
        const plc = await TestPlc.create(port(ports?.plc));
        closers.unshift(() => plc.close());
        const pds = (n: number | undefined) =>
          TestPds.create({ didPlcUrl: plc.url, bskyAppViewUrl, ...port(n) });
        const first = await pds(ports?.one);
        closers.unshift(() => first.close());
        const second = await pds(ports?.two);
        closers.unshift(() => second.close());
        mockNetworkUtilities(first);
        mockNetworkUtilities(second);
        return new LocalNet(plc, first, second, appview, dir, forwarded);
      } catch (e) {
        await closeAll(closers);
        rmSync(dir, { recursive: true, force: true });
        throw e;
      } finally {
        if (before === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = before;
      }
    });
  }

  async stop(): Promise<void> {
    const errors = await closeAll([
      () => this.second.close(),
      () => this.first.close(),
      () => this.plc.close(),
      () => closeServer(this.appview),
    ]);
    rmSync(this.dir, { recursive: true, force: true });
    if (errors.length > 0) throw new AggregateError(errors, "local_net_stop_failed");
  }

  get sources(): string[] {
    return [this.one.url, this.two.url];
  }

  readonly fetch: HttpLike = (url, init) => {
    const u = new URL(url);
    for (const f of this.faults) {
      const r = f(u);
      if (r !== undefined) return Promise.resolve(r);
    }
    return fetch(url, init);
  };

  withFault<T>(fault: Fault, run: () => Promise<T>): Promise<T> {
    this.faults = [fault];
    return run().finally(() => {
      this.faults = [];
    });
  }

  file(name: string): string {
    return join(this.dir, name);
  }

  label(url: string): "one" | "two" {
    return new URL(url).origin === new URL(this.one.url).origin ? "one" : "two";
  }

  async cycle(almanac: Agent): Promise<{ cycle: CycleResult; origins: Origins }> {
    const origins: Record<string, Record<string, number>> = {};
    const counted: HttpLike = (url, init) => {
      const method = new URL(url).pathname.replace(/^.*\./, "");
      const counts = (origins[this.label(url)] ??= {});
      counts[method] = (counts[method] ?? 0) + 1;
      return this.fetch(url, init);
    };
    const cycle = await runCycle({
      fetch: counted,
      session: almanac.session,
      sources: this.sources,
      now: Date.now(),
      ...(this.state === undefined ? {} : { state: this.state }),
    });
    this.state = cycle.state;
    return { cycle, origins };
  }
}

export type Origins = { readonly [label: string]: { readonly [method: string]: number } };

export class LocalPds {
  private readonly passwords = new Map<string, string>();
  constructor(
    readonly url: string,
    private readonly fetch: HttpLike,
  ) {}

  private async raw(nsid: string, params: object | undefined, auth?: Session): Promise<Raw> {
    const post = !/\.(get|list)[A-Z]\w*$/.test(nsid);
    const url = new URL(`/xrpc/${nsid}`, this.url);
    if (!post) url.search = new URLSearchParams(params as Record<string, string>).toString();
    const headers: Record<string, string> = {};
    if (post && params !== undefined) headers["content-type"] = "application/json";
    if (auth !== undefined) headers.authorization = auth.authorization();
    const res = await fetch(url, {
      method: post ? "POST" : "GET",
      headers,
      redirect: "manual",
      ...(post && params !== undefined ? { body: JSON.stringify(params) } : {}),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = text === "" ? {} : JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    const name = body.error;
    const safe = typeof name === "string" && ERROR_NAME.test(name);
    return { status: res.status, ...(safe ? { error: name } : {}), body };
  }

  async account(name: string): Promise<Agent> {
    const handle = `${name}.test`;
    const password = randomBytes(24).toString("base64url");
    const made = await this.raw("com.atproto.server.createAccount", {
      handle,
      email: `${name}@example.invalid`,
      password,
    });
    if (made.status !== 200) {
      throw new Error(`createAccount ${handle}: HTTP ${made.status} ${made.error ?? ""}`);
    }
    this.passwords.set(handle, password);
    const s = await createSession({
      fetch: this.fetch,
      pdsUrl: this.url,
      identifier: handle,
      password,
    });
    if (!s.ok) throw new Error(s.message);
    return { handle, did: s.session.did, session: s.session };
  }

  login(handle: string, fetch: HttpLike = this.fetch): Promise<SessionResult> {
    const password = this.passwords.get(handle) ?? "";
    return createSession({ fetch, pdsUrl: this.url, identifier: handle, password });
  }

  async create(agent: Agent, record: Record<string, unknown>): Promise<Written> {
    const r = await this.raw(
      "com.atproto.repo.createRecord",
      { repo: agent.did, collection: CLAIM_NSID, record: { $type: CLAIM_NSID, ...record } },
      agent.session,
    );
    return this.written(r, agent, CLAIM_NSID);
  }

  async put(
    agent: Agent,
    collection: string,
    rkey: string,
    record: Record<string, unknown>,
  ): Promise<Written> {
    const r = await this.raw(
      "com.atproto.repo.putRecord",
      { repo: agent.did, collection, rkey, record: { $type: collection, ...record } },
      agent.session,
    );
    return this.written(r, agent, collection);
  }

  async remove(agent: Agent, rkey: string): Promise<void> {
    const r = await this.raw(
      "com.atproto.repo.deleteRecord",
      { repo: agent.did, collection: CLAIM_NSID, rkey },
      agent.session,
    );
    if (r.status !== 200) throw new Error(`deleteRecord: HTTP ${r.status} ${r.error ?? ""}`);
  }

  private written(r: Raw, agent: Agent, collection: string): Written {
    if (r.status !== 200) throw new Error(`write failed: HTTP ${r.status} ${r.error ?? ""}`);
    const uri = r.body.uri;
    const parsed = typeof uri === "string" ? parseAtUri(uri) : undefined;
    const cid = checkCid(r.body.cid);
    if (parsed?.ok !== true || parsed.value.did !== agent.did) {
      throw new Error("write failed: the response has no valid uri for this repository");
    }
    if (parsed.value.collection !== collection || !cid.ok) {
      throw new Error("write failed: the response has no valid collection or cid");
    }
    const status = r.body.validationStatus;
    const rev = (r.body.commit as { rev?: unknown } | undefined)?.rev;
    return {
      uri: uri as string,
      cid: cid.value,
      rkey: parsed.value.rkey,
      at: performance.now(),
      ...(status === "valid" || status === "unknown" ? { validationStatus: status } : {}),
      ...(typeof rev === "string" && TID.test(rev) ? { commitRev: rev } : {}),
    };
  }

  async setActive(agent: Agent, active: boolean): Promise<string> {
    const nsid = active ? "activateAccount" : "deactivateAccount";
    const r = await this.raw(`com.atproto.server.${nsid}`, active ? undefined : {}, agent.session);
    return `HTTP ${r.status}${r.error === undefined ? "" : ` ${r.error}`}`;
  }

  async listedEntry(
    did: string,
  ): Promise<{ readonly active?: unknown; readonly status?: unknown }> {
    const r = await this.raw("com.atproto.sync.listRepos", { limit: "1000" });
    const repos = Array.isArray(r.body.repos) ? (r.body.repos as unknown[]) : [];
    const entry = repos.find((x) => (x as { did?: unknown } | null)?.did === did) as
      { active?: unknown; status?: unknown } | undefined;
    return entry === undefined ? {} : { active: entry.active, status: entry.status };
  }

  async listClaims(did: string): Promise<{ status: number; error?: string; count?: number }> {
    const r = await this.raw("com.atproto.repo.listRecords", { repo: did, collection: CLAIM_NSID });
    const records = r.body.records;
    return {
      status: r.status,
      ...(r.error === undefined ? {} : { error: r.error }),
      ...(Array.isArray(records) ? { count: records.length } : {}),
    };
  }

  async listedRev(did: string): Promise<string | undefined> {
    const r = await this.raw("com.atproto.sync.listRepos", { limit: "1000" });
    const repos = Array.isArray(r.body.repos) ? (r.body.repos as unknown[]) : [];
    const entry = repos.find((x) => (x as { did?: unknown } | null)?.did === did) as
      { rev?: unknown } | undefined;
    return typeof entry?.rev === "string" && TID.test(entry.rev) ? entry.rev : undefined;
  }

  async getRecord(
    repo: string,
    collection: string,
    rkey: string,
    cid?: string,
    auth?: Session,
  ): Promise<Fetched> {
    const r = await this.raw(
      "com.atproto.repo.getRecord",
      { repo, collection, rkey, ...(cid === undefined ? {} : { cid }) },
      auth,
    );
    return this.fetched(r);
  }

  async getBlocks(did: string, cid: string): Promise<Fetched> {
    const url = new URL("/xrpc/com.atproto.sync.getBlocks", this.url);
    url.search = new URLSearchParams({ did, cids: cid }).toString();
    const res = await fetch(url, { redirect: "error" });
    if (res.ok) {
      await res.body?.cancel();
      return { status: res.status };
    }
    let name: unknown;
    try {
      name = ((await res.json()) as { error?: unknown }).error;
    } catch {
      name = undefined;
    }
    return typeof name === "string" && ERROR_NAME.test(name)
      ? { status: res.status, error: name }
      : { status: res.status };
  }

  private fetched(r: Raw): Fetched {
    if (r.status !== 200)
      return { status: r.status, ...(r.error === undefined ? {} : { error: r.error }) };
    const uri = r.body.uri;
    const cid = checkCid(r.body.cid);
    let json: string | undefined;
    try {
      json = encodeRecord(r.body.value as { [k: string]: AtValue });
    } catch {
      json = undefined;
    }
    if (typeof uri !== "string" || !parseAtUri(uri).ok || !cid.ok || json === undefined) {
      return { status: r.status, error: "UnreadableRecord" };
    }
    return { status: r.status, uri, cid: cid.value, json };
  }

  async view(almanac: Agent, subject: string): Promise<ViewRecord | undefined> {
    const r = await this.getRecord(almanac.did, VIEW_NSID, rkeyFor(subject));
    return r.json === undefined ? undefined : (JSON.parse(r.json) as ViewRecord);
  }

  async index(almanac: Agent): Promise<IndexRecord | undefined> {
    const r = await this.getRecord(almanac.did, VIEW_NSID, INDEX_RKEY);
    return r.json === undefined ? undefined : (JSON.parse(r.json) as IndexRecord);
  }
}

export interface ViewAnswer {
  readonly value: string;
  readonly uri: string;
  readonly disputed?: boolean;
}

export interface ViewRecord {
  readonly subject: string;
  readonly keys: readonly {
    readonly key: string;
    readonly latest?: ViewAnswer;
    readonly selfFirst?: ViewAnswer;
    readonly keepAll: readonly (ViewAnswer & { readonly author: string })[];
    readonly conflict: boolean;
    readonly claims: readonly {
      readonly author: string;
      readonly value: string;
      readonly uri: string;
      readonly cid: string;
      readonly createdAt: string;
      readonly timeFrom: string;
      readonly retracted: boolean;
      readonly retractedBy: readonly string[];
      readonly disputedBy: readonly { readonly uri: string; readonly author: string }[];
      readonly source: string;
    }[];
  }[];
}

export interface IndexRecord {
  readonly subjects: readonly { readonly subject: string; readonly rkey: string }[];
  readonly sources: readonly string[];
  readonly claimedTwice: readonly string[];
  readonly staleRepos: readonly string[];
  readonly withheld: number;
}

export const keyOf = (view: ViewRecord | undefined, key: string) => {
  const k = view?.keys.find((x) => x.key === key);
  if (k === undefined) throw new Error(`no key ${key} in the view of ${view?.subject}`);
  return k;
};

export const SUBJECTS = {
  river: "topic:river",
  bridge: "topic:bridge",
  lake: "topic:lake",
  pond: "topic:pond",
  meadow: "topic:meadow",
  ghost: "topic:ghost",
  ford: "topic:ford",
} as const;

export const FOREIGN_NSID = "pub.example.note";

export interface Step {
  readonly name: string;
  readonly cycle: CycleResult;
  readonly origins: Origins;
  readonly visibleMs?: number;
  readonly index?: IndexRecord;
}

export interface Rehearsal {
  readonly dids: { readonly [name: string]: string };
  readonly writes: { readonly [name: string]: Written };
  readonly revOnWrite: { readonly commitRev?: string; readonly listedRev?: string };
  readonly steps: { readonly [name: string]: Step };
  readonly views: { readonly [name: string]: ViewRecord | undefined };
  readonly fetched: { readonly [name: string]: Fetched };
  readonly forwarded: readonly string[];
  readonly deactivation: {
    readonly deactivate: string;
    readonly listed: { readonly active?: unknown; readonly status?: unknown };
    readonly records: { readonly status: number; readonly error?: string; readonly count?: number };
    readonly activate: string;
  };
  readonly sources: readonly string[];
  readonly homes: { readonly [name: string]: "one" | "two" | "both" | "none" };
  readonly published: { readonly [name: string]: string };
  readonly deltas: {
    readonly afterFirst: number;
    readonly negations: readonly string[];
    readonly authors: readonly string[];
  };
  readonly keyDated: { readonly before: number; readonly after: number };
  readonly serve?: ServeRehearsal;
}

export interface ServeCycle {
  readonly code: string | undefined;
  readonly result: CycleResult | undefined;
}

export interface ServeRehearsal {
  readonly keeper: string;
  readonly keeperHome: string;
  readonly seeds: readonly {
    readonly subject: string;
    readonly key: string;
    readonly value: string;
  }[];
  readonly seeded: readonly SeedResult[];
  readonly seedWrites: readonly number[];
  readonly retryUsedNewToken: boolean;
  readonly first: readonly ServeCycle[];
  readonly restart: readonly ServeCycle[];
  readonly views: { readonly [subject: string]: ViewRecord | undefined };
  readonly lines: readonly string[];
}

const SEEDS = [
  { subject: "topic:rehearsal-lighthouse", key: "height", value: "31 m (fictional)" },
  { subject: "topic:rehearsal-harbor", key: "berths", value: "12 (fictional)" },
];

async function serve(net: LocalNet, log: (line: string) => void): Promise<ServeRehearsal> {
  const pds = net.two;
  const keeper = await pds.account("keeper");
  const seeded: SeedResult[] = [];
  const seedWrites: number[] = [];
  for (const offset of [0, 3_600_000]) {
    let writes = 0;
    const counting: HttpLike = (url, init) => {
      if (/(put|create)Record$/.test(new URL(url).pathname)) writes++;
      return net.fetch(url, init);
    };
    seeded.push(await writeSeeds(counting, keeper.session, SEEDS, Date.now() + offset));
    seedWrites.push(writes);
  }
  let t = Date.now();
  const sleep: Sleep = async (ms) => {
    t += ms;
  };
  const auths: string[] = [];
  let renewed = "";
  const watched: HttpLike = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("putRecord") && auths.length < 2) {
      auths.push(String((init?.headers as Record<string, string>).authorization));
    }
    const res = await net.fetch(url, init);
    if (path.endsWith("refreshSession") && res.ok) {
      renewed = String(((await res.clone().json()) as { accessJwt?: unknown }).accessJwt);
    }
    return res;
  };
  const statePath = net.file("serve-state.json");
  const lines: string[] = [];
  const loop = async (cycles: number) => {
    const out: ServeCycle[] = [];
    const stop = new AbortController();
    await serveLoop({
      fetch: rateLimit(watched, 5, () => t, sleep),
      sources: net.sources,
      login: (f) => pds.login(keeper.handle, f),
      intervalMs: 60_000,
      now: () => t,
      clock: () => t,
      sleep,
      signal: stop.signal,
      save: (s) => saveState(statePath, s),
      log: (line) => {
        lines.push(line);
        log(`serve ${line}`);
      },
      onCycle: (result, code) => {
        out.push({ code, result });
        if (out.length >= cycles) stop.abort();
      },
      ...(existsSync(statePath) ? { poll: loadState(statePath, net.sources) as SourcesState } : {}),
    });
    return out;
  };
  let expiredOnce = false;
  const first = await net.withFault(
    (u) => {
      if (expiredOnce || !u.pathname.endsWith("putRecord")) return undefined;
      expiredOnce = true;
      return fail(400, "ExpiredToken");
    },
    () => loop(3),
  );
  const retryUsedNewToken =
    auths.length === 2 && renewed !== "" && auths[1] === `Bearer ${renewed}`;
  auths.length = 0;
  renewed = "";
  const restart = await loop(1);
  const views: Record<string, ViewRecord | undefined> = {};
  for (const { subject } of SEEDS) views[subject] = await pds.view(keeper, subject);
  return {
    keeper: keeper.did,
    keeperHome: (await homes(net, { keeper })).keeper as string,
    seeds: SEEDS,
    seeded,
    seedWrites,
    retryUsedNewToken,
    first,
    restart,
    views,
    lines,
  };
}

export async function rehearse(log: (line: string) => void = () => {}): Promise<Rehearsal> {
  const net = await LocalNet.start();
  try {
    const main = await run(net, log);
    return { ...main, serve: await serve(net, log) };
  } finally {
    await net.stop();
  }
}

async function homes(net: LocalNet, agents: { readonly [name: string]: Agent }) {
  const out: Record<string, "one" | "two" | "both" | "none"> = {};
  for (const [name, a] of Object.entries(agents)) {
    const on = [await net.one.listedRev(a.did), await net.two.listedRev(a.did)];
    out[name] = on.every(Boolean) ? "both" : on[0] ? "one" : on[1] ? "two" : "none";
  }
  return out;
}

const fail = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json" },
  });

async function run(net: LocalNet, log: (line: string) => void): Promise<Rehearsal> {
  const { one, two } = net;
  const ada = await one.account("ada");
  const bo = await one.account("bram");
  const cy = await one.account("cora");
  const dana = await two.account("dana");
  const almanac = await two.account("almanac");
  const base = Date.now() - 3_600_000;
  const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
  const writes: Record<string, Written> = {};
  const steps: Record<string, Step> = {};
  const views: Record<string, ViewRecord | undefined> = {};
  const fetched: Record<string, Fetched> = {};
  const published: Record<string, string> = {};
  const claim = (subject: string, key: string, value: string, minute: number) => ({
    subject,
    key,
    value,
    createdAt: at(minute),
  });
  const step = async (name: string, after?: Written, check?: [string, string, string]) => {
    const { cycle, origins } = await net.cycle(almanac);
    let visibleMs: number | undefined;
    if (after !== undefined && check !== undefined) {
      const [subject, key, value] = check;
      const answer = keyOf(await two.view(almanac, subject), key).latest?.value;
      if (answer !== value)
        throw new Error(`${name}: ${subject} ${key} is ${answer}, not ${value}`);
      visibleMs = performance.now() - after.at;
    }
    const index = await two.index(almanac);
    steps[name] = {
      name,
      cycle,
      origins,
      ...(visibleMs === undefined ? {} : { visibleMs }),
      ...(index === undefined ? {} : { index }),
    };
    const p = cycle.publish;
    log(
      `${name}: puts ${p?.writes.put.length ?? 0}, deletes ${p?.writes.delete.length ?? 0}, ` +
        `requests ${JSON.stringify(origins)}, poll ${cycle.ms.poll.toFixed(0)} ms, ` +
        `compute ${cycle.ms.compute.toFixed(0)} ms, publish ${cycle.ms.publish.toFixed(0)} ms` +
        (visibleMs === undefined ? "" : `, write to visible ${visibleMs.toFixed(0)} ms`),
    );
    for (const e of cycle.errors) log(`  ${e}`);
    for (const r of cycle.rejected)
      log(`  rejected ${JSON.stringify(r.uri)}: ${JSON.stringify(r.reason)}`);
  };
  const snapshot = async (name: string, subject: string) => {
    views[name] = await two.view(almanac, subject);
    const r = await two.getRecord(almanac.did, VIEW_NSID, rkeyFor(subject));
    if (r.json !== undefined) published[name] = r.json;
  };

  writes.ghost = await two.put(almanac, VIEW_NSID, rkeyFor(SUBJECTS.ghost), {
    kind: "subject",
    subject: SUBJECTS.ghost,
    aliasing: false,
    keys: [],
  });
  writes.foreign = await two.put(almanac, FOREIGN_NSID, rkeyFor(SUBJECTS.ghost), {
    text: "not the almanac's view",
  });
  writes.river = await one.create(ada, claim(SUBJECTS.river, "depth", "3 m", 0));
  const listedRev = await one.listedRev(ada.did);
  const revOnWrite = {
    ...(writes.river.commitRev === undefined ? {} : { commitRev: writes.river.commitRev }),
    ...(listedRev === undefined ? {} : { listedRev }),
  };
  writes.bridgeAda = await one.create(ada, claim(SUBJECTS.bridge, "color", "red", 1));
  writes.bridgeBo = await one.create(bo, claim(SUBJECTS.bridge, "color", "blue", 2));
  writes.modelSelf = await one.create(cy, claim(cy.did, "model", "opus", 3));
  writes.modelOther = await one.create(bo, claim(cy.did, "model", "sonnet", 4));
  writes.lake = await one.create(ada, claim(SUBJECTS.lake, "area", "10 km2", 5));
  writes.correction = await one.create(ada, {
    ...claim(SUBJECTS.lake, "area", "12 km2", 6),
    negates: { uri: writes.lake.uri, cid: writes.lake.cid },
  });
  writes.pond = await one.create(cy, claim(SUBJECTS.pond, "depth", "1 m", 6));
  writes.aboutDana = await one.create(ada, claim(dana.did, "model", "withheld-value", 6));

  await net.withFault(
    (u) =>
      u.pathname.endsWith("com.atproto.sync.listRepos") ? fail(500, "Unavailable") : undefined,
    () => step("cycle 0: cold start, listing fails"),
  );
  fetched.ghostAfter0 = await two.getRecord(almanac.did, VIEW_NSID, rkeyFor(SUBJECTS.ghost));

  await step("cycle 1: first read", writes.correction, [SUBJECTS.lake, "area", "12 km2"]);
  const firstSet = [...(steps["cycle 1: first read"] as Step).cycle.state.reader.set];
  const deltas = {
    afterFirst: firstSet.length,
    negations: firstSet
      .filter((d) => d.claims.pointers.some((p) => p.role === "negates"))
      .map((d) => d.claims.author),
    authors: [...new Set(firstSet.map((d) => d.claims.author))].sort(),
  };
  for (const [name, subject] of [
    ["river 1", SUBJECTS.river],
    ["bridge 1", SUBJECTS.bridge],
    ["model 1", cy.did],
    ["lake 1", SUBJECTS.lake],
    ["pond 1", SUBJECTS.pond],
    ["dana 1", dana.did],
  ] as const) {
    await snapshot(name, subject);
  }
  fetched.ghostAfter1 = await two.getRecord(almanac.did, VIEW_NSID, rkeyFor(SUBJECTS.ghost));
  fetched.foreignAfter1 = await two.getRecord(almanac.did, FOREIGN_NSID, rkeyFor(SUBJECTS.ghost));

  await step("cycle 2: quiet");
  await step("cycle 2b: quiet");

  await one.remove(ada, writes.correction.rkey);
  await one.remove(cy, writes.pond.rkey);
  const deleted = { ...writes.correction, at: performance.now() };
  await step("cycle 3: retraction and pond deleted", deleted, [SUBJECTS.lake, "area", "10 km2"]);
  await snapshot("lake 3", SUBJECTS.lake);
  await snapshot("river 3", SUBJECTS.river);
  await snapshot("pond 3", SUBJECTS.pond);
  fetched.deletedByCid = await one.getRecord(
    ada.did,
    CLAIM_NSID,
    writes.correction.rkey,
    writes.correction.cid,
  );

  writes.riverNew = await one.put(
    ada,
    CLAIM_NSID,
    writes.river.rkey,
    claim(SUBJECTS.river, "depth", "4 m", 7),
  );
  await step("cycle 4: claim replaced in place", writes.riverNew, [SUBJECTS.river, "depth", "4 m"]);
  await snapshot("river 4", SUBJECTS.river);
  fetched.oldByCid = await one.getRecord(ada.did, CLAIM_NSID, writes.river.rkey, writes.river.cid);
  fetched.newByCid = await one.getRecord(
    ada.did,
    CLAIM_NSID,
    writes.river.rkey,
    writes.riverNew.cid,
  );
  fetched.oldBlock = await one.getBlocks(ada.did, writes.river.cid);

  writes.extraField = await one.create(bo, {
    ...claim(SUBJECTS.river, "depth", "9 m", 8),
    mood: "sure",
  });
  writes.badDate = await one.create(cy, {
    ...claim(SUBJECTS.bridge, "color", "green", 9),
    createdAt: "last tuesday",
  });
  await step("cycle 5: two invalid records");
  await snapshot("river 5", SUBJECTS.river);
  await snapshot("bridge 5", SUBJECTS.bridge);

  writes.meadow = await one.create(bo, claim(SUBJECTS.meadow, "grass", "tall", 10));
  const boRead = (u: URL) =>
    u.pathname.endsWith("com.atproto.repo.listRecords") && u.searchParams.get("repo") === bo.did
      ? fail(500, "Unavailable")
      : undefined;
  await net.withFault(boRead, () => step("cycle 6: one repository read fails"));
  await snapshot("bridge 6", SUBJECTS.bridge);
  await snapshot("river 6", SUBJECTS.river);
  await snapshot("meadow 6", SUBJECTS.meadow);
  await step("cycle 7: the failed repository waits");
  await step("cycle 8: the failed repository is read again", writes.meadow, [
    SUBJECTS.meadow,
    "grass",
    "tall",
  ]);
  await snapshot("bridge 8", SUBJECTS.bridge);

  writes.danaOwn = await two.create(dana, claim("topic:hello", "greeting", "hi", 11));
  await step("cycle 9: the subject writes a claim", writes.danaOwn, [
    dana.did,
    "model",
    "withheld-value",
  ]);
  await two.remove(dana, writes.danaOwn.rkey);
  await step("cycle 10: the subject deletes its claim");
  await snapshot("dana 10", dana.did);
  await step("cycle 11: quiet after a publish");
  await step("cycle 12: quiet");

  writes.fordAda = await one.create(ada, claim(SUBJECTS.ford, "depth", "shallow", 12));
  writes.fordDana = await two.create(dana, claim(SUBJECTS.ford, "depth", "deep", 13));
  await step("cycle 13: claims on both PDSes", writes.fordDana, [SUBJECTS.ford, "depth", "deep"]);
  await snapshot("ford 13", SUBJECTS.ford);
  writes.fordNegation = await one.create(ada, {
    ...claim(SUBJECTS.ford, "depth", "shallow", 11),
    negates: { uri: writes.fordDana.uri, cid: writes.fordDana.cid },
  });
  await step("cycle 14: a negation on PDS one disputes a claim on PDS two", writes.fordNegation, [
    SUBJECTS.ford,
    "depth",
    "deep",
  ]);
  await snapshot("ford 14", SUBJECTS.ford);
  await one.remove(ada, writes.fordNegation.rkey);
  await step(
    "cycle 15: the negation is deleted",
    { ...writes.fordNegation, at: performance.now() },
    [SUBJECTS.ford, "depth", "deep"],
  );
  await snapshot("ford 15", SUBJECTS.ford);
  await snapshot("dana 15", dana.did);

  await two.remove(dana, writes.fordDana.rkey);
  const oneListing = (u: URL) =>
    net.label(u.href) === "one" && u.pathname.endsWith("com.atproto.sync.listRepos")
      ? fail(500, "Unavailable")
      : undefined;
  await net.withFault(oneListing, () => step("cycle 16: PDS one stops answering its listing"));
  await snapshot("ford 16", SUBJECTS.ford);
  await snapshot("dana 16", dana.did);
  await step("cycle 17: PDS one answers again", { ...writes.fordDana, at: performance.now() }, [
    SUBJECTS.ford,
    "depth",
    "shallow",
  ]);
  await snapshot("ford 17", SUBJECTS.ford);
  await snapshot("dana 17", dana.did);
  await step("cycle 18: quiet after a publish");
  await step("cycle 19: quiet");

  const deactivate = await one.setActive(cy, false);
  const deactivation = {
    deactivate,
    listed: await one.listedEntry(cy.did),
    records: await one.listClaims(cy.did),
  };
  await step("cycle 20: cora deactivated");
  await snapshot("model 20", cy.did);
  const activate = await one.setActive(cy, true);
  await step("cycle 21: cora activated again");
  await snapshot("model 21", cy.did);

  const before = Date.now();
  writes.meadowKey = await one.create(ada, {
    subject: SUBJECTS.meadow,
    key: "grass",
    value: "short",
  });
  const keyDated = { before, after: Date.now() };
  await step(
    "cycle 22: a claim with no createdAt takes the time of its record key",
    writes.meadowKey,
    [SUBJECTS.meadow, "grass", "short"],
  );
  await snapshot("meadow 22", SUBJECTS.meadow);

  const viewAt = [almanac.did, VIEW_NSID, INDEX_RKEY] as const;
  fetched.crossAskedOfOne = await one.getRecord(...viewAt, undefined, ada.session);
  fetched.crossAskedOfOneAnonymous = await one.getRecord(...viewAt);
  fetched.crossAskedOfTwo = await two.getRecord(...viewAt);

  return {
    dids: { ada: ada.did, bo: bo.did, cy: cy.did, dana: dana.did, almanac: almanac.did },
    writes,
    revOnWrite,
    steps,
    views,
    fetched,
    forwarded: [...net.forwarded],
    deactivation: { ...deactivation, activate },
    sources: net.sources,
    homes: await homes(net, { ada, bo, cy, dana, almanac }),
    published,
    deltas,
    keyDated,
  };
}
