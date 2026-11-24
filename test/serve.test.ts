import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CLAIM_NSID,
  VIEW_NSID,
  MAX_FAILURES,
  MAX_PAGE_BYTES,
  MAX_VALUE_DEPTH,
  MAX_RECORD_BYTES,
  PUBLISH_BOUNDS,
  Publisher,
  call,
  encodeRecord,
  listingFor,
  createSession,
  refreshSession,
  describeFailure,
  pollRepos,
  type Failure,
  type HttpLike,
  type PollState,
  type Session,
} from "../src/index.js";
import { runCycle, type CycleResult } from "../apps/almanac/cycle.js";
import { MAX_SUBJECTS, buildViewRecords, type SubjectView } from "../apps/almanac/almanac.js";
import { parseArgs } from "../apps/almanac/args.js";
import { credentialLogin, readCredentials } from "../apps/almanac/env.js";
import {
  MAX_BACKOFF_MS,
  loadState,
  rateLimit,
  saveState,
  exitCode,
  serveLoop,
  sleepFor,
  type LoopOptions,
} from "../apps/almanac/loop.js";
import { parseSeeds, seedRkey, writeSeeds } from "../apps/almanac/seeder.js";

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
  did = ME;
  escape = false;
  pageCap = Infinity;
  readonly sent: {
    method: string;
    repo?: string;
    collection?: string;
    body?: Record<string, unknown>;
    redirect?: string;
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

  claim(did: string, rkey: string, subject: string, value: string, extra: object = {}) {
    return this.put(did, CLAIM_NSID, rkey, {
      $type: CLAIM_NSID,
      subject,
      key: "k",
      value,
      createdAt: "2026-01-01T00:00:00Z",
      ...extra,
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
      ...(init?.redirect === undefined ? {} : { redirect: init.redirect }),
    });
    const faulted = this.fault?.(method, u);
    if (faulted !== undefined) return faulted;
    if (method === "com.atproto.server.createSession") {
      return reply(200, {
        did: this.did,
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
      const all = this.records(repo as string, collection as string);
      const start = Number(u.searchParams.get("cursor") ?? 0);
      const end = start + Math.min(this.pageCap, Number(u.searchParams.get("limit") ?? 50));
      const text = JSON.stringify({
        records: all.slice(start, end),
        ...(end < all.length ? { cursor: String(end) } : {}),
      });
      return new Response(
        this.escape
          ? text.replace(
              /[\u0080-\uffff]/g,
              (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
            )
          : text,
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const write = ["putRecord", "createRecord", "deleteRecord"].find((m) => method.endsWith(m));
    if (write === undefined) return reply(400, { error: "Unknown" });
    if (init?.headers === undefined || !JSON.stringify(init.headers).includes(ACCESS)) {
      return reply(401, { error: "AuthRequired" });
    }
    const rkey = body?.rkey as string;
    const key = `${collection}/${rkey}`;
    const current = this.repos.get(repo as string)?.get(key);
    if (
      body !== undefined &&
      "swapRecord" in body &&
      (body.swapRecord ?? undefined) !== current?.cid
    ) {
      return reply(400, { error: "InvalidSwap" });
    }
    if (write === "deleteRecord") {
      this.repos.get(repo as string)?.delete(key);
      this.revs.set(repo as string, ++this.n);
      return reply(200, {});
    }
    if (write === "createRecord" && current !== undefined)
      return reply(400, { error: "RecordExists" });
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
    expect(delays).toEqual([200, 200, 200, 200]);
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
  readonly result: string | undefined;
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
  const run = { cycles: [], waits: [], lines: [], saved: [], logins: 0, result: undefined } as {
    -readonly [K in keyof Run]: Run[K];
  };
  run.result = await serveLoop({
    fetch: pds.fetch,
    intervalMs: 60_000,
    now: () => t,
    clock: () => t,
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
  it("publishes, then a quiet cycle writes zero records and costs listRepos and one listing of its own views; one line per cycle", async () => {
    const pds = new FakePds();
    pds.claim("did:plc:aaa", "r1", "topic:x", "v");
    const run = await loop(pds, 3);
    const writes = run.cycles.map((c) => c.result?.publish?.writes.put.length);
    expect(writes).toEqual([2, 0, 0]);
    expect(run.cycles[2]?.result?.requests).toEqual({
      "com.atproto.sync.listRepos": 1,
      "com.atproto.repo.listRecords": 1,
    });
    expect(run.lines.length).toBe(3);
    expect(run.lines[2]).toMatch(
      /^2026-06-01T\S+Z cycle ok requests listRepos=1,listRecords=1 puts=0 deletes=0 stale=0 errors=0 ms=0 next=60000$/,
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
      clock: () => t,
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
    expect(run.lines[0]).toContain(" requests createSession=1 ");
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
    ["Mon, 01 Jun 2026 00:05:00 GMT", 300_000],
    ["-3000", 120_000],
    ["2099-01-01", 120_000],
    ["Monday, 01-Jun-26 00:05:00 GMT", 120_000],
  ])(
    "a 429 with Retry-After %s sleeps %d ms: strict seconds or IMF-fixdate, bounded by the cap",
    async (header, wait) => {
      const pds = new FakePds();
      pds.claim("did:plc:aaa", "r1", "topic:x", "v");
      pds.fault = (m) =>
        m.endsWith("listRepos") ? reply(429, {}, { "retry-after": header }) : undefined;
      const run = await loop(pds, 2);
      expect(run.cycles[0]?.code).toBe("rate_limited");
      expect(run.waits[0]).toBe(wait);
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
    expect(run.lines[0]).toContain(" puts=0 deletes=0 ");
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
  const seeds = (...items: unknown[]) => items;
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
      code: "swap_refused",
      status: 400,
      name: "InvalidSwap",
      op: "put",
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

const NOW = Date.parse("2026-06-01T00:00:00Z");
const A = "did:plc:aaa";
const B = "did:plc:bbb";
const root = new URL("..", import.meta.url).pathname;
const runTs = (file: string, ...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", file, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 15_000,
  });

describe("round 1: the cycle and the poller", () => {
  it("a cycle with no session never publishes, even with a state that holds a publisher", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const first = await runCycle({ fetch: pds.fetch, session: await login(pds), now: NOW });
    expect(first.publish?.put.length).toBe(2);
    const other = new FakePds();
    const second = await runCycle({
      fetch: other.fetch,
      pdsUrl: "https://other.example",
      now: NOW,
      state: first.state,
    });
    expect(second.publish).toBeUndefined();
    expect(other.sent.filter((x) => x.body !== undefined)).toEqual([]);
  });

  it("a redirected listRepos is refused, not followed, and the cycle publishes nothing", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const session = await login(pds);
    pds.fault = (m) =>
      m.endsWith("listRepos")
        ? new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })
        : undefined;
    const r = await runCycle({ fetch: pds.fetch, session, now: NOW });
    expect(r.skipped).toBe("listing_incomplete");
    expect(pds.sent.filter((x) => x.method.endsWith("listRepos")).map((x) => x.redirect)).toEqual([
      "manual",
    ]);
    const p = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
    expect(p.errors.map((e) => e.message)).toEqual(["redirect_refused"]);
  });

  it("a 429 on page two of a read halts the poll, even after a malformed entry on page one", async () => {
    const pds = new FakePds();
    for (const did of [A, B, "did:plc:ccc"]) pds.claim(did, "r1", "topic:x", did);
    pds.fault = (m, u) => {
      if (!m.endsWith("listRecords") || u.searchParams.get("repo") !== B) return undefined;
      return u.searchParams.has("cursor")
        ? reply(429, {})
        : reply(200, { records: [{ uri: "x" }], cursor: "c2" });
    };
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
    expect(r.halted).toBe("rate_limited");
    expect(pds.sent.filter((x) => x.repo === "did:plc:ccc")).toEqual([]);
    expect(r.state.failures).toEqual({});
  });

  it("a listing halted before a repository keeps its saved failure and wait, records no skip, and reports it stale", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "a");
    const failure = { rev: "rev9", failures: 3, wait: 5 };
    const state: PollState = {
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      repos: { [B]: { rev: "rev1", records: [] } },
      failures: { [B]: failure },
    };
    pds.fault = (m, u) => {
      if (!m.endsWith("listRepos")) return undefined;
      return u.searchParams.has("cursor")
        ? reply(429, {})
        : reply(200, { repos: [{ did: A, rev: "rev1" }], cursor: "p2" });
    };
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID, state });
    expect(r.halted).toBe("rate_limited");
    expect(r.state.failures[B]).toEqual(failure);
    expect(r.stale).toContain(B);
    expect(r.errors.filter((e) => e.did === B)).toEqual([]);
  });

  it("a halted read does not decrement the wait of a later repository or report a skip for it", async () => {
    const pds = new FakePds();
    for (const did of [A, B]) pds.claim(did, "r1", "topic:x", did);
    const failure = { rev: `rev${pds.revs.get(B)}`, failures: 2, wait: 2 };
    const state: PollState = {
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      repos: {},
      failures: { [B]: failure },
    };
    pds.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(429, {}) : undefined;
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID, state });
    expect(r.state.failures[B]).toEqual(failure);
    expect(r.errors.filter((e) => e.did === B)).toEqual([]);
  });

  it("a stop signal is checked between listing pages, and a stopped poll always says halted: stopped", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "a");
    const stop = new AbortController();
    pds.fault = (m, u) => {
      if (!m.endsWith("listRepos")) return undefined;
      stop.abort();
      return u.searchParams.has("cursor")
        ? reply(200, { repos: [] })
        : reply(200, { repos: [{ did: A, rev: "rev1" }], cursor: "p2" });
    };
    const r = await pollRepos({
      fetch: pds.fetch,
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      signal: stop.signal,
    });
    expect(pds.count("listRepos")).toBe(1);
    expect(r.halted).toBe("stopped");
    const quiet = new FakePds();
    quiet.claim(A, "r1", "topic:x", "a");
    const first = await pollRepos({ fetch: quiet.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
    const late = new AbortController();
    quiet.fault = (m) => {
      if (m.endsWith("listRepos")) late.abort();
      return undefined;
    };
    const unchanged = await pollRepos({
      fetch: quiet.fetch,
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      state: first.state,
      signal: late.signal,
    });
    expect(unchanged.halted).toBe("stopped");
  });

  it("after a restart a stale repository's negation stays in force: the corrected value is not published as current", async () => {
    const pds = new FakePds();
    const wrong = pds.claim(A, "r1", "topic:x", "wrong");
    pds.claim(B, "r1", "topic:x", "right", {
      negates: { uri: `at://${A}/${CLAIM_NSID}/r1`, cid: wrong.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    const session = await login(pds);
    const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
    const latest = () =>
      (
        pds.repos.get(ME)?.get(`${VIEW_NSID}/s.topic:x`)?.value as {
          keys: { latest?: { value: string } }[];
        }
      ).keys[0]?.latest?.value;
    expect(latest()).toBe("right");
    pds.claim(B, "r2", "topic:y", "more");
    pds.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === B ? reply(500, {}) : undefined;
    const restarted = await runCycle({
      fetch: pds.fetch,
      session: await login(pds),
      now: NOW,
      state: { rejections: new Map(), poll: first.state.poll as PollState },
    });
    expect(restarted.stale).toEqual([B]);
    expect(latest()).not.toBe("wrong");
  });
});

describe("round 1: the state file", () => {
  const state: PollState = { pdsUrl: PDS, collection: CLAIM_NSID, repos: {}, failures: {} };
  const record = { uri: `at://${A}/${CLAIM_NSID}/r1`, cid: "bafyx", value: {} };

  it.each([
    ["a repo with no records", { repos: { [A]: { rev: "r" } } }],
    ["a repo set to null", { repos: { [A]: null } }],
    ["records that are not an array", { repos: { [A]: { rev: "r", records: "bad" } } }],
    [
      "a record with no cid",
      { repos: { [A]: { rev: "r", records: [{ uri: record.uri, value: {} }] } } },
    ],
    ["a record of another repository", { repos: { [B]: { rev: "r", records: [record] } } }],
    ["an empty rev", { repos: { [A]: { rev: "", records: [] } } }],
    ["a failure set to null", { failures: { [A]: null } }],
    ["a negative wait", { failures: { [A]: { rev: "r", failures: 1, wait: -1 } } }],
    ["a fractional count", { failures: { [A]: { rev: "r", failures: 1.5, wait: 0 } } }],
  ])("refuses a state file with %s", (_, part) => {
    const path = join(tempDir(), "state.json");
    writeFileSync(path, JSON.stringify({ ...state, ...part }));
    expect(() => loadState(path)).toThrow("state_unreadable");
  });

  it("accepts a well-formed state with records and failures", () => {
    const path = join(tempDir(), "state.json");
    const good = {
      ...state,
      repos: { [A]: { rev: "r", records: [record] } },
      failures: { [B]: { rev: "r2", failures: 1, wait: 0 } },
    };
    writeFileSync(path, JSON.stringify(good));
    expect(loadState(path)).toEqual(good);
  });

  it("a save that fails after its temporary file exists removes it, and a later save succeeds", () => {
    const dir = tempDir();
    const path = join(dir, "state.json");
    mkdirSync(path);
    writeFileSync(join(path, "x"), "x");
    expect(() => saveState(path, state)).toThrow();
    expect(readdirSync(dir)).toEqual(["state.json"]);
    rmSync(path, { recursive: true });
    saveState(path, state);
    expect(loadState(path)).toEqual(state);
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });

  it("npm run poll refuses a malformed state file with exit 2 before any request", () => {
    const path = join(tempDir(), "state.json");
    writeFileSync(path, JSON.stringify({ ...state, repos: { [A]: { rev: "r" } } }));
    const r = runTs("apps/almanac/run.ts", "http://127.0.0.1:1", "--state", path);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("state_unreadable");
  });
});

describe("round 1: the loop", () => {
  it("a rejected login (HTTP 401) stops the loop with login_rejected and no retry", async () => {
    const pds = new FakePds();
    pds.fault = (m) =>
      m.endsWith("createSession") ? reply(401, { error: "AuthenticationRequired" }) : undefined;
    const run = await loop(pds, 3);
    expect(run.result).toBe("login_rejected");
    expect(run.cycles.length).toBe(1);
    expect(run.waits).toEqual([]);
    expect(pds.count("createSession")).toBe(1);
  });

  it("a stop during login sends no listing", async () => {
    const pds = new FakePds();
    const stop = new AbortController();
    const run = await loop(pds, 3, {
      signal: stop.signal,
      login: (f) => {
        stop.abort();
        return createSession({ fetch: f, pdsUrl: PDS, identifier: ME, password: PASSWORD });
      },
    });
    expect(pds.count("listRepos")).toBe(0);
    expect(run.cycles.length).toBe(1);
  });

  it("a stop during a publish lets the write in flight finish, sends no further write, then ends the loop", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const stop = new AbortController();
    pds.fault = (m) => {
      if (m.endsWith("putRecord")) stop.abort();
      return undefined;
    };
    const run = await loop(pds, 3, { signal: stop.signal });
    expect(run.cycles.length).toBe(1);
    expect(run.cycles[0]?.result?.publish?.put.length).toBe(1);
    expect(pds.count("putRecord")).toBe(1);
    expect(run.waits).toEqual([]);
  });

  it("a stop during the sleep ends the loop without another cycle", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const stop = new AbortController();
    const run = await loop(pds, 3, {
      signal: stop.signal,
      sleep: (ms, signal) => {
        setTimeout(() => stop.abort(), 5);
        return sleepFor(ms, signal);
      },
    });
    expect(run.cycles.length).toBe(1);
  });

  it("a failed save is state_save_failed, the next cycle saves again, and a failed final save is the loop result", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    let fail = true;
    const saved: PollState[] = [];
    const run = await loop(pds, 2, {
      save: (s) => {
        if (fail) {
          fail = false;
          throw new Error("disk");
        }
        saved.push(s);
      },
    });
    expect(run.cycles.map((c) => c.code)).toEqual(["state_save_failed", undefined]);
    expect(saved.length).toBe(1);
    expect(run.result).toBeUndefined();
    const broken = await loop(pds, 1, {
      save: () => {
        throw new Error("disk");
      },
    });
    expect(broken.result).toBe("state_save_failed");
  });

  it("the log reports writes done, not planned: a 429 on the first put logs puts=0", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    pds.fault = (m) => (m.endsWith("putRecord") ? reply(429, {}) : undefined);
    const run = await loop(pds, 1);
    expect(run.cycles[0]?.code).toBe("rate_limited");
    expect(run.lines[0]).toContain(" puts=0 deletes=0 ");
  });

  it("a failure or 429 wait is never shorter than a long interval", async () => {
    const pds = new FakePds();
    pds.fault = (m) => (m.endsWith("listRepos") ? reply(429, {}) : undefined);
    const run = await loop(pds, 2, { intervalMs: 900_000 });
    expect(run.waits[0]).toBe(900_000);
  });

  it("the interval is measured on the monotonic clock: a wall-clock step back does not lengthen the wait", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    let wall = NOW;
    const run = await loop(pds, 2, {
      now: () => (wall -= 3_600_000),
      clock: () => 0,
      publish: false,
    });
    expect(run.waits[0]).toBe(60_000);
  });
});

