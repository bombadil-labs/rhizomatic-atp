import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AtReader,
  CLAIM_NSID,
  LIMITS,
  MAX_RECORD_BYTES,
  ROLES,
  encodeRecord,
  mapRecord,
  pollRepos,
  validateClaim,
  writesNeeded,
  type FetchLike,
  type FetchedRecord,
} from "../src/index.js";

const ALICE = "did:plc:bridgetestalice";
const BOB = "did:plc:bridgetestbob";
const base = { $type: CLAIM_NSID, subject: "topic:t", key: "k", value: "v", createdAt: 10 };
const rec = (did: string, rkey: string, cid: string, value: object = base): FetchedRecord => ({
  uri: `at://${did}/${CLAIM_NSID}/${rkey}`,
  cid,
  value,
});
const A1 = rec(ALICE, "r1", "bafya");
const B1 = rec(BOB, "r1", "bafyb", { ...base, value: "w", createdAt: 20 });
const B1_NEW = rec(BOB, "r1", "bafyc", { ...base, value: "x", createdAt: 30 });
const NEG_A1 = rec(BOB, "r2", "bafyd", {
  ...base,
  value: "y",
  createdAt: 40,
  negates: { uri: A1.uri, cid: A1.cid },
});

describe("strict claim validation", () => {
  it("accepts a well-formed record and keeps every field exactly", () => {
    const full = {
      ...base,
      source: "https://example.com/x",
      negates: { uri: A1.uri, cid: "bafy" },
    };
    expect(validateClaim(full)).toEqual({ ok: true, value: full });
  });

  const cases: [string, unknown, string][] = [
    ["a non-object", "text", "record must be an object"],
    ["an unknown field", { ...base, extra: 1 }, "unknown field extra"],
    ["a wrong $type", { ...base, $type: "app.bsky.feed.post" }, "$type must be"],
    ["a float createdAt", { ...base, createdAt: 1.5 }, "createdAt must be a non-negative integer"],
    [
      "a string createdAt",
      { ...base, createdAt: "10" },
      "createdAt must be a non-negative integer",
    ],
    [
      "a negative createdAt",
      { ...base, createdAt: -1 },
      "createdAt must be a non-negative integer",
    ],
    ["a number value", { ...base, value: 16 }, "value must be a string"],
    ["an empty key", { ...base, key: "" }, "key must not be empty"],
    [
      "an over-long value",
      { ...base, value: "x".repeat(LIMITS.value + 1) },
      `value is longer than ${LIMITS.value} UTF-8 bytes`,
    ],
    [
      "an over-long key counted in UTF-8 bytes",
      { ...base, key: "é".repeat(LIMITS.key / 2 + 1) },
      `key is longer than ${LIMITS.key} UTF-8 bytes`,
    ],
    ["a subject with no known prefix", { ...base, subject: "thing:x" }, "subject must start with"],
    ["a bare prefix as subject", { ...base, subject: "topic:" }, "subject must start with"],
    ["a malformed DID subject", { ...base, subject: "did:PLC" }, "subject is not a valid DID"],
    ["a source with another scheme", { ...base, source: "ftp://x" }, "source must be an https://"],
    [
      "a negates ref with an extra field",
      { ...base, negates: { uri: A1.uri, cid: "bafy", rkey: "r1" } },
      "negates has unknown field rkey",
    ],
    [
      "a negates ref to another collection",
      { ...base, negates: { uri: `at://${ALICE}/app.bsky.feed.post/r1`, cid: "bafy" } },
      `negates.uri must name a ${CLAIM_NSID}`,
    ],
    [
      "a negates ref with a malformed cid",
      { ...base, negates: { uri: A1.uri, cid: "Qm123" } },
      "negates.cid must be a base32 CID string",
    ],
  ];
  for (const [name, value, reason] of cases) {
    it(`rejects ${name} with a reason`, () => {
      const r = validateClaim(value);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(reason);
    });
  }

  it("rejects a record whose uri is in another collection, a bad cid, or a self-negation", () => {
    expect(mapRecord({ ...A1, uri: `at://${ALICE}/app.bsky.feed.post/r1` })).toEqual({
      ok: false,
      reason: `uri collection must be ${CLAIM_NSID}`,
    });
    expect(mapRecord({ ...A1, cid: "not a cid" }).ok).toBe(false);
    const self = rec(ALICE, "r9", "bafyz", {
      ...base,
      negates: { uri: A1.uri.replace("r1", "r9"), cid: "bafyz" },
    });
    expect(mapRecord(self)).toEqual({ ok: false, reason: "a claim cannot negate its own record" });
  });

  it("the lexicon draft names the NSID constant and the stated string limits", () => {
    const lexicon = JSON.parse(
      readFileSync(new URL("../src/claim.lexicon.json", import.meta.url), "utf8"),
    );
    expect(lexicon.id).toBe(CLAIM_NSID);
    const props = lexicon.defs.main.record.properties;
    for (const f of ["subject", "key", "value", "source"] as const) {
      expect(props[f].maxLength).toBe(LIMITS[f]);
    }
    expect(props.createdAt.type).toBe("integer");
  });
});

