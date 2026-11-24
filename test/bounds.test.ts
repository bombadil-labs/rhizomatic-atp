import { describe, expect, it } from "vitest";
import {
  CLAIM_NSID,
  MAX_RECORD_BYTES,
  Publisher,
  VIEW_NSID,
  createSession,
  type HttpLike,
  type Session,
} from "../src/index.js";
import { buildViewRecords, rkeyFor, type SubjectView } from "../apps/almanac/almanac.js";
import { runCycle } from "../apps/almanac/cycle.js";

const PDS = "https://pds.example";
const ALMANAC = "did:plc:boundsalmanac";
const KIB = (n: number) => `${String(n).padStart(6, "0")}${"v".repeat(1018)}`;
const bytes = (s: string) => new TextEncoder().encode(s).length;

interface Rec {
  uri: string;
  cid: string;
  value: unknown;
}

function pds(repos: Map<string, Rec[]>, views: Rec[]) {
  const puts = new Map<string, string>();
  const deletes: string[] = [];
  const fetch: HttpLike = async (url, init) => {
    const u = new URL(url);
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const method = u.pathname.replace("/xrpc/", "");
    if (method === "com.atproto.server.createSession") {
      return reply({
        did: ALMANAC,
        handle: "almanac.example",
        accessJwt: "a.b.c",
        refreshJwt: "d.e.f",
      });
    }
    if (method === "com.atproto.sync.listRepos") {
      return reply({
        repos: [...repos.keys(), ALMANAC].map((did) => ({ did, rev: "3aaaaaaaaaaaa" })),
      });
    }
    if (method === "com.atproto.sync.getLatestCommit") {
      return reply({ cid: "bafyreifakecid", rev: "3aaaaaaaaaaaa" });
    }
    if (method === "com.atproto.repo.listRecords") {
      const repo = u.searchParams.get("repo") ?? "";
      const all = u.searchParams.get("collection") === VIEW_NSID ? views : (repos.get(repo) ?? []);
      const start = Number(u.searchParams.get("cursor") ?? "0");
      const limit = Number(u.searchParams.get("limit") ?? "100");
      const page = all.slice(start, start + limit);
      const next = start + limit < all.length ? { cursor: String(start + limit) } : {};
      return reply({ records: page, ...next });
    }
    const body = JSON.parse(String(init?.body)) as { rkey: string; record?: unknown };
    if (method === "com.atproto.repo.putRecord") {
      puts.set(body.rkey, JSON.stringify(body.record));
      return reply({ uri: `at://${ALMANAC}/${VIEW_NSID}/${body.rkey}`, cid: "bafyreifakecid" });
    }
    if (method === "com.atproto.repo.deleteRecord") {
      deletes.push(body.rkey);
      return reply({});
    }
    return reply({ error: "NotFound" }, 404);
  };
  return { fetch, puts, deletes };
}

const claim = (
  did: string,
  n: number,
  subject: string,
  value: string,
  minute = n,
  key = "k",
): Rec => ({
  uri: `at://${did}/${CLAIM_NSID}/r${n}`,
  cid: `bafyrei${"abcdefghijklmnopqrstuvwxyz"[n % 26]}${n.toString(36).replace(/[0-9]/g, (d) => "abcdefghij"[Number(d)] as string)}`,
  value: {
    $type: CLAIM_NSID,
    subject,
    key,
    value,
    createdAt: new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString(),
  },
});

async function login(fetch: HttpLike): Promise<Session> {
  const s = await createSession({
    fetch,
    pdsUrl: PDS,
    identifier: "almanac.example",
    password: "pw",
  });
  if (!s.ok) throw new Error(s.message);
  return s.session;
}

const OLD_VIEW: Rec = {
  uri: `at://${ALMANAC}/${VIEW_NSID}/${rkeyFor("topic:old")}`,
  cid: "bafyreioldview",
  value: { $type: VIEW_NSID, kind: "subject", subject: "topic:old", keys: [] },
};

