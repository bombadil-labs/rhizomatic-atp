import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import {
  AtReader,
  CLAIM_NSID,
  VIEW_NSID,
  isSourcesState,
  pollSources,
  sourceList,
  type HttpLike,
  type SourcesState,
} from "../src/index.js";
import { almanac, buildViewRecords, viewRecords } from "../apps/almanac/almanac.js";
import { parseArgs } from "../apps/almanac/args.js";
import { runCycle, type CycleResult } from "../apps/almanac/cycle.js";
import { loadState, rateLimit, saveState, serveLoop } from "../apps/almanac/loop.js";
import { FakePds, ME, login, reply } from "./fake-pds.js";

const ONE = "https://one.example";
const TWO = "https://two.example";
const NOW = Date.parse("2026-06-01T00:00:00Z");
const A = "did:plc:sourcesada";
const D = "did:plc:sourcesdana";
const B = "did:plc:sourcesbram";
const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "rhizomatic-atp-sources-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function net() {
  const one = new FakePds();
  const two = new FakePds();
  two.cidPrefix = "bafyfaketwo";
  const order: string[] = [];
  const fetch: HttpLike = (url, init) => {
    const u = new URL(url);
    order.push(`${u.origin} ${u.pathname.replace(/^.*\./, "")}`);
    return (u.origin === ONE ? one : two).fetch(url, init);
  };
  return { one, two, fetch, order };
}

type View = {
  keys: {
    key: string;
    latest?: { value: string; disputed?: boolean };
    keepAll: { value: string; disputed?: boolean }[];
    claims: { value: string; source: string; disputedBy: unknown[] }[];
  }[];
};
const viewOf = (pds: FakePds, subject: string) =>
  pds.repos.get(ME)?.get(`${VIEW_NSID}/s.${subject}`)?.value as View | undefined;
const indexOf = (pds: FakePds) =>
  pds.repos.get(ME)?.get(`${VIEW_NSID}/index`)?.value as Record<string, unknown> | undefined;
const writes = (pds: FakePds) =>
  pds.sent.filter((s) => /(put|delete|create)Record$/.test(s.method)).length;

async function cycles(
  n: ReturnType<typeof net>,
  sources: string[],
  count: number,
  extra: { onCycle?: (i: number) => void; poll?: SourcesState } = {},
) {
  let t = NOW;
  const stop = new AbortController();
  const lines: string[] = [];
  const waits: number[] = [];
  const results: (CycleResult | undefined)[] = [];
  const codes: (string | undefined)[] = [];
  const saved: SourcesState[] = [];
  await serveLoop({
    fetch: n.fetch,
    sources,
    login: () => login(n.two, TWO).then((session) => ({ ok: true as const, session })),
    intervalMs: 60_000,
    now: () => t,
    clock: () => t,
    sleep: async (ms) => {
      waits.push(ms);
      t += ms;
    },
    signal: stop.signal,
    save: (s) => saved.push(s),
    log: (line) => lines.push(line),
    onCycle: (r, code) => {
      results.push(r);
      codes.push(code);
      extra.onCycle?.(results.length);
      if (results.length >= count) stop.abort();
    },
    ...(extra.poll === undefined ? {} : { poll: extra.poll }),
  });
  return { lines, waits, results, codes, saved };
}

describe("rule 1: sources", () => {
  it("a source list is normalised; a repeated source and an empty list are refused", () => {
    expect(sourceList(["https://one.example/", "https://two.example//"])).toEqual([ONE, TWO]);
    expect(() => sourceList([ONE, "https://one.example/"])).toThrow(
      "refused: a source is given twice",
    );
    expect(() => sourceList([])).toThrow("refused: no source is given");
  });

  it("the cycle reads every source in the given order and writes only to the session's PDS", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "from one");
    n.two.claim(D, "r1", "topic:y", "from two");
    const session = await login(n.two, TWO);
    n.order.length = 0;
    const r = await runCycle({ fetch: n.fetch, session, sources: [TWO, ONE], now: NOW });
    const listings = n.order.filter((x) => x.endsWith(" listRepos"));
    expect(listings).toEqual([`${TWO} listRepos`, `${ONE} listRepos`]);
    expect(r.publish?.writes.put.map((w) => w.rkey)).toEqual(["index", "s.topic:x", "s.topic:y"]);
    expect(writes(n.one)).toBe(0);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.latest?.value).toBe("from one");
    expect(viewOf(n.two, "topic:y")?.keys[0]?.latest?.value).toBe("from two");
  });

  it("the publisher's own PDS is not read unless it is listed as a source", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "from one");
    n.two.claim(D, "r1", "topic:y", "from two");
    const session = await login(n.two, TWO);
    const r = await runCycle({ fetch: n.fetch, session, sources: [ONE], now: NOW });
    expect(n.two.count("listRepos")).toBe(0);
    expect(n.two.count("listRecords", CLAIM_NSID)).toBe(0);
    expect(r.publish?.writes.put.map((w) => w.rkey)).toEqual(["index", "s.topic:x"]);
    expect(viewOf(n.two, "topic:y")).toBeUndefined();
  });

  it("without a session the cycle reads its sources and plans the writes", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "from one");
    n.two.claim(D, "r1", "topic:y", "from two");
    const r = await runCycle({ fetch: n.fetch, sources: [ONE, TWO], now: NOW });
    expect(r.planned?.put.map((w) => w.rkey)).toEqual(["index", "s.topic:x", "s.topic:y"]);
    expect([...n.one.sent, ...n.two.sent].every((s) => s.body === undefined)).toBe(true);
  });
});

describe("rule 2: the state file", () => {
  it("the state is bound to the set of sources: another order loads, another set is refused", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    const polled = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
    });
    expect(isSourcesState(polled.state)).toBe(true);
    const path = join(tempDir(), "state.json");
    saveState(path, polled.state);
    expect(loadState(path, [TWO, ONE])).toEqual(polled.state);
    expect(() => loadState(path, [ONE])).toThrow("state_other_sources");
    expect(() => loadState(path, [ONE, "https://three.example"])).toThrow("state_other_sources");
  });

  it("a one-PDS state, a pin to an unlisted source, or a source state bound elsewhere is unreadable", () => {
    const one = { pdsUrl: ONE, collection: CLAIM_NSID, repos: {}, failures: {} };
    const good = { collection: CLAIM_NSID, sources: { [ONE]: one }, pins: { [A]: ONE } };
    expect(isSourcesState(good)).toBe(true);
    for (const bad of [
      one,
      { ...good, pins: { [A]: TWO } },
      { ...good, pins: { "not-a-did": ONE } },
      { ...good, sources: { [TWO]: one } },
      { ...good, sources: { [ONE]: { ...one, collection: "other.nsid" } } },
      { ...good, sources: {}, pins: {} },
    ]) {
      const path = join(tempDir(), "state.json");
      writeFileSync(path, JSON.stringify(bad));
      expect(() => loadState(path, [ONE]), JSON.stringify(bad)).toThrow("state_unreadable");
    }
  });

  it("a poll given a state for other sources reports state_mismatch and reads every source from the start", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    const first = await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
    n.one.sent.length = 0;
    const r = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
      state: first.state,
    });
    expect(r.errors.map((e) => e.message)).toContain("state_mismatch");
    expect(n.one.count("listRecords")).toBe(1);
  });

  it("every state the loop saves passes the loader's check", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    n.one.claim(D, "r1", "topic:x", "w");
    n.two.claim(D, "r1", "topic:x", "u");
    const run = await cycles(n, [ONE, TWO], 2);
    expect(run.saved.length).toBeGreaterThan(0);
    for (const s of run.saved) {
      const path = join(tempDir(), "state.json");
      saveState(path, s);
      expect(loadState(path, [ONE, TWO])).toEqual(s);
    }
  });
});