describe("round 1: the rate limiter and sleep", () => {
  it("waits for the sleep before sending: a sleep not awaited would send at once", async () => {
    let open = () => {};
    const gate = new Promise<void>((ok) => (open = ok));
    let sent = 0;
    const limited = rateLimit(
      async () => {
        sent++;
        return reply(200, {});
      },
      5,
      () => 0,
      () => gate,
    );
    const both = Promise.all([limited("https://x.example/"), limited("https://x.example/")]);
    await new Promise((ok) => setTimeout(ok, 5));
    expect(sent).toBe(1);
    open();
    await both;
    expect(sent).toBe(2);
  });

  it("a stop is never blocked behind a limiter wait", async () => {
    const stop = new AbortController();
    const limited = rateLimit(
      async () => reply(200, {}),
      0.01,
      performance.now.bind(performance),
      sleepFor,
      stop.signal,
    );
    await limited("https://x.example/");
    const second = limited("https://x.example/");
    setTimeout(() => stop.abort(), 5);
    const t = performance.now();
    await expect(second).rejects.toThrow("stopped");
    expect(performance.now() - t).toBeLessThan(5_000);
  });

  it("sleepFor removes its abort listener after a normal timeout", async () => {
    const stop = new AbortController();
    await sleepFor(1, stop.signal);
    expect(getEventListeners(stop.signal, "abort").length).toBe(0);
  });
});

