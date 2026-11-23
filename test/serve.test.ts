import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CLAIM_NSID,
  VIEW_NSID,
  createSession,
  pollRepos,
  type HttpLike,
  type PollState,
  type Session,
} from "../src/index.js";
import { runCycle, type CycleResult } from "../apps/almanac/cycle.js";
import { readCredentials } from "../apps/almanac/env.js";
import {
  MAX_BACKOFF_MS,
  loadState,
  rateLimit,
  saveState,
  serveLoop,
  type LoopOptions,
} from "../apps/almanac/loop.js";
import { parseSeeds, seedRkey, writeSeeds, type Seed } from "../apps/almanac/seeder.js";

const PDS = "https://pds.example";
const ME = "did:plc:almanacself";
const PASSWORD = "PlainFixturePassword";
const ACCESS = "access.FIXTUREACCESS.sig";
const REFRESH = "refresh.FIXTUREREFRESH.sig";
const SECRETS = [PASSWORD, ACCESS, REFRESH];
const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "rhizomatic-atp-serve-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Held {
  cid: string;
  value: Record<string, unknown>;
}

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

class FakePds {
  readonly repos = new Map<string, Map<string, Held>>();
  readonly revs = new Map<string, number>();
  readonly sent: {
    method: string;
    repo?: string;
    collection?: string;
    body?: Record<string, unknown>;
  }[] = [];
  fault: ((method: string, url: URL) => Response | undefined) | undefined;
  private n = 0;

  put(did: string, collection: string, rkey: string, value: Record<string, unknown>): Held {
    const repo = this.repos.get(did) ?? new Map<string, Held>();
    this.repos.set(did, repo);
    const held = {
      cid: `bafyfake${String(++this.n).replace(/\d/g, (d) => "abcdefghij"[Number(d)] as string)}`,
      value,
    };
    repo.set(`${collection}/${rkey}`, held);
    this.revs.set(did, this.n);
    return held;
  }

  claim(did: string, rkey: string, subject: string, value: string) {
    return this.put(did, CLAIM_NSID, rkey, {
      $type: CLAIM_NSID,
      subject,
      key: "k",
      value,
      createdAt: "2026-01-01T00:00:00Z",
    });
  }

  records(did: string, collection: string) {
    return [...(this.repos.get(did) ?? new Map<string, Held>())]
      .filter(([k]) => k.startsWith(`${collection}/`))
      .map(([k, h]) => ({ uri: `at://${did}/${k}`, cid: h.cid, value: h.value }));
  }

  readonly fetch: HttpLike = async (url, init) => {
    const u = new URL(url);
    const method = u.pathname.replace("/xrpc/", "");
    const body =
      init?.body === undefined
        ? undefined
        : (JSON.parse(String(init.body)) as Record<string, unknown>);
    const repo = (body?.repo as string | undefined) ?? u.searchParams.get("repo") ?? undefined;
    const collection =
      (body?.collection as string | undefined) ?? u.searchParams.get("collection") ?? undefined;
    this.sent.push({
      method,
      ...(repo === undefined ? {} : { repo }),
      ...(collection === undefined ? {} : { collection }),
      ...(body === undefined ? {} : { body }),
    });
    const faulted = this.fault?.(method, u);
    if (faulted !== undefined) return faulted;
    if (method === "com.atproto.server.createSession") {
      return reply(200, {
        did: ME,
        handle: "almanac.example",
        accessJwt: ACCESS,
        refreshJwt: REFRESH,
      });
    }
    if (method === "com.atproto.sync.listRepos") {
      return reply(200, {
        repos: [...this.revs].map(([did, rev]) => ({ did, rev: `rev${rev}`, active: true })),
      });
    }
    if (method === "com.atproto.repo.listRecords") {
      return reply(200, { records: this.records(repo as string, collection as string) });
    }
    const write = ["putRecord", "createRecord", "deleteRecord"].find((m) => method.endsWith(m));
    if (write === undefined) return reply(400, { error: "Unknown" });
    if (init?.headers === undefined || !JSON.stringify(init.headers).includes(ACCESS)) {
      return reply(401, { error: "AuthRequired" });
    }
    const rkey = body?.rkey as string;
    const key = `${collection}/${rkey}`;
    const current = this.repos.get(repo as string)?.get(key);
    if (write === "deleteRecord") {
      this.repos.get(repo as string)?.delete(key);
      this.revs.set(repo as string, ++this.n);
      return reply(200, {});
    }
    if (write === "createRecord" && current !== undefined)
      return reply(400, { error: "RecordExists" });
    if (
      write === "putRecord" &&
      "swapRecord" in (body ?? {}) &&
      body?.swapRecord !== current?.cid
    ) {
      return reply(400, { error: "InvalidSwap" });
    }
    const held = this.put(
      repo as string,
      collection as string,
      rkey,
      body?.record as Record<string, unknown>,
    );
    return reply(200, { uri: `at://${repo}/${key}`, cid: held.cid });
  };

