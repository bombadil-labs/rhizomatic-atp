import { readFileSync, readdirSync } from "node:fs";
import { evalTerm, parseTerm } from "@bombadil/rhizomatic";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AtReader,
  CLAIM_NSID,
  LIMITS,
  MAX_NEGATION_CHAIN,
  MAX_RECORD_BYTES,
  ROLES,
  encodeRecord,
  mapRecord,
  pollRepos,
  tidMs,
  validateClaim,
  writesNeeded,
  type FetchLike,
  type PollState,
  type FetchedRecord,
} from "../src/index.js";
import { tidAtMs, tidOf } from "./tid.js";

const ALICE = "did:plc:bridgetestalice";
const BOB = "did:plc:bridgetestbob";
const t = (ms: number): string => new Date(ms).toISOString();
const base = { $type: CLAIM_NSID, subject: "topic:t", key: "k", value: "v", createdAt: t(10) };
const rec = (did: string, rkey: string, cid: string, value: object = base): FetchedRecord => ({
  uri: `at://${did}/${CLAIM_NSID}/${rkey}`,
  cid,
  value,
});
const A1 = rec(ALICE, "r1", "bafya");
const idOf = (r: FetchedRecord): string => {
  const m = mapRecord(r);
  if (!m.ok) throw new Error(m.reason);
  return m.value.delta.id;
};
const LIVE_CLAIMS = parseTerm({
  op: "select",
  pred: { hasPointer: { role: { exact: "subject" } } },
  in: { op: "mask", policy: "drop", in: "input" },
});
const liveIds = (reader: AtReader): string[] => {
  const r = evalTerm(LIVE_CLAIMS, reader.set, 1_000_000);
  if (r.sort !== "dset") throw new Error("not a set");
  return r.set.ids();
};
const B1 = rec(BOB, "r1", "bafyb", { ...base, value: "w", createdAt: t(20) });
const B1_NEW = rec(BOB, "r1", "bafyc", { ...base, value: "x", createdAt: t(30) });
const NEG_A1 = rec(BOB, "r2", "bafyd", {
  ...base,
  value: "y",
  createdAt: t(40),
  negates: { uri: A1.uri, cid: A1.cid },
});

describe("strict claim validation", () => {
  it("accepts a well-formed record and keeps every field exactly", () => {
    const full = {
      ...base,
      source: "https://example.com/x",
      negates: { uri: A1.uri, cid: "bafy" },
    };
    expect(validateClaim(full, "r1")).toEqual({
      ok: true,
      value: { record: full, at: 10, timeFrom: "record" },
    });
  });

  const cases: [string, unknown, string][] = [
    ["a non-object", "text", "record must be an object"],
    ["an unknown field", { ...base, extra: 1 }, "unknown field extra"],
    ["a wrong $type", { ...base, $type: "app.bsky.feed.post" }, "$type must be"],
    ["a number createdAt", { ...base, createdAt: 10 }, "createdAt must be an AT Protocol datetime"],
    [
      "a datetime with no timezone",
      { ...base, createdAt: "2026-11-22T10:00:00" },
      "createdAt must be an AT Protocol datetime",
    ],
    [
      "a date that Date.parse would guess at",
      { ...base, createdAt: "Nov 22 2026" },
      "createdAt must be an AT Protocol datetime",
    ],
    [
      "an impossible calendar date",
      { ...base, createdAt: "2026-02-30T10:00:00Z" },
      "createdAt must be an AT Protocol datetime",
    ],
    [
      "a lower-case t and z",
      { ...base, createdAt: "2026-11-22t10:00:00z" },
      "createdAt must be an AT Protocol datetime",
    ],
    [
      "the -00:00 unknown offset",
      { ...base, createdAt: "2026-11-22T10:00:00-00:00" },
      "createdAt must be an AT Protocol datetime",
    ],
    [
      "a bare number string createdAt",
      { ...base, createdAt: "10" },
      "createdAt must be an AT Protocol datetime",
    ],
    [
      "a date-only createdAt",
      { ...base, createdAt: "2026-11-22" },
      "createdAt must be an AT Protocol datetime",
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
      const r = validateClaim(value, "r1");
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(reason);
    });
  }

  it("rejects a lone surrogate in any string field", () => {
    for (const field of ["subject", "key", "value", "source"] as const) {
      const bad =
        field === "subject" ? "topic:a\ud800" : field === "source" ? "https://x/\udc00" : "a\ud800";
      const r = validateClaim({ ...base, [field]: bad }, "r1");
      expect(r).toEqual({ ok: false, reason: `${field} is not well-formed Unicode` });
    }
    expect(mapRecord({ ...A1, uri: `${A1.uri}\ud800` }).ok).toBe(false);
  });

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
    expect([props.createdAt.type, props.createdAt.format]).toEqual(["string", "datetime"]);
    expect(lexicon.defs.main.record.required).toEqual(["subject", "key", "value"]);
  });
});