describe("round 1: the credential file", () => {
  const good =
    "ATP_IDENTIFIER=almanac.example\nATP_APP_PASSWORD=PlainFixturePassword\nATP_PDS_URL=https://pds.example\n";

  it("refuses a directory and a FIFO as not a regular file, without blocking", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    expect(readCredentials(dir)).toEqual({ ok: false, code: "env_not_a_file" });
    const fifo = join(dir, "pipe.env");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    expect(readCredentials(fifo)).toEqual({ ok: false, code: "env_not_a_file" });
  });

  it("refuses a symlink outside any git tree that points into one", () => {
    if (process.platform === "win32") return;
    const tree = tempDir();
    mkdirSync(join(tree, ".git"));
    const target = join(tree, "almanac.env");
    writeFileSync(target, good, { mode: 0o600 });
    const link = join(tempDir(), "link.env");
    execFileSync("ln", ["-s", target, link]);
    expect(readCredentials(link)).toEqual({ ok: false, code: "env_inside_git_tree" });
  });
});

describe("round 1: the seed writer", () => {
  const river = { subject: "topic:example-river", key: "length", value: "42 km" };
  const lake = { subject: "topic:example-lake", key: "depth", value: "3 m" };
  const rk = (x: { subject: string; key: string }) => seedRkey(x.subject, x.key);

  it("new seeds are written with createRecord, never putRecord", async () => {
    const pds = new FakePds();
    const r = await writeSeeds(pds.fetch, await login(pds), [river, lake], NOW);
    expect(r.created.length).toBe(2);
    expect([pds.count("createRecord"), pds.count("putRecord")]).toEqual([2, 0]);
  });

  it("refuses a seed whose rkey holds another subject or key, or not a claim, and writes nothing for it", async () => {
    const pds = new FakePds();
    const s = await login(pds);
    pds.claim(ME, rk(river), "topic:other", "hand", { key: "length" });
    pds.put(ME, CLAIM_NSID, rk(lake), { text: "not a claim" });
    const third = { subject: "tool:example", key: "k", value: "x" };
    const r = await writeSeeds(pds.fetch, s, [river, lake, third], NOW);
    expect(r.occupied).toEqual([rk(river), rk(lake)]);
    expect(r.created).toEqual([rk(third)]);
    expect(pds.count("putRecord")).toBe(0);
  });

  it("an existing seed record with the same subject and key but an invalid createdAt is rewritten", async () => {
    const pds = new FakePds();
    const s = await login(pds);
    pds.put(ME, CLAIM_NSID, rk(river), { $type: CLAIM_NSID, ...river, createdAt: "last tuesday" });
    const r = await writeSeeds(pds.fetch, s, [river], NOW);
    expect(r.replaced).toEqual([rk(river)]);
  });

  it("writeSeeds validates its own input and accepts no caller rkey", async () => {
    const pds = new FakePds();
    const r = await writeSeeds(pds.fetch, await login(pds), [{ ...river, rkey: "evil" }], NOW);
    expect(r.failed?.code).toBe("refused");
    expect(pds.count("createRecord")).toBe(0);
  });

  it("a record changed between read and write fails the CAS, and the failure names its rkey", async () => {
    const pds = new FakePds();
    const s = await login(pds);
    await writeSeeds(pds.fetch, s, [river], NOW);
    pds.fault = (m) => {
      if (m.endsWith("putRecord")) {
        pds.claim(ME, rk(river), river.subject, "changed elsewhere", { key: river.key });
        pds.fault = undefined;
      }
      return undefined;
    };
    const r = await writeSeeds(pds.fetch, s, [{ ...river, value: "43 km" }], NOW);
    expect(r.failed).toMatchObject({
      code: "swap_refused",
      name: "InvalidSwap",
      rkey: rk(river),
    });
    expect(describeFailure(r.failed as Failure)).toContain(rk(river));
  });
});

describe("round 1: argument parsing", () => {
  const spec = { values: ["--file", "--env"], switches: ["--dry-run"] };
  it.each([
    [
      ["--file", "a.json", "--dry-run"],
      { ok: true, flags: { "--file": "a.json", "--dry-run": "" } },
    ],
    [["--file"], { ok: false, reason: "--file needs a value" }],
    [["--file", "--dry-run"], { ok: false, reason: "--file needs a value" }],
    [["--file", "a", "--file", "b"], { ok: false, reason: "--file is given twice" }],
    [["--file", "a", "SECRETVALUE"], { ok: false, reason: "unexpected argument" }],
  ])("parseArgs %j", (argv, expected) => {
    expect(parseArgs(argv, spec)).toEqual(expected);
  });

  it("serve refuses an unexpected argument without echoing it, and an out-of-range interval or rate", () => {
    const echo = runTs(
      "apps/almanac/serve.ts",
      "--no-publish",
      "--pds",
      "http://127.0.0.1:1",
      "SECRETVALUE",
    );
    expect(echo.status).toBe(2);
    expect(echo.stderr).not.toContain("SECRETVALUE");
    for (const bad of [
      ["--interval", "100000"],
      ["--interval", "0.5"],
      ["--max-rps", "500"],
    ]) {
      const r = runTs(
        "apps/almanac/serve.ts",
        "--no-publish",
        "--pds",
        "http://127.0.0.1:1",
        ...bad,
      );
      expect(r.status, bad.join(" ")).toBe(2);
    }
  });
});

describe("round 2", () => {
  it.each([
    ["an empty rev", { repos: [{ did: A, rev: "" }] }, undefined],
    [
      "a record with an empty cid",
      undefined,
      { records: [{ uri: `at://${A}/${CLAIM_NSID}/r1`, cid: "", value: {} }] },
    ],
    [
      "a record with an invalid uri",
      undefined,
      { records: [{ uri: `at://${A}/x/`, cid: "bafyx", value: {} }] },
    ],
  ])("a poll that meets %s saves a state that loads again", async (_, listing, records) => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    pds.fault = (m) =>
      m.endsWith("listRepos") && listing !== undefined
        ? reply(200, listing)
        : m.endsWith("listRecords") && records !== undefined
          ? reply(200, records)
          : undefined;
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
    const path = join(tempDir(), "state.json");
    saveState(path, r.state);
    expect(loadState(path)).toEqual(r.state);
    expect(JSON.stringify(r.state)).not.toContain('"cid":""');
  });

  it.each([
    ["an entry whose did is not a DID", [{ did: "", rev: "rev1" }]],
    [
      "one DID listed twice with different revs",
      [
        { did: A, rev: "rev1" },
        { did: A, rev: "rev2" },
      ],
    ],
  ])("%s makes the listing incomplete: the published view is not deleted", async (_, repos) => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const session = await login(pds);
    const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
    expect(first.publish?.put.length).toBe(2);
    pds.fault = (m) => (m.endsWith("listRepos") ? reply(200, { repos }) : undefined);
    const next = await runCycle({ fetch: pds.fetch, session, now: NOW, state: first.state });
    expect(next.skipped).toBe("listing_incomplete");
    expect(pds.count("deleteRecord")).toBe(0);
  });

  it("a DID listed twice keeps its saved failure and backoff", async () => {
    const pds = new FakePds();
    const failure = { rev: "rev9", failures: 3, wait: 5 };
    const state: PollState = {
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      repos: {},
      failures: { [A]: failure },
    };
    pds.fault = (m) =>
      m.endsWith("listRepos")
        ? reply(200, {
            repos: [
              { did: A, rev: "rev1" },
              { did: A, rev: "rev2" },
            ],
          })
        : undefined;
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID, state });
    expect(r.state.failures[A]).toEqual(failure);
  });

  it("a poll that sees both a stop and a 429 says stopped", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const stop = new AbortController();
    pds.fault = (m) => {
      if (!m.endsWith("listRepos")) return undefined;
      stop.abort();
      return reply(429, {});
    };
    const r = await pollRepos({
      fetch: pds.fetch,
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      signal: stop.signal,
    });
    expect(r.halted).toBe("stopped");
  });

  it("a re-login to another PDS or account stops the loop with login_changed", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    let logins = 0;
    let expire = true;
    pds.fault = (m) => {
      if (m.endsWith("putRecord") && expire) {
        expire = false;
        return reply(401, {});
      }
      if (m.endsWith("refreshSession")) return reply(400, { error: "ExpiredToken" });
      return undefined;
    };
    const run = await loop(pds, 5, {
      login: (f) =>
        createSession({
          fetch: f,
          pdsUrl: ++logins === 1 ? PDS : "https://other.example",
          identifier: ME,
          password: PASSWORD,
        }),
    });
    expect(run.result).toBe("login_changed");
    expect(run.cycles.length).toBe(2);
  });

  it("refuses a record at the seed rkey whose $type is not a claim, even with the same subject and key", async () => {
    const pds = new FakePds();
    const s = await login(pds);
    const seed = { subject: "topic:example-river", key: "length", value: "42 km" };
    const rkey = seedRkey(seed.subject, seed.key);
    pds.put(ME, CLAIM_NSID, rkey, { $type: "pub.example.other", ...seed });
    const r = await writeSeeds(pds.fetch, s, [seed], NOW);
    expect(r.occupied).toEqual([rkey]);
    expect(pds.count("putRecord")).toBe(0);
  });

  it("a save whose temporary name already exists leaves that file alone", () => {
    const dir = tempDir();
    const path = join(dir, "state.json");
    const theirs = `${path}.${process.pid}.taken.tmp`;
    writeFileSync(theirs, "theirs");
    expect(() =>
      saveState(path, { pdsUrl: PDS, collection: CLAIM_NSID, repos: {}, failures: {} }, "taken"),
    ).toThrow();
    expect(readFileSync(theirs, "utf8")).toBe("theirs");
  });

  it("a short write fails the save, keeps the old state, and leaves no temporary file", () => {
    const dir = tempDir();
    const path = join(dir, "state.json");
    const old: PollState = { pdsUrl: PDS, collection: CLAIM_NSID, repos: {}, failures: {} };
    saveState(path, old);
    expect(() =>
      saveState(
        path,
        { ...old, failures: { [A]: { rev: "r", failures: 1, wait: 0 } } },
        "short",
        (fd, data) => writeSync(fd, (data as Buffer).subarray(0, 5)),
      ),
    ).toThrow();
    expect(loadState(path)).toEqual(old);
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });

  it("the rate cap sends no request after a stop that came during its wait", async () => {
    const stop = new AbortController();
    let sent = 0;
    const limited = rateLimit(
      async () => {
        sent++;
        return reply(200, {});
      },
      0.01,
      () => performance.now(),
      sleepFor,
      stop.signal,
    );
    await limited("https://x.example/");
    const second = limited("https://x.example/");
    setTimeout(() => stop.abort(), 5);
    await expect(second).rejects.toThrow();
    expect(sent).toBe(1);
  });

  it("a failed save is cleared when memory returns to what the disk holds; a clean stop then returns nothing", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    let calls = 0;
    const run = await loop(pds, 3, {
      publish: false,
      save: () => {
        if (++calls === 2) throw new Error("disk");
      },
      onCycleAt: (i) => {
        pds.fault =
          i === 1
            ? (m) =>
                m.endsWith("listRepos")
                  ? reply(200, { repos: [{ did: A, rev: "revX" }] })
                  : m.endsWith("listRecords")
                    ? reply(500, {})
                    : undefined
            : undefined;
      },
    });
    expect(run.cycles.map((c) => c.code)).toEqual([undefined, "state_save_failed", undefined]);
    expect(calls).toBe(2);
    expect(run.result).toBeUndefined();
  });

  it("state_save_failed takes precedence over another failure in the same cycle", async () => {
    const pds = new FakePds();
    pds.fault = (m) => (m.endsWith("listRepos") ? reply(500, {}) : undefined);
    const run = await loop(pds, 1, {
      save: () => {
        throw new Error("disk");
      },
    });
    expect(run.cycles[0]?.code).toBe("state_save_failed");
  });

  it("elapsed time comes from the monotonic clock: a wall-clock jump forward does not cut the wait", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    let wall = NOW;
    const run = await loop(pds, 2, {
      now: () => (wall += 3_600_000),
      clock: () => 0,
      publish: false,
    });
    expect(run.waits[0]).toBe(60_000);
  });

  it("an empty value for a path flag is a usage error", () => {
    expect(parseArgs(["--state", ""], { values: ["--state"], switches: [] })).toEqual({
      ok: false,
      reason: "--state needs a value",
    });
  });
});