describe("record to delta mapping", () => {
  it("is pure, takes the repository DID as author and keeps the uri and cid as pointers", () => {
    const one = mapRecord(A1);
    const two = mapRecord(structuredClone(A1));
    if (!one.ok || !two.ok) throw new Error("mapping failed");
    expect(one.value.delta.id).toBe(two.value.delta.id);
    const { claims } = one.value.delta;
    expect(claims.author).toBe(ALICE);
    expect([claims.timestamp, claims.validFrom]).toEqual([10, 10]);
    expect(one.value.delta.sig).toBeUndefined();
    expect(claims.pointers).toEqual([
      { role: ROLES.subject, target: { kind: "entity", entity: { id: "topic:t", context: "k" } } },
      { role: ROLES.value, target: { kind: "primitive", value: "v" } },
      {
        role: ROLES.record,
        target: { kind: "entity", entity: { id: A1.uri, context: "at.claim" } },
      },
      { role: ROLES.cid, target: { kind: "primitive", value: "bafya" } },
    ]);
  });

  it("gives a different delta for the same content under a different cid", () => {
    const a = mapRecord(A1);
    const b = mapRecord({ ...A1, cid: "bafyother" });
    if (!a.ok || !b.ok) throw new Error("mapping failed");
    expect(a.value.delta.id).not.toBe(b.value.delta.id);
  });
});

describe("the reader keeps what it has read", () => {
  it("re-reading the same uri and cid adds no delta", () => {
    const reader = new AtReader();
    expect(reader.observe([A1, B1], { complete: true }).added).toHaveLength(2);
    const again = reader.observe([B1, A1], { complete: true });
    expect(again).toEqual({ added: [], rejected: [], dangling: [] });
    expect(reader.set.size).toBe(2);
  });

  it("keeps a replaced record and a deleted record and marks them replaced and gone", () => {
    const reader = new AtReader();
    reader.observe([A1, B1], { complete: true });
    const b1 = mapRecord(B1);
    const a1 = mapRecord(A1);
    if (!b1.ok || !a1.ok) throw new Error("mapping failed");
    reader.observe([B1_NEW], { complete: true });
    expect(reader.set.has(b1.value.delta.id)).toBe(true);
    expect(reader.set.has(a1.value.delta.id)).toBe(true);
    expect(reader.set.size).toBe(3);
    expect(reader.statusOf(B1)).toBe("replaced");
    expect(reader.statusOf(B1_NEW)).toBe("live");
    expect(reader.statusOf(A1)).toBe("gone");
  });

  it("an incomplete snapshot marks nothing gone", () => {
    const reader = new AtReader();
    reader.observe([A1, B1], { complete: true });
    reader.observe([B1], { complete: false });
    expect(reader.statusOf(A1)).toBe("live");
  });

  it("maps a resolved negates ref to a negation delta of the target delta", () => {
    const reader = new AtReader();
    const report = reader.observe([A1, NEG_A1], { complete: true });
    const a1 = mapRecord(A1);
    if (!a1.ok) throw new Error("mapping failed");
    expect(report.dangling).toEqual([]);
    expect(report.added).toHaveLength(3);
    const negations = [...reader.set].filter((d) =>
      d.claims.pointers.some(
        (p) =>
          p.role === "negates" &&
          p.target.kind === "delta" &&
          p.target.deltaRef.delta === a1.value.delta.id,
      ),
    );
    expect(negations.map((n) => n.claims.author)).toEqual([BOB]);
    expect(reader.negatedBy(a1.value.delta.id).map((c) => c.uri)).toEqual([NEG_A1.uri]);
  });

  it("reports a ref to an unseen record as dangling, adds no negation, and resolves it when the target arrives", () => {
    const reader = new AtReader();
    const first = reader.observe([NEG_A1], { complete: true });
    expect(first.dangling).toEqual([
      { uri: NEG_A1.uri, cid: NEG_A1.cid, ref: { uri: A1.uri, cid: A1.cid } },
    ]);
    expect(reader.set.size).toBe(1);
    const second = reader.observe([NEG_A1, A1], { complete: true });
    expect(second.dangling).toEqual([]);
    expect(reader.set.size).toBe(3);
  });

  it("a ref whose uri is known but whose cid differs stays dangling and is never guessed", () => {
    const reader = new AtReader();
    const wrongCid = rec(ALICE, "r3", "bafye", {
      ...base,
      negates: { uri: B1.uri, cid: "bafyzz" },
    });
    const report = reader.observe([B1, wrongCid], { complete: true });
    expect(report.dangling.map((d) => d.uri)).toEqual([wrongCid.uri]);
    expect(reader.set.size).toBe(2);
  });

  it("rejects a uri listed twice in one snapshot and a known uri and cid with new content", () => {
    const reader = new AtReader();
    const twice = reader.observe([A1, { ...A1, cid: "bafyq" }], { complete: true });
    expect(twice.rejected.map((r) => r.reason)).toEqual([
      "uri appears twice in one snapshot (cid bafya first)",
    ]);
    const changed = reader.observe([{ ...A1, value: { ...base, value: "changed" } }], {
      complete: true,
    });
    expect(changed.rejected.map((r) => r.reason)).toEqual([
      "this uri and cid were read before with different content",
    ]);
    expect(reader.set.size).toBe(1);
    expect(reader.statusOf(A1)).toBe("gone");
  });
});