describe("rule 3: completeness over all sources", () => {
  it.each([
    [ONE, TWO],
    [TWO, ONE],
  ])(
    "an incomplete listing on %s publishes nothing, deletes nothing, and names that source with its code",
    async (failing, healthy) => {
      const n = net();
      n.one.claim(A, "r1", "topic:x", "v");
      n.two.claim(D, "r1", "topic:y", "w");
      const session = await login(n.two, TWO);
      const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
      expect(first.publish?.writes.put.length).toBe(3);
      n.one.repos.delete(A);
      n.one.revs.delete(A);
      n.two.repos.get(D)?.clear();
      n.two.revs.set(D, 999);
      const bad = failing === ONE ? n.one : n.two;
      bad.fault = (m) => (m.endsWith("listRepos") ? reply(500, {}) : undefined);
      n.two.sent.length = 0;
      const r = await runCycle({
        fetch: n.fetch,
        session,
        sources: [ONE, TWO],
        now: NOW,
        state: first.state,
      });
      expect(r.skipped).toBe("listing_incomplete");
      expect(r.publish).toBeUndefined();
      expect(writes(n.two)).toBe(0);
      expect(n.two.count("listRecords", VIEW_NSID)).toBe(0);
      const status = (url: string) => (url === failing ? "http_500" : "complete");
      expect(r.sources).toEqual([ONE, TWO].map((url) => ({ url, status: status(url) })));
      expect(healthy).not.toBe(failing);
      expect(r.errors).toContain(`poll_listRepos_failed ${failing}`);
    },
  );

  it("the cycle line names a failed source with its fixed code", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    n.one.fault = (m) => (m.endsWith("listRepos") ? reply(503, {}) : undefined);
    const run = await cycles(n, [ONE, TWO], 1);
    expect(run.codes).toEqual(["listing_incomplete"]);
    expect(run.lines[0]).toContain(` sources_failed=${ONE}:http_503 `);
  });

  it("a 429 from the first source halts the whole poll: the next source is not read, and its Retry-After is kept", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    n.two.claim(D, "r1", "topic:y", "w");
    n.one.fault = (m) =>
      m.endsWith("listRepos") ? reply(429, {}, { "retry-after": "300" }) : undefined;
    const run = await cycles(n, [ONE, TWO], 2);
    expect(run.codes[0]).toBe("rate_limited");
    expect(run.waits[0]).toBe(300_000);
    expect(n.two.count("listRepos")).toBe(0);
    expect(n.two.count("putRecord")).toBe(0);
    expect(run.results[0]?.skipped).toBe("rate_limited");
    expect(run.results[0]?.sources).toEqual([
      { url: ONE, status: "rate_limited" },
      { url: TWO, status: "not_polled" },
    ]);
  });

  it("after a 429 from the first source, the DIDs of the source that was not read are stale", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    n.two.claim(D, "r1", "topic:y", "w");
    const first = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
    });
    n.one.fault = (m) => (m.endsWith("listRepos") ? reply(429, {}) : undefined);
    const r = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
      state: first.state,
    });
    expect(r.halted).toBe("rate_limited");
    expect(r.stale).toEqual([A, D].sort());
    expect(r.state.sources[TWO]).toEqual(first.state.sources[TWO]);
    expect(r.state.pins).toEqual(first.state.pins);
  });

  it("a 429 on a repository read of the second source halts the poll and publishes nothing", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    n.two.claim(D, "r1", "topic:y", "w");
    n.two.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === D ? reply(429, {}) : undefined;
    const session = await login(n.two, TWO);
    const r = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(r.skipped).toBe("rate_limited");
    expect(writes(n.two)).toBe(0);
  });

  it("one unreadable repository in a complete source is stale; the rest publishes and the index names it", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    n.one.claim(B, "r1", "topic:z", "z");
    n.two.claim(D, "r1", "topic:y", "w");
    n.one.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === B ? reply(500, {}) : undefined;
    const session = await login(n.two, TWO);
    const r = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(r.skipped).toBeUndefined();
    expect(r.stale).toEqual([B]);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.latest?.value).toBe("v");
    expect(viewOf(n.two, "topic:y")?.keys[0]?.latest?.value).toBe("w");
    expect(viewOf(n.two, "topic:z")).toBeUndefined();
    expect(indexOf(n.two)?.staleRepos).toEqual([B]);
  });
});

describe("rule 4: who speaks for a DID", () => {
  it("a DID listed by two sources speaks only through the first; the second is ignored and reported", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    n.two.claim(A, "r2", "topic:z", "only on two");
    const session = await login(n.two, TWO);
    const r = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(r.claimedTwice).toEqual([A]);
    expect(r.state.poll?.pins[A]).toBe(ONE);
    expect(r.rejected).toEqual([]);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.keepAll.map((x) => x.value)).toEqual(["one says"]);
    expect(viewOf(n.two, "topic:z")).toBeUndefined();
    expect(indexOf(n.two)?.claimedTwice).toEqual([A]);
  });

  it.each([
    ["the second source fails to read it: it stays live", TWO, "live"],
    ["its own source fails to read it: it is stale, whatever the second source says", ONE, "stale"],
  ])("for a DID claimed twice, %s", async (_, failing, status) => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    n.one.revs.set(A, 900);
    n.two.revs.set(A, 901);
    const bad = failing === ONE ? n.one : n.two;
    bad.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(500, {}) : undefined;
    const r = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(r.stale).toEqual(status === "stale" ? [A] : []);
    const claims = viewOf(n.two, "topic:x")?.keys[0]?.claims;
    expect(claims?.map((c) => [c.value, c.source])).toEqual([["one says", status]]);
    const polled = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
      state: r.state.poll as SourcesState,
    });
    expect(polled.fresh.includes(A)).toBe(status === "live");
    expect(polled.stale.includes(A)).toBe(status === "stale");
  });

  it("the cycle line names a DID claimed twice", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    const run = await cycles(n, [ONE, TWO], 1);
    expect(run.codes).toEqual([undefined]);
    expect(run.lines[0]).toContain(` did_claimed_twice=${A} `);
  });

  it("the pin holds against the order: a DID first listed by the second source keeps speaking there", async () => {
    const n = net();
    n.two.claim(A, "r1", "topic:x", "two says");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(first.state.poll?.pins[A]).toBe(TWO);
    expect(first.claimedTwice).toEqual([]);
    n.one.claim(A, "r1", "topic:x", "one says");
    const next = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(next.state.poll?.pins[A]).toBe(TWO);
    expect(next.claimedTwice).toEqual([A]);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.latest?.value).toBe("two says");
  });

  it("a pin is dropped only when its source gives a complete listing without the DID", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    const session = await login(n.two, TWO);
    let state = (await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW })).state;
    expect(state.poll?.pins[A]).toBe(ONE);
    n.one.repos.delete(A);
    n.one.revs.delete(A);
    n.one.fault = (m) => (m.endsWith("listRepos") ? reply(500, {}) : undefined);
    const incomplete = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state,
    });
    expect(incomplete.state.poll?.pins[A]).toBe(ONE);
    n.one.fault = undefined;
    state = incomplete.state;
    const moved = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state });
    expect(moved.state.poll?.pins[A]).toBe(TWO);
    expect(moved.claimedTwice).toEqual([]);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.latest?.value).toBe("two says");
  });

  it("an incomplete cycle pins no new DID, so a failing first source cannot lose a DID to the second", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    n.one.fault = (m) => (m.endsWith("listRepos") ? reply(500, {}) : undefined);
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(first.state.poll?.pins).toEqual({});
    n.one.fault = undefined;
    const next = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(next.state.poll?.pins[A]).toBe(ONE);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.latest?.value).toBe("one says");
  });

  it("a restart primes its reader only from the pinned source, so a DID claimed twice is not ambiguous", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    const path = join(tempDir(), "state.json");
    saveState(path, first.state.poll as SourcesState);
    n.one.revs.set(A, 999);
    n.one.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(500, {}) : undefined;
    const restarted = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: { rejections: new Map(), poll: loadState(path, [ONE, TWO]) as SourcesState },
    });
    expect(restarted.stale).toEqual([A]);
    const claims = viewOf(n.two, "topic:x")?.keys[0]?.claims;
    expect(claims?.map((c) => [c.value, c.source])).toEqual([["one says", "stale"]]);
  });
});