describe("round 3", () => {
  const goodEnv = (url: string) =>
    `ATP_IDENTIFIER=${ME}\nATP_APP_PASSWORD=${PASSWORD}\nATP_PDS_URL=${url}\n`;

  it("a record with an empty CID fails the read of its repository: the view stays, the repo is stale, and a later good read repairs it", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const session = await login(pds);
    let state = (await runCycle({ fetch: pds.fetch, session, now: NOW })).state;
    pds.claim(A, "r2", "topic:y", "w");
    const broken = (m: string, u: URL) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A
        ? reply(200, { records: pds.records(A, CLAIM_NSID).map((r) => ({ ...r, cid: "" })) })
        : undefined;
    pds.fault = broken;
    const bad = await runCycle({ fetch: pds.fetch, session, now: NOW, state });
    expect(bad.stale).toEqual([A]);
    expect(pds.count("deleteRecord")).toBe(0);
    expect(bad.state.poll?.repos[A]?.rev).toBe(state.poll?.repos[A]?.rev);
    expect(bad.state.poll?.failures[A]?.failures).toBe(1);
    pds.fault = undefined;
    state = bad.state;
    for (let i = 0; i < 2; i++)
      state = (await runCycle({ fetch: pds.fetch, session, now: NOW, state })).state;
    expect(state.poll?.repos[A]?.rev).toBe(`rev${pds.revs.get(A)}`);
    expect(pds.repos.get(ME)?.has(`${VIEW_NSID}/s.topic:y`)).toBe(true);
  });

  it.each([
    ["an empty CID", (r: { cid: string }) => ({ ...r, cid: "" })],
    [
      "a URI in another collection",
      (r: { uri: string }) => ({ ...r, uri: r.uri.replace(CLAIM_NSID, "pub.example.other") }),
    ],
  ])(
    "a negation listed with %s still holds: its target is not republished as current",
    async (_, spoil) => {
      const pds = new FakePds();
      const wrong = pds.claim(A, "r1", "topic:x", "wrong");
      pds.claim(B, "r1", "topic:x", "right", {
        negates: { uri: `at://${A}/${CLAIM_NSID}/r1`, cid: wrong.cid },
        createdAt: "2026-01-02T00:00:00Z",
      });
      const session = await login(pds);
      const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
      pds.claim(B, "r2", "topic:y", "more");
      pds.fault = (m, u) =>
        m.endsWith("listRecords") && u.searchParams.get("repo") === B
          ? reply(200, { records: pds.records(B, CLAIM_NSID).map((r) => spoil(r)) })
          : undefined;
      const next = await runCycle({ fetch: pds.fetch, session, now: NOW, state: first.state });
      expect(next.stale).toEqual([B]);
      const view = pds.repos.get(ME)?.get(`${VIEW_NSID}/s.topic:x`)?.value as {
        keys: { latest?: { value: string } }[];
      };
      expect(view.keys[0]?.latest?.value).not.toBe("wrong");
    },
  );

  it("an empty rev keeps the repository's failure and wait and its old snapshot", async () => {
    const pds = new FakePds();
    const failure = { rev: "rev9", failures: 3, wait: 5 };
    const snap = { rev: "rev1", records: [] };
    const state: PollState = {
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      repos: { [A]: snap },
      failures: { [A]: failure },
    };
    pds.fault = (m) =>
      m.endsWith("listRepos") ? reply(200, { repos: [{ did: A, rev: "" }] }) : undefined;
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID, state });
    expect([r.state.failures[A], r.state.repos[A], r.stale]).toEqual([failure, snap, [A]]);
  });

  it("a stop while a read waits in the rate cap is not a repository failure", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "a");
    const prior = { rev: "revOld", failures: 2, wait: 0 };
    const state: PollState = {
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      repos: {},
      failures: { [A]: prior },
    };
    const stop = new AbortController();
    const fetch = rateLimit(pds.fetch, 0.01, () => performance.now(), sleepFor, stop.signal);
    setTimeout(() => stop.abort(), 20);
    const r = await pollRepos({
      fetch,
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      state,
      signal: stop.signal,
    });
    expect(r.halted).toBe("stopped");
    expect(r.state.failures).toEqual({ [A]: prior });
    expect(r.errors.filter((e) => e.stage === "listRecords")).toEqual([]);
  });

  it("a re-login whose credential file names another PDS sends nothing to it and stops with login_changed", async () => {
    const a = new FakePds();
    a.claim(A, "r1", "topic:x", "v");
    const b = new FakePds();
    const env = join(tempDir(), "almanac.env");
    writeFileSync(env, goodEnv(PDS), { mode: 0o600 });
    let expire = true;
    a.fault = (m) => {
      if (m.endsWith("putRecord") && expire) {
        expire = false;
        writeFileSync(env, goodEnv("https://other.example"), { mode: 0o600 });
        return reply(401, {});
      }
      return m.endsWith("refreshSession") ? reply(400, { error: "ExpiredToken" }) : undefined;
    };
    const both: HttpLike = (url, init) =>
      new URL(url).host === "pds.example" ? a.fetch(url, init) : b.fetch(url, init);
    const run = await loop(a, 5, { fetch: both, login: credentialLogin(env) });
    expect(run.result).toBe("login_changed");
    expect(b.sent).toEqual([]);
  });

  it("a re-login to the same PDS that returns another DID stops with login_changed", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    let expire = true;
    pds.fault = (m) => {
      if (m.endsWith("putRecord") && expire) {
        expire = false;
        pds.did = "did:plc:someoneelse";
        return reply(401, {});
      }
      return m.endsWith("refreshSession") ? reply(400, { error: "ExpiredToken" }) : undefined;
    };
    const run = await loop(pds, 5, {
      login: (f) =>
        createSession({ fetch: f, pdsUrl: PDS, identifier: "almanac.example", password: PASSWORD }),
    });
    expect(run.result).toBe("login_changed");
  });

  it("a request that never answers is a fixed timeout failure after the deadline, and the loop logs in again", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    let hang = true;
    const fetch: HttpLike = (url, init) => {
      if (url.endsWith("refreshSession")) return new Promise(() => {});
      if (url.endsWith("putRecord") && hang) {
        hang = false;
        return Promise.resolve(reply(401, {}));
      }
      return pds.fetch(url, init);
    };
    const run = await loop(pds, 2, {
      fetch,
      login: (f) =>
        createSession({
          fetch: f,
          pdsUrl: PDS,
          identifier: ME,
          password: PASSWORD,
          deadlineMs: 20,
        }),
    });
    const failed = run.cycles[0]?.result?.publish?.failed[0];
    expect(failed?.reason).toBe("refresh_timeout");
    expect(run.cycles[1]?.code).toBeUndefined();
    expect(pds.count("createSession")).toBe(2);
  });

  it("a read that never answers is the fixed poll error timeout", async () => {
    const r = await pollRepos({
      fetch: () => new Promise(() => {}),
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      deadlineMs: 10,
    });
    expect(r.errors.map((e) => e.message)).toEqual(["timeout"]);
  });

  it.each([
    ["repos as an array", { repos: [] }],
    ["an empty pdsUrl", { pdsUrl: "" }],
    ["failures as an array", { failures: [] }],
    [
      "a wait above the maximum backoff",
      { failures: { [A]: { rev: "r", failures: 1, wait: 33 } } },
    ],
    [
      "a failure count above its bound",
      { failures: { [A]: { rev: "r", failures: MAX_FAILURES + 1, wait: 0 } } },
    ],
  ])("refuses a state file with %s", (_, part) => {
    const path = join(tempDir(), "state.json");
    writeFileSync(
      path,
      JSON.stringify({ pdsUrl: PDS, collection: CLAIM_NSID, repos: {}, failures: {}, ...part }),
    );
    expect(() => loadState(path)).toThrow("state_unreadable");
  });

  it("the failure count stops at its bound, so a saved state always loads", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const state: PollState = {
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      repos: {},
      failures: { [A]: { rev: `rev${pds.revs.get(A)}`, failures: MAX_FAILURES, wait: 0 } },
    };
    pds.fault = (m) => (m.endsWith("listRecords") ? reply(500, {}) : undefined);
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID, state });
    const path = join(tempDir(), "state.json");
    saveState(path, r.state);
    expect(loadState(path)?.failures[A]?.failures).toBe(MAX_FAILURES);
  });

  it("a poll state that cannot be serialized is state_save_failed, not a crash", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    pds.fault = (m) =>
      m.endsWith("listRecords")
        ? reply(200, {
            records: pds.records(A, CLAIM_NSID).map((r) => ({ ...r, value: { n: 1 } })),
          })
        : undefined;
    const original = JSON.stringify;
    let run: Run | undefined;
    try {
      JSON.stringify = ((v: unknown, ...rest: never[]) => {
        if (typeof v === "object" && v !== null && "failures" in v) throw new RangeError("too big");
        return original(v, ...rest);
      }) as typeof JSON.stringify;
      run = await loop(pds, 1, { publish: false });
    } finally {
      JSON.stringify = original;
    }
    expect(run?.cycles[0]?.code).toBe("state_save_failed");
  });

  it("a thrown cycle is not hidden by a 429 seen in the same cycle", async () => {
    const pds = new FakePds();
    pds.fault = (m) => {
      if (!m.endsWith("listRepos")) return undefined;
      const res = reply(429, {});
      Object.defineProperty(res, "type", {
        get() {
          throw new Error("broken response");
        },
      });
      return res;
    };
    const run = await loop(pds, 1, { publish: false });
    expect(run.cycles[0]?.code).toBe("cycle_threw");
  });

  it("the rate cap survives a rejected sleep: the next caller proceeds", async () => {
    let first = true;
    let sent = 0;
    const limited = rateLimit(
      async () => {
        sent++;
        return reply(200, {});
      },
      5,
      () => 0,
      async () => {
        if (first) {
          first = false;
          throw new Error("sleep failed");
        }
      },
    );
    await limited("https://x.example/");
    await expect(limited("https://x.example/")).rejects.toThrow("sleep failed");
    await limited("https://x.example/");
    expect(sent).toBe(2);
  });

  it.each([
    ["another PDS", { pdsUrl: "https://other.example" }],
    ["another collection", { collection: "pub.example.other" }],
  ])("a saved snapshot for %s is not primed into the reader", async (_, part) => {
    const poll: PollState = {
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      repos: {
        [A]: {
          rev: "rev1",
          records: [
            {
              uri: `at://${A}/${CLAIM_NSID}/r1`,
              cid: "bafyghost",
              value: {
                $type: CLAIM_NSID,
                subject: "topic:ghost",
                key: "k",
                value: "g",
                createdAt: "2026-01-01T00:00:00Z",
              },
            },
          ],
        },
      },
      failures: {},
      ...part,
    };
    const pds = new FakePds();
    pds.claim(A, "r2", "topic:other", "o");
    pds.fault = (m) => (m.endsWith("listRecords") ? reply(500, {}) : undefined);
    const r = await runCycle({
      fetch: pds.fetch,
      pdsUrl: PDS,
      now: NOW,
      state: { rejections: new Map(), poll },
    });
    expect(r.stale).toEqual([A]);
    expect(r.planned?.put.map((w) => w.rkey)).not.toContain("s.topic:ghost");
  });

  it("serve exits 0 only when the loop returns nothing", () => {
    expect(
      [undefined, "state_save_failed", "login_rejected", "login_changed"].map(exitCode),
    ).toEqual([0, 1, 1, 1]);
  });
});