  count(method: string, collection?: string) {
    return this.sent.filter(
      (s) => s.method.endsWith(method) && (collection === undefined || s.collection === collection),
    ).length;
  }
}

async function login(pds: FakePds): Promise<Session> {
  const s = await createSession({
    fetch: pds.fetch,
    pdsUrl: PDS,
    identifier: ME,
    password: PASSWORD,
  });
  if (!s.ok) throw new Error(s.message);
  return s.session;
}

describe("the poller under a rate limit or a stop signal", () => {
  const three = () => {
    const pds = new FakePds();
    for (const did of ["did:plc:aaa", "did:plc:bbb", "did:plc:ccc"])
      pds.claim(did, "r1", "topic:x", did);
    return pds;
  };

  it("a 429 on one repository read halts the cycle: no later read is sent, nothing counts as a failure, and the next poll resumes", async () => {
    const pds = three();
    pds.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === "did:plc:bbb"
        ? reply(429, { error: "RateLimitExceeded" })
        : undefined;
    const first = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
    expect(first.halted).toBe("rate_limited");
    expect(pds.sent.filter((s) => s.method.endsWith("listRecords")).map((s) => s.repo)).toEqual([
      "did:plc:aaa",
      "did:plc:bbb",
    ]);
    expect(first.fresh).toEqual(["did:plc:aaa"]);
    expect(first.stale).toEqual(["did:plc:bbb", "did:plc:ccc"]);
    expect(first.state.failures).toEqual({});
    expect(Object.keys(first.state.repos)).toEqual(["did:plc:aaa"]);
    pds.fault = undefined;
    pds.sent.length = 0;
    const second = await pollRepos({
      fetch: pds.fetch,
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      state: first.state,
    });
    expect(second.halted).toBeUndefined();
    expect(pds.sent.filter((s) => s.method.endsWith("listRecords")).map((s) => s.repo)).toEqual([
      "did:plc:bbb",
      "did:plc:ccc",
    ]);
  });

  it("a 429 on listRepos halts the cycle as rate_limited and reads no repository", async () => {
    const pds = three();
    pds.fault = (m) => (m.endsWith("listRepos") ? reply(429, {}) : undefined);
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
    expect([r.halted, r.complete]).toEqual(["rate_limited", false]);
    expect(pds.count("listRecords")).toBe(0);
  });

  it("an aborted signal stops reads after the one in flight, keeps their progress, and counts no failure", async () => {
    const pds = three();
    const stop = new AbortController();
    pds.fault = (m) => {
      if (m.endsWith("listRecords")) stop.abort();
      return undefined;
    };
    const r = await pollRepos({
      fetch: pds.fetch,
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      signal: stop.signal,
    });
    expect(r.halted).toBe("stopped");
    expect(pds.count("listRecords")).toBe(1);
    expect(Object.keys(r.state.repos)).toEqual(["did:plc:aaa"]);
    expect(r.state.failures).toEqual({});
  });
});

describe("the cycle", () => {
  it("a halted poll publishes nothing and says why", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    const session = await login(pds);
    pds.fault = (m) => (m.endsWith("listRecords") ? reply(429, {}) : undefined);
    const r = await runCycle({
      fetch: pds.fetch,
      session,
      now: Date.parse("2026-06-01T00:00:00Z"),
    });
    expect(r.skipped).toBe("rate_limited");
    expect(r.publish).toBeUndefined();
    expect(pds.count("putRecord")).toBe(0);
  });

  it("without a session the cycle plans writes and sends none; a quiet second cycle plans none", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    const now = Date.parse("2026-06-01T00:00:00Z");
    const first = await runCycle({ fetch: pds.fetch, pdsUrl: PDS, now });
    expect(first.planned?.put.map((w) => w.rkey)).toEqual(["index", "s.topic:x"]);
    const second = await runCycle({ fetch: pds.fetch, pdsUrl: PDS, now, state: first.state });
    expect(second.planned).toEqual({ put: [], delete: [] });
    expect(pds.sent.every((s) => s.body === undefined)).toBe(true);
  });
});