describe("account migration: an inactive listing does not hold a pin", () => {
  const moveTo = (from: FakePds, to: FakePds, did: string) => {
    to.repos.set(did, new Map(from.repos.get(did)));
    to.revs.set(did, 500);
    from.inactive.add(did);
    from.revs.set(did, 501);
  };
  const claimLines = (pds: FakePds) =>
    viewOf(pds, "topic:x")?.keys[0]?.claims.map((c) => [c.value, c.source]);

  it.each([
    ["from source one to source two", ONE, TWO],
    ["from source two to source one", TWO, ONE],
  ])(
    "an account that moves %s speaks from its new source after one complete poll; its claims stay; no conflict",
    async (_, from, to) => {
      const n = net();
      const [old, next] = from === ONE ? [n.one, n.two] : [n.two, n.one];
      old.claim(A, "r1", "topic:x", "moving");
      const session = await login(n.two, TWO);
      const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
      expect(first.state.poll?.pins[A]).toBe(from);
      moveTo(old, next, A);
      const moved = await runCycle({
        fetch: n.fetch,
        session,
        sources: [ONE, TWO],
        now: NOW,
        state: first.state,
      });
      expect(moved.skipped).toBeUndefined();
      expect(moved.state.poll?.pins[A]).toBe(to);
      expect(moved.claimedTwice).toEqual([]);
      expect(moved.stale).toEqual([]);
      expect(claimLines(n.two)).toEqual([["moving", "live"]]);
      expect(moved.state.poll?.sources[to]?.repos[A]).toBeDefined();
      expect(moved.state.poll?.sources[from]?.repos[A]).toBeUndefined();
      const quiet = await runCycle({
        fetch: n.fetch,
        session,
        sources: [ONE, TWO],
        now: NOW,
        state: moved.state,
      });
      expect(quiet.claimedTwice).toEqual([]);
      expect(quiet.state.poll?.pins[A]).toBe(to);
      expect(claimLines(n.two)).toEqual([["moving", "live"]]);
    },
  );

  it("a DID that the other source lists inactive is not claimed twice", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "old copy");
    n.two.inactive.add(A);
    const session = await login(n.two, TWO);
    const r = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(r.state.poll?.pins[A]).toBe(ONE);
    expect(r.claimedTwice).toEqual([]);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.latest?.value).toBe("one says");
  });

  it("a DID inactive on its pinned source while the other listing is incomplete: nothing is published and the pin holds", async () => {
    const n = net();
    const held = n.one.claim(A, "r1", "topic:x", "moving");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    moveTo(n.one, n.two, A);
    n.two.fault = (m) => (m.endsWith("listRepos") ? reply(500, {}) : undefined);
    n.two.sent.length = 0;
    const blocked = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(blocked.skipped).toBe("listing_incomplete");
    expect(writes(n.two)).toBe(0);
    expect(blocked.state.poll?.pins[A]).toBe(ONE);
    expect(blocked.state.poll?.sources[ONE]?.repos[A]?.records.length).toBe(1);
    expect(blocked.state.poll?.sources[ONE]?.repos[A]?.rev).toBe(
      first.state.poll?.sources[ONE]?.repos[A]?.rev,
    );
    expect(
      blocked.state.reader.statusOf({ uri: `at://${A}/${CLAIM_NSID}/r1`, cid: held.cid }),
    ).toBe("away");
    const path = join(tempDir(), "state.json");
    saveState(path, blocked.state.poll as SourcesState);
    n.two.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(503, {}) : undefined;
    const next = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: { rejections: new Map(), poll: loadState(path, [ONE, TWO]) as SourcesState },
    });
    expect(next.state.poll?.pins[A]).toBe(TWO);
    expect(next.stale).toEqual([A]);
    expect(claimLines(n.two)).toEqual([["moving", "stale"]]);
    n.two.fault = undefined;
    n.two.revs.set(A, 502);
    await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: next.state,
    });
    expect(claimLines(n.two)).toEqual([["moving", "live"]]);
  });

  it("a DID inactive everywhere loses its pin and its claims, as an inactive account does on one source", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "leaving");
    n.one.claim(B, "r1", "topic:y", "bystander");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    n.one.inactive.add(A);
    n.one.revs.set(A, 700);
    const r = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(r.state.poll?.pins[A]).toBeUndefined();
    expect(r.stale).toEqual([]);
    expect(viewOf(n.two, "topic:x")).toBeUndefined();
    const polled = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
      state: r.state.poll as SourcesState,
    });
    expect(polled.away).toContain(A);
    expect(polled.fresh).not.toContain(A);
    expect(polled.records.filter((x) => x.uri.includes(A))).toEqual([]);
    expect(viewOf(n.two, "topic:y")?.keys[0]?.latest?.value).toBe("bystander");
  });
});

describe("a source does not read a DID that another source speaks for", () => {
  it("no listRecords request and no saved snapshot on the second source, also when its rev changes", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    n.two.claim(D, "r1", "topic:y", "dana");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(first.state.poll?.pins[A]).toBe(ONE);
    n.two.claim(A, "r2", "topic:x", "two again");
    n.two.sent.length = 0;
    const next = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(n.two.sent.filter((x) => x.method.endsWith("listRecords") && x.repo === A)).toEqual([]);
    expect(next.state.poll?.sources[TWO]?.repos[A]).toBeUndefined();
    expect(next.state.poll?.sources[TWO]?.failures[A]).toBeUndefined();
    expect(next.state.poll?.sources[TWO]?.repos[D]).toBeDefined();
    expect(next.claimedTwice).toEqual([A]);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.keepAll.map((x) => x.value)).toEqual(["one says"]);
  });
});

describe("a skipped DID keeps no snapshot", () => {
  it("an incomplete listing on the second source drops the old snapshot of a DID the first source speaks for", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    const first = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
    });
    expect(first.state.sources[TWO]?.repos[A]).toBeDefined();
    n.two.fault = (m) => (m.endsWith("listRepos") ? reply(500, {}) : undefined);
    const r = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
      state: first.state,
    });
    expect(r.complete).toBe(false);
    expect(r.state.sources[TWO]?.repos[A]).toBeUndefined();
    expect(r.state.pins[A]).toBe(ONE);
  });
});

describe("rule 5: the rate cap", () => {
  it("spaces each origin on its own, so a busy source does not delay the publisher's PDS", async () => {
    let t = 0;
    const delays: number[] = [];
    const sent: string[] = [];
    const limited = rateLimit(
      async (url) => {
        sent.push(url);
        return reply(200, {});
      },
      5,
      () => t,
      async (ms) => {
        delays.push(ms);
        t += ms;
      },
    );
    const [p1, p2] = ["http://127.0.0.1:4001", "http://127.0.0.1:4002"];
    await Promise.all([limited(`${p1}/a`), limited(`${p1}/b`), limited(`${p2}/c`)]);
    expect(delays).toEqual([200]);
    expect(sent.sort()).toEqual([`${p1}/a`, `${p1}/b`, `${p2}/c`]);
  });

  it("a stop still ends a wait of the rate cap on any origin, and no request follows", async () => {
    const stop = new AbortController();
    let sent = 0;
    const limited = rateLimit(
      async () => {
        sent++;
        return reply(200, {});
      },
      0.01,
      () => 0,
      async () => {
        stop.abort();
      },
      stop.signal,
    );
    await limited(`${TWO}/a`);
    await expect(limited(`${TWO}/b`)).rejects.toThrow("stopped");
    expect(sent).toBe(1);
  });
});

describe("rule 6: the reader needs no new concept", () => {
  it("a negation on one source disputes a claim on the other; deleting it removes the mark", async () => {
    const n = net();
    const held = n.two.claim(D, "r1", "topic:x", "wrong");
    n.one.claim(A, "n1", "topic:x", "right", {
      negates: { uri: `at://${D}/${CLAIM_NSID}/r1`, cid: held.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(viewOf(n.two, "topic:x")?.keys[0]?.keepAll.map((x) => [x.value, x.disputed])).toEqual([
      ["right", undefined],
      ["wrong", true],
    ]);
    n.one.repos.get(A)?.delete(`${CLAIM_NSID}/n1`);
    n.one.revs.set(A, 999);
    await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state: first.state });
    expect(viewOf(n.two, "topic:x")?.keys[0]?.keepAll.map((x) => [x.value, x.disputed])).toEqual([
      ["wrong", undefined],
    ]);
  });

  it("a claim about an account on one source is withheld until that account writes a claim on its own source", async () => {
    const n = net();
    n.one.claim(A, "r1", D, "about dana");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(viewOf(n.two, D)).toBeUndefined();
    expect(indexOf(n.two)?.withheld).toBe(1);
    n.two.claim(D, "r1", "topic:hello", "hi");
    await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state: first.state });
    expect(viewOf(n.two, D)?.keys[0]?.latest?.value).toBe("about dana");
    expect(indexOf(n.two)?.withheld).toBe(0);
  });

  it("an alias claim on one source joins keys of claims on the other", async () => {
    const n = net();
    n.one.claim(A, "a1", "topic:k", "colour", { key: "alias" });
    n.one.claim(A, "a2", "topic:k", "color", { key: "alias" });
    n.one.claim(A, "c1", "topic:k", "red", { key: "colour" });
    n.two.claim(D, "c1", "topic:k", "blue", { key: "color", createdAt: "2026-01-02T00:00:00Z" });
    const r = await runCycle({
      fetch: n.fetch,
      sources: [ONE, TWO],
      now: NOW,
      aliasTrust: [A],
    });
    const json = r.planned?.put.find((w) => w.rkey === "s.topic:k")?.json ?? "";
    const view = JSON.parse(json) as View;
    const joined = view.keys.find((k) => k.key !== "alias" && k.claims.length === 2);
    expect(joined?.latest?.value).toBe("blue");
  });
});

describe("rule 7: the index", () => {
  it("a long list of DIDs claimed twice is cut to fit the index record and counted", () => {
    const many = Array.from(
      { length: 3000 },
      (_, i) => `did:plc:twice${String(i).padStart(6, "0")}`,
    );
    const facts = {
      staleRepos: [],
      withheld: 0,
      sources: [ONE],
      claimedTwice: many,
    };
    const index = JSON.parse(buildViewRecords([], facts, 20_000).records.get("index") ?? "{}");
    expect(index.claimedTwice.length).toBeGreaterThan(0);
    expect(index.claimedTwice.length + index.claimedTwiceTruncated).toBe(3000);
    expect(index.claimedTwice).toEqual(many.slice(0, index.claimedTwice.length));
  });

  it("the index lists every source by URL only, with no status", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    const session = await login(n.two, TWO);
    await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(indexOf(n.two)?.sources).toEqual([ONE, TWO]);
    expect(indexOf(n.two)?.claimedTwice).toEqual([]);
  });
});