describe("round 4", () => {
  const stalled = (status: number) =>
    new Response(new ReadableStream({ start() {} }), {
      status,
      headers: { "content-type": "application/json" },
    });
  const quick = async (fetch: HttpLike) => {
    const s = await createSession({
      fetch,
      pdsUrl: PDS,
      identifier: ME,
      password: PASSWORD,
      deadlineMs: 20,
    });
    if (!s.ok) throw new Error(s.message);
    return s.session;
  };
  const viewOf = (pds: FakePds, subject: string) =>
    pds.repos.get(ME)?.get(`${VIEW_NSID}/${subject}`)?.value as
      { keys: { latest?: { value: string } }[] } | undefined;
  const hold = (pds: FakePds, method: string) => {
    const held: [string, RequestInit | undefined][] = [];
    let armed = false;
    const fetch: HttpLike = (url, init) => {
      if (armed && url.endsWith(method)) {
        armed = false;
        held.push([url, init]);
        return new Promise(() => {});
      }
      return pds.fetch(url, init);
    };
    return { fetch, held, arm: () => (armed = true) };
  };

  it("a delete that timed out cannot commit late over a view rewritten since; the next cycle writes nothing", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const h = hold(pds, "deleteRecord");
    const session = await quick(h.fetch);
    let state = (await runCycle({ fetch: h.fetch, session, now: NOW })).state;
    pds.repos.get(A)?.delete(`${CLAIM_NSID}/r1`);
    pds.revs.set(A, 900);
    h.arm();
    state = (await runCycle({ fetch: h.fetch, session, now: NOW, state })).state;
    expect(h.held.length).toBe(1);
    pds.claim(A, "r2", "topic:x", "back");
    state = (await runCycle({ fetch: h.fetch, session, now: NOW, state })).state;
    expect(viewOf(pds, "s.topic:x")?.keys[0]?.latest?.value).toBe("back");
    const [url, init] = h.held[0] as [string, RequestInit];
    expect((await pds.fetch(url, init)).status).toBe(400);
    expect(viewOf(pds, "s.topic:x")?.keys[0]?.latest?.value).toBe("back");
    const quiet = await runCycle({ fetch: h.fetch, session, now: NOW, state });
    expect(quiet.publish?.writes).toEqual({ put: [], delete: [] });
  });

  it("a late put carries the cid it saw, so it cannot overwrite newer content", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v1");
    const h = hold(pds, "putRecord");
    const session = await quick(h.fetch);
    let state = (await runCycle({ fetch: h.fetch, session, now: NOW })).state;
    pds.claim(A, "r1", "topic:x", "v2");
    h.arm();
    state = (await runCycle({ fetch: h.fetch, session, now: NOW, state })).state;
    pds.claim(A, "r1", "topic:x", "v3");
    await runCycle({ fetch: h.fetch, session, now: NOW, state });
    expect(viewOf(pds, "s.topic:x")?.keys[0]?.latest?.value).toBe("v3");
    const [url, init] = h.held[0] as [string, RequestInit];
    const late = await pds.fetch(url, init);
    expect(late.status).toBe(400);
    expect(viewOf(pds, "s.topic:x")?.keys[0]?.latest?.value).toBe("v3");
  });

  it("a view removed from the PDS behind the publisher's back is restored on the next cycle", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const session = await login(pds);
    const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
    pds.repos.get(ME)?.delete(`${VIEW_NSID}/s.topic:x`);
    const next = await runCycle({ fetch: pds.fetch, session, now: NOW, state: first.state });
    expect(next.publish?.put).toEqual(["s.topic:x"]);
    expect(viewOf(pds, "s.topic:x")?.keys[0]?.latest?.value).toBe("v");
  });

  it("every write is conditional: a new rkey must not exist, a replaced or deleted one must hold the listed cid", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    pds.claim(B, "r1", "topic:y", "w");
    const session = await login(pds);
    const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
    const puts = () => pds.sent.filter((x) => x.method.endsWith("putRecord"));
    expect(puts().every((x) => x.body?.swapRecord === null)).toBe(true);
    const cid = pds.repos.get(ME)?.get(`${VIEW_NSID}/s.topic:x`)?.cid;
    const ycid = pds.repos.get(ME)?.get(`${VIEW_NSID}/s.topic:y`)?.cid;
    pds.claim(A, "r1", "topic:x", "v2");
    pds.repos.get(B)?.delete(`${CLAIM_NSID}/r1`);
    pds.revs.set(B, 999);
    pds.sent.length = 0;
    await runCycle({ fetch: pds.fetch, session, now: NOW, state: first.state });
    expect(puts().find((x) => x.body?.rkey === "s.topic:x")?.body?.swapRecord).toBe(cid);
    const del = pds.sent.find((x) => x.method.endsWith("deleteRecord"));
    expect(del?.body?.swapRecord).toBe(ycid);
  });

  it("a 401 on login whose body stalls is still login_rejected, and the loop stops", async () => {
    const pds = new FakePds();
    const fetch: HttpLike = (url, init) =>
      url.endsWith("createSession") ? Promise.resolve(stalled(401)) : pds.fetch(url, init);
    const run = await loop(pds, 3, {
      fetch,
      login: (f) =>
        createSession({
          fetch: f,
          pdsUrl: PDS,
          identifier: ME,
          password: PASSWORD,
          deadlineMs: 20,
        }),
    });
    expect(run.result).toBe("login_rejected");
  });

  it("a 429 on a write whose body stalls stops the batch", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const fetch: HttpLike = (url, init) =>
      url.endsWith("putRecord") ? Promise.resolve(stalled(429)) : pds.fetch(url, init);
    const session = await quick(fetch);
    const r = await runCycle({ fetch, session, now: NOW });
    expect(r.publish?.failed.map((f) => f.status)).toEqual([429]);
    expect(r.publish?.pending.length).toBe(1);
  });

  it("a 429 on a read whose body stalls halts the poll", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const fetch: HttpLike = (url, init) =>
      url.includes("listRecords") ? Promise.resolve(stalled(429)) : pds.fetch(url, init);
    const r = await pollRepos({ fetch, pdsUrl: PDS, collection: CLAIM_NSID, deadlineMs: 20 });
    expect(r.halted).toBe("rate_limited");
  });

  it("a record with a legal 512-character key is a valid envelope: the read succeeds and a withdrawn negation stops counting", async () => {
    const pds = new FakePds();
    const wrong = pds.claim(A, "r1", "topic:x", "first");
    pds.claim(B, "r1", "topic:x", "second", {
      negates: { uri: `at://${A}/${CLAIM_NSID}/r1`, cid: wrong.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    const session = await login(pds);
    const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
    expect(viewOf(pds, "s.topic:x")?.keys[0]?.latest?.value).toBe("second");
    pds.repos.get(B)?.delete(`${CLAIM_NSID}/r1`);
    pds.claim(B, "k".repeat(512), "topic:z", "long key");
    const next = await runCycle({ fetch: pds.fetch, session, now: NOW, state: first.state });
    expect(next.stale).toEqual([]);
    expect(viewOf(pds, "s.topic:x")?.keys[0]?.latest?.value).toBe("first");
  });

  it("a page with one valid and one unusable entry fails the whole read and adds no record", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    pds.fault = (m) =>
      m.endsWith("listRecords")
        ? reply(200, {
            records: [
              ...pds.records(A, CLAIM_NSID),
              { uri: `at://${A}/${CLAIM_NSID}/r2`, cid: "", value: {} },
            ],
          })
        : undefined;
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
    expect([r.records, r.stale, r.state.repos]).toEqual([[], [A], {}]);
  });

  it("a state file that parses but cannot be serialized again is refused", () => {
    const path = join(tempDir(), "state.json");
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    writeFileSync(
      path,
      `{"pdsUrl":"${PDS}","collection":"${CLAIM_NSID}","failures":{},"repos":{"${A}":{"rev":"r","records":[{"uri":"at://${A}/${CLAIM_NSID}/r1","cid":"bafyx","value":${deep}}]}}}`,
    );
    expect(() => loadState(path)).toThrow("state_unreadable");
  });

  it("an initial poll state that cannot be serialized does not crash the loop", async () => {
    const pds = new FakePds();
    const poll = {
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      repos: {},
      failures: {},
      toJSON() {
        throw new Error("no");
      },
    } as PollState;
    const run = await loop(pds, 1, { publish: false, poll, save: () => {} });
    expect(run.cycles.length).toBe(1);
  });

  it("a login by DID that returns another DID stops the loop with login_changed", async () => {
    const pds = new FakePds();
    pds.did = "did:plc:someoneelse";
    const run = await loop(pds, 3);
    expect(run.result).toBe("login_changed");
  });

  it("a waiter that did not start the refresh is also released when the refresh times out", async () => {
    const pds = new FakePds();
    let first = true;
    const fetch: HttpLike = (url, init) => {
      if (url.endsWith("refreshSession")) return new Promise(() => {});
      if (url.endsWith("putRecord") && first) {
        first = false;
        return Promise.resolve(reply(401, {}));
      }
      return pds.fetch(url, init);
    };
    const session = await quick(fetch);
    const starter = refreshSession(session, fetch);
    const waiter = call(session, fetch, "com.atproto.repo.putRecord", { repo: ME });
    expect(await starter).toEqual({ code: "refresh_timeout" });
    const b = await waiter;
    expect(!b.ok && b.failure.code).toBe("session_expired");
    expect(pds.count("putRecord")).toBe(0);
  });

  it("refuses an empty collection up front", async () => {
    await expect(
      pollRepos({ fetch: new FakePds().fetch, pdsUrl: PDS, collection: "" }),
    ).rejects.toThrow();
  });
});