describe("the rate limiter", () => {
  it("spaces requests at most maxRps per second, also when they are started together", async () => {
    let t = 0;
    const delays: number[] = [];
    let sent = 0;
    const limited = rateLimit(
      async () => {
        sent++;
        return reply(200, {});
      },
      5,
      () => t,
      async (ms) => {
        delays.push(ms);
      },
    );
    await Promise.all(Array.from({ length: 4 }, () => limited("https://x.example/")));
    t = 1000;
    await limited("https://x.example/");
    await limited("https://x.example/");
    expect(sent).toBe(6);
    expect(delays).toEqual([200, 400, 600, 200]);
  });
});

describe("the state file", () => {
  const state: PollState = { pdsUrl: PDS, collection: CLAIM_NSID, repos: {}, failures: {} };

  it("a save replaces the file by rename and leaves no temporary file", () => {
    const dir = tempDir();
    const path = join(dir, "state.json");
    saveState(path, state);
    expect(loadState(path)).toEqual(state);
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });

  it("a save that cannot write its temporary file leaves the old state whole", () => {
    const dir = tempDir();
    const path = join(dir, "state.json");
    writeFileSync(path, JSON.stringify(state));
    mkdirSync(`${path}.${process.pid}.tmp`);
    expect(() =>
      saveState(path, { ...state, repos: { "did:plc:x": { rev: "r", records: [] } } }),
    ).toThrow();
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(state));
  });

  it("a file that is not a poll state is refused", () => {
    const path = join(tempDir(), "state.json");
    writeFileSync(path, JSON.stringify({ hello: 1 }));
    expect(() => loadState(path)).toThrow("state_unreadable");
    expect(loadState(join(tempDir(), "absent.json"))).toBeUndefined();
  });
});

interface Run {
  readonly cycles: { result: CycleResult | undefined; code: string | undefined }[];
  readonly waits: number[];
  readonly lines: string[];
  readonly saved: PollState[];
  readonly logins: number;
}

async function loop(
  pds: FakePds,
  cycles: number,
  extra: Partial<LoopOptions> & {
    publish?: boolean;
    onCycleAt?: (i: number, stop: () => void) => void;
  } = {},
): Promise<Run> {
  let t = Date.parse("2026-06-01T00:00:00Z");
  const stop = new AbortController();
  const run = { cycles: [], waits: [], lines: [], saved: [], logins: 0 } as {
    -readonly [K in keyof Run]: Run[K];
  };
  await serveLoop({
    fetch: pds.fetch,
    intervalMs: 60_000,
    now: () => t,
    sleep: async (ms) => {
      run.waits.push(ms);
      t += ms;
    },
    signal: stop.signal,
    log: (line) => run.lines.push(line),
    save: (s) => run.saved.push(s),
    ...(extra.publish === false
      ? { pdsUrl: PDS }
      : {
          login: (f: HttpLike) => {
            run.logins++;
            return createSession({ fetch: f, pdsUrl: PDS, identifier: ME, password: PASSWORD });
          },
        }),
    ...extra,
    onCycle: (result, code) => {
      run.cycles.push({ result, code });
      extra.onCycleAt?.(run.cycles.length, () => stop.abort());
      if (run.cycles.length >= cycles) stop.abort();
    },
  });
  return run;
}