describe("the serve and poll commands", () => {
  it.each([
    [
      "33 sources",
      Array.from({ length: 33 }, (_, i) => ["--source", `https://s${i}.example`]).flat(),
    ],
    ["a 513-byte source URL", ["--source", `https://a.example/${"p".repeat(495)}`]],
  ])("serve refuses %s with exit 2", (_, args) => {
    const r = runTs("apps/almanac/serve.ts", "--no-publish", ...args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("refused");
  });

  it("parseArgs collects a list flag in order and still refuses a list flag with no value", () => {
    const spec = { values: ["--state"], switches: [], lists: ["--source"] };
    expect(parseArgs(["--source", "a", "--state", "s", "--source", "b"], spec)).toEqual({
      ok: true,
      flags: { "--state": "s" },
      lists: { "--source": ["a", "b"] },
    });
    expect(parseArgs(["--source"], spec)).toEqual({ ok: false, reason: "--source needs a value" });
    expect(parseArgs(["--state", "a", "--state", "b"], spec)).toEqual({
      ok: false,
      reason: "--state is given twice",
    });
  });

  const root = new URL("..", import.meta.url).pathname;
  const runTs = (file: string, ...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", file, ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
    });

  it.each([
    ["no source", ["--no-publish"]],
    ["the removed --pds flag", ["--no-publish", "--pds", "http://127.0.0.1:1"]],
    [
      "one source twice",
      ["--no-publish", "--source", "http://127.0.0.1:1", "--source", "http://127.0.0.1:1/"],
    ],
    ["a source that is not https", ["--no-publish", "--source", "http://example.com"]],
  ])("serve refuses %s with exit 2", (_, args) => {
    expect(runTs("apps/almanac/serve.ts", ...args).status).toBe(2);
  });

  it("serve refuses a state file for another set of sources with exit 2 and a fixed code", async () => {
    const n = net();
    const polled = await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
    const path = join(tempDir(), "state.json");
    saveState(path, polled.state);
    const r = runTs(
      "apps/almanac/serve.ts",
      "--no-publish",
      "--source",
      "http://127.0.0.1:1",
      "--state",
      path,
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("state_other_sources");
  });

  it.each([
    ["no source", ["--state", "x.json"]],
    ["one source twice", ["--source", "http://127.0.0.1:1", "--source", "http://127.0.0.1:1"]],
  ])("poll refuses %s with exit 2", (_, args) => {
    expect(runTs("apps/almanac/run.ts", ...args).status).toBe(2);
  });
});

describe("a property: splitting accounts across two sources does not change the views", () => {
  const DIDS = [A, B, D];
  const place = (pds: FakePds, did: string, rkey: string, cid: string, value: object) => {
    const repo = pds.repos.get(did) ?? new Map();
    pds.repos.set(did, repo);
    repo.set(`${CLAIM_NSID}/${rkey}`, { cid, value });
    pds.revs.set(did, repo.size);
  };
  const claimArb = fc.record({
    did: fc.integer({ min: 0, max: 2 }),
    subject: fc.constantFrom("topic:p", "topic:q", A, D),
    value: fc.constantFrom("x", "y"),
    minute: fc.integer({ min: 0, max: 30 }),
    negates: fc.option(fc.nat(), { nil: undefined }),
  });

  it("the view records are the same bytes for one source and for any split over two", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(claimArb, { minLength: 1, maxLength: 8 }),
        fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
        async (claims, split) => {
          const whole = new FakePds();
          const one = new FakePds();
          const two = new FakePds();
          const refs: { uri: string; cid: string }[] = [];
          claims.forEach((c, i) => {
            const did = DIDS[c.did] as string;
            const rkey = `r${i}`;
            const cid = `bafyprop${"abcdefghij"[i % 10]}${"abcdefghij"[Math.floor(i / 10)]}`;
            const target =
              c.negates === undefined || refs.length === 0
                ? undefined
                : refs[c.negates % refs.length];
            const value = {
              $type: CLAIM_NSID,
              subject: c.subject,
              key: "k",
              value: c.value,
              createdAt: new Date(Date.UTC(2026, 0, 1, 0, c.minute)).toISOString(),
              ...(target === undefined ? {} : { negates: target }),
            };
            place(whole, did, rkey, cid, value);
            place(split[c.did] === true ? two : one, did, rkey, cid, value);
            refs.push({ uri: `at://${did}/${CLAIM_NSID}/${rkey}`, cid });
          });
          const views = async (fetch: HttpLike, sources: string[]) => {
            const polled = await pollSources({ fetch, sources, collection: CLAIM_NSID });
            const reader = new AtReader();
            reader.observe(polled.records, {
              complete: polled.complete,
              fresh: polled.fresh,
              stale: polled.stale,
            });
            return viewRecords(almanac(reader, { now: NOW }));
          };
          const routed: HttpLike = (url, init) =>
            (new URL(url).origin === ONE ? one : two).fetch(url, init);
          expect(await views(routed, [ONE, TWO])).toEqual(await views(whole.fetch, [ONE]));
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("S4: an account that is away is not deleted", () => {
  const uriOf = (did: string, rkey: string) => `at://${did}/${CLAIM_NSID}/${rkey}`;

  it("Astra 1: the account activates on one after one's listing and goes inactive on two before two's listing; one cycle away, then live again", async () => {
    const n = net();
    const held = n.two.claim(A, "r1", "topic:x", "moving");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(first.state.poll?.pins[A]).toBe(TWO);
    let flipped = false;
    const between: HttpLike = (url, init) => {
      const u = new URL(url);
      if (!flipped && u.origin === TWO && u.pathname.endsWith("listRepos")) {
        flipped = true;
        n.one.repos.set(A, new Map(n.two.repos.get(A)));
        n.one.revs.set(A, 600);
        n.two.inactive.add(A);
        n.two.revs.set(A, 601);
      }
      return n.fetch(url, init);
    };
    const away = await runCycle({
      fetch: between,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(flipped).toBe(true);
    expect(away.skipped).toBeUndefined();
    expect(away.state.poll?.pins[A]).toBeUndefined();
    expect(away.state.reader.statusOf({ uri: uriOf(A, "r1"), cid: held.cid })).toBe("away");
    expect(viewOf(n.two, "topic:x")).toBeUndefined();
    const back = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: away.state,
    });
    expect(back.state.poll?.pins[A]).toBe(ONE);
    expect(back.state.reader.statusOf({ uri: uriOf(A, "r1"), cid: held.cid })).toBe("live");
    expect(viewOf(n.two, "topic:x")?.keys[0]?.claims.map((c) => [c.value, c.source])).toEqual([
      ["moving", "live"],
    ]);
  });

  it("an account deactivated, then unlisted, then reactivated with unchanged records: away, then its claims, disputes and opt-in return", async () => {
    const n = net();
    const wrong = n.one.claim(B, "r1", "topic:x", "wrong");
    const neg = n.one.claim(A, "n1", "topic:x", "right", {
      negates: { uri: uriOf(B, "r1"), cid: wrong.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    n.one.claim(B, "r2", A, "about ada");
    const session = await login(n.two, TWO);
    const run = (state?: CycleResult["state"]) =>
      runCycle({
        fetch: n.fetch,
        session,
        sources: [ONE, TWO],
        now: NOW,
        ...(state === undefined ? {} : { state }),
      });
    const values = () =>
      viewOf(n.two, "topic:x")
        ?.keys[0]?.keepAll.map((x) => [x.value, x.disputed === true])
        .sort();
    const first = await run();
    expect(values()).toEqual([
      ["right", false],
      ["wrong", true],
    ]);
    expect(viewOf(n.two, A)?.keys[0]?.latest?.value).toBe("about ada");
    n.one.inactive.add(A);
    n.one.revs.set(A, 700);
    const away = await run(first.state);
    expect(away.state.reader.statusOf({ uri: uriOf(A, "n1"), cid: neg.cid })).toBe("away");
    expect(values()).toEqual([["wrong", false]]);
    expect(viewOf(n.two, A)).toBeUndefined();
    n.one.revs.delete(A);
    const still = await run(away.state);
    expect(still.state.reader.statusOf({ uri: uriOf(A, "n1"), cid: neg.cid })).toBe("away");
    n.one.inactive.delete(A);
    n.one.revs.set(A, 701);
    await run(still.state);
    expect(values()).toEqual([
      ["right", false],
      ["wrong", true],
    ]);
    expect(viewOf(n.two, A)?.keys[0]?.latest?.value).toBe("about ada");
  });

  it("a record that an active, successful read omits is gone for good, also when it returns", async () => {
    const n = net();
    const held = n.one.claim(A, "r1", "topic:x", "deleted");
    n.one.claim(A, "r2", "topic:y", "kept");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    n.one.repos.get(A)?.delete(`${CLAIM_NSID}/r1`);
    n.one.revs.set(A, 800);
    const omitted = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(omitted.state.reader.statusOf({ uri: uriOf(A, "r1"), cid: held.cid })).toBe("gone");
    n.one.repos.get(A)?.set(`${CLAIM_NSID}/r1`, held);
    n.one.revs.set(A, 801);
    await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: omitted.state,
    });
    expect(viewOf(n.two, "topic:x")).toBeUndefined();
    expect(viewOf(n.two, "topic:y")?.keys[0]?.latest?.value).toBe("kept");
  });
});

describe("review round 1 fixes", () => {
  it("F2: a reader built for one source set is not reused for another set", async () => {
    const n = net();
    n.two.claim(D, "r1", "topic:y", "from two");
    const session = await login(n.two, TWO);
    const both = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(viewOf(n.two, "topic:y")?.keys[0]?.latest?.value).toBe("from two");
    const onlyOne = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE],
      now: NOW,
      state: both.state,
    });
    expect(viewOf(n.two, "topic:y")).toBeUndefined();
    let state = onlyOne.state;
    for (let i = 0; i < 2; i++) {
      state = (await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state }))
        .state;
    }
    expect(viewOf(n.two, "topic:y")?.keys[0]?.latest?.value).toBe("from two");
  });

  it("F3: a pin move whose destination read fails keeps the old records in force, also after a restart", async () => {
    const n = net();
    const target = n.two.claim(D, "r1", "topic:x", "wrong");
    n.one.claim(A, "n1", "topic:x", "right", {
      negates: { uri: `at://${D}/${CLAIM_NSID}/r1`, cid: target.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    const session = await login(n.two, TWO);
    const values = () =>
      viewOf(n.two, "topic:x")?.keys[0]?.keepAll.map((x) => [x.value, x.disputed === true]);
    const lines = () =>
      viewOf(n.two, "topic:x")
        ?.keys[0]?.claims.map((c) => [c.value, c.source, c.disputedBy.length > 0])
        .sort();
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(values()).toEqual([
      ["right", false],
      ["wrong", true],
    ]);
    n.two.repos.set(A, new Map(n.one.repos.get(A)));
    n.two.revs.set(A, 900);
    n.two.revNames.set(A, first.state.poll?.sources[ONE]?.repos[A]?.rev as string);
    n.one.inactive.add(A);
    n.one.revs.set(A, 901);
    n.two.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(503, {}) : undefined;
    const moved = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(moved.state.poll?.pins[A]).toBe(TWO);
    expect(moved.stale).toEqual([A]);
    expect(moved.state.poll?.sources[TWO]?.failures[A]).toEqual({
      rev: first.state.poll?.sources[ONE]?.repos[A]?.rev,
      failures: 1,
      wait: 1,
    });
    expect(values()).toEqual([["wrong", true]]);
    expect(lines()).toEqual([
      ["right", "stale", false],
      ["wrong", "live", true],
    ]);
    const path = join(tempDir(), "state.json");
    saveState(path, moved.state.poll as SourcesState);
    const restarted = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: { rejections: new Map(), poll: loadState(path, [ONE, TWO]) as SourcesState },
    });
    expect(restarted.stale).toEqual([A]);
    expect(values()).toEqual([["wrong", true]]);
    expect(lines()).toEqual([
      ["right", "stale", false],
      ["wrong", "live", true],
    ]);
  });

  it.each(["rate_limited", "stopped"])(
    "F3c: a poll %s during record reads makes, moves and drops no pin",
    async (halt) => {
      const n = net();
      n.one.claim(A, "r1", "topic:x", "moving");
      n.two.claim(D, "r1", "topic:y", "dana");
      const session = await login(n.two, TWO);
      const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
      n.two.repos.set(A, new Map(n.one.repos.get(A)));
      n.two.revs.set(A, 400);
      n.one.inactive.add(A);
      n.one.revs.set(A, 401);
      n.one.claim(B, "r1", "topic:z", "new");
      n.two.revs.set(D, 402);
      const stop = new AbortController();
      n.two.fault = (m, u) => {
        if (!m.endsWith("listRecords") || u.searchParams.get("repo") !== D) return undefined;
        if (halt === "stopped") {
          stop.abort();
          return undefined;
        }
        return reply(429, {});
      };
      const r = await runCycle({
        fetch: n.fetch,
        session,
        sources: [ONE, TWO],
        now: NOW,
        signal: stop.signal,
        state: first.state,
      });
      expect(r.skipped).toBe(halt);
      expect(r.state.poll?.pins).toEqual(first.state.poll?.pins);
      expect(r.state.poll?.pins[B]).toBeUndefined();
      expect(r.state.poll?.sources[ONE]?.repos[A]?.records.length).toBe(1);
    },
  );

  it("F4: a DID pinned while its read fails is observed from its saved snapshot in the same reader", async () => {
    const n = net();
    const target = n.two.claim(D, "r1", "topic:x", "wrong");
    n.one.claim(A, "n1", "topic:x", "right", {
      negates: { uri: `at://${D}/${CLAIM_NSID}/r1`, cid: target.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    const session = await login(n.two, TWO);
    n.two.fault = (m) => (m.endsWith("listRepos") ? reply(500, {}) : undefined);
    const cold = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(cold.state.poll?.sources[ONE]?.repos[A]).toBeDefined();
    n.two.fault = undefined;
    n.one.revs.set(A, 950);
    n.one.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(500, {}) : undefined;
    let state = cold.state;
    for (let i = 0; i < 2; i++) {
      const r = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state });
      expect(r.stale).toEqual([A]);
      expect(r.skipped).toBeUndefined();
      const key = viewOf(n.two, "topic:x")?.keys[0];
      expect(key?.latest).toMatchObject({ value: "wrong", disputed: true });
      expect(key?.keepAll.map((x) => [x.value, x.disputed])).toEqual([["wrong", true]]);
      expect(key?.claims.map((c) => [c.value, c.source, c.disputedBy.length > 0]).sort()).toEqual([
        ["right", "stale", false],
        ["wrong", "live", true],
      ]);
      state = r.state;
    }
  });

  it("F5: a listing entry whose active field is not a boolean makes the listing incomplete; nothing is deleted", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "moving");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    n.two.repos.set(A, new Map(n.one.repos.get(A)));
    n.two.revs.set(A, 300);
    n.one.fault = (m) =>
      m.endsWith("listRepos")
        ? reply(200, { repos: [{ did: A, rev: "rev301", active: "false" }] })
        : undefined;
    n.two.sent.length = 0;
    const bad = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(bad.skipped).toBe("listing_incomplete");
    expect(bad.sources[0]).toEqual({ url: ONE, status: "bad_repo_entry" });
    expect(writes(n.two)).toBe(0);
    n.one.fault = undefined;
    n.one.inactive.add(A);
    n.one.revs.set(A, 302);
    await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state: bad.state });
    expect(viewOf(n.two, "topic:x")?.keys[0]?.claims.map((c) => [c.value, c.source])).toEqual([
      ["moving", "live"],
    ]);
  });

  it("F6: at most 32 sources, and each normalized URL at most 512 bytes", () => {
    const many = (k: number) => Array.from({ length: k }, (_, i) => `https://s${i}.example`);
    expect(sourceList(many(32)).length).toBe(32);
    expect(() => sourceList(many(33))).toThrow("refused: more than 32 sources");
    const at = (bytes: number) =>
      `https://a.example/${"p".repeat(bytes - "https://a.example/".length)}`;
    expect(sourceList([at(512)])).toEqual([at(512)]);
    expect(() => sourceList([at(513)])).toThrow("refused: a source URL is longer than 512 bytes");
  });

  it("an unpinned read failure on the second source does not make the DID stale", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "one says");
    n.two.claim(A, "r1", "topic:x", "two says");
    n.two.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(500, {}) : undefined;
    const session = await login(n.two, TWO);
    const r = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(n.two.sent.some((x) => x.method.endsWith("listRecords") && x.repo === A)).toBe(true);
    expect(r.state.poll?.pins[A]).toBe(ONE);
    expect(r.stale).toEqual([]);
    expect(viewOf(n.two, "topic:x")?.keys[0]?.claims.map((c) => [c.value, c.source])).toEqual([
      ["one says", "live"],
    ]);
  });
});