describe("the time of a claim", () => {
  const NOW_US = 1795435200123456;
  const keyless = { $type: CLAIM_NSID, subject: "topic:t", key: "k", value: "v" };
  const tidRec = (rkey: string, cid = "bafyt", value: object = keyless) =>
    rec(ALICE, rkey, cid, value);
  const NO_TIME = "no createdAt, and the record key is not a TID";

  it("decodes a TID record key to whole milliseconds since the Unix epoch", () => {
    expect(tidMs("2222222222222")).toBe(0);
    expect(tidMs("3n2y3ep66m22b")).toBe(Date.UTC(2026, 10, 23, 12, 0, 0, 123));
    expect(tidOf(NOW_US, 7)).toBe("3n2y3ep66m22b");
    for (const us of [0, 999, 1000, NOW_US, 2 ** 53 - 1]) {
      for (const clock of [0, 1, 1023]) {
        expect(tidMs(tidOf(us, clock))).toBe(Math.floor(us / 1000));
      }
    }
    expect(tidMs("bzzzzzzzzzzzz")).toBe(9007199254740);
    expect(Number((2n ** 53n - 1n) / 1000n)).toBe(9007199254740);
  });

  it("refuses a record key that is not a TID", () => {
    for (const rkey of [
      "",
      "222222222222",
      "22222222222222",
      "k222222222222",
      "c222222222222",
      "jzzzzzzzzzzzz",
      "z222222222222",
      "1222222222222",
      "2222222222220",
      "222222222222A",
      "3N2Y3EP66M22B",
      "3n2y3ep66m2-b",
      "seed.0123456789abcdef0123456789abcdef",
      "r1",
    ]) {
      expect(tidMs(rkey), rkey).toBeUndefined();
    }
  });

  it("a claim with no createdAt and a TID key takes the time of the key", () => {
    const rkey = tidOf(NOW_US, 3);
    expect(validateClaim(keyless, rkey)).toEqual({
      ok: true,
      value: { record: keyless, at: Math.floor(NOW_US / 1000), timeFrom: "key" },
    });
    const m = mapRecord(tidRec(rkey));
    if (!m.ok) throw new Error(m.reason);
    expect([m.value.at, m.value.timeFrom]).toEqual([Math.floor(NOW_US / 1000), "key"]);
    expect([m.value.delta.claims.timestamp, m.value.delta.claims.validFrom]).toEqual([
      Math.floor(NOW_US / 1000),
      Math.floor(NOW_US / 1000),
    ]);
  });

  it("a claim with no createdAt and a key that is not a TID is refused with the reason", () => {
    expect(validateClaim(keyless, "r1")).toEqual({ ok: false, reason: NO_TIME });
    expect(mapRecord(tidRec("r1"))).toEqual({ ok: false, reason: NO_TIME });
    expect(mapRecord(tidRec("k222222222222"))).toEqual({ ok: false, reason: NO_TIME });
  });

  it("a key whose top bit is set is a legal record key but gives no time", () => {
    expect(mapRecord(tidRec("c222222222222"))).toEqual({ ok: false, reason: NO_TIME });
    const m = mapRecord(tidRec("c222222222222", "bafyt", base));
    if (!m.ok) throw new Error(m.reason);
    expect([m.value.at, m.value.timeFrom]).toEqual([10, "record"]);
  });

  it("a claim with both a createdAt and a TID key takes the createdAt", () => {
    const m = mapRecord(tidRec(tidOf(NOW_US), "bafyt", base));
    if (!m.ok) throw new Error(m.reason);
    expect([m.value.at, m.value.timeFrom]).toEqual([10, "record"]);
  });

  it("a malformed createdAt is refused also when the key is a TID", () => {
    const r = mapRecord(tidRec(tidOf(NOW_US), "bafyt", { ...base, createdAt: "yesterday" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/^createdAt must be an AT Protocol datetime/);
    expect(validateClaim({ ...keyless, createdAt: undefined }, tidOf(NOW_US)).ok).toBe(false);
  });

  it("a keyless-time record maps to the same delta id on every read, and distinct records do not collide", () => {
    const rkey = tidAtMs(5_000, 17, 2);
    const one = idOf(tidRec(rkey));
    expect(idOf(structuredClone(tidRec(rkey)))).toBe(one);
    const reader = new AtReader();
    reader.observe([tidRec(rkey)], { complete: true });
    reader.observe([structuredClone(tidRec(rkey))], { complete: true });
    expect(reader.set.ids()).toEqual([one]);
    const others = [
      idOf(tidRec(tidAtMs(5_000, 17, 3))),
      idOf(tidRec(tidAtMs(5_001, 17, 2))),
      idOf(tidRec(rkey, "bafyother")),
      idOf(rec(BOB, rkey, "bafyt", keyless)),
      idOf(tidRec(rkey, "bafyu", { ...keyless, createdAt: t(5_000) })),
    ];
    expect(new Set([one, ...others]).size).toBe(6);
  });

  it("a record with createdAt keeps the delta id it had before the record key could give the time", () => {
    expect(idOf(A1)).toBe("1e2030e17a151852f091ea41c6173ad2e03758bbbaf77884760395edece82dd9d98e");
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

  it("reads a datetime with an offset or extra precision to whole milliseconds", () => {
    const at = (createdAt: string) => {
      const m = mapRecord({ ...A1, value: { ...base, createdAt } });
      if (!m.ok) throw new Error(m.reason);
      return m.value.delta.claims.timestamp;
    };
    expect(at("2026-11-22T10:00:00.123456789Z")).toBe(Date.UTC(2026, 10, 22, 10, 0, 0, 123));
    expect(at("2026-11-22T12:30:00+02:30")).toBe(Date.UTC(2026, 10, 22, 10, 0, 0));
    expect(at("2026-11-22T10:00:00.9Z")).toBe(Date.UTC(2026, 10, 22, 10, 0, 0, 900));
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
    expect(negations.map((n) => reader.recordOf(n.id)?.uri)).toEqual([NEG_A1.uri]);
  });

  it("reports a ref to an unseen record as dangling, adds no negation, and resolves it when only the target arrives later", () => {
    const reader = new AtReader();
    const first = reader.observe([NEG_A1], { complete: true });
    expect(first.dangling).toEqual([
      { uri: NEG_A1.uri, cid: NEG_A1.cid, ref: { uri: A1.uri, cid: A1.cid }, reason: "unseen" },
    ]);
    expect(reader.set.size).toBe(1);
    const second = reader.observe([A1], { complete: false });
    expect(second.dangling).toEqual([]);
    expect(reader.set.size).toBe(3);
    expect(liveIds(reader)).toEqual([idOf(NEG_A1)]);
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

  it("rejects every record of a uri listed with two cids in one snapshot, in either order, and marks the uri ambiguous", () => {
    for (const order of [
      [A1, { ...A1, cid: "bafyq" }],
      [{ ...A1, cid: "bafyq" }, A1],
    ]) {
      const reader = new AtReader();
      const twice = reader.observe(order, { complete: true });
      expect(twice.rejected.map((r) => [r.cid, r.reason])).toEqual([
        ["bafya", "uri appears with more than one cid in one snapshot"],
        ["bafyq", "uri appears with more than one cid in one snapshot"],
      ]);
      expect(reader.set.size).toBe(0);
      expect(reader.statusOf(A1)).toBe("ambiguous");
    }
  });

  it("accepts the same uri and cid listed twice with the same content once", () => {
    const reader = new AtReader();
    expect(reader.observe([A1, structuredClone(A1)], { complete: true }).rejected).toEqual([]);
    expect(reader.set.size).toBe(1);
  });

  it("rejects a known uri and cid with new content, keeps the first delta and marks the uri ambiguous", () => {
    const reader = new AtReader();
    reader.observe([A1], { complete: true });
    const changed = reader.observe([{ ...A1, value: { ...base, value: "changed" } }], {
      complete: true,
    });
    expect(changed.rejected.map((r) => r.reason)).toEqual([
      "this uri and cid were read before with different content",
    ]);
    expect(reader.set.size).toBe(1);
    expect(reader.statusOf(A1)).toBe("ambiguous");
  });

  it("rejects a replay of one uri and cid whose negates ref changed, and the ref is part of the claim id", () => {
    const toA = rec(BOB, "r5", "bafyr", { ...base, negates: { uri: A1.uri, cid: A1.cid } });
    const toB = rec(BOB, "r5", "bafyr", { ...base, negates: { uri: B1.uri, cid: B1.cid } });
    expect(idOf(toA)).not.toBe(idOf(toB));
    const reader = new AtReader();
    reader.observe([A1, B1, toA], { complete: true });
    const replay = reader.observe([A1, B1, toB], { complete: true });
    expect(replay.rejected.map((r) => r.reason)).toEqual([
      "this uri and cid were read before with different content",
    ]);
    expect(reader.statusOf(toA)).toBe("ambiguous");
    expect(liveIds(reader).sort()).toEqual([idOf(A1), idOf(B1), idOf(toA)].sort());
  });

  it("a replay of a live negator whose new content fails validation marks it ambiguous and its negation stops", () => {
    const reader = new AtReader();
    reader.observe([A1, NEG_A1], { complete: true });
    expect(liveIds(reader)).toEqual([idOf(NEG_A1)]);
    const broken = { ...NEG_A1, value: { ...(NEG_A1.value as object), createdAt: "yesterday" } };
    const replay = reader.observe([A1, broken], { complete: true });
    expect(replay.rejected.map((r) => r.reason)).toEqual([
      "this uri and cid were read before with different content",
    ]);
    expect(reader.statusOf(NEG_A1)).toBe("ambiguous");
    expect(liveIds(reader).sort()).toEqual([idOf(A1), idOf(NEG_A1)].sort());
  });

  it("a cycle that closes in a later read retracts the negation emitted before it closed", () => {
    const uriOf = (rkey: string) => `at://${ALICE}/${CLAIM_NSID}/${rkey}`;
    const ref = (rkey: string, cid: string) => ({ negates: { uri: uriOf(rkey), cid } });
    const A = rec(ALICE, "ca", "bafyca", { ...base, value: "a", ...ref("cb", "bafycb") });
    const B = rec(ALICE, "cb", "bafycb", { ...base, value: "b", ...ref("cc", "bafycc") });
    const C = rec(ALICE, "cc", "bafycc", { ...base, value: "c", ...ref("ca", "bafyca") });
    const later = new AtReader();
    later.observe([A, B], { complete: true });
    expect(liveIds(later)).toEqual([idOf(A)]);
    later.observe([A, B, C], { complete: true });
    const once = new AtReader();
    once.observe([A, B, C], { complete: true });
    expect(liveIds(later).sort()).toEqual([idOf(A), idOf(B), idOf(C)].sort());
    expect([...later.set.ids()].sort()).toEqual([...once.set.ids()].sort());
    expect(later.observe([A, B, C], { complete: true }).dangling.map((d) => d.reason)).toEqual([
      "cycle",
      "cycle",
      "cycle",
    ]);
  });

  describe("a direct negation does not depend on its target's own chain", () => {
    const B32 = "abcdefghijklmnopqrstuvwxyz234567";
    const cidOf = (tag: string, n: number) => {
      let out = "";
      for (let k = n; out === "" || k > 0; k = Math.floor(k / 32)) out = B32[k % 32] + out;
      return `bafy${tag}${out}`;
    };
    const link = (did: string, tag: string, n: number, refs: boolean, value = `v${n}`) =>
      rec(did, `${tag}${n}`, cidOf(tag, n), {
        ...base,
        value,
        ...(refs
          ? { negates: { uri: `at://${did}/${CLAIM_NSID}/${tag}${n - 1}`, cid: cidOf(tag, n - 1) } }
          : {}),
      });
    const chainOf = (did: string, tag: string, length: number) =>
      Array.from({ length }, (_, n) => link(did, tag, n, n > 0));
    const negations = (reader: AtReader, by: FetchedRecord) =>
      [...reader.set]
        .filter((d) => reader.recordOf(d.id)?.uri === by.uri && d.id !== idOf(by))
        .map((d) => d.claims.pointers.find((p) => p.role === "negates"))
        .flatMap((p) => (p?.target.kind === "delta" ? [p.target.deltaRef.delta] : []));

    it("a retraction stays when the target's chain through another account grows past MAX_NEGATION_CHAIN refs", () => {
      const bob = chainOf(BOB, "bc", MAX_NEGATION_CHAIN);
      const top = bob[MAX_NEGATION_CHAIN - 1] as FetchedRecord;
      const a = rec(ALICE, "a", "bafyalicea", {
        ...base,
        value: "open",
        negates: { uri: top.uri, cid: top.cid },
      });
      const r = rec(ALICE, "r", "bafyalicer", {
        ...base,
        value: "withdrawn",
        negates: { uri: a.uri, cid: a.cid },
      });
      const replaced = { ...top, cid: "bafybobreplaced", value: { ...base, value: "other" } };
      const reader = new AtReader();
      reader.observe([...bob.slice(0, -1), top, a, r], { complete: true });
      for (const snapshot of [
        [...bob.slice(0, -1), replaced, a, r],
        [...bob.slice(0, -1), top, a, r],
      ]) {
        const report = reader.observe(snapshot, { complete: true });
        expect(report.dangling).toEqual([]);
        expect(negations(reader, r)).toContain(idOf(a));
        expect(liveIds(reader)).not.toContain(idOf(a));
      }
      expect(reader.statusOf(top)).toBe("live");
    });

    it("a chain of 1,000 refs reads without error, each link negates its target, and no record holds more than MAX_NEGATION_CHAIN + 1 deltas", () => {
      const chain = chainOf(ALICE, "lc", 1_001);
      const reader = new AtReader();
      const report = reader.observe(chain, { complete: true });
      expect(report.dangling).toEqual([]);
      const perRecord = new Map<string, number>();
      const targets = new Set<string>();
      for (const d of reader.set) {
        const uri = reader.recordOf(d.id)?.uri ?? "";
        perRecord.set(uri, (perRecord.get(uri) ?? 0) + 1);
        const p = d.claims.pointers.find((x) => x.role === "negates");
        if (p?.target.kind === "delta") targets.add(`${uri} ${p.target.deltaRef.delta}`);
      }
      for (let n = 1; n < chain.length; n++) {
        const below = idOf(chain[n - 1] as FetchedRecord);
        expect(targets.has(`${(chain[n] as FetchedRecord).uri} ${below}`)).toBe(true);
      }
      expect(Math.max(...perRecord.values())).toBe(MAX_NEGATION_CHAIN + 1);
      expect(liveIds(reader)).toContain(idOf(chain[1_000] as FetchedRecord));
    }, 30_000);

    it("a record whose chain enters a cycle still negates its target; only the records on the cycle are refused", () => {
      const X = rec(ALICE, "x", "bafycyclex", {
        ...base,
        negates: { uri: `at://${ALICE}/${CLAIM_NSID}/y`, cid: "bafycycley" },
      });
      const Y = rec(ALICE, "y", "bafycycley", { ...base, negates: { uri: X.uri, cid: X.cid } });
      const Z = rec(ALICE, "z", "bafycyclez", { ...base, negates: { uri: X.uri, cid: X.cid } });
      const reader = new AtReader();
      const report = reader.observe([X, Y, Z], { complete: true });
      expect(report.dangling.map((d) => [d.uri, d.reason])).toEqual([
        [X.uri, "cycle"],
        [Y.uri, "cycle"],
      ]);
      expect(negations(reader, X)).toEqual([]);
      expect(negations(reader, Z)).toEqual([idOf(X)]);
    });
  });

  it("a repository read as fresh marks its missing records gone, and a stale one marks its records stale while its negation stays in force", () => {
    const reader = new AtReader();
    reader.observe([A1, B1, NEG_A1], { complete: true });
    reader.observe([A1], { complete: false, fresh: [ALICE], stale: [BOB] });
    expect([reader.statusOf(A1), reader.statusOf(B1), reader.statusOf(NEG_A1)]).toEqual([
      "live",
      "stale",
      "stale",
    ]);
    expect(liveIds(reader).sort()).toEqual([idOf(B1), idOf(NEG_A1)].sort());
  });

  it("an invalid replacement marks its predecessor replaced on a complete and on a partial read", () => {
    const broken = { ...A1, cid: "bafyn", value: { ...base, createdAt: "1.5" } };
    for (const complete of [true, false]) {
      const reader = new AtReader();
      reader.observe([A1], { complete: true });
      const report = reader.observe([broken], { complete });
      expect(report.rejected.map((r) => r.cid)).toEqual(["bafyn"]);
      expect(reader.statusOf(A1)).toBe("replaced");
      expect(reader.set.has(idOf(A1))).toBe(true);
    }
  });

  it("negating a negating record reinstates the record it negated", () => {
    const C = rec(ALICE, "r6", "bafys", {
      ...base,
      value: "z",
      createdAt: t(50),
      negates: { uri: NEG_A1.uri, cid: NEG_A1.cid },
    });
    for (const order of [
      [A1, NEG_A1, C],
      [C, NEG_A1, A1],
    ]) {
      const reader = new AtReader();
      reader.observe(order, { complete: true });
      expect(liveIds(reader).sort()).toEqual([idOf(A1), idOf(C)].sort());
    }
  });

  it("a replacement may negate its own earlier cid, but a record may not negate its own uri and cid", () => {
    const retract = rec(ALICE, "r1", "bafyn", { ...base, negates: { uri: A1.uri, cid: A1.cid } });
    expect(mapRecord(retract).ok).toBe(true);
    const reader = new AtReader();
    reader.observe([A1], { complete: true });
    reader.observe([retract], { complete: true });
    expect(liveIds(reader)).toEqual([idOf(retract)]);
    const self = rec(ALICE, "r1", "bafyn", { ...base, negates: { uri: A1.uri, cid: "bafyn" } });
    expect(mapRecord(self)).toEqual({ ok: false, reason: "a claim cannot negate its own record" });
  });

  it("a negation cycle among records is reported and adds no unbounded chain", () => {
    const X = rec(ALICE, "r7", "bafyx", {
      ...base,
      negates: { uri: A1.uri.replace("r1", "r8"), cid: "bafyy" },
    });
    const Y = rec(ALICE, "r8", "bafyy", { ...base, negates: { uri: X.uri, cid: "bafyx" } });
    const reader = new AtReader();
    const report = reader.observe([X, Y], { complete: true });
    expect(report.dangling.map((d) => [d.uri, d.reason])).toEqual([
      [X.uri, "cycle"],
      [Y.uri, "cycle"],
    ]);
    expect(reader.set.size).toBeLessThan(10);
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

  it("refuses an array hole, an over-long property name and a lone surrogate in a value or a name", () => {
    expect(() => encodeRecord({ a: new Array(2) as never })).toThrow("record.a[0] is a hole");
    expect(() => encodeRecord({ ["k".repeat(4097)]: 1 })).toThrow("property name");
    expect(() => encodeRecord({ s: "a\ud800" })).toThrow("not well-formed Unicode");
    expect(() => encodeRecord({ ["a\udc00"]: 1 })).toThrow("not well-formed Unicode");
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

type Reply = { status: number; body?: unknown; raw?: string } | Error;

function fakeFetch(routes: Record<string, Reply>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url.replace("https://pds.test/xrpc/", ""));
    const reply = routes[url.replace("https://pds.test/xrpc/", "")];
    if (reply === undefined) return new Response("{}", { status: 404 });
    if (reply instanceof Error) throw reply;
    return new Response(reply.raw ?? JSON.stringify(reply.body ?? {}), { status: reply.status });
  };
  return { fetch, calls };
}

const repos = (q = "") => `com.atproto.sync.listRepos?limit=1000${q}`;
const records = (did: string, q = "") =>
  `com.atproto.repo.listRecords?repo=${encodeURIComponent(did)}&collection=${CLAIM_NSID}&limit=2${q}`;
const entry = (r: FetchedRecord) => ({ uri: r.uri, cid: r.cid, value: r.value });
const repo = (did: string, rev: string) => ({ did, rev, head: "bafyhead", active: true });
const poll = (fetch: FetchLike, state?: PollState, extra: object = {}) =>
  pollRepos({
    fetch,
    pdsUrl: "https://pds.test/",
    collection: CLAIM_NSID,
    pageLimit: 2,
    ...(state === undefined ? {} : { state }),
    ...extra,
  });

describe("pollRepos", () => {
  const A2 = rec(ALICE, "r2", "bafyf");
  const A3 = rec(ALICE, "r3", "bafyg");

  it("follows cursors on both listRepos and listRecords, through an empty page, and returns every record", async () => {
    const { fetch, calls } = fakeFetch({
      [repos()]: { status: 200, body: { repos: [repo(ALICE, "1")], cursor: "p2" } },
      [repos("&cursor=p2")]: { status: 200, body: { repos: [], cursor: "p3" } },
      [repos("&cursor=p3")]: { status: 200, body: { repos: [repo(BOB, "1")] } },
      [records(ALICE)]: { status: 200, body: { records: [entry(A1), entry(A2)], cursor: "c2" } },
      [records(ALICE, "&cursor=c2")]: { status: 200, body: { records: [], cursor: "c3" } },
      [records(ALICE, "&cursor=c3")]: { status: 200, body: { records: [entry(A3)] } },
      [records(BOB)]: { status: 200, body: { records: [entry(B1)] } },
      [`com.atproto.sync.getLatestCommit?did=${encodeURIComponent(ALICE)}`]: {
        status: 200,
        body: { cid: "bafyhead", rev: "1" },
      },
    });
    const result = await poll(fetch);
    expect(result.errors).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.records.map((r) => r.uri)).toEqual([A1.uri, A2.uri, A3.uri, B1.uri]);
    expect(calls).toHaveLength(8);
    expect(calls.filter((c) => c.startsWith("com.atproto.sync.getLatestCommit"))).toHaveLength(1);
  });

  it("reports an HTTP error, a malformed page, a non-JSON body, a foreign record and a thrown fetch, each as a fixed code with no server text", async () => {
    const CAROL = "did:plc:bridgetestcarol";
    const DAVE = "did:plc:bridgetestdave";
    const ERIN = "did:plc:bridgetesterin";
    const { fetch } = fakeFetch({
      [repos()]: {
        status: 200,
        body: {
          repos: [
            repo(ALICE, "1"),
            repo(BOB, "1"),
            repo(CAROL, "1"),
            repo(DAVE, "1"),
            repo(ERIN, "1"),
            { nodid: 1 },
          ],
        },
      },
      [records(ALICE)]: { status: 500 },
      [records(BOB)]: { status: 200, body: { records: "nope" } },
      [records(CAROL)]: { status: 200, body: { records: [entry(A1), { uri: "x" }] } },
      [records(DAVE)]: new Error("connection reset"),
      [records(ERIN)]: { status: 200, raw: "<html>" },
    });
    const result = await poll(fetch);
    expect(result.records).toEqual([]);
    expect(result.complete).toBe(false);
    expect(result.errors.map((e) => [e.stage, e.did ?? "", e.message])).toEqual([
      ["listRepos", "", "bad_repo_entry"],
      ["listRecords", ALICE, "http_500"],
      ["listRecords", BOB, "no_items_array"],
      ["listRecords", CAROL, "record_outside_repo"],
      ["listRecords", DAVE, "network_error"],
      ["listRecords", ERIN, "not_json"],
    ]);
    expect(result.state.repos).toEqual({});
  });

  it("reports a repeated cursor instead of looping", async () => {
    const { fetch } = fakeFetch({
      [repos()]: { status: 200, body: { repos: [repo(ALICE, "1")], cursor: "same" } },
      [repos("&cursor=same")]: { status: 200, body: { repos: [], cursor: "same" } },
      [records(ALICE)]: { status: 200, body: { records: [] } },
    });
    const result = await poll(fetch);
    expect(result.errors.map((e) => e.message)).toEqual(["repeated_cursor"]);
    expect(result.complete).toBe(false);
  });

  it("reports a page over the byte bound and a page with more items than the limit", async () => {
    const { fetch } = fakeFetch({
      [repos()]: { status: 200, body: { repos: [repo(ALICE, "1"), repo(BOB, "1")] } },
      [records(ALICE)]: { status: 200, body: { records: [entry(A1)], pad: "x".repeat(5000) } },
      [records(BOB)]: { status: 200, body: { records: [entry(B1), entry(B1), entry(B1)] } },
    });
    const result = await poll(fetch, undefined, { maxPageBytes: 4000 });
    expect(result.errors.map((e) => [e.did, e.message])).toEqual([
      [ALICE, "page_too_large"],
      [BOB, "page_over_limit"],
    ]);
    expect(result.records).toEqual([]);
  });

  const two = {
    [repos()]: { status: 200, body: { repos: [repo(ALICE, "1"), repo(BOB, "1")] } },
    [records(ALICE)]: { status: 200, body: { records: [entry(A1)] } },
    [records(BOB)]: { status: 200, body: { records: [] } },
  };

  it("a quiet cycle costs only the listRepos page and returns the kept snapshots, the empty one included", async () => {
    const first = await poll(fakeFetch(two).fetch);
    expect(first.state.repos[BOB]).toEqual({ rev: "1", records: [] });
    const { fetch, calls } = fakeFetch({ [repos()]: two[repos()] as Reply });
    const quiet = await poll(fetch, first.state);
    expect(calls).toEqual([repos()]);
    expect(quiet.complete).toBe(true);
    expect(quiet.records).toEqual(first.records);
  });

  it("one changed repository costs one more read", async () => {
    const first = await poll(fakeFetch(two).fetch);
    const { fetch, calls } = fakeFetch({
      [repos()]: { status: 200, body: { repos: [repo(ALICE, "1"), repo(BOB, "2")] } },
      [records(BOB)]: { status: 200, body: { records: [entry(B1)] } },
    });
    const next = await poll(fetch, first.state);
    expect(calls).toEqual([repos(), records(BOB)]);
    expect(next.records.map((r) => r.uri)).toEqual([A1.uri, B1.uri]);
    expect(next.state.repos[BOB]?.rev).toBe("2");
  });

  it("a failed read keeps the old rev and the old snapshot, skips one cycle, and then reads it again", async () => {
    const first = await poll(fakeFetch(two).fetch);
    const changed = {
      [repos()]: { status: 200, body: { repos: [repo(ALICE, "5"), repo(BOB, "1")] } },
    };
    const failing = await poll(
      fakeFetch({ ...changed, [records(ALICE)]: { status: 502 } }).fetch,
      first.state,
    );
    expect(failing.complete).toBe(true);
    expect(failing.state.repos[ALICE]?.rev).toBe("1");
    expect(failing.records).toEqual([]);
    expect([failing.fresh, failing.stale]).toEqual([[BOB], [ALICE]]);
    const { fetch, calls } = fakeFetch({
      ...changed,
      [records(ALICE)]: { status: 200, body: { records: [entry(A2)] } },
    });
    const skipped = await poll(fetch, failing.state);
    expect(calls).toEqual([repos()]);
    expect(skipped.stale).toEqual([ALICE]);
    const retry = await poll(fetch, skipped.state);
    expect(calls).toEqual([repos(), repos(), records(ALICE)]);
    expect(retry.state.repos[ALICE]?.rev).toBe("5");
    expect(retry.records.map((r) => r.uri)).toEqual([A2.uri]);
  });

  it("drops a repository that left a complete listing, and keeps it when the listing failed", async () => {
    const first = await poll(fakeFetch(two).fetch);
    const failed = await poll(
      fakeFetch({
        [repos()]: { status: 200, body: { repos: [repo(BOB, "1")], cursor: "p2" } },
        [repos("&cursor=p2")]: { status: 503 },
      }).fetch,
      first.state,
    );
    expect(failed.complete).toBe(false);
    expect(failed.stale).toEqual([ALICE]);
    expect(Object.keys(failed.state.repos).sort()).toEqual([ALICE, BOB].sort());
    const gone = await poll(
      fakeFetch({ [repos()]: { status: 200, body: { repos: [repo(BOB, "1")] } } }).fetch,
      first.state,
    );
    expect(gone.complete).toBe(true);
    expect(Object.keys(gone.state.repos)).toEqual([BOB]);
    expect(gone.records).toEqual([]);
  });

  it("ignores poll state made for another PDS or another collection and says so", async () => {
    const first = await poll(fakeFetch(two).fetch);
    for (const state of [
      { ...first.state, pdsUrl: "https://other.test" },
      { ...first.state, collection: "example.other.claim" },
    ]) {
      const { fetch, calls } = fakeFetch(two);
      const next = await poll(fetch, state);
      expect(next.errors.map((e) => e.stage)).toEqual(["state"]);
      expect(calls).toHaveLength(3);
      expect(next.state.pdsUrl).toBe("https://pds.test");
    }
  });

  it("a failed read of one repository leaves it stale while a delete in another repository takes effect", async () => {
    const first = await poll(
      fakeFetch({
        [repos()]: { status: 200, body: { repos: [repo(ALICE, "1"), repo(BOB, "1")] } },
        [records(ALICE)]: { status: 200, body: { records: [entry(A1)] } },
        [records(BOB)]: { status: 200, body: { records: [entry(B1), entry(NEG_A1)] } },
      }).fetch,
    );
    const reader = new AtReader();
    reader.observe(first.records, first);
    expect(liveIds(reader).sort()).toEqual([idOf(B1), idOf(NEG_A1)].sort());
    const next = await poll(
      fakeFetch({
        [repos()]: { status: 200, body: { repos: [repo(ALICE, "2"), repo(BOB, "2")] } },
        [records(ALICE)]: { status: 503 },
        [records(BOB)]: { status: 200, body: { records: [entry(B1)] } },
      }).fetch,
      first.state,
    );
    expect([next.fresh, next.stale, next.complete]).toEqual([[BOB], [ALICE], true]);
    reader.observe(next.records, next);
    expect([reader.statusOf(A1), reader.statusOf(NEG_A1), reader.statusOf(B1)]).toEqual([
      "stale",
      "gone",
      "live",
    ]);
    expect(next.state.repos[ALICE]?.rev).toBe("1");
  });

  it("withholds a repository listed twice with contradictory entries and reports it", async () => {
    const first = await poll(fakeFetch(two).fetch);
    const { fetch, calls } = fakeFetch({
      [repos()]: {
        status: 200,
        body: { repos: [repo(ALICE, "1"), { ...repo(ALICE, "1"), active: false }, repo(BOB, "1")] },
      },
    });
    const next = await poll(fetch, first.state);
    expect(calls).toEqual([repos()]);
    expect(next.errors.map((e) => e.message)).toEqual(["listed_twice"]);
    expect([next.fresh, next.stale]).toEqual([[BOB], [ALICE]]);
    expect(next.records).toEqual([]);
    expect(next.state.repos[ALICE]?.rev).toBe("1");
  });

  it("a repository that keeps failing on one rev is retried after 1, 2, 4 cycles, and a new rev resets it", async () => {
    let state = (await poll(fakeFetch(two).fetch)).state;
    const failing = {
      [repos()]: { status: 200, body: { repos: [repo(ALICE, "2"), repo(BOB, "1")] } },
      [records(ALICE)]: { status: 503 },
    } as Record<string, Reply>;
    const reads: number[] = [];
    for (let cycle = 0; cycle < 8; cycle++) {
      const { fetch, calls } = fakeFetch(failing);
      const result = await poll(fetch, state);
      expect(result.stale).toEqual([ALICE]);
      reads.push(calls.filter((c) => c === records(ALICE)).length);
      state = result.state;
    }
    expect(reads).toEqual([1, 0, 1, 0, 0, 1, 0, 0]);
    expect(state.repos[ALICE]?.rev).toBe("1");
    const { fetch, calls } = fakeFetch({
      [repos()]: { status: 200, body: { repos: [repo(ALICE, "3"), repo(BOB, "1")] } },
      [records(ALICE)]: { status: 200, body: { records: [entry(A2)] } },
    });
    const reset = await poll(fetch, state);
    expect(calls).toEqual([repos(), records(ALICE)]);
    expect([reset.fresh, reset.stale, reset.state.failures]).toEqual([[ALICE, BOB], [], {}]);
  });

  it("the backoff waits at most 32 cycles", async () => {
    let state: PollState = {
      pdsUrl: "https://pds.test",
      collection: CLAIM_NSID,
      repos: {},
      failures: { [ALICE]: { rev: "2", failures: 9, wait: 0 } },
    };
    const failing = {
      [repos()]: { status: 200, body: { repos: [repo(ALICE, "2")] } },
      [records(ALICE)]: { status: 503 },
    } as Record<string, Reply>;
    state = (await poll(fakeFetch(failing).fetch, state)).state;
    expect(state.failures[ALICE]).toEqual({ rev: "2", failures: 10, wait: 32 });
  });

  it("does not read an inactive repository and drops its snapshot", async () => {
    const first = await poll(fakeFetch(two).fetch);
    const { fetch, calls } = fakeFetch({
      [repos()]: {
        status: 200,
        body: { repos: [{ ...repo(ALICE, "2"), active: false }, repo(BOB, "1")] },
      },
    });
    const next = await poll(fetch, first.state);
    expect(calls).toEqual([repos()]);
    expect(next.records).toEqual([]);
    expect(Object.keys(next.state.repos)).toEqual([BOB]);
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

  it("the almanac imports only the bridge index, its own files, node builtins and the published library; only the rehearsal imports the local PDS", () => {
    const allowed = new Set(["../../src/index.js", "@bombadil/rhizomatic"]);
    for (const file of sourceFiles(join(root, "apps/almanac"))) {
      const local = file.endsWith("/apps/almanac/rehearsal.ts");
      for (const s of specifiers(file)) {
        expect(
          allowed.has(s) ||
            (local && s === "@atproto/dev-env") ||
            /^\.\/[\w-]+\.js$/.test(s) ||
            /^node:\w+$/.test(s),
          `${file} imports ${s}`,
        ).toBe(true);
      }
    }
  });
});