describe("the serve loop", () => {
  it("publishes, then a quiet cycle writes zero records and costs only listRepos; one line per cycle", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    const run = await loop(pds, 3);
    const writes = run.cycles.map((c) => c.result?.publish?.writes.put.length);
    expect(writes).toEqual([2, 0, 0]);
    expect(run.cycles[2]?.result?.requests).toEqual({ "com.atproto.sync.listRepos": 1 });
    expect(run.lines.length).toBe(3);
    expect(run.lines[2]).toMatch(
      /^2026-06-01T\S+Z cycle ok requests listRepos=1 puts=0 deletes=0 stale=0 errors=0 ms=0 next=60000$/,
    );
    expect(run.logins).toBe(1);
  });

  it("cycles never overlap: a cycle longer than the interval is followed at once, never concurrently", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    let active = 0;
    let most = 0;
    let t = 0;
    const slow: HttpLike = async (url, init) => {
      active++;
      most = Math.max(most, active);
      await new Promise((ok) => setTimeout(ok, 1));
      t += 70_000;
      active--;
      return pds.fetch(url, init);
    };
    const run = await loop(pds, 3, {
      fetch: slow,
      now: () => t,
      sleep: async (ms) => void (t += ms),
      publish: false,
    });
    expect(most).toBe(1);
    expect(run.cycles.map((c) => c.code)).toEqual([undefined, undefined, undefined]);
    const cycleLines = run.lines.filter((l) => l.includes(" cycle "));
    expect(cycleLines.length).toBe(3);
    expect(cycleLines.every((l) => l.endsWith(" next=0"))).toBe(true);
  });

  it("a failed login is one fixed-code line and a backoff; the next cycle logs in again", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    pds.fault = (m) => (m.endsWith("createSession") ? reply(500, { error: "Down" }) : undefined);
    const run = await loop(pds, 3, {
      onCycleAt: (i) => {
        if (i === 2) pds.fault = undefined;
      },
    });
    const failed = "login_failed login_rejected HTTP 500 Down";
    expect(run.cycles.map((c) => c.code)).toEqual([failed, failed, undefined]);
    expect(run.logins).toBe(3);
    expect(run.waits.slice(0, 2)).toEqual([120_000, 240_000]);
  });

  it("a failing listing backs off 2x, 4x, 8x the interval up to the cap; a success resets it", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    pds.fault = (m) => (m.endsWith("listRepos") ? reply(500, { error: "Down" }) : undefined);
    const run = await loop(pds, 7, {
      onCycleAt: (i) => {
        if (i === 5) pds.fault = undefined;
      },
    });
    expect(run.cycles.map((c) => c.code)).toEqual([
      ...Array(5).fill("listing_incomplete"),
      undefined,
      undefined,
    ]);
    expect(run.waits).toEqual([120_000, 240_000, 480_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS, 60_000]);
    expect(run.lines[0]).toContain(" cycle listing_incomplete ");
  });

  it.each([
    ["300", 300_000],
    ["99999", MAX_BACKOFF_MS],
  ])(
    "a 429 with Retry-After %s waits at least that long, bounded by the cap",
    async (header, wait) => {
      const pds = new FakePds();
      pds.claim("did:plc:aaa", "r1", "topic:x", "v");
      pds.fault = (m) =>
        m.endsWith("listRepos") ? reply(429, {}, { "retry-after": header }) : undefined;
      const run = await loop(pds, 1);
      expect(run.cycles[0]?.code).toBe("rate_limited");
      expect(run.waits).toEqual([]);
      expect(run.lines[0]).toContain(`next=${wait}`);
    },
  );

  it("persists the poll state when it changes, and a restart from it does not read unchanged repositories again", async () => {
    const pds = new FakePds();
    for (const did of ["did:plc:aaa", "did:plc:bbb"]) pds.claim(did, "r1", "topic:x", did);
    const first = await loop(pds, 3);
    expect(first.saved.length).toBe(2);
    pds.sent.length = 0;
    const restarted = await loop(pds, 1, { poll: first.saved.at(-1) as PollState });
    expect(pds.count("listRecords", CLAIM_NSID)).toBe(0);
    expect(pds.count("listRecords", VIEW_NSID)).toBe(1);
    expect(restarted.cycles[0]?.result?.publish?.writes).toEqual({ put: [], delete: [] });
    expect(restarted.saved).toEqual([]);
  });

  it("a stop signal during a cycle ends the loop after that cycle, saves its progress, and publishes nothing", async () => {
    const pds = new FakePds();
    for (const did of ["did:plc:aaa", "did:plc:bbb"]) pds.claim(did, "r1", "topic:x", did);
    const stop = new AbortController();
    pds.fault = (m) => {
      if (m.endsWith("listRecords")) stop.abort();
      return undefined;
    };
    const run = await loop(pds, 99, { signal: stop.signal });
    expect(run.cycles.length).toBe(1);
    expect(run.cycles[0]?.result?.skipped).toBe("stopped");
    expect(run.cycles[0]?.code).toBeUndefined();
    expect(Object.keys(run.saved[0]?.repos ?? {})).toEqual(["did:plc:aaa"]);
    expect(pds.count("putRecord")).toBe(0);
    expect(run.waits).toEqual([]);
  });

  it("when a refresh fails, the next cycle logs in again instead of stopping; no line holds a secret", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    let expire = true;
    pds.fault = (m) => {
      if (m.endsWith("putRecord") && expire) {
        expire = false;
        return reply(400, { error: "ExpiredToken", message: ACCESS });
      }
      if (m.endsWith("refreshSession"))
        return reply(400, { error: "ExpiredToken", message: REFRESH });
      return undefined;
    };
    const run = await loop(pds, 2);
    expect(run.cycles.map((c) => c.code)).toEqual(["publish_failed", undefined]);
    expect(run.logins).toBe(2);
    expect(pds.count("refreshSession")).toBe(1);
    for (const line of run.lines)
      for (const secret of SECRETS) expect(line.includes(secret)).toBe(false);
  });

  it("in no-publish mode it logs in to nothing, sends no write, and prints the rkeys and sizes it would write", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    const run = await loop(pds, 2, { publish: false });
    expect(run.logins).toBe(0);
    expect(
      pds.sent
        .map((s) => s.method)
        .filter((m) => !m.startsWith("com.atproto.sync") && !m.endsWith("listRecords")),
    ).toEqual([]);
    expect(run.lines[0]).toContain(" puts=2 ");
    expect(run.lines[1]).toMatch(/^  would put: index\(\d+B\) s\.topic:x\(\d+B\)$/);
    expect(run.lines[2]).toContain(" puts=0 ");
    expect(run.lines.length).toBe(3);
  });
});

