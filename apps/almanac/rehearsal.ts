import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestNetworkNoAppView } from "@atproto/dev-env";
import {
  CLAIM_NSID,
  VIEW_NSID,
  createSession,
  encodeRecord,
  readCollection,
  type AtValue,
  type HttpLike,
  type Session,
  type StrongRef,
} from "../../src/index.js";
import { rkeyFor } from "./almanac.js";
import { runCycle, type CycleResult, type CycleState } from "./cycle.js";

export interface Agent {
  readonly handle: string;
  readonly did: string;
  readonly session: Session;
}

export interface Written extends StrongRef {
  readonly rkey: string;
  readonly at: number;
  readonly response: Record<string, unknown>;
}

export interface Xrpc {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export class LocalPds {
  private state: CycleState | undefined;
  private constructor(
    private readonly net: TestNetworkNoAppView,
    private readonly dir: string,
    readonly url: string,
  ) {}

  static async start(): Promise<LocalPds> {
    const dir = mkdtempSync(join(tmpdir(), "rhizomatic-atp-rehearsal-"));
    const before = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    try {
      const net = await TestNetworkNoAppView.create({});
      return new LocalPds(net, dir, net.pds.url);
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  }

  async stop(): Promise<void> {
    try {
      await this.net.close();
    } finally {
      rmSync(this.dir, { recursive: true, force: true });
    }
  }

  readonly fetch: HttpLike = (url, init) => fetch(url, init);

  async xrpc(nsid: string, params: Record<string, string> | object, auth?: Session): Promise<Xrpc> {
    const post = auth !== undefined || nsid.startsWith("com.atproto.server.");
    const url = new URL(`/xrpc/${nsid}`, this.url);
    if (!post) url.search = new URLSearchParams(params as Record<string, string>).toString();
    const headers: Record<string, string> = {};
    if (post) headers["content-type"] = "application/json";
    if (auth !== undefined) headers.authorization = auth.authorization();
    const res = await fetch(url, {
      method: post ? "POST" : "GET",
      headers,
      ...(post ? { body: JSON.stringify(params) } : {}),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
    };
  }

  async account(name: string): Promise<Agent> {
    const handle = `${name}.test`;
    const password = randomBytes(24).toString("base64url");
    const made = await this.xrpc("com.atproto.server.createAccount", {
      handle,
      email: `${name}@example.invalid`,
      password,
    });
    if (made.status !== 200)
      throw new Error(`createAccount ${handle}: HTTP ${made.status} ${String(made.body.message)}`);
    const s = await createSession({
      fetch: this.fetch,
      pdsUrl: this.url,
      identifier: handle,
      password,
    });
    if (!s.ok) throw new Error(s.message);
    return { handle, did: s.value.did, session: s.value };
  }

  async create(agent: Agent, record: Record<string, unknown>): Promise<Written> {
    const r = await this.xrpc(
      "com.atproto.repo.createRecord",
      { repo: agent.did, collection: CLAIM_NSID, record: { $type: CLAIM_NSID, ...record } },
      agent.session,
    );
    return this.written(r);
  }

  async replace(agent: Agent, rkey: string, record: Record<string, unknown>): Promise<Written> {
    const r = await this.xrpc(
      "com.atproto.repo.putRecord",
      { repo: agent.did, collection: CLAIM_NSID, rkey, record: { $type: CLAIM_NSID, ...record } },
      agent.session,
    );
    return this.written(r);
  }

  async remove(agent: Agent, rkey: string): Promise<Xrpc> {
    const r = await this.xrpc(
      "com.atproto.repo.deleteRecord",
      { repo: agent.did, collection: CLAIM_NSID, rkey },
      agent.session,
    );
    if (r.status !== 200) throw new Error(`deleteRecord: HTTP ${r.status}`);
    return r;
  }

  private written(r: Xrpc): Written {
    if (r.status !== 200)
      throw new Error(`write failed: HTTP ${r.status} ${JSON.stringify(r.body)}`);
    const uri = String(r.body.uri);
    return {
      uri,
      cid: String(r.body.cid),
      rkey: uri.split("/").pop() ?? "",
      at: performance.now(),
      response: r.body,
    };
  }

  async getRecord(repo: string, collection: string, rkey: string, cid?: string): Promise<Xrpc> {
    return this.xrpc("com.atproto.repo.getRecord", {
      repo,
      collection,
      rkey,
      ...(cid === undefined ? {} : { cid }),
    });
  }

  async view(almanac: Agent, subject: string): Promise<ViewRecord | undefined> {
    const r = await this.getRecord(almanac.did, VIEW_NSID, rkeyFor(subject));
    return r.status === 200 ? (r.body.value as ViewRecord) : undefined;
  }

  async cycle(almanac: Agent): Promise<CycleResult> {
    const result = await runCycle({
      fetch: this.fetch,
      pdsUrl: this.url,
      session: almanac.session,
      now: Date.now(),
      ...(this.state === undefined ? {} : { state: this.state }),
    });
    this.state = result.state;
    return result;
  }
}

export interface ViewAnswer {
  readonly value: string;
  readonly uri: string;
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
      readonly negated: boolean;
      readonly source: string;
    }[];
  }[];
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
} as const;

export interface Step {
  readonly name: string;
  readonly cycle: CycleResult;
  readonly visibleMs?: number;
}

export interface Rehearsal {
  readonly dids: { readonly [name: string]: string };
  readonly writes: { readonly [name: string]: Written };
  readonly revOnWrite: { readonly commitRev: unknown; readonly listedRev: unknown };
  readonly steps: { readonly [name: string]: Step };
  readonly views: { readonly [name: string]: ViewRecord | undefined };
  readonly fetched: { readonly [name: string]: Xrpc };
  readonly deltas: {
    readonly afterFirst: number;
    readonly negations: readonly string[];
    readonly authors: readonly string[];
  };
  readonly roundTrip: boolean;
}

export async function rehearse(log: (line: string) => void = () => {}): Promise<Rehearsal> {
  const pds = await LocalPds.start();
  try {
    return await run(pds, log);
  } finally {
    await pds.stop();
  }
}

async function run(pds: LocalPds, log: (line: string) => void): Promise<Rehearsal> {
  const ada = await pds.account("ada");
  const bo = await pds.account("bram");
  const cy = await pds.account("cora");
  const almanac = await pds.account("almanac");
  const base = Date.now() - 3_600_000;
  const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
  const writes: Record<string, Written> = {};
  const steps: Record<string, Step> = {};
  const views: Record<string, ViewRecord | undefined> = {};
  const fetched: Record<string, Xrpc> = {};
  const claim = (subject: string, key: string, value: string, minute: number) => ({
    subject,
    key,
    value,
    createdAt: at(minute),
  });
  const step = async (name: string, after?: Written, check?: [string, string, string]) => {
    const cycle = await pds.cycle(almanac);
    let visibleMs: number | undefined;
    if (after !== undefined && check !== undefined) {
      const [subject, key, value] = check;
      const answer = keyOf(await pds.view(almanac, subject), key).latest?.value;
      if (answer !== value)
        throw new Error(`${name}: ${subject} ${key} is ${answer}, not ${value}`);
      visibleMs = performance.now() - after.at;
    }
    steps[name] = { name, cycle, ...(visibleMs === undefined ? {} : { visibleMs }) };
    log(
      `${name}: puts ${cycle.writes.put.length}, deletes ${cycle.writes.delete.length}, ` +
        `requests ${JSON.stringify(cycle.requests)}, poll ${cycle.ms.poll.toFixed(0)} ms, ` +
        `compute ${cycle.ms.compute.toFixed(0)} ms, publish ${cycle.ms.publish.toFixed(0)} ms` +
        (visibleMs === undefined ? "" : `, write to visible ${visibleMs.toFixed(0)} ms`),
    );
    for (const e of cycle.errors) log(`  error: ${e}`);
    for (const r of cycle.observe.rejected) log(`  rejected ${r.uri}: ${r.reason}`);
  };
  const snapshot = async (name: string, subject: string) => {
    views[name] = await pds.view(almanac, subject);
  };

  writes.river = await pds.create(ada, claim(SUBJECTS.river, "depth", "3 m", 0));
  const listed = await pds.xrpc("com.atproto.sync.listRepos", { limit: "1000" });
  const entry = (listed.body.repos as { did: string; rev: string }[]).find(
    (r) => r.did === ada.did,
  );
  const revOnWrite = {
    commitRev: (writes.river.response.commit as { rev?: unknown } | undefined)?.rev,
    listedRev: entry?.rev,
  };
  writes.bridgeAda = await pds.create(ada, claim(SUBJECTS.bridge, "color", "red", 1));
  writes.bridgeBo = await pds.create(bo, claim(SUBJECTS.bridge, "color", "blue", 2));
  writes.modelSelf = await pds.create(cy, claim(cy.did, "model", "opus", 3));
  writes.modelOther = await pds.create(bo, claim(cy.did, "model", "sonnet", 4));
  writes.lake = await pds.create(ada, claim(SUBJECTS.lake, "area", "10 km2", 5));
  writes.correction = await pds.create(cy, {
    ...claim(SUBJECTS.lake, "area", "12 km2", 6),
    negates: { uri: writes.lake.uri, cid: writes.lake.cid },
  });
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
  ] as const) {
    await snapshot(name, subject);
  }
  fetched.index = await pds.getRecord(almanac.did, VIEW_NSID, "index");
  const readBack = await readCollection(
    { fetch: pds.fetch, pdsUrl: pds.url, collection: VIEW_NSID },
    almanac.did,
  );
  if ("error" in readBack) throw new Error(readBack.error);
  const published = (steps["cycle 1: first read"] as Step).cycle.state.published;
  const roundTrip =
    published !== undefined &&
    readBack.records.length === published.size &&
    readBack.records.every(
      (r) =>
        published.get(r.uri.split("/").pop() ?? "") ===
        encodeRecord(r.value as { [k: string]: AtValue }),
    );

  await step("cycle 2: quiet");
  await step("cycle 2b: quiet");

  await pds.remove(cy, writes.correction.rkey);
  const deleted = { ...writes.correction, at: performance.now() };
  await step("cycle 3: correction deleted", deleted, [SUBJECTS.lake, "area", "10 km2"]);
  await snapshot("lake 3", SUBJECTS.lake);
  await snapshot("river 3", SUBJECTS.river);
  fetched.deletedByCid = await pds.getRecord(
    cy.did,
    CLAIM_NSID,
    writes.correction.rkey,
    writes.correction.cid,
  );

  writes.riverNew = await pds.replace(
    ada,
    writes.river.rkey,
    claim(SUBJECTS.river, "depth", "4 m", 7),
  );
  await step("cycle 4: claim replaced in place", writes.riverNew, [SUBJECTS.river, "depth", "4 m"]);
  await snapshot("river 4", SUBJECTS.river);
  fetched.oldByCid = await pds.getRecord(ada.did, CLAIM_NSID, writes.river.rkey, writes.river.cid);
  fetched.newByCid = await pds.getRecord(
    ada.did,
    CLAIM_NSID,
    writes.river.rkey,
    writes.riverNew.cid,
  );
  fetched.oldBlock = await pds
    .xrpc("com.atproto.sync.getBlocks", { did: ada.did, cids: writes.river.cid })
    .catch((e: unknown) => ({ status: -1, body: { error: String(e) } }));

  writes.extraField = await pds.create(bo, {
    ...claim(SUBJECTS.river, "depth", "9 m", 8),
    mood: "sure",
  });
  writes.badDate = await pds.create(cy, {
    ...claim(SUBJECTS.bridge, "color", "green", 9),
    createdAt: "last tuesday",
  });
  await step("cycle 5: two invalid records");
  await snapshot("river 5", SUBJECTS.river);
  await snapshot("bridge 5", SUBJECTS.bridge);
  await step("cycle 6: quiet");

  return {
    dids: { ada: ada.did, bo: bo.did, cy: cy.did, almanac: almanac.did },
    writes,
    revOnWrite,
    steps,
    views,
    fetched,
    deltas,
    roundTrip,
  };
}