describe("round 4: the CLIs against a loopback server", () => {
  const serveOver = async (pds: FakePds) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const body = Buffer.concat(chunks).toString();
        const r = await pds.fetch(`${PDS}${req.url}`, {
          method: req.method ?? "GET",
          headers: req.headers as Record<string, string>,
          ...(body === "" ? {} : { body }),
        });
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(await r.text());
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const runAsync = (file: string, ...args: string[]) =>
    new Promise<{ status: number | null; stdout: string }>((ok) => {
      const child = spawn(process.execPath, ["--import", "tsx", file, ...args], { cwd: root });
      let stdout = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      child.on("exit", (status) => {
        clearTimeout(timer);
        ok({ status, stdout });
      });
    });

  it("serve exits 1 when its login is rejected", async () => {
    const pds = new FakePds();
    pds.fault = (m) =>
      m.endsWith("createSession") ? reply(401, { error: "AuthenticationRequired" }) : undefined;
    const { server, url } = await serveOver(pds);
    try {
      const env = join(tempDir(), "almanac.env");
      writeFileSync(
        env,
        `ATP_IDENTIFIER=${ME}\nATP_APP_PASSWORD=${PASSWORD}\nATP_PDS_URL=${url}\n`,
        { mode: 0o600 },
      );
      const r = await runAsync(
        "apps/almanac/serve.ts",
        "--env",
        env,
        "--state",
        join(tempDir(), "state.json"),
      );
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("stopped login_rejected");
    } finally {
      server.close();
    }
  });

  it("npm run poll primes its reader from the saved snapshot, so a stale repository's negation holds", async () => {
    const pds = new FakePds();
    const wrong = pds.claim(A, "r1", "topic:x", "wrong");
    pds.claim(B, "r1", "topic:x", "right", {
      negates: { uri: `at://${A}/${CLAIM_NSID}/r1`, cid: wrong.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    const { server, url } = await serveOver(pds);
    try {
      const statePath = join(tempDir(), "state.json");
      expect((await runAsync("apps/almanac/run.ts", url, "--state", statePath)).status).toBe(0);
      pds.claim(B, "r2", "topic:y", "more");
      pds.fault = (m, u) =>
        m.endsWith("listRecords") && u.searchParams.get("repo") === B ? reply(500, {}) : undefined;
      const r = await runAsync("apps/almanac/run.ts", url, "--state", statePath);
      const line = r.stdout.split("\n").find((l) => l.startsWith("s.topic:x\t")) ?? "";
      expect(line).not.toBe("");
      expect(JSON.parse(line.split("\t")[1] as string).keys[0].latest?.value).not.toBe("wrong");
    } finally {
      server.close();
    }
  });
});

describe("round 4: Neon", () => {
  it("a TID-keyed record in a repository whose did:web makes the URI longer than 512 bytes reads fine", async () => {
    const pds = new FakePds();
    const long = `did:web:${"a".repeat(480)}.example`;
    pds.claim(long, "3kabcdefghijk", "topic:x", "v");
    const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
    expect([r.stale, r.fresh]).toEqual([[], [long]]);
    expect(r.records.length).toBe(1);
  });

  it("the deadline aborts the signal that reaches the injected fetch", async () => {
    let aborted = false;
    const r = await pollRepos({
      fetch: (_, init) =>
        new Promise((done) =>
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            done(new Response("{}"));
          }),
        ),
      pdsUrl: PDS,
      collection: CLAIM_NSID,
      deadlineMs: 10,
    });
    expect(aborted).toBe(true);
    expect(r.errors.map((e) => e.message)).toEqual(["timeout"]);
  });

  it.each([
    ["a failure count of 0", { failures: { [A]: { rev: "r", failures: 0, wait: 0 } } }],
    ["a repos key that is not a DID", { repos: { nope: { rev: "r", records: [] } } }],
    [
      "a failures key that is not a DID",
      { failures: { nope: { rev: "r", failures: 1, wait: 0 } } },
    ],
  ])("refuses a state file with %s", (_, part) => {
    const path = join(tempDir(), "state.json");
    writeFileSync(
      path,
      JSON.stringify({ pdsUrl: PDS, collection: CLAIM_NSID, repos: {}, failures: {}, ...part }),
    );
    expect(() => loadState(path)).toThrow("state_unreadable");
  });
});

describe("round 5", () => {
  const latest = (pds: FakePds, rkey: string) =>
    (
      pds.repos.get(ME)?.get(`${VIEW_NSID}/${rkey}`)?.value as
        { keys: { latest?: { value: string } }[] } | undefined
    )?.keys[0]?.latest?.value;

  it("a publisher at its record bound can always list what it published: a second reconcile writes nothing", async () => {
    const pds = new FakePds();
    const session = await login(pds);
    const bounds = { recordBytes: 53_000, envelopeBytes: 2_048, pageBytes: 4_000_000, records: 90 };
    const listing = listingFor(bounds);
    expect(listing.pageLimit * (bounds.recordBytes + bounds.envelopeBytes)).toBeLessThanOrEqual(
      bounds.pageBytes,
    );
    expect(listing.maxRecordsPerRepo).toBeGreaterThan(bounds.records);
    const big = encodeRecord({
      $type: VIEW_NSID,
      pad: Array.from({ length: 13 }, () => "x".repeat(4000)),
    });
    expect(big.length).toBeLessThanOrEqual(bounds.recordBytes);
    const next = new Map(Array.from({ length: 90 }, (_, i) => [`v${i}`, big]));
    const p = new Publisher(session, VIEW_NSID, bounds);
    expect((await p.reconcile(pds.fetch, next)).put.length).toBe(90);
    const again = await p.reconcile(pds.fetch, next);
    expect([again.refused, again.writes]).toEqual([undefined, { put: [], delete: [] }]);
    const more = new Map([...next, ["v90", big]]);
    expect((await p.reconcile(pds.fetch, more)).refused?.code).toBe("refused");
  });

  it("the almanac publishes at most its subject cap and counts the rest in subjectsTruncated", () => {
    const views = ["topic:a", "topic:b", "topic:c"].map((subject) => ({
      subject,
      aliasing: false,
      keys: [{ key: "k", claims: [], keepAll: [], conflict: false }],
    })) as unknown as SubjectView[];
    const r = buildViewRecords(views, undefined, MAX_RECORD_BYTES, 2);
    expect([...r.records.keys()]).toEqual(["index", "s.topic:a", "s.topic:b"]);
    expect(JSON.parse(r.records.get("index") as string).subjectsTruncated).toBe(1);
    expect(PUBLISH_BOUNDS.records - 1).toBe(MAX_SUBJECTS);
  });

  it("an InvalidSwap on one key skips that key; the other writes still go through and the log names it", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    pds.claim(B, "r1", "topic:y", "w");
    const fetch: HttpLike = async (url, init) => {
      const body =
        init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { rkey?: string });
      if (url.endsWith("putRecord") && body.rkey === "index") {
        return reply(400, { error: "InvalidSwap" });
      }
      return pds.fetch(url, init);
    };
    const run = await loop(pds, 1, { fetch });
    const p = run.cycles[0]?.result?.publish;
    expect(p?.put).toEqual(["s.topic:x", "s.topic:y"]);
    expect(p?.failed.map((f) => [f.rkey, f.name])).toEqual([["index", "InvalidSwap"]]);
    expect(run.cycles[0]?.code).toBe("swap_refused");
    expect(run.lines[0]).toContain(" failed=index");
  });

  it("a 5xx on one write still stops the batch", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const fetch: HttpLike = (url, init) =>
      url.endsWith("putRecord")
        ? Promise.resolve(reply(503, { error: "Unavailable" }))
        : pds.fetch(url, init);
    const r = await runCycle({ fetch, session: await login(pds), now: NOW });
    expect([r.publish?.failed.length, r.publish?.pending.length]).toEqual([1, 1]);
  });

  it("a negation listed with a malformed non-empty CID fails the read: the negation holds, and a later good read repairs it", async () => {
    const pds = new FakePds();
    const wrong = pds.claim(A, "r1", "topic:x", "wrong");
    pds.claim(B, "r1", "topic:x", "right", {
      negates: { uri: `at://${A}/${CLAIM_NSID}/r1`, cid: wrong.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    const session = await login(pds);
    let state = (await runCycle({ fetch: pds.fetch, session, now: NOW })).state;
    pds.claim(B, "r2", "topic:y", "unrelated");
    pds.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === B
        ? reply(200, {
            records: pds
              .records(B, CLAIM_NSID)
              .map((r) => (r.uri.endsWith("/r1") ? { ...r, cid: "not-a-cid" } : r)),
          })
        : undefined;
    const bad = await runCycle({ fetch: pds.fetch, session, now: NOW, state });
    expect(bad.stale).toEqual([B]);
    expect(latest(pds, "s.topic:x")).not.toBe("wrong");
    pds.fault = undefined;
    state = bad.state;
    for (let i = 0; i < 2; i++)
      state = (await runCycle({ fetch: pds.fetch, session, now: NOW, state })).state;
    expect(state.poll?.repos[B]?.rev).toBe(`rev${pds.revs.get(B)}`);
    expect(pds.repos.get(ME)?.has(`${VIEW_NSID}/s.topic:y`)).toBe(true);
    expect(latest(pds, "s.topic:x")).toBe("right");
  });

  it("a stop during the publisher's own listing sends no write", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const session = await login(pds);
    const stop = new AbortController();
    const fetch: HttpLike = (url, init) => {
      if (url.includes("listRecords") && url.includes(VIEW_NSID)) stop.abort();
      return pds.fetch(url, init);
    };
    await runCycle({ fetch, session, now: NOW, signal: stop.signal });
    expect(pds.count("putRecord") + pds.count("deleteRecord")).toBe(0);
  });

  it("a stop between two writes sends no further write", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const session = await login(pds);
    const stop = new AbortController();
    const fetch: HttpLike = async (url, init) => {
      const r = await pds.fetch(url, init);
      if (url.endsWith("putRecord")) stop.abort();
      return r;
    };
    await runCycle({ fetch, session, now: NOW, signal: stop.signal });
    expect(pds.count("putRecord")).toBe(1);
  });
});