describe("a property: account-level events never delete a version", () => {
  const PEOPLE = [A, D];
  const place = fc.constantFrom("absent", "active", "inactive");
  const config = fc.record({
    one: fc.array(place, { minLength: 2, maxLength: 2 }),
    two: fc.array(place, { minLength: 2, maxLength: 2 }),
    listingFails: fc.constantFrom("none", "none", "one", "two"),
    readFails: fc.array(fc.constantFrom("none", "none", "one", "two"), {
      minLength: 2,
      maxLength: 2,
    }),
  });
  type Config = typeof config extends fc.Arbitrary<infer T> ? T : never;
  const records = PEOPLE.map((did, i) => ({
    did,
    rkey: "r1",
    held: {
      cid: `bafyaccount${"ab"[i]}`,
      value: {
        $type: CLAIM_NSID,
        subject: i === 0 ? "topic:p" : A,
        key: "k",
        value: `by ${i}`,
        createdAt: "2026-01-01T00:00:00Z",
      },
    },
  }));

  it("with unchanged records, no version is ever gone, and every version is live once the accounts settle", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ start: config, between: fc.option(config, { nil: undefined }) }), {
          minLength: 1,
          maxLength: 6,
        }),
        async (steps) => {
          const one = new FakePds();
          const two = new FakePds();
          let rev = 0;
          const apply = (c: Config) => {
            for (const [pds, places, name] of [
              [one, c.one, "one"],
              [two, c.two, "two"],
            ] as const) {
              records.forEach(({ did, rkey, held }, i) => {
                const where = places[i];
                pds.inactive.delete(did);
                if (where === "absent") {
                  pds.repos.delete(did);
                  pds.revs.delete(did);
                  return;
                }
                pds.repos.set(did, new Map([[`${CLAIM_NSID}/${rkey}`, held]]));
                pds.revs.set(did, ++rev);
                if (where === "inactive") pds.inactive.add(did);
              });
              pds.fault = (m, u) => {
                if (m.endsWith("listRepos") && c.listingFails === name) return reply(500, {});
                const i = PEOPLE.indexOf(u.searchParams.get("repo") ?? "");
                if (m.endsWith("listRecords") && i >= 0 && c.readFails[i] === name)
                  return reply(500, {});
                return undefined;
              };
            }
          };
          let pending: Config | undefined;
          const fetch: HttpLike = (url, init) => {
            const u = new URL(url);
            if (pending !== undefined && u.origin === TWO && u.pathname.endsWith("listRepos")) {
              apply(pending);
              pending = undefined;
            }
            return (u.origin === ONE ? one : two).fetch(url, init);
          };
          const reader = new AtReader();
          let state: SourcesState | undefined;
          const poll = async () => {
            const polled = await pollSources({
              fetch,
              sources: [ONE, TWO],
              collection: CLAIM_NSID,
              ...(state === undefined ? {} : { state }),
            });
            state = polled.state;
            reader.observe(polled.records, {
              complete: false,
              fresh: polled.fresh,
              stale: polled.stale,
              away: polled.away,
            });
            for (const { did, rkey, held } of records) {
              const uri = `at://${did}/${CLAIM_NSID}/${rkey}`;
              const seen = reader.set.ids().some((id) => reader.recordOf(id)?.uri === uri);
              if (seen) expect(reader.statusOf({ uri, cid: held.cid })).not.toBe("gone");
            }
          };
          for (const s of steps) {
            apply(s.start);
            pending = s.between;
            await poll();
          }
          const settled: Config = {
            one: ["active", "active"],
            two: ["absent", "inactive"],
            listingFails: "none",
            readFails: ["none", "none"],
          };
          for (let i = 0; i < 2; i++) {
            apply(settled);
            await poll();
          }
          for (const { did, rkey, held } of records) {
            const uri = `at://${did}/${CLAIM_NSID}/${rkey}`;
            expect(reader.statusOf({ uri, cid: held.cid })).toBe("live");
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("review round 2", () => {
  const uriOf = (did: string, rkey: string) => `at://${did}/${CLAIM_NSID}/${rkey}`;
  const keyOn = (pds: FakePds, subject: string) => viewOf(pds, subject)?.keys[0];
  const wrongAndRight = (n: ReturnType<typeof net>, negator: FakePds) => {
    const target = n.one.claim(B, "t1", "topic:x", "wrong");
    const neg = negator.claim(D, "n1", "topic:x", "right", {
      negates: { uri: uriOf(B, "t1"), cid: target.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    return { target, neg };
  };

  it("S5 (Astra 3): a successful empty read is not undone later in the cycle; the negation stays gone", async () => {
    const n = net();
    const { neg } = wrongAndRight(n, n.one);
    n.two.claim(A, "r1", "topic:y", "moving");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(first.state.poll?.pins).toMatchObject({ [A]: TWO, [D]: ONE });
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("right");
    n.one.repos.get(D)?.delete(`${CLAIM_NSID}/n1`);
    n.one.revs.set(D, 300);
    n.one.repos.set(A, new Map(n.two.repos.get(A)));
    n.one.revs.set(A, 301);
    n.two.inactive.add(A);
    n.two.revs.set(A, 302);
    n.one.sent.length = 0;
    const moved = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(n.one.count("listRepos")).toBe(1);
    expect(n.one.sent.filter((x) => x.method.endsWith("listRecords")).map((x) => x.repo)).toEqual([
      D,
      A,
    ]);
    expect(moved.state.poll?.pins[A]).toBe(ONE);
    expect(moved.state.reader.statusOf({ uri: uriOf(D, "n1"), cid: neg.cid })).toBe("gone");
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("wrong");
    n.one.revs.set(D, 303);
    n.one.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === D ? reply(503, {}) : undefined;
    const failed = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: moved.state,
    });
    expect(failed.stale).toEqual([D]);
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("wrong");
    n.one.fault = undefined;
    n.one.repos.get(D)?.set(`${CLAIM_NSID}/n1`, neg);
    n.one.revs.set(D, 304);
    await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state: failed.state });
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("wrong");
  });

  it("S5 (Astra 4): a negation read this cycle survives the next move, a failed destination read, and a restart", async () => {
    const n = net();
    const target = n.one.claim(B, "t1", "topic:x", "wrong");
    n.one.claim(D, "d0", "topic:z", "dana");
    n.two.claim(A, "r1", "topic:y", "moving");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(first.state.poll?.pins).toMatchObject({ [A]: TWO, [D]: ONE });
    n.one.claim(D, "n1", "topic:x", "right", {
      negates: { uri: uriOf(B, "t1"), cid: target.cid },
      createdAt: "2026-01-02T00:00:00Z",
    });
    n.one.repos.set(A, new Map(n.two.repos.get(A)));
    n.one.revs.set(A, 310);
    n.two.inactive.add(A);
    n.two.revs.set(A, 311);
    n.two.repos.set(D, new Map(n.one.repos.get(D)));
    n.two.revs.set(D, 312);
    n.two.sent.length = 0;
    const second = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(second.state.poll?.pins).toMatchObject({ [A]: ONE, [D]: ONE });
    expect(second.claimedTwice).toEqual([D]);
    expect(n.two.count("listRepos")).toBe(1);
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("right");
    n.one.inactive.add(D);
    n.one.revs.set(D, 313);
    n.two.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === D ? reply(503, {}) : undefined;
    const third = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: second.state,
    });
    expect(third.state.poll?.pins[D]).toBe(TWO);
    expect(third.stale).toEqual([D]);
    expect(keyOn(n.two, "topic:x")?.latest).toMatchObject({ value: "wrong", disputed: true });
    const path = join(tempDir(), "state.json");
    saveState(path, third.state.poll as SourcesState);
    await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: { rejections: new Map(), poll: loadState(path, [ONE, TWO]) as SourcesState },
    });
    expect(keyOn(n.two, "topic:x")?.latest).toMatchObject({ value: "wrong", disputed: true });
    expect(
      keyOn(n.two, "topic:x")
        ?.claims.map((c) => [c.value, c.disputedBy.length > 0])
        .sort(),
    ).toEqual([
      ["right", false],
      ["wrong", true],
    ]);
  });

  it("G1 (Astra 1): an away account whose first read on return fails stays away, and a restart agrees", async () => {
    const n = net();
    const { neg } = wrongAndRight(n, n.one);
    n.one.claim(B, "t2", D, "about dana");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("right");
    expect(keyOn(n.two, D)?.latest?.value).toBe("about dana");
    n.one.revs.delete(D);
    const away = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(away.state.poll?.pins[D]).toBeUndefined();
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("wrong");
    n.one.revs.set(D, 320);
    n.one.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === D ? reply(503, {}) : undefined;
    const back = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: away.state,
    });
    expect(back.stale).toEqual([D]);
    expect(back.state.reader.statusOf({ uri: uriOf(D, "n1"), cid: neg.cid })).toBe("away");
    const running = [viewOf(n.two, "topic:x"), viewOf(n.two, D)];
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("wrong");
    expect(viewOf(n.two, D)).toBeUndefined();
    const path = join(tempDir(), "state.json");
    saveState(path, back.state.poll as SourcesState);
    n.two.sent.length = 0;
    await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: { rejections: new Map(), poll: loadState(path, [ONE, TWO]) as SourcesState },
    });
    expect([viewOf(n.two, "topic:x"), viewOf(n.two, D)]).toEqual(running);
    expect(writes(n.two)).toBe(0);
  });

  it("G2 (Astra 2): a version deleted between the save and the first read after a restart stays unpublished when it returns", async () => {
    const n = net();
    const v = n.one.claim(A, "r1", "topic:x", "v");
    n.one.claim(A, "r2", "topic:y", "bystander");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    expect(keyOn(n.two, "topic:x")?.latest?.value).toBe("v");
    const path = join(tempDir(), "state.json");
    saveState(path, first.state.poll as SourcesState);
    n.one.repos.get(A)?.delete(`${CLAIM_NSID}/r1`);
    n.one.revs.set(A, 330);
    const restarted = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: { rejections: new Map(), poll: loadState(path, [ONE, TWO]) as SourcesState },
    });
    expect(restarted.state.reader.statusOf({ uri: uriOf(A, "r1"), cid: v.cid })).toBe("gone");
    n.one.repos.get(A)?.set(`${CLAIM_NSID}/r1`, v);
    n.one.revs.set(A, 331);
    let state = restarted.state;
    for (let i = 0; i < 2; i++) {
      state = (await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state }))
        .state;
    }
    expect(viewOf(n.two, "topic:x")).toBeUndefined();
    expect(keyOn(n.two, "topic:y")?.latest?.value).toBe("bystander");
  });

  it.each([
    ["the revision moved", () => "moved"],
    ["the old source's saved revision", (rev: string) => rev],
  ])(
    "G3 (Astra 5): a destination that lists %s is read until a read succeeds",
    async (_, listed) => {
      const n = net();
      n.one.claim(A, "r1", "topic:x", "kept on one");
      const session = await login(n.two, TWO);
      const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
      n.two.revs.set(A, 340);
      n.two.revNames.set(A, listed(first.state.poll?.sources[ONE]?.repos[A]?.rev as string));
      n.two.repos.set(A, new Map());
      n.one.inactive.add(A);
      n.one.revs.set(A, 341);
      let failing = true;
      n.two.fault = (m, u) =>
        failing && m.endsWith("listRecords") && u.searchParams.get("repo") === A
          ? reply(503, {})
          : undefined;
      const reads: number[] = [];
      const stale: string[][] = [];
      let state = first.state;
      for (let i = 0; i < 3; i++) {
        if (i === 2) failing = false;
        n.two.sent.length = 0;
        const r = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW, state });
        reads.push(
          n.two.sent.filter((x) => x.method.endsWith("listRecords") && x.repo === A).length,
        );
        stale.push([...r.stale]);
        state = r.state;
      }
      expect(reads).toEqual([1, 0, 1]);
      expect(stale).toEqual([[A], [A], []]);
      expect(viewOf(n.two, "topic:x")).toBeUndefined();
    },
  );

  it("G3: the saved snapshot shape allows reread true only", () => {
    const one = (snap: object) => ({
      collection: CLAIM_NSID,
      sources: {
        [ONE]: { pdsUrl: ONE, collection: CLAIM_NSID, repos: { [A]: snap }, failures: {} },
      },
      pins: { [A]: ONE },
    });
    expect(isSourcesState(one({ rev: "r", records: [], reread: true }))).toBe(true);
    expect(isSourcesState(one({ rev: "r", records: [] }))).toBe(true);
    expect(isSourcesState(one({ rev: "r", records: [], reread: false }))).toBe(false);
    expect(isSourcesState(one({ rev: "r", records: [], reread: "yes" }))).toBe(false);
  });

  it("G4 (Astra 6): an ambiguous URI whose account is then away leaves the views", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "first");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    n.one.revs.set(A, 350);
    const listed = n.one.records(A, CLAIM_NSID)[0];
    n.one.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A
        ? reply(200, { records: [listed, { ...listed, cid: "bafyother" }] })
        : undefined;
    const ambiguous = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(ambiguous.state.reader.statusOf(listed as { uri: string; cid: string })).toBe(
      "ambiguous",
    );
    n.one.fault = undefined;
    n.one.revs.delete(A);
    const away = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: ambiguous.state,
    });
    expect(away.state.reader.statusOf(listed as { uri: string; cid: string })).toBe("away");
    expect(viewOf(n.two, "topic:x")).toBeUndefined();
  });

  it.each([
    ["gone over away", ["seen", "fresh-empty", "away"], "gone"],
    ["away over ambiguous", ["seen", "ambiguous", "away"], "away"],
    ["away over replaced", ["seen", "replaced", "away"], "away"],
    ["away over stale", ["seen", "stale", "away"], "away"],
    ["ambiguous over replaced", ["seen", "replaced", "ambiguous"], "ambiguous"],
    ["replaced over stale", ["seen", "replaced", "stale"], "replaced"],
    ["stale over live", ["seen", "stale"], "stale"],
    ["live", ["seen"], "live"],
  ])("G4: the status order: %s", (_, steps, status) => {
    const rec = (cid: string) => ({
      uri: uriOf(A, "r1"),
      cid,
      value: {
        $type: CLAIM_NSID,
        subject: "topic:x",
        key: "k",
        value: cid,
        createdAt: "2026-01-01T00:00:00Z",
      },
    });
    const reader = new AtReader();
    for (const s of steps) {
      if (s === "seen") reader.observe([rec("bafyv")], { complete: false, fresh: [A] });
      if (s === "fresh-empty") reader.observe([], { complete: false, fresh: [A] });
      if (s === "replaced") reader.observe([rec("bafyw")], { complete: false, fresh: [A] });
      if (s === "ambiguous")
        reader.observe([rec("bafyx"), rec("bafyy")], { complete: false, fresh: [A] });
      if (s === "stale") reader.observe([], { complete: false, stale: [A] });
      if (s === "away") reader.observe([], { complete: false, away: [A] });
    }
    expect(reader.statusOf({ uri: uriOf(A, "r1"), cid: "bafyv" })).toBe(status);
  });

  it("a 429 on one targeted read halts the rest of them; the poll publishes nothing", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "a");
    n.one.claim(B, "r1", "topic:y", "b");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    for (const did of [A, B]) {
      n.two.repos.set(did, new Map(n.one.repos.get(did)));
      n.two.revs.set(did, 360);
      n.one.inactive.add(did);
      n.one.revs.set(did, 361);
    }
    n.two.fault = (m, u) =>
      m.endsWith("listRecords") && [A, B].includes(u.searchParams.get("repo") ?? "")
        ? reply(429, {})
        : undefined;
    n.two.sent.length = 0;
    const r = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(n.two.sent.filter((x) => x.method.endsWith("listRecords") && x.repo !== ME).length).toBe(
      1,
    );
    expect(r.skipped).toBe("rate_limited");
    expect(r.state.poll?.pins).toEqual(first.state.poll?.pins);
    expect(r.state.poll?.sources[TWO]?.repos[A]).toBeUndefined();
    expect(r.state.poll?.sources[TWO]?.failures).toEqual({});
  });

  it("a pinned DID that its source omits while another source is incomplete is stale", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "v");
    const first = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
    });
    n.one.revs.delete(A);
    n.two.fault = (m) => (m.endsWith("listRepos") ? reply(500, {}) : undefined);
    const r = await pollSources({
      fetch: n.fetch,
      sources: [ONE, TWO],
      collection: CLAIM_NSID,
      state: first.state,
    });
    expect(r.stale).toEqual([A]);
    expect(r.state.pins[A]).toBe(ONE);
    expect(r.records.map((x) => x.uri)).toEqual([uriOf(A, "r1")]);
  });
});