describe("the credential file", () => {
  const good =
    "ATP_IDENTIFIER=almanac.example\nATP_APP_PASSWORD=PlainFixturePassword\nATP_PDS_URL=https://pds.example\n";
  const file = (text: string, mode = 0o600) => {
    const path = join(tempDir(), "almanac.env");
    writeFileSync(path, text);
    chmodSync(path, mode);
    return path;
  };

  it("reads the three keys from a private file outside any git tree", () => {
    expect(readCredentials(file(`# comment\n\n${good}`))).toEqual({
      ok: true,
      value: { identifier: "almanac.example", password: PASSWORD, pdsUrl: PDS },
    });
  });

  it("refuses a file readable by group or other, except on Windows", () => {
    for (const mode of [0o640, 0o604, 0o620]) {
      expect(readCredentials(file(good, mode))).toEqual({
        ok: false,
        code: "env_mode_not_private",
      });
    }
    expect(readCredentials(file(good, 0o644), "win32").ok).toBe(true);
  });

  it("refuses a file in a nested directory of a git working tree, and a file in this repository", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "deep"));
    const path = join(dir, "deep", "almanac.env");
    writeFileSync(path, good, { mode: 0o600 });
    expect(readCredentials(path)).toEqual({ ok: false, code: "env_inside_git_tree" });
    expect(readCredentials(new URL("../package.json", import.meta.url).pathname).ok).toBe(false);
  });

  it.each([
    ["a line with no key", `${good}not a pair\n`, "env_bad_line 4"],
    ["an unknown key", `${good}ATP_OTHER=x\n`, "env_bad_line 4"],
    ["a repeated key", `${good}ATP_IDENTIFIER=x\n`, "env_duplicate_key 4"],
    ["a missing key", good.replace(/ATP_APP_PASSWORD=.*\n/, ""), "env_missing ATP_APP_PASSWORD"],
    ["a plain-http remote PDS", good.replace("https://", "http://"), "env_bad_pds_url"],
  ])("refuses %s with a code that holds no value", (_, text, code) => {
    const r = readCredentials(file(text));
    expect(r).toEqual({ ok: false, code });
    expect(JSON.stringify(r).includes(PASSWORD)).toBe(false);
  });

  it("a missing file is env_unreadable", () => {
    expect(readCredentials(join(tempDir(), "absent.env"))).toEqual({
      ok: false,
      code: "env_unreadable",
    });
  });
});