describe("round 5: npm run poll", () => {
  it("a state that cannot be saved is state_save_failed and exit 1, not a crash", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    pds.fault = (m) =>
      m.endsWith("listRecords")
        ? new Response(
            `{"records":[{"uri":"at://${A}/${CLAIM_NSID}/r1","cid":"bafyreideep","value":${deep}}]}`,
            { status: 200 },
          )
        : undefined;
    const server = createServer((req, res) => {
      void pds.fetch(`${PDS}${req.url}`).then(async (r) => {
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(await r.text());
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const statePath = join(tempDir(), "missing", "state.json");
      const r = await new Promise<{ status: number | null; stderr: string }>((ok) => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "apps/almanac/run.ts", url, "--state", statePath],
          { cwd: root },
        );
        let stderr = "";
        child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
        child.on("exit", (status) => ok({ status, stderr }));
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("state_save_failed");
      expect(r.stderr).not.toContain("RangeError");
    } finally {
      server.close();
    }
  });
});

describe("round 5: a key the PDS refuses to change", () => {
  const refuseIndex =
    (pds: FakePds, also?: (url: string) => Response | undefined): HttpLike =>
    async (url, init) => {
      const body =
        init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { rkey?: string });
      if (url.endsWith("putRecord") && body.rkey === "index")
        return reply(400, { error: "InvalidSwap" });
      return also?.(url) ?? pds.fetch(url, init);
    };

  it("an index that always answers InvalidSwap keeps the normal interval; other views update each cycle; the line names it", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v1");
    const run = await loop(pds, 3, {
      fetch: refuseIndex(pds),
      onCycleAt: (i) => void pds.claim(A, "r1", "topic:x", `v${i + 1}`),
    });
    expect(run.cycles.map((c) => c.code)).toEqual(["swap_refused", "swap_refused", "swap_refused"]);
    expect(run.waits).toEqual([60_000, 60_000]);
    expect(run.cycles.map((c) => c.result?.publish?.put)).toEqual([
      ["s.topic:x"],
      ["s.topic:x"],
      ["s.topic:x"],
    ]);
    for (const line of run.lines) expect(line).toContain(" cycle swap_refused ");
    for (const line of run.lines) expect(line).toContain(" failed=index");
  });

  it("an InvalidSwap and a 5xx in one cycle back off as usual", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const run = await loop(pds, 2, {
      fetch: refuseIndex(pds, (url) =>
        url.endsWith("putRecord") ? reply(503, { error: "Unavailable" }) : undefined,
      ),
    });
    expect(run.cycles[0]?.result?.publish?.failed.map((f) => f.name)).toEqual([
      "InvalidSwap",
      "Unavailable",
    ]);
    expect(run.cycles[0]?.code).toBe("publish_failed");
    expect(run.waits[0]).toBe(120_000);
  });
});

describe("round 5: Neon", () => {
  it("a listed value that cannot be serialized fails that repository's read; the state still saves and other repositories publish", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    pds.claim(B, "r1", "topic:y", "w");
    const deep = "[".repeat(20_000) + "]".repeat(20_000);
    pds.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === B
        ? new Response(
            `{"records":[{"uri":"at://${B}/${CLAIM_NSID}/r1","cid":"bafyreideep","value":${deep}}]}`,
            { status: 200 },
          )
        : undefined;
    const r = await runCycle({ fetch: pds.fetch, session: await login(pds), now: NOW });
    expect(r.stale).toEqual([B]);
    expect(r.state.poll?.failures[B]?.failures).toBe(1);
    const path = join(tempDir(), "state.json");
    saveState(path, r.state.poll as PollState);
    expect(loadState(path)?.repos[A]).toBeDefined();
    expect(pds.repos.get(ME)?.has(`${VIEW_NSID}/s.topic:x`)).toBe(true);
  });

  it("the publisher's own listing has the session deadline", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const fetch: HttpLike = (url, init) =>
      url.includes("listRecords") && url.includes(VIEW_NSID)
        ? new Promise(() => {})
        : pds.fetch(url, init);
    const session = await createSession({
      fetch,
      pdsUrl: PDS,
      identifier: ME,
      password: PASSWORD,
      deadlineMs: 20,
    });
    if (!session.ok) throw new Error(session.message);
    const r = await runCycle({ fetch, session: session.session, now: NOW });
    expect(r.publish?.refused?.code).toBe("list_failed");
  });

  it("a stop cuts short the publisher's own listing in flight", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const stop = new AbortController();
    let cut = false;
    const fetch: HttpLike = (url, init) => {
      if (!(url.includes("listRecords") && url.includes(VIEW_NSID))) return pds.fetch(url, init);
      setTimeout(() => stop.abort(), 5);
      return new Promise((_, fail) =>
        init?.signal?.addEventListener("abort", () => {
          cut = true;
          fail(new Error("aborted"));
        }),
      );
    };
    await runCycle({ fetch, session: await login(pds), now: NOW, signal: stop.signal });
    expect(cut).toBe(true);
    expect(pds.count("putRecord")).toBe(0);
  });
});