describe("no record content can make a cycle fail", () => {
  it("one author writing many 1 KiB values to one subject truncates its history; unrelated subjects and a deletion proceed", async () => {
    const author = "did:plc:boundsauthor";
    const many = Array.from({ length: 150 }, (_, n) => claim(author, n, "topic:big", KIB(n)));
    const small = claim("did:plc:boundsbystander", 1, "topic:small", "fine");
    const repos = new Map([
      [author, many],
      ["did:plc:boundsbystander", [small]],
    ]);
    const { fetch, puts, deletes } = pds(repos, [OLD_VIEW]);
    const r = await runCycle({
      sources: [PDS],
      fetch,
      session: await login(fetch),
      now: Date.UTC(2027, 0, 1),
    });
    expect(r.errors).toEqual([]);
    expect(deletes).toEqual([rkeyFor("topic:old")]);
    const big = puts.get(rkeyFor("topic:big")) ?? "";
    expect(bytes(big)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    const view = JSON.parse(big) as {
      historyTruncated: number;
      keys: { latest: { value: string }; claims: { value: string }[] }[];
    };
    expect(view.historyTruncated).toBeGreaterThan(0);
    expect(view.keys[0]?.latest.value).toBe(KIB(149));
    const kept = view.keys[0]?.claims.map((c) => c.value) ?? [];
    expect(kept.length + view.historyTruncated).toBe(150);
    expect(kept).toContain(KIB(149));
    expect(kept).not.toContain(KIB(0));
    expect(r.truncated).toEqual([{ rkey: rkeyFor("topic:big"), count: view.historyTruncated }]);
    expect(JSON.parse(puts.get(rkeyFor("topic:small")) ?? "{}").keys[0].latest.value).toBe("fine");
  });

  it("answers of 120 authors that alone exceed the bound keep equal shares of whole answers and name the omitted authors; the rest proceeds", async () => {
    const repos = new Map<string, Rec[]>();
    for (let n = 0; n < 120; n++)
      repos.set(`did:plc:boundsauthor${n}`, [
        claim(`did:plc:boundsauthor${n}`, n, "topic:crowd", KIB(n)),
      ]);
    repos.set("did:plc:boundsbystander", [
      claim("did:plc:boundsbystander", 1, "topic:small", "fine"),
    ]);
    const { fetch, puts, deletes } = pds(repos, [OLD_VIEW]);
    const r = await runCycle({
      sources: [PDS],
      fetch,
      session: await login(fetch),
      now: Date.UTC(2027, 0, 1),
    });
    expect(r.errors).toEqual([]);
    const crowd = puts.get(rkeyFor("topic:crowd")) ?? "";
    expect(bytes(crowd)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    const view = JSON.parse(crowd) as {
      tooLarge?: true;
      historyTruncated: number;
      omitted: { author: string; answers: number }[];
      omittedTruncated: number;
      keys: { keepAll: { author: string }[]; answersTruncated: true; claims: unknown[] }[];
    };
    expect(view.tooLarge).toBeUndefined();
    const kept = view.keys[0]?.keepAll.length ?? 0;
    expect(kept).toBeGreaterThan(0);
    expect(view.omitted.length + view.omittedTruncated).toBe(120 - kept);
    expect(view.omitted.every((o) => o.answers === 1)).toBe(true);
    expect(view.keys[0]?.answersTruncated).toBe(true);
    expect(view.keys[0]?.claims).toEqual([]);
    expect(view.historyTruncated).toBe(120);
    expect(r.answersOmitted).toEqual([{ rkey: rkeyFor("topic:crowd"), count: 120 - kept }]);
    expect(puts.has(rkeyFor("topic:small"))).toBe(true);
    expect(deletes).toEqual([rkeyFor("topic:old")]);
  });

  it("attack 1 through a cycle: one account's 33 answers of 1 KiB leave another account's answer published on the same subject", async () => {
    const flooder = "did:plc:boundsflood";
    const victim = "did:plc:boundsvictim";
    const flood = Array.from({ length: 33 }, (_, n) =>
      claim(flooder, n, "topic:shared", KIB(n), 100 + n, `k${String(n).padStart(2, "0")}`),
    );
    const mine = claim(victim, 1, "topic:shared", KIB(99));
    const repos = new Map([
      [flooder, flood],
      [victim, [mine]],
    ]);
    const { fetch, puts } = pds(repos, []);
    const r = await runCycle({
      sources: [PDS],
      fetch,
      session: await login(fetch),
      now: Date.UTC(2027, 0, 1),
    });
    expect(r.errors).toEqual([]);
    expect(r.state.reader.set.size).toBe(34);
    const view = JSON.parse(puts.get(rkeyFor("topic:shared")) ?? "{}") as {
      keys: { key: string; keepAll: unknown[] }[];
      omitted: { author: string; answers: number }[];
    };
    expect(view.keys.find((k) => k.key === "k")?.keepAll).toEqual([
      { author: victim, value: KIB(99), uri: mine.uri },
    ]);
    expect(view.omitted).toEqual([{ author: flooder, answers: 34 - view.keys.length }]);
  });

  it("a cycle with a bound too small for a subject's minimal record reports view_unfit and writes nothing over the bound", async () => {
    const author = "did:plc:boundsunfit";
    const repos = new Map([[author, [claim(author, 1, "topic:x", "v")]]]);
    const { fetch, puts } = pds(repos, []);
    const r = await runCycle({
      sources: [PDS],
      fetch,
      session: await login(fetch),
      now: Date.UTC(2027, 0, 1),
      maxRecordBytes: 91,
    });
    expect(r.errors).toContain(`view_unfit ${rkeyFor("topic:x")}`);
    expect(puts.has(rkeyFor("topic:x"))).toBe(false);
    for (const json of puts.values()) expect(bytes(json)).toBeLessThanOrEqual(91);
  });

  it("many subjects by one author truncate the index to that author's newest subjects, listed in sorted order, with subjectsTruncated; every subject record still publishes", async () => {
    const author = "did:plc:boundsmany";
    const subjects = Array.from(
      { length: 450 },
      (_, n) => `topic:${String(n).padStart(4, "0")}${"s".repeat(110)}`,
    );
    const repos = new Map([[author, subjects.map((s, n) => claim(author, n, s, "v"))]]);
    const { fetch, puts, deletes } = pds(repos, [OLD_VIEW]);
    const r = await runCycle({
      sources: [PDS],
      fetch,
      session: await login(fetch),
      now: Date.UTC(2027, 0, 1),
    });
    expect(r.errors).toEqual([]);
    const index = puts.get("index") ?? "";
    expect(bytes(index)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    const parsed = JSON.parse(index) as {
      subjects: { subject: string }[];
      subjectsTruncated: number;
    };
    expect(parsed.subjectsTruncated).toBeGreaterThan(0);
    expect(parsed.subjects.length + parsed.subjectsTruncated).toBe(450);
    expect(parsed.subjects.map((x) => x.subject)).toEqual(
      subjects.slice(450 - parsed.subjects.length),
    );
    expect(puts.size).toBe(451);
    expect(deletes).toEqual([rkeyFor("topic:old")]);
  });

  it("truncation is deterministic: the same views in any order give the same bytes", () => {
    const line = (n: number) => ({
      author: "did:plc:x",
      spelling: "k",
      value: KIB(n),
      uri: `at://did:plc:x/${CLAIM_NSID}/r${n}`,
      cid: `bafyrei${n}`,
      createdAt: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
      timeFrom: "record" as const,
      retracted: false,
      retractedBy: [],
      disputedBy: [],
      source: "live" as const,
      delta: `d${n}`,
    });
    const view = (subject: string): SubjectView => ({
      subject,
      aliasing: false,
      keys: [
        {
          key: "k",
          spellings: ["k"],
          keepAll: [],
          conflict: false,
          claims: Array.from({ length: 120 }, (_, n) => line(n)),
        },
      ],
    });
    const a = buildViewRecords([view("topic:a"), view("topic:b")]).records;
    const b = buildViewRecords([view("topic:b"), view("topic:a")]).records;
    expect([...a]).toEqual([...b]);
    expect(JSON.parse(a.get(rkeyFor("topic:a")) ?? "{}").historyTruncated).toBeGreaterThan(0);
  });

  it("an encode failure for one subject skips that subject only; its published record is neither rewritten nor deleted [gap: valid records cannot reach this path, so the cycle wiring is untested]", async () => {
    const good: SubjectView = { subject: "topic:good", aliasing: false, keys: [] };
    const bad: SubjectView = {
      subject: "topic:bad",
      aliasing: false,
      keys: [
        {
          key: "k",
          spellings: ["k"],
          latest: { value: "\ud800", uri: "at://x" },
          keepAll: [],
          conflict: false,
          claims: [],
        },
      ],
    };
    const report = buildViewRecords([bad, good]);
    expect(report.skipped).toEqual([rkeyFor("topic:bad")]);
    expect(report.records.has(rkeyFor("topic:good"))).toBe(true);
    expect(report.records.has(rkeyFor("topic:bad"))).toBe(false);
    const existing: Rec = {
      ...OLD_VIEW,
      uri: `at://${ALMANAC}/${VIEW_NSID}/${rkeyFor("topic:bad")}`,
    };
    const { fetch, puts, deletes } = pds(new Map(), [existing, OLD_VIEW]);
    const publisher = new Publisher(await login(fetch), VIEW_NSID);
    const r = await publisher.reconcile(fetch, report.records, new Set(report.skipped));
    expect(r.failed).toEqual([]);
    expect(deletes).toEqual([rkeyFor("topic:old")]);
    expect(puts.has(rkeyFor("topic:bad"))).toBe(false);
    expect(puts.has(rkeyFor("topic:good"))).toBe(true);
  });
});