describe("AT data model JSON", () => {
  it("sorts keys at every depth so equal records give equal strings", () => {
    expect(encodeRecord({ b: 1, a: { d: [true, null], c: "x" } })).toBe(
      '{"a":{"c":"x","d":[true,null]},"b":1}',
    );
    expect(encodeRecord({ a: { c: "x", d: [true, null] }, b: 1 })).toBe(
      encodeRecord({ b: 1, a: { d: [true, null], c: "x" } }),
    );
  });

  it("refuses a float, an undefined field, a long string and an over-size record", () => {
    expect(() => encodeRecord({ n: 0.5 })).toThrow("record.n is not a safe integer");
    expect(() => encodeRecord({ u: undefined } as never)).toThrow("not in the AT data model");
    expect(() => encodeRecord({ s: "x".repeat(5000) })).toThrow("longer than 4096");
    const many = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`k${i}`, "x".repeat(4000)]),
    );
    expect(() => encodeRecord(many)).toThrow(`the bound is ${MAX_RECORD_BYTES}`);
  });

  it("writesNeeded returns only changed or new records and the removed rkeys", () => {
    const prev = new Map([
      ["a", "1"],
      ["b", "2"],
      ["c", "3"],
    ]);
    expect(writesNeeded(prev, new Map(prev))).toEqual({ put: [], delete: [] });
    const next = new Map([
      ["a", "1"],
      ["b", "20"],
      ["d", "4"],
    ]);
    expect(writesNeeded(prev, next)).toEqual({
      put: [
        { rkey: "b", json: "20" },
        { rkey: "d", json: "4" },
      ],
      delete: ["c"],
    });
  });
});

type Reply = { status: number; body?: unknown } | Error;

function fakeFetch(routes: Record<string, Reply>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    const reply = routes[url.replace("https://pds.test/xrpc/", "")];
    if (reply === undefined) return { ok: false, status: 404, json: async () => ({}) };
    if (reply instanceof Error) throw reply;
    return { ok: reply.status === 200, status: reply.status, json: async () => reply.body };
  };
  return { fetch, calls };
}

const repos = (q: string) => `com.atproto.sync.listRepos?${q}`;
const records = (did: string, q = "") =>
  `com.atproto.repo.listRecords?repo=${encodeURIComponent(did)}&collection=${CLAIM_NSID}&limit=2${q}`;
const entry = (r: FetchedRecord) => ({ uri: r.uri, cid: r.cid, value: r.value });