describe("review round 3", () => {
  it("H1b (b): a record deleted between two pages is read again at once; the other record stays live in the same cycle", async () => {
    const n = net();
    const x = n.one.claim(A, "x", "topic:x", "x");
    const y = n.one.claim(A, "y", "topic:y", "y");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    n.two.repos.set(A, new Map(n.one.repos.get(A)));
    n.two.revs.set(A, 370);
    n.one.inactive.add(A);
    n.one.revs.set(A, 371);
    n.two.pageCap = 1;
    let deleted = false;
    n.two.fault = (m, u) => {
      if (!deleted && m.endsWith("listRecords") && u.searchParams.get("cursor") === "1") {
        deleted = true;
        n.two.repos.get(A)?.delete(`${CLAIM_NSID}/x`);
        n.two.revs.set(A, 372);
      }
      return undefined;
    };
    const moved = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(deleted).toBe(true);
    expect(moved.stale).toEqual([]);
    const uri = (k: string) => `at://${A}/${CLAIM_NSID}/${k}`;
    expect(moved.state.reader.statusOf({ uri: uri("y"), cid: y.cid })).toBe("live");
    expect(moved.state.reader.statusOf({ uri: uri("x"), cid: x.cid })).toBe("gone");
    expect(moved.state.poll?.sources[TWO]?.repos[A]?.rev).toBe("rev372");
    expect(viewOf(n.two, "topic:y")?.keys[0]?.latest?.value).toBe("y");
    expect(viewOf(n.two, "topic:x")).toBeUndefined();
  });

  it("H1b (a): a repository that moved on after its listing is read again once and saved under the verified revision", async () => {
    const n = net();
    n.one.claim(A, "x", "topic:x", "x");
    n.one.claim(A, "y", "topic:y", "y");
    n.one.pageCap = 1;
    let wrote = false;
    n.one.fault = (m, u) => {
      if (!wrote && m.endsWith("listRecords") && u.searchParams.get("repo") === A) {
        wrote = true;
        n.one.revs.set(A, 500);
      }
      return undefined;
    };
    const r = await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
    expect(r.fresh).toEqual([A]);
    expect(r.state.sources[ONE]?.repos[A]?.rev).toBe("rev500");
    expect(r.state.sources[ONE]?.failures).toEqual({});
    expect(n.one.count("listRecords")).toBe(4);
    expect(n.one.count("getLatestCommit")).toBe(2);
    n.one.sent.length = 0;
    const next = await pollSources({
      fetch: n.fetch,
      sources: [ONE],
      collection: CLAIM_NSID,
      state: r.state,
    });
    expect(next.fresh).toEqual([A]);
    expect(n.one.count("listRecords")).toBe(0);
  });

  it("H1b (c): a repository that changes on every request is stale with changed_during_read, not counted, and read again until it is quiet", async () => {
    const n = net();
    n.one.claim(A, "x", "topic:x", "x");
    n.one.claim(A, "y", "topic:y", "y");
    n.one.pageCap = 1;
    const first = await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
    let busy = true;
    let rev = 600;
    n.one.fault = (m, u) => {
      if (busy && m.endsWith("listRecords") && u.searchParams.get("repo") === A)
        n.one.revs.set(A, ++rev);
      return undefined;
    };
    let state = first.state;
    for (let i = 0; i < 2; i++) {
      n.one.sent.length = 0;
      n.one.revs.set(A, ++rev);
      const r = await pollSources({
        fetch: n.fetch,
        sources: [ONE],
        collection: CLAIM_NSID,
        state,
      });
      expect(r.stale).toEqual([A]);
      expect(r.errors.map((e) => e.message)).toEqual(["changed_during_read"]);
      expect(r.state.sources[ONE]?.failures).toEqual({});
      expect(r.state.sources[ONE]?.repos[A]).toEqual(first.state.sources[ONE]?.repos[A]);
      expect(n.one.count("listRecords")).toBe(4);
      state = r.state;
    }
    busy = false;
    const quiet = await pollSources({
      fetch: n.fetch,
      sources: [ONE],
      collection: CLAIM_NSID,
      state,
    });
    expect(quiet.fresh).toEqual([A]);
    expect(quiet.state.sources[ONE]?.repos[A]?.rev).toBe(`rev${rev}`);
  });

  it("H1b: a moved repository that changes during both targeted reads is stale, flagged reread, and not counted", async () => {
    const n = net();
    n.one.claim(A, "x", "topic:x", "x");
    n.one.claim(A, "y", "topic:y", "y");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    n.two.repos.set(A, new Map(n.one.repos.get(A)));
    n.two.revs.set(A, 700);
    n.one.inactive.add(A);
    n.one.revs.set(A, 701);
    n.two.pageCap = 1;
    let rev = 702;
    n.two.fault = (m, u) => {
      if (m.endsWith("listRecords") && u.searchParams.get("repo") === A) n.two.revs.set(A, ++rev);
      return undefined;
    };
    const r = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(r.state.poll?.pins[A]).toBe(TWO);
    expect(r.stale).toEqual([A]);
    expect(r.errors).toContain(`poll_listRecords_failed ${TWO} ${A}`);
    expect(r.state.poll?.sources[TWO]?.failures).toEqual({});
    expect(r.state.poll?.sources[TWO]?.repos[A]?.reread).toBe(true);
  });

  it("H1: an unchanged read of two pages costs one getLatestCommit and is accepted", async () => {
    const n = net();
    n.one.claim(A, "x", "topic:x", "x");
    n.one.claim(A, "y", "topic:y", "y");
    n.one.pageCap = 1;
    const r = await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
    expect(r.fresh).toEqual([A]);
    expect(r.records.length).toBe(2);
    expect(n.one.count("listRecords")).toBe(2);
    expect(n.one.count("getLatestCommit")).toBe(1);
  });

  it("H1: a single-page read sends no getLatestCommit", async () => {
    const n = net();
    n.one.claim(A, "x", "topic:x", "x");
    await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
    expect(n.one.count("getLatestCommit")).toBe(0);
  });

  it.each([
    ["a 429", reply(429, {}), "rate_limited"],
    ["a 500", reply(500, {}), undefined],
  ])("H1: %s on getLatestCommit fails the read and keeps the snapshot", async (_, res, halted) => {
    const n = net();
    n.one.claim(A, "x", "topic:x", "x");
    n.one.claim(A, "y", "topic:y", "y");
    n.one.pageCap = 1;
    const first = await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
    n.one.revs.set(A, 380);
    n.one.fault = (m) => (m.endsWith("getLatestCommit") ? res.clone() : undefined);
    const r = await pollSources({
      fetch: n.fetch,
      sources: [ONE],
      collection: CLAIM_NSID,
      state: first.state,
    });
    expect(r.stale).toEqual([A]);
    expect(r.halted).toBe(halted);
    expect(r.state.sources[ONE]?.repos[A]).toEqual(first.state.sources[ONE]?.repos[A]);
  });

  it.each([203, 204, 206])(
    "H2: an HTTP %i record page is a failed read, not a deletion",
    async (code) => {
      const n = net();
      const x = n.one.claim(A, "x", "topic:x", "x");
      n.one.claim(A, "y", "topic:y", "y");
      const first = await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
      n.one.revs.set(A, 390);
      const only = n.one.records(A, CLAIM_NSID).filter((r) => r.uri.endsWith("/y"));
      n.one.fault = (m) =>
        m.endsWith("listRecords")
          ? new Response(code === 204 ? null : JSON.stringify({ records: only }), { status: code })
          : undefined;
      const r = await pollSources({
        fetch: n.fetch,
        sources: [ONE],
        collection: CLAIM_NSID,
        state: first.state,
      });
      expect(r.stale).toEqual([A]);
      expect(r.errors.map((e) => e.message)).toContain(`http_${code}`);
      expect(r.records.some((rec) => rec.cid === x.cid)).toBe(true);
    },
  );

  it("H2: an HTTP 206 account listing is incomplete", async () => {
    const n = net();
    n.one.claim(A, "x", "topic:x", "x");
    n.one.fault = (m) => (m.endsWith("listRepos") ? reply(206, { repos: [] }) : undefined);
    const r = await pollSources({ fetch: n.fetch, sources: [ONE], collection: CLAIM_NSID });
    expect(r.complete).toBe(false);
    expect(r.sources[0]?.status).toBe("http_206");
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["a string", "x"],
    ["a number", 7],
  ])(
    "H3 (Astra 3): a moved negation relisted with value %s fails the read; the saved negation holds",
    async (_, value) => {
      const n = net();
      const target = n.one.claim(B, "t1", "topic:x", "wrong");
      n.one.claim(D, "n1", "topic:x", "right", {
        negates: { uri: `at://${B}/${CLAIM_NSID}/t1`, cid: target.cid },
        createdAt: "2026-01-02T00:00:00Z",
      });
      const session = await login(n.two, TWO);
      const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
      n.two.repos.set(D, new Map(n.one.repos.get(D)));
      n.two.revs.set(D, 400);
      n.one.inactive.add(D);
      n.one.revs.set(D, 401);
      n.two.fault = (m, u) =>
        m.endsWith("listRecords") && u.searchParams.get("repo") === D
          ? reply(200, {
              records: [{ uri: `at://${D}/${CLAIM_NSID}/n1`, cid: "bafymalformed", value }],
            })
          : undefined;
      const r = await runCycle({
        fetch: n.fetch,
        session,
        sources: [ONE, TWO],
        now: NOW,
        state: first.state,
      });
      expect(r.stale).toEqual([D]);
      const key = viewOf(n.two, "topic:x")?.keys[0];
      expect(key?.latest).toMatchObject({ value: "wrong", disputed: true });
      expect(key?.claims.find((c) => c.value === "wrong")?.disputedBy).toHaveLength(1);
    },
  );

  it.each([
    ["a 429", "rate_limited"],
    ["a stop", "stopped"],
  ])(
    "H4: when %s halts a targeted read, the pin moves of the poll are not saved",
    async (_, halt) => {
      const n = net();
      n.one.claim(A, "r1", "topic:x", "moving");
      const session = await login(n.two, TWO);
      const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
      n.two.repos.set(A, new Map(n.one.repos.get(A)));
      n.two.revs.set(A, 410);
      n.one.inactive.add(A);
      n.one.revs.set(A, 411);
      const stop = new AbortController();
      n.two.fault = (m, u) => {
        if (!m.endsWith("listRecords") || u.searchParams.get("repo") !== A) return undefined;
        if (halt === "stopped") {
          stop.abort();
          return undefined;
        }
        return reply(429, {});
      };
      const r = await runCycle({
        fetch: n.fetch,
        session,
        sources: [ONE, TWO],
        now: NOW,
        signal: stop.signal,
        state: first.state,
      });
      expect(r.skipped).toBe(halt);
      expect(r.state.poll?.pins).toEqual(first.state.poll?.pins);
      expect(r.state.poll?.sources[TWO]?.repos[A]).toBeUndefined();
      expect(r.state.poll?.sources[ONE]?.repos[A]).toEqual(
        first.state.poll?.sources[ONE]?.repos[A],
      );
      n.two.fault = undefined;
      const again = await runCycle({
        fetch: n.fetch,
        session,
        sources: [ONE, TWO],
        now: NOW,
        state: r.state,
      });
      expect(again.state.poll?.pins[A]).toBe(TWO);
      expect(viewOf(n.two, "topic:x")?.keys[0]?.claims.map((c) => [c.value, c.source])).toEqual([
        ["moving", "live"],
      ]);
    },
  );

  it("H4: a targeted read that merely fails commits the move, stale and flagged reread", async () => {
    const n = net();
    n.one.claim(A, "r1", "topic:x", "moving");
    const session = await login(n.two, TWO);
    const first = await runCycle({ fetch: n.fetch, session, sources: [ONE, TWO], now: NOW });
    n.two.repos.set(A, new Map(n.one.repos.get(A)));
    n.two.revs.set(A, 420);
    n.one.inactive.add(A);
    n.one.revs.set(A, 421);
    n.two.fault = (m, u) =>
      m.endsWith("listRecords") && u.searchParams.get("repo") === A ? reply(502, {}) : undefined;
    const r = await runCycle({
      fetch: n.fetch,
      session,
      sources: [ONE, TWO],
      now: NOW,
      state: first.state,
    });
    expect(r.skipped).toBeUndefined();
    expect(r.state.poll?.pins[A]).toBe(TWO);
    expect(r.state.poll?.sources[TWO]?.repos[A]?.reread).toBe(true);
    expect(r.stale).toEqual([A]);
  });
});