describe("the seed writer", () => {
  const seeds = (...items: unknown[]): Seed[] => {
    const r = parseSeeds(items);
    if (!r.ok) throw new Error(r.reason);
    return r.seeds;
  };
  const river = { subject: "topic:example-river", key: "length", value: "42 km" };
  const tool = {
    subject: "tool:example",
    key: "homepage",
    value: "x",
    source: "https://example.invalid/",
  };

  it("one invalid seed refuses the whole file, before any write", () => {
    expect(parseSeeds([river, { ...tool, subject: "nope:x" }])).toEqual({
      ok: false,
      reason: "seed 1: subject must start with one of topic:, tool:, pds:, did:",
    });
    expect(parseSeeds([river, { ...river, extra: 1 }]).ok).toBe(false);
    expect(parseSeeds([river, { ...river, value: "other" }])).toEqual({
      ok: false,
      reason: "seed 1: a second seed for one subject and key",
    });
    expect(parseSeeds({}).ok).toBe(false);
  });

  it("the rkey is stable for a subject and key, valid, and distinct across them", () => {
    expect(seedRkey("topic:a", "b")).toBe(seedRkey("topic:a", "b"));
    expect(seedRkey("topic:a", "b")).not.toBe(seedRkey("topic:a", "c"));
    expect(seedRkey("topic:a.b", "c")).not.toBe(seedRkey("topic:a", "b.c"));
    expect(seedRkey("topic:a", "b")).toMatch(/^seed\.[0-9a-f]{32}$/);
  });

  it("writes new seeds, a second run writes nothing even when the clock moved, and a changed value replaces one record by CAS", async () => {
    const pds = new FakePds();
    const other = pds.claim(ME, "3kfakeother", "topic:mine", "hand-written");
    const s = await login(pds);
    const first = await writeSeeds(
      pds.fetch,
      s,
      seeds(river, tool),
      Date.parse("2026-01-01T00:00:00Z"),
    );
    expect([first.created.length, first.replaced, first.unchanged, first.failed]).toEqual([
      2,
      [],
      [],
      undefined,
    ]);
    const created = pds.repos.get(ME)?.get(`${CLAIM_NSID}/${seedRkey(river.subject, river.key)}`);
    expect(created?.value).toEqual({
      $type: CLAIM_NSID,
      ...river,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    pds.sent.length = 0;
    const second = await writeSeeds(
      pds.fetch,
      s,
      seeds(river, tool),
      Date.parse("2026-03-01T00:00:00Z"),
    );
    expect(second.unchanged.length).toBe(2);
    expect(pds.sent.map((x) => x.method)).toEqual(["com.atproto.repo.listRecords"]);
    const before = created?.cid;
    const third = await writeSeeds(
      pds.fetch,
      s,
      seeds({ ...river, value: "43 km" }, tool),
      Date.parse("2026-04-01T00:00:00Z"),
    );
    expect([third.replaced, third.unchanged.length]).toEqual([
      [seedRkey(river.subject, river.key)],
      1,
    ]);
    const put = pds.sent.find((x) => x.method.endsWith("putRecord"));
    expect(put?.body?.swapRecord).toBe(before);
    expect(pds.count("deleteRecord")).toBe(0);
    expect(pds.sent.every((x) => x.collection === CLAIM_NSID)).toBe(true);
    expect(pds.repos.get(ME)?.get(`${CLAIM_NSID}/3kfakeother`)).toEqual(other);
  });

  it("a record changed under it fails the CAS write and stops with the rest pending", async () => {
    const pds = new FakePds();
    const s = await login(pds);
    await writeSeeds(pds.fetch, s, seeds(river), 0);
    pds.fault = (m) => (m.endsWith("putRecord") ? reply(400, { error: "InvalidSwap" }) : undefined);
    const r = await writeSeeds(pds.fetch, s, seeds({ ...river, value: "changed" }, tool), 0);
    expect(r.failed).toEqual({
      code: "write_rejected",
      status: 400,
      name: "InvalidSwap",
      rkey: seedRkey(river.subject, river.key),
    });
    expect(r.pending).toEqual([seedRkey(tool.subject, tool.key)]);
  });

  it("the example seed file is valid", () => {
    const path = new URL("../apps/almanac/seeds.example.json", import.meta.url);
    expect(existsSync(path)).toBe(true);
    const r = parseSeeds(JSON.parse(readFileSync(path, "utf8")));
    expect(r.ok && r.seeds.length).toBe(2);
  });
});