describe("pollRepos", () => {
  it("follows cursors on both listRepos and listRecords and returns every record", async () => {
    const A2 = rec(ALICE, "r2", "bafyf");
    const A3 = rec(ALICE, "r3", "bafyg");
    const { fetch, calls } = fakeFetch({
      [repos("limit=2")]: { status: 200, body: { repos: [{ did: ALICE }], cursor: "p2" } },
      [repos("limit=2&cursor=p2")]: { status: 200, body: { repos: [{ did: BOB }] } },
      [records(ALICE)]: { status: 200, body: { records: [entry(A1), entry(A2)], cursor: "c2" } },
      [records(ALICE, "&cursor=c2")]: { status: 200, body: { records: [entry(A3)], cursor: "c3" } },
      [records(ALICE, "&cursor=c3")]: { status: 200, body: { records: [], cursor: "c4" } },
      [records(BOB)]: { status: 200, body: { records: [entry(B1)] } },
    });
    const result = await pollRepos({
      fetch,
      pdsUrl: "https://pds.test/",
      collection: CLAIM_NSID,
      pageLimit: 2,
    });
    expect(result.errors).toEqual([]);
    expect(result.records.map((r) => r.uri)).toEqual([A1.uri, A2.uri, A3.uri, B1.uri]);
    expect(calls).toHaveLength(6);
  });

  it("reports an HTTP error, a malformed page, a foreign record and a thrown fetch without dropping the rest", async () => {
    const CAROL = "did:plc:bridgetestcarol";
    const DAVE = "did:plc:bridgetestdave";
    const { fetch } = fakeFetch({
      [repos("limit=2")]: {
        status: 200,
        body: {
          repos: [{ did: ALICE }, { did: BOB }, { did: CAROL }, { did: DAVE }, { nodid: 1 }],
        },
      },
      [records(ALICE)]: { status: 500 },
      [records(BOB)]: { status: 200, body: { records: "nope" } },
      [records(CAROL)]: { status: 200, body: { records: [entry(A1), { uri: "x" }] } },
      [records(DAVE)]: new Error("connection reset"),
    });
    const result = await pollRepos({
      fetch,
      pdsUrl: "https://pds.test",
      collection: CLAIM_NSID,
      pageLimit: 2,
    });
    expect(result.records).toEqual([]);
    expect(
      result.errors.map((e) => [e.stage, e.did ?? "", e.message.replace(/ from .*/, "")]),
    ).toEqual([
      ["listRepos", "", "a repo entry has no did string"],
      ["listRecords", ALICE, "HTTP 500"],
      ["listRecords", BOB, "com.atproto.repo.listRecords page has no records array"],
      ["listRecords", CAROL, `record ${A1.uri} is not in repo ${CAROL}`],
      ["listRecords", CAROL, "a record entry lacks uri, cid or value"],
      ["listRecords", DAVE, expect.stringContaining("connection reset")],
    ]);
  });

  it("reports a repeated cursor instead of looping", async () => {
    const { fetch } = fakeFetch({
      [repos("limit=2")]: { status: 200, body: { repos: [{ did: ALICE }], cursor: "same" } },
      [repos("limit=2&cursor=same")]: {
        status: 200,
        body: { repos: [{ did: ALICE }], cursor: "same" },
      },
      [records(ALICE)]: { status: 200, body: { records: [] } },
    });
    const result = await pollRepos({
      fetch,
      pdsUrl: "https://pds.test",
      collection: CLAIM_NSID,
      pageLimit: 2,
    });
    expect(result.errors.map((e) => e.message)).toEqual([
      "com.atproto.sync.listRepos repeated cursor same",
    ]);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [
    ...text.matchAll(
      /(?:import|export)[^"']*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g,
    ),
  ].map((m) => m[1] ?? m[2] ?? "");
}

describe("the layer boundary", () => {
  const root = new URL("..", import.meta.url).pathname;

  it("no file in src imports from apps or from a path outside src", () => {
    const files = sourceFiles(join(root, "src"));
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) {
      for (const s of specifiers(file)) {
        expect(
          /^\.\/[\w-]+\.js$/.test(s) || s === "@bombadil/rhizomatic",
          `${file} imports ${s}`,
        ).toBe(true);
      }
    }
  });

  it("the almanac imports only the bridge index, its own files and the published library", () => {
    const allowed = new Set(["../../src/index.js", "@bombadil/rhizomatic"]);
    for (const file of sourceFiles(join(root, "apps/almanac"))) {
      for (const s of specifiers(file)) {
        expect(allowed.has(s) || /^\.\/[\w-]+\.js$/.test(s), `${file} imports ${s}`).toBe(true);
      }
    }
  });
});