describe("round 6", () => {
  const views = (n: number, body: string, prefix = "v") =>
    new Map(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, body]));

  it("39 near-limit views whose listing bytes are inflated by escaping list successfully by halving the page", async () => {
    const pds = new FakePds();
    pds.escape = true;
    const session = await login(pds);
    const big = encodeRecord({
      $type: VIEW_NSID,
      pad: Array.from({ length: 24 }, () => "é".repeat(2000)),
    });
    expect(Buffer.byteLength(big)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    const next = views(39, big);
    const p = new Publisher(session, VIEW_NSID);
    expect((await p.reconcile(pds.fetch, next)).put.length).toBe(39);
    const again = await p.reconcile(pds.fetch, next);
    expect([again.refused, again.writes]).toEqual([undefined, { put: [], delete: [] }]);
  });

  it("a PDS that returns short pages still lists the whole collection", async () => {
    const pds = new FakePds();
    pds.pageCap = 3;
    const session = await login(pds);
    const bounds = { recordBytes: 1_000, pageBytes: MAX_PAGE_BYTES, records: 100 };
    const next = views(100, encodeRecord({ $type: VIEW_NSID, n: 1 }));
    const p = new Publisher(session, VIEW_NSID, bounds);
    expect((await p.reconcile(pds.fetch, next)).put.length).toBe(100);
    const again = await p.reconcile(pds.fetch, next);
    expect([again.refused, again.writes]).toEqual([undefined, { put: [], delete: [] }]);
  });

  it("a collection that holds old and new records after an interrupted batch lists and is cleaned up", async () => {
    const pds = new FakePds();
    const session = await login(pds);
    const body = encodeRecord({ $type: VIEW_NSID, n: 1 });
    for (let i = 0; i < 230; i++) pds.put(ME, VIEW_NSID, `old${i}`, JSON.parse(body));
    const bounds = { recordBytes: 1_000, pageBytes: MAX_PAGE_BYTES, records: 120 };
    const r = await new Publisher(session, VIEW_NSID, bounds).reconcile(
      pds.fetch,
      views(120, body),
    );
    expect([r.refused, r.put.length, r.deleted.length]).toEqual([undefined, 120, 230]);
  });

  it("refuses, before any request, a desired record larger than the record bound", async () => {
    const pds = new FakePds();
    const session = await login(pds);
    pds.sent.length = 0;
    const r = await new Publisher(session, VIEW_NSID, {
      recordBytes: 50,
      pageBytes: MAX_PAGE_BYTES,
      records: 5,
    }).reconcile(pds.fetch, views(1, encodeRecord({ $type: VIEW_NSID, pad: "x".repeat(60) })));
    expect(r.refused?.code).toBe("refused");
    expect(pds.sent).toEqual([]);
  });

  it("an opt-in in a repository that cannot be read still holds: the account's view stays with the other author's claim", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:z", "opt in");
    pds.claim(B, "r1", A, "about A");
    const session = await login(pds);
    const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
    const rkey = `s.${A}`;
    const before = pds.repos.get(ME)?.get(`${VIEW_NSID}/${rkey}`)?.value as {
      keys: { latest?: { value: string } }[];
    };
    expect(before.keys[0]?.latest?.value).toBe("about A");
    pds.claim(A, "r2", "topic:q", "more");
    pds.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(500, {}) : undefined;
    const next = await runCycle({ fetch: pds.fetch, session, now: NOW, state: first.state });
    expect(next.stale).toEqual([A]);
    expect(next.publish?.writes.delete).toEqual([]);
    const after = pds.repos.get(ME)?.get(`${VIEW_NSID}/${rkey}`)?.value as {
      keys: { latest?: { value: string } }[];
    };
    expect(after.keys[0]?.latest?.value).toBe("about A");
  });

  it("serve refuses to publish without --state", () => {
    const env = join(tempDir(), "almanac.env");
    writeFileSync(
      env,
      `ATP_IDENTIFIER=${ME}\nATP_APP_PASSWORD=${PASSWORD}\nATP_PDS_URL=http://127.0.0.1:1\n`,
      { mode: 0o600 },
    );
    const r = runTs("apps/almanac/serve.ts", "--env", env);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--state");
  });

  it("a negation relisted with a CID longer than the CID bound fails the read; the negation holds", async () => {
    const pds = new FakePds();
    const wrong = pds.claim(A, "r1", "topic:x", "wrong");
    pds.claim(B, "r1", "topic:x", "right", {
      negates: { uri: `at://${A}/${CLAIM_NSID}/r1`, cid: wrong.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    const session = await login(pds);
    const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
    pds.claim(B, "r2", "topic:y", "unrelated");
    pds.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === B
        ? reply(200, {
            records: pds
              .records(B, CLAIM_NSID)
              .map((r) => (r.uri.endsWith("/r1") ? { ...r, cid: `b${"a".repeat(128)}` } : r)),
          })
        : undefined;
    const next = await runCycle({ fetch: pds.fetch, session, now: NOW, state: first.state });
    expect(next.stale).toEqual([B]);
    const view = pds.repos.get(ME)?.get(`${VIEW_NSID}/s.topic:x`)?.value as {
      keys: { latest?: { value: string } }[];
    };
    expect(view.keys[0]?.latest?.value).not.toBe("wrong");
  });

  it.each([
    [503, "a 503"],
    [429, "a 429"],
  ])("%s carrying error InvalidSwap stops the batch", async (status) => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const fetch: HttpLike = async (url, init) => {
      const body =
        init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { rkey?: string });
      if (url.endsWith("putRecord") && body.rkey === "index")
        return reply(status, { error: "InvalidSwap" });
      return pds.fetch(url, init);
    };
    const r = await runCycle({ fetch, session: await login(pds), now: NOW });
    expect(r.publish?.pending).toEqual(["s.topic:x"]);
  });

  it("a real 400 InvalidSwap is a refused swap even when its name is redacted for display", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const fetch: HttpLike = async (url, init) => {
      const body =
        init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { rkey?: string });
      if (url.endsWith("putRecord") && body.rkey === "index")
        return reply(400, { error: "InvalidSwap" });
      return pds.fetch(url, init);
    };
    const logged = await createSession({ fetch, pdsUrl: PDS, identifier: ME, password: "Swap" });
    if (!logged.ok) throw new Error(logged.message);
    const r = await runCycle({ fetch, session: logged.session, now: NOW });
    expect(r.publish?.failed[0]?.name).toBeUndefined();
    expect(r.publish?.put).toEqual(["s.topic:x"]);
  });
});

describe("round 6: Neon", () => {
  const nest = (n: number) => "[".repeat(n) + "]".repeat(n);
  const listing = (value: string) =>
    new Response(
      `{"records":[{"uri":"at://${A}/${CLAIM_NSID}/r1","cid":"bafyreideep","value":${value}}]}`,
      {
        status: 200,
      },
    );

  it.each([
    [MAX_VALUE_DEPTH, []],
    [MAX_VALUE_DEPTH + 1, [A]],
  ])(
    "a listed value nested %i levels deep gives stale %j, and the state always saves",
    async (depth, stale) => {
      const pds = new FakePds();
      pds.claim(A, "r1", "topic:x", "v");
      pds.fault = (m) => (m.endsWith("listRecords") ? listing(nest(depth)) : undefined);
      const r = await pollRepos({ fetch: pds.fetch, pdsUrl: PDS, collection: CLAIM_NSID });
      expect(r.stale).toEqual(stale);
      const path = join(tempDir(), "state.json");
      saveState(path, r.state);
      expect(loadState(path)?.pdsUrl).toBe(PDS);
    },
  );

  it("a batch sends its deletes before its puts", async () => {
    const pds = new FakePds();
    pds.claim(A, "r1", "topic:x", "v");
    const session = await login(pds);
    const first = await runCycle({ fetch: pds.fetch, session, now: NOW });
    pds.repos.get(A)?.delete(`${CLAIM_NSID}/r1`);
    pds.claim(A, "r2", "topic:y", "w");
    pds.sent.length = 0;
    await runCycle({ fetch: pds.fetch, session, now: NOW, state: first.state });
    const writes = pds.sent
      .filter((x) => /(put|delete)Record$/.test(x.method))
      .map((x) => x.method.slice(17));
    expect(writes).toEqual(["deleteRecord", "putRecord", "putRecord"]);
  });
});

describe("round 6: no progress", () => {
  it("an empty page that carries a cursor fails the publisher's listing at once", async () => {
    const pds = new FakePds();
    const session = await login(pds);
    let n = 0;
    const fetch: HttpLike = (url, init) =>
      url.includes("listRecords")
        ? Promise.resolve(reply(200, { records: [], cursor: `c${++n}` }))
        : pds.fetch(url, init);
    const r = await new Publisher(session, VIEW_NSID, {
      recordBytes: 1_000,
      pageBytes: MAX_PAGE_BYTES,
      records: 5,
    }).reconcile(fetch, new Map());
    expect([r.refused?.code, n]).toEqual(["list_failed", 1]);
  });
});
