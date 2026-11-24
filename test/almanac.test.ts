import { describe, expect, it } from "vitest";
import { AtReader, CLAIM_NSID, mapRecord, writesNeeded, type FetchedRecord } from "../src/index.js";
import {
  almanac,
  rkeyFor,
  viewRecords,
  withheldCount,
  type AlmanacOptions,
  type KeyView,
} from "../apps/almanac/almanac.js";
import {
  AGENT,
  ALIAS_MODEL,
  ALIAS_RUNS_ON,
  BLOB_LARGE,
  BLOB_SMALL,
  DANGLING,
  FERN,
  FIRST_SNAPSHOT,
  GROVE,
  HERON,
  JETSTREAM_FALSE,
  JETSTREAM_PROTOTYPE,
  NOW,
  OTHER_MODEL,
  QUOTA,
  QUOTA_REPLACED,
  RELAY_TRUE,
  RUNS_ON,
  SECOND_SNAPSHOT,
  SELF_MODEL,
  UNSEEN,
  WREN,
  cidFor,
  claim,
} from "../apps/almanac/fixture.js";
import { tidAtMs } from "./tid.js";

function read(...snapshots: (readonly FetchedRecord[])[]): AtReader {
  const reader = new AtReader();
  for (const s of snapshots) reader.observe(s, { complete: true });
  return reader;
}

function keyOf(
  reader: AtReader,
  subject: string,
  key: string,
  options: Partial<AlmanacOptions> = {},
): KeyView {
  const view = almanac(reader, { now: NOW, ...options }).find((v) => v.subject === subject);
  const k = view?.keys.find((x) => x.key === key);
  if (k === undefined) throw new Error(`no view for ${subject} ${key}`);
  return k;
}

const idOf = (r: FetchedRecord): string => {
  const m = mapRecord(r);
  if (!m.ok) throw new Error(m.reason);
  return m.value.delta.id;
};

const keys = (reader: AtReader, subject: string, options: Partial<AlmanacOptions> = {}) =>
  almanac(reader, { now: NOW, ...options })
    .find((v) => v.subject === subject)
    ?.keys.map((k) => k.key);

describe("the almanac's three policies", () => {
  it("on a disagreement latest picks the later claim, keep-all shows both authors, and the key is a conflict", () => {
    const reader = read(FIRST_SNAPSHOT);
    expect(reader.set.has(idOf(BLOB_SMALL)) && reader.set.has(idOf(BLOB_LARGE))).toBe(true);
    const k = keyOf(reader, "pds:example.test", "max_blob_kb");
    expect(k.latest).toEqual({ value: "5000", uri: BLOB_LARGE.uri });
    expect(k.keepAll).toEqual([
      { author: FERN, value: "1000", uri: BLOB_SMALL.uri },
      { author: GROVE, value: "5000", uri: BLOB_LARGE.uri },
    ]);
    expect(k.conflict).toBe(true);
    expect(k.selfFirst).toEqual(k.latest);
  });

  it("self-first answers the subject's own claim about itself while latest answers the later other author", () => {
    const k = keyOf(read(FIRST_SNAPSHOT), AGENT, "model");
    expect(OTHER_MODEL.value).toMatchObject({ createdAt: "1970-01-01T00:00:06.000Z" });
    expect(k.latest).toEqual({ value: "m-small", uri: OTHER_MODEL.uri });
    expect(k.selfFirst).toEqual({ value: "m-large", uri: SELF_MODEL.uri });
    expect(k.conflict).toBe(true);
  });

  it("ten writes by one author count as one observer under keep-all and raise no conflict", () => {
    const writes = Array.from({ length: 10 }, (_, i) =>
      claim(FERN, `3lmany${i}`, cidFor(i), {
        subject: "topic:many",
        key: "k",
        value: `v${i}`,
        createdAt: 1_000 + i,
      }),
    );
    const agree = claim(GROVE, "3lagree", cidFor(20), {
      subject: "topic:many",
      key: "k",
      value: "v9",
      createdAt: 500,
    });
    const reader = read([...writes, agree]);
    expect(reader.set.size).toBe(11);
    const k = keyOf(reader, "topic:many", "k");
    expect(k.keepAll).toEqual([
      { author: FERN, value: "v9", uri: writes[9]?.uri },
      { author: GROVE, value: "v9", uri: agree.uri },
    ]);
    expect(k.conflict).toBe(false);
    expect(k.claims).toHaveLength(11);
  });
});

describe("negation", () => {
  it("another author's negation keeps the disputed claim in keep-all, marks it, and leaves a bystander unmarked", () => {
    const reader = read(FIRST_SNAPSHOT);
    expect(reader.set.has(idOf(JETSTREAM_FALSE))).toBe(true);
    const k = keyOf(reader, "topic:spaces-beta", "has_jetstream");
    expect(k.latest).toEqual({ value: "prototype", uri: JETSTREAM_PROTOTYPE.uri });
    expect(k.keepAll.map((a) => [a.value, a.disputed])).toEqual([
      ["false", true],
      ["prototype", undefined],
    ]);
    expect(k.conflict).toBe(true);
    const disputed = k.claims.find((c) => c.uri === JETSTREAM_FALSE.uri);
    expect(disputed).toMatchObject({ value: "false", retracted: false, retractedBy: [] });
    expect(disputed?.disputedBy).toEqual([{ uri: JETSTREAM_PROTOTYPE.uri, author: GROVE }]);
    const bystander = keyOf(reader, "topic:spaces-beta", "has_relay");
    expect(bystander.latest).toEqual({ value: "true", uri: RELAY_TRUE.uri });
    expect(bystander.claims.map((c) => [c.retracted, c.disputedBy])).toEqual([[false, []]]);
  });

  it("a dangling negation is reported, negates nothing, and its own claim still answers", () => {
    const reader = new AtReader();
    const report = reader.observe(FIRST_SNAPSHOT, { complete: true });
    expect(report.dangling).toEqual([
      { uri: DANGLING.uri, cid: DANGLING.cid, ref: UNSEEN, reason: "unseen" },
    ]);
    const negations = [...reader.set].filter((d) =>
      d.claims.pointers.some((p) => p.role === "negates"),
    );
    expect(negations.map((d) => d.claims.author)).toEqual([GROVE]);
    const k = keyOf(reader, "tool:at_mcp", "burst_note");
    expect(k.latest?.value).toBe("bursty");
    const quota = keyOf(reader, "tool:at_mcp", "write_quota_hr");
    expect(quota.claims.map((c) => [c.retracted, c.disputedBy])).toEqual([[false, []]]);
    expect(quota.latest?.value).toBe("16");
  });
});

describe("the alias mapping", () => {
  it("off: model and runsOn are two keys and the runsOn claim is not in the model answer", () => {
    const reader = read(FIRST_SNAPSHOT);
    expect(keys(reader, AGENT)).toEqual(["model", "runsOn"]);
    const model = keyOf(reader, AGENT, "model");
    expect(model.spellings).toEqual(["model"]);
    expect(model.claims.map((c) => c.uri)).toEqual([SELF_MODEL.uri, OTHER_MODEL.uri]);
  });

  it("on: the mapper's claims unify both keys and each claim keeps its own spelling", () => {
    const reader = read(FIRST_SNAPSHOT);
    expect(keys(reader, AGENT, { aliasTrust: [HERON] })).toEqual(["model"]);
    const k = keyOf(reader, AGENT, "model", { aliasTrust: [HERON] });
    expect(k.spellings).toEqual(["model", "runsOn"]);
    expect(k.claims.map((c) => [c.spelling, c.uri])).toEqual([
      ["model", SELF_MODEL.uri],
      ["runsOn", RUNS_ON.uri],
      ["model", OTHER_MODEL.uri],
    ]);
    expect(k.keepAll.map((a) => a.author)).toEqual([AGENT, FERN, GROVE].sort());
    expect(k.selfFirst?.value).toBe("m-large");
  });

  it("on with trust in an author who wrote no mapping leaves the keys apart", () => {
    expect(keys(read(FIRST_SNAPSHOT), AGENT, { aliasTrust: [WREN] })).toEqual(["model", "runsOn"]);
  });

  it("the mapper retracting one mapping claim splits the keys again while the other mapping claim survives in history", () => {
    const retract = claim(
      HERON,
      "3lunalias",
      cidFor(14),
      { subject: "topic:agent-keys", key: "note", value: "runsOn is not model", createdAt: 7_500 },
      { negates: { uri: ALIAS_RUNS_ON.uri, cid: ALIAS_RUNS_ON.cid } },
    );
    const reader = read([...FIRST_SNAPSHOT, retract]);
    expect(keys(reader, AGENT, { aliasTrust: [HERON] })).toEqual(["model", "runsOn"]);
    const mapping = keyOf(reader, "topic:agent-keys", "alias", { aliasTrust: [HERON] });
    expect(mapping.claims.map((c) => [c.uri, c.retracted])).toEqual([
      [ALIAS_MODEL.uri, false],
      [ALIAS_RUNS_ON.uri, true],
    ]);
  });
});

describe("replaced and deleted records", () => {
  it("the reader keeps the replaced and the deleted claim; the view lists the replaced one and drops the deleted one", () => {
    const reader = read(FIRST_SNAPSHOT, SECOND_SNAPSHOT);
    expect(reader.set.has(idOf(QUOTA))).toBe(true);
    expect(reader.set.has(idOf(BLOB_LARGE))).toBe(true);
    const quota = keyOf(reader, "tool:at_mcp", "write_quota_hr");
    expect(quota.latest).toEqual({ value: "24", uri: QUOTA_REPLACED.uri });
    expect(quota.claims.map((c) => [c.value, c.cid, c.source])).toEqual([
      ["16", QUOTA.cid, "replaced"],
      ["24", QUOTA_REPLACED.cid, "live"],
    ]);
    const blob = keyOf(reader, "pds:example.test", "max_blob_kb");
    expect(blob.claims.map((c) => [c.uri, c.source])).toEqual([[BLOB_SMALL.uri, "live"]]);
  });
});

describe("view records", () => {
  const options = { now: NOW, aliasTrust: [HERON] };

  it("are byte-identical when the reader reads the same records in another order", () => {
    const forward = viewRecords(almanac(read(FIRST_SNAPSHOT), options));
    const backward = viewRecords(almanac(read([...FIRST_SNAPSHOT].reverse()), options));
    const shuffled = [...FIRST_SNAPSHOT].sort((a, b) => (a.cid < b.cid ? 1 : -1));
    expect(forward.size).toBe(6);
    expect(JSON.parse(forward.get(rkeyFor(AGENT)) ?? "{}").keys[0].claims).toHaveLength(3);
    expect([...backward]).toEqual([...forward]);
    expect([...viewRecords(almanac(read(shuffled), options))]).toEqual([...forward]);
  });

  it("hold one index record listing every subject and one record per subject", () => {
    const records = viewRecords(almanac(read(FIRST_SNAPSHOT), options));
    const index = JSON.parse(records.get("index") ?? "{}");
    expect(index.subjects.map((s: { subject: string }) => s.subject)).toEqual([
      AGENT,
      "pds:example.test",
      "tool:at_mcp",
      "topic:agent-keys",
      "topic:spaces-beta",
    ]);
    expect([...records.keys()].sort()).toEqual(
      ["index", ...index.subjects.map((s: { rkey: string }) => s.rkey)].sort(),
    );
    const agent = JSON.parse(records.get(rkeyFor(AGENT)) ?? "{}");
    expect(agent.keys[0].latest.value).toBe("m-small");
    for (const json of records.values())
      expect(json).not.toMatch(/":-?\d+\.\d|[,[]-?\d+\.\d|undefined/);
  });

  it("a quiet cycle needs no writes and a changed cycle writes only the changed subjects", () => {
    const reader = read(FIRST_SNAPSHOT);
    const before = viewRecords(almanac(reader, options));
    reader.observe(FIRST_SNAPSHOT, { complete: true });
    expect(writesNeeded(before, viewRecords(almanac(reader, options)))).toEqual({
      put: [],
      delete: [],
    });
    reader.observe(SECOND_SNAPSHOT, { complete: true });
    const changed = writesNeeded(before, viewRecords(almanac(reader, options)));
    expect(changed.put.map((p) => p.rkey)).toEqual([
      rkeyFor("pds:example.test"),
      rkeyFor("tool:at_mcp"),
    ]);
    expect(changed.delete).toEqual([]);
  });

  it("the rkey slug escapes every other byte, so distinct subjects get distinct rkeys", () => {
    expect(rkeyFor("tool:at_mcp")).toBe("s.tool:at_mcp");
    expect(rkeyFor("topic:a b")).toBe("s.topic:a~20b");
    expect(rkeyFor("topic:a~20b")).toBe("s.topic:a~7E20b");
    expect(rkeyFor("topic:é")).toBe("s.topic:~C3~A9");
    expect(CLAIM_NSID).toBe("pub.rhizomatic.claim");
  });
});

describe("review round 1", () => {
  it("a retracted target that is the newest claim leaves latest, and a bystander key keeps its answer", () => {
    const newest = claim(GROVE, "3lnewest", cidFor(15), {
      subject: "pds:example.test",
      key: "max_blob_kb",
      value: "9999",
      createdAt: 9_000,
    });
    const strike = claim(
      GROVE,
      "3lstrike",
      cidFor(16),
      { subject: "pds:example.test", key: "note", value: "9999 was a typo", createdAt: 9_500 },
      { negates: { uri: newest.uri, cid: newest.cid } },
    );
    const reader = read([...FIRST_SNAPSHOT, newest, strike]);
    expect(reader.set.has(idOf(newest))).toBe(true);
    const k = keyOf(reader, "pds:example.test", "max_blob_kb");
    expect(k.latest).toEqual({ value: "5000", uri: BLOB_LARGE.uri });
    expect(k.keepAll.map((a) => a.value)).toEqual(["1000", "5000"]);
    expect(k.claims.find((c) => c.uri === newest.uri)).toMatchObject({
      retracted: true,
      retractedBy: [strike.uri],
      disputedBy: [],
    });
    expect(keyOf(reader, "pds:example.test", "note").latest?.value).toBe("9999 was a typo");
  });

  it("a stranger's negation of a trusted mapping does not split the trusted alias, and marks the mapping claim disputed", () => {
    const stranger = claim(
      WREN,
      "3lstranger",
      cidFor(17),
      { subject: "topic:agent-keys", key: "note", value: "no", createdAt: 7_600 },
      { negates: { uri: ALIAS_RUNS_ON.uri, cid: ALIAS_RUNS_ON.cid } },
    );
    const reader = read([...FIRST_SNAPSHOT, stranger]);
    expect(keys(reader, AGENT, { aliasTrust: [HERON] })).toEqual(["model"]);
    const mapping = keyOf(reader, "topic:agent-keys", "alias", { aliasTrust: [HERON] });
    expect(mapping.claims.find((c) => c.uri === ALIAS_RUNS_ON.uri)?.disputedBy).toEqual([
      { uri: stranger.uri, author: WREN },
    ]);
    expect(mapping.claims.map((c) => c.retracted)).toEqual([false, false]);
    expect(mapping.claims.find((c) => c.uri === ALIAS_MODEL.uri)?.disputedBy).toEqual([]);
  });

  it("a deleted source neither answers latest nor keeps a conflict alive, and history drops it", () => {
    const reader = read(FIRST_SNAPSHOT, SECOND_SNAPSHOT);
    const blob = keyOf(reader, "pds:example.test", "max_blob_kb");
    expect(blob.latest).toEqual({ value: "1000", uri: BLOB_SMALL.uri });
    expect(blob.keepAll.map((a) => a.author)).toEqual([FERN]);
    expect(blob.conflict).toBe(false);
    expect(blob.claims.map((c) => c.source)).toEqual(["live"]);
  });

  it("a backdated replacement answers instead of its predecessor", () => {
    const backdated = claim(WREN, "3lquota", cidFor(18), {
      subject: "tool:at_mcp",
      key: "write_quota_hr",
      value: "12",
      createdAt: 500,
    });
    const reader = read(FIRST_SNAPSHOT, [...FIRST_SNAPSHOT.filter((r) => r !== QUOTA), backdated]);
    const quota = keyOf(reader, "tool:at_mcp", "write_quota_hr");
    expect(quota.latest).toEqual({ value: "12", uri: backdated.uri });
    expect(quota.keepAll.map((a) => a.value)).toEqual(["12"]);
    expect(quota.claims.map((c) => [c.value, c.source])).toEqual([
      ["12", "live"],
      ["16", "replaced"],
    ]);
  });

  it("a negation dated after now neither retracts nor disputes and is listed nowhere", () => {
    const future = claim(
      FERN,
      "3lfuture",
      cidFor(19),
      { subject: "topic:spaces-beta", key: "note", value: "later", createdAt: NOW + 1_000 },
      { negates: { uri: RELAY_TRUE.uri, cid: RELAY_TRUE.cid } },
    );
    const reader = read([...FIRST_SNAPSHOT, future]);
    const relay = keyOf(reader, "topic:spaces-beta", "has_relay");
    expect(relay.latest?.value).toBe("true");
    expect(relay.claims.map((c) => [c.retracted, c.retractedBy, c.disputedBy])).toEqual([
      [false, [], []],
    ]);
  });

  it("a claim dated by its TID key orders by that time, and one dated after now is not shown", () => {
    const keyed = (did: string, ms: number, cid: string, value: string): FetchedRecord => ({
      uri: `at://${did}/${CLAIM_NSID}/${tidAtMs(ms, 999, 5)}`,
      cid,
      value: { $type: CLAIM_NSID, subject: "topic:tid", key: "k", value },
    });
    const early = claim(FERN, "3lcreated", cidFor(20), {
      subject: "topic:tid",
      key: "k",
      value: "a",
      createdAt: NOW - 2_000,
    });
    const byKey = keyed(GROVE, NOW - 1_000, cidFor(21), "b");
    const future = keyed(WREN, NOW + 1_000, cidFor(22), "c");
    const k = keyOf(read([early, byKey, future]), "topic:tid", "k");
    expect(k.latest).toEqual({ value: "b", uri: byKey.uri });
    expect(k.claims.map((c) => [c.value, c.createdAt, c.timeFrom])).toEqual([
      ["a", new Date(NOW - 2_000).toISOString(), "record"],
      ["b", new Date(NOW - 1_000).toISOString(), "key"],
    ]);
    const later = claim(WREN, "3llater", cidFor(23), {
      subject: "topic:tid",
      key: "k",
      value: "d",
      createdAt: NOW - 500,
    });
    expect(keyOf(read([early, byKey, future, later]), "topic:tid", "k").latest).toEqual({
      value: "d",
      uri: later.uri,
    });
    const json = [...viewRecords(almanac(read([early, byKey]), { now: NOW }))]
      .map(([, j]) => j)
      .join("\n");
    expect(json).toContain(`"timeFrom":"key"`);
    expect(json).toContain(`"timeFrom":"record"`);
  });

  it("a self-claim dated by its TID key after now does not opt its author in", () => {
    const about = claim(FERN, "3labout", cidFor(24), {
      subject: WREN,
      key: "k",
      value: "about",
      createdAt: NOW - 2_000,
    });
    const own = (ms: number): FetchedRecord => ({
      uri: `at://${WREN}/${CLAIM_NSID}/${tidAtMs(ms)}`,
      cid: cidFor(25),
      value: { $type: CLAIM_NSID, subject: "topic:own", key: "k", value: "mine" },
    });
    const shown = (r: AtReader) =>
      almanac(r, { now: NOW }).some((v) => v.subject === WREN && v.keys.length > 0);
    expect(shown(read([about, own(NOW + 1_000)]))).toBe(false);
    expect(shown(read([about, own(NOW - 1_000)]))).toBe(true);
  });

  it("deleting a dispute removes its mark and its value, and the first claim answers alone", () => {
    const reader = read(
      FIRST_SNAPSHOT,
      FIRST_SNAPSHOT.filter((r) => r !== JETSTREAM_PROTOTYPE),
    );
    const k = keyOf(reader, "topic:spaces-beta", "has_jetstream");
    expect(k.latest).toEqual({ value: "false", uri: JETSTREAM_FALSE.uri });
    expect(k.claims.map((c) => [c.uri, c.retracted, c.disputedBy, c.source])).toEqual([
      [JETSTREAM_FALSE.uri, false, [], "live"],
    ]);
    expect([k.keepAll.map((a) => a.value), k.conflict]).toEqual([["false"], false]);
    expect(keyOf(reader, "topic:spaces-beta", "has_relay").latest?.value).toBe("true");
  });

  it("a deleted mapping record no longer unifies the keys", () => {
    const reader = read(
      FIRST_SNAPSHOT,
      FIRST_SNAPSHOT.filter((r) => r !== ALIAS_RUNS_ON),
    );
    expect(keys(reader, AGENT, { aliasTrust: [HERON] })).toEqual(["model", "runsOn"]);
  });

  it("retracting a replaced record leaves the live replacement answering", () => {
    const strike = claim(
      WREN,
      "3lstrikeold",
      cidFor(20),
      { subject: "tool:at_mcp", key: "note", value: "old quota wrong", createdAt: 9_500 },
      { negates: { uri: QUOTA.uri, cid: QUOTA.cid } },
    );
    const reader = read(FIRST_SNAPSHOT, [...SECOND_SNAPSHOT, strike]);
    const quota = keyOf(reader, "tool:at_mcp", "write_quota_hr");
    expect(quota.latest?.value).toBe("24");
    expect(quota.claims.map((c) => [c.value, c.retracted, c.source])).toEqual([
      ["16", true, "replaced"],
      ["24", false, "live"],
    ]);
  });

  it("a claim about a slot entity, a retracted constructor key and a __proto__ key render without error", () => {
    const slotClaim = claim(FERN, "3lslot", cidFor(21), {
      subject: "topic:agent-keys#key",
      key: "rhizomatic.alias.mappings",
      value: "v",
      createdAt: 100,
    });
    const ctor = claim(FERN, "3lctor", cidFor(22), {
      subject: "topic:odd",
      key: "constructor",
      value: "v",
      createdAt: 100,
    });
    const proto = claim(FERN, "3lproto", cidFor(23), {
      subject: "topic:odd",
      key: "__proto__",
      value: "p",
      createdAt: 100,
    });
    const strike = claim(
      FERN,
      "3lctorx",
      cidFor(24),
      { subject: "topic:odd", key: "note", value: "x", createdAt: 200 },
      { negates: { uri: ctor.uri, cid: ctor.cid } },
    );
    const reader = read([...FIRST_SNAPSHOT, slotClaim, ctor, proto, strike]);
    const options = { aliasTrust: [HERON] };
    expect(
      keyOf(reader, "topic:agent-keys#key", "rhizomatic.alias.mappings", options).claims,
    ).toHaveLength(1);
    const c = keyOf(reader, "topic:odd", "constructor", options);
    expect(c.latest).toBeUndefined();
    expect(c.claims.map((x) => x.retracted)).toEqual([true]);
    expect(keyOf(reader, "topic:odd", "__proto__", options).latest?.value).toBe("p");
    expect(() => viewRecords(almanac(reader, { now: NOW, ...options }))).not.toThrow();
  });

  it("overlapping alias slots give one entry per queried spelling with no duplicate key", () => {
    const alias = (rkey: string, n: number, subject: string, value: string) =>
      claim(HERON, rkey, cidFor(n), { subject, key: "alias", value, createdAt: 50 + n });
    const on = (rkey: string, n: number, key: string) =>
      claim(FERN, rkey, cidFor(n), { subject: "topic:z", key, value: key, createdAt: 10 + n });
    const reader = read([
      alias("3lsa", 1, "topic:s1", "a"),
      alias("3lsb", 2, "topic:s1", "b"),
      alias("3lsc", 3, "topic:s2", "b"),
      alias("3lsd", 4, "topic:s2", "c"),
      on("3lza", 5, "a"),
      on("3lzb", 6, "b"),
      on("3lzc", 7, "c"),
    ]);
    const view = almanac(reader, { now: NOW, aliasTrust: [HERON] }).find(
      (v) => v.subject === "topic:z",
    );
    expect(view?.keys.map((k) => [k.key, k.spellings, k.latest?.value])).toEqual([
      ["a", ["a", "b"], "b"],
      ["b", ["a", "b", "c"], "c"],
      ["c", ["b", "c"], "c"],
    ]);
    for (const k of view?.keys ?? []) {
      expect(k.claims.map((c) => c.spelling)).toEqual(k.spellings);
    }
  });

  it("a mapping dated after now does not merge keys today", () => {
    const on = (rkey: string, n: number, key: string) =>
      claim(FERN, rkey, cidFor(n), { subject: "topic:z", key, value: key, createdAt: 10 + n });
    const alias = (rkey: string, n: number, value: string, createdAt: number) =>
      claim(HERON, rkey, cidFor(n), { subject: "topic:s1", key: "alias", value, createdAt });
    const tomorrow = read([
      on("3lza", 1, "a"),
      on("3lzb", 2, "b"),
      alias("3lsa", 3, "a", NOW + 1),
      alias("3lsb", 4, "b", NOW + 1),
    ]);
    expect(keys(tomorrow, "topic:z", { aliasTrust: [HERON] })).toEqual(["a", "b"]);
    const a = keyOf(tomorrow, "topic:z", "a", { aliasTrust: [HERON] });
    expect([a.latest?.value, a.spellings, a.claims.length]).toEqual(["a", ["a"], 1]);
    const today = read([
      on("3lza", 1, "a"),
      on("3lzb", 2, "b"),
      alias("3lsa", 3, "a", 1),
      alias("3lsb", 4, "b", 1),
    ]);
    expect(keys(today, "topic:z", { aliasTrust: [HERON] })).toEqual(["a"]);
  });

  it("an aliased pair and a literal key that joins their names stay two keys", () => {
    const on = (rkey: string, n: number, key: string) =>
      claim(FERN, rkey, cidFor(n), { subject: "topic:z", key, value: "v", createdAt: 10 + n });
    const alias = (rkey: string, n: number, value: string) =>
      claim(HERON, rkey, cidFor(n), { subject: "topic:s1", key: "alias", value, createdAt: 1 });
    const reader = read([
      on("3lza", 1, "a"),
      on("3lzb", 2, "b"),
      on("3lzab", 3, "a\nb"),
      alias("3lsa", 4, "a"),
      alias("3lsb", 5, "b"),
    ]);
    const view = almanac(reader, { now: NOW, aliasTrust: [HERON] }).find(
      (v) => v.subject === "topic:z",
    );
    expect(view?.keys.map((k) => [k.key, k.spellings])).toEqual([
      ["a", ["a", "b"]],
      ["a\nb", ["a\nb"]],
    ]);
  });

  it("a stale source is kept in history, marked stale, and gives no current answer", () => {
    const reader = read(FIRST_SNAPSHOT);
    reader.observe([], { complete: false, stale: [GROVE] });
    const blob = keyOf(reader, "pds:example.test", "max_blob_kb");
    expect(blob.latest).toEqual({ value: "1000", uri: BLOB_SMALL.uri });
    expect(blob.conflict).toBe(false);
    expect(blob.claims.map((c) => [c.uri, c.source])).toEqual([
      [BLOB_SMALL.uri, "live"],
      [BLOB_LARGE.uri, "stale"],
    ]);
  });

  describe("a stale disputing repository", () => {
    const u1 = claim(FERN, "3lbridge", cidFor(1), {
      subject: "topic:bridge",
      key: "state",
      value: "open",
      createdAt: 100,
    });
    const bystander = claim(FERN, "3lbridgelen", cidFor(2), {
      subject: "topic:bridge",
      key: "length_m",
      value: "40",
      createdAt: 100,
    });
    const u2 = claim(
      GROVE,
      "3lbridgefix",
      cidFor(3),
      { subject: "topic:bridge", key: "state", value: "closed", createdAt: 200 },
      { negates: { uri: u1.uri, cid: u1.cid } },
    );
    const state = (reader: AtReader) => keyOf(reader, "topic:bridge", "state");

    it("(a) keeps its dispute in force while its own claim gives no answer, and a bystander answers", () => {
      const reader = read([u1, bystander, u2]);
      reader.observe([u1, bystander], { complete: true, stale: [GROVE] });
      expect(state(reader).latest).toEqual({ value: "open", uri: u1.uri, disputed: true });
      expect(state(reader).claims.map((c) => [c.value, c.disputedBy.length, c.source])).toEqual([
        ["open", 1, "live"],
        ["closed", 0, "stale"],
      ]);
      expect(keyOf(reader, "topic:bridge", "length_m").latest?.value).toBe("40");
      expect(reader.set.has(idOf(u1))).toBe(true);
    });

    it("(b) answers as before when the repository comes back unchanged", () => {
      const reader = read([u1, bystander, u2]);
      reader.observe([u1, bystander], { complete: true, stale: [GROVE] });
      reader.observe([u1, bystander, u2], { complete: true });
      expect(state(reader).latest).toEqual({ value: "closed", uri: u2.uri });
      expect(state(reader).keepAll.map((a) => [a.value, a.disputed])).toEqual([
        ["open", true],
        ["closed", undefined],
      ]);
    });

    it("(c) lets the first claim answer again when the repository comes back without the correction", () => {
      const reader = read([u1, bystander, u2]);
      reader.observe([u1, bystander], { complete: true, stale: [GROVE] });
      reader.observe([u1, bystander], { complete: true });
      expect(state(reader).latest).toEqual({ value: "open", uri: u1.uri });
      expect(state(reader).conflict).toBe(false);
      expect(keyOf(reader, "topic:bridge", "length_m").latest?.value).toBe("40");
    });

    it("a replaced dispute must keep negating the original claim; retracting only its own old version withdraws it", () => {
      const keeps = claim(
        GROVE,
        "3lbridgefix",
        cidFor(4),
        { subject: "topic:bridge", key: "state", value: "closed for repair", createdAt: 300 },
        { negates: { uri: u1.uri, cid: u1.cid } },
      );
      const withdraws = claim(
        GROVE,
        "3lbridgefix",
        cidFor(5),
        { subject: "topic:bridge", key: "state", value: "closed for repair", createdAt: 300 },
        { negates: { uri: u2.uri, cid: u2.cid } },
      );
      const kept = read([u1, bystander, u2], [u1, bystander, keeps]);
      expect(state(kept).keepAll.map((a) => [a.value, a.disputed])).toEqual([
        ["open", true],
        ["closed for repair", undefined],
      ]);
      const withdrawn = read([u1, bystander, u2], [u1, bystander, withdraws]);
      expect(state(withdrawn).keepAll.map((a) => [a.value, a.disputed])).toEqual([
        ["open", undefined],
        ["closed for repair", undefined],
      ]);
      expect(state(withdrawn).conflict).toBe(true);
    });
  });

  describe("alias keys are named only by current claims", () => {
    const alias = (rkey: string, n: number, subject: string, value: string) =>
      claim(HERON, rkey, cidFor(n), { subject, key: "alias", value, createdAt: 1 });
    const A = claim(FERN, "3lpa", cidFor(10), {
      subject: "topic:p",
      key: "a",
      value: "va",
      createdAt: 10,
    });
    const bNegatesA = claim(
      FERN,
      "3lpb",
      cidFor(11),
      { subject: "topic:p", key: "b", value: "vb", createdAt: 20 },
      { negates: { uri: A.uri, cid: A.cid } },
    );
    const C = claim(WREN, "3lpc", cidFor(12), {
      subject: "topic:p",
      key: "c",
      value: "vc",
      createdAt: 30,
    });
    const strikeA = claim(
      FERN,
      "3lstrikea",
      cidFor(13),
      { subject: "topic:other", key: "note", value: "a is wrong", createdAt: 40 },
      { negates: { uri: A.uri, cid: A.cid } },
    );
    const opts = { aliasTrust: [HERON] };
    const ab = [alias("3lab1", 1, "topic:k", "a"), alias("3lab2", 2, "topic:k", "b")];
    const bc = [alias("3lbc1", 3, "topic:k2", "b"), alias("3lbc2", 4, "topic:k2", "c")];

    it("a retracted claim does not name the key; the current spelling does", () => {
      const view = keyOf(read([...ab, A, bNegatesA]), "topic:p", "b", opts);
      expect([view.spellings, view.latest?.value]).toEqual([["a", "b"], "vb"]);
      expect(keys(read([...ab, A, bNegatesA]), "topic:p", opts)).toEqual(["b"]);
    });

    it("with two overlapping alias topics a retracted spelling spawns no duplicate key", () => {
      const reader = read([...ab, ...bc, A, bNegatesA, C]);
      expect(keys(reader, "topic:p", opts)).toEqual(["b"]);
      const k = keyOf(reader, "topic:p", "b", opts);
      expect([k.spellings, k.keepAll.map((x) => x.value)]).toEqual([
        ["a", "b", "c"],
        ["vb", "vc"],
      ]);
    });

    it("a spelling whose only claim is deleted is not merged by a retracted spelling and is not listed", () => {
      const reader = read([...ab, A, bNegatesA, strikeA], [...ab, A, strikeA]);
      expect(keys(reader, "topic:p", opts)).toEqual(["a"]);
    });
  });

  it("a subject whose only claims are dated after now has no view and no index entry", () => {
    const future = claim(FERN, "3lfut", cidFor(25), {
      subject: "topic:future",
      key: "k",
      value: "v",
      createdAt: NOW + 1_000,
    });
    const reader = read([...FIRST_SNAPSHOT, future]);
    expect(reader.set.has(idOf(future))).toBe(true);
    expect(almanac(reader, { now: NOW }).map((v) => v.subject)).not.toContain("topic:future");
    const index = JSON.parse(viewRecords(almanac(reader, { now: NOW })).get("index") ?? "{}");
    expect(index.subjects).toHaveLength(5);
    expect(almanac(reader, { now: NOW + 1_000 }).map((v) => v.subject)).toContain("topic:future");
  });
});

describe("what the almanac will not publish", () => {
  const json = (reader: AtReader) => [...viewRecords(almanac(reader, { now: NOW }))].join("\n");

  it("a claim deleted by its author leaves no value, uri or cid in any view record; a bystander stays", () => {
    const reader = read(FIRST_SNAPSHOT, SECOND_SNAPSHOT);
    const out = json(reader);
    expect(out).not.toContain(BLOB_LARGE.uri);
    expect(out).not.toContain(BLOB_LARGE.cid);
    expect(out).not.toContain('"value":"5000"');
    expect(out).toContain(BLOB_SMALL.uri);
    expect(reader.set.has(idOf(BLOB_LARGE))).toBe(true);
  });

  it("a subject whose only claim is deleted has no view record and leaves the index", () => {
    const lone = claim(FERN, "3llone", cidFor(26), {
      subject: "topic:lonely",
      key: "k",
      value: "only",
      createdAt: 9_000,
    });
    const reader = read([...FIRST_SNAPSHOT, lone]);
    expect(viewRecords(almanac(reader, { now: NOW })).has(rkeyFor("topic:lonely"))).toBe(true);
    reader.observe(FIRST_SNAPSHOT, { complete: true });
    const records = viewRecords(almanac(reader, { now: NOW }));
    expect(records.has(rkeyFor("topic:lonely"))).toBe(false);
    expect(records.get("index")).not.toContain("topic:lonely");
    expect(records.has(rkeyFor("tool:at_mcp"))).toBe(true);
  });

  it("a claim about a DID that has no live claim of its own is withheld and only counted", () => {
    const quiet = "did:plc:fixturequietsubject";
    const about = claim(FERN, "3labout", cidFor(27), {
      subject: quiet,
      key: "model",
      value: "secret-model",
      createdAt: 9_000,
    });
    const reader = read([...FIRST_SNAPSHOT, about]);
    const records = viewRecords(almanac(reader, { now: NOW }), {
      staleRepos: [],
      withheld: withheldCount(reader, NOW),
      sources: [],
      claimedTwice: [],
    });
    const out = [...records.values()].join("\n");
    expect(out).not.toContain("secret-model");
    expect(out).not.toContain(about.uri);
    expect(records.has(rkeyFor(quiet))).toBe(false);
    expect(JSON.parse(records.get("index") ?? "{}").withheld).toBe(1);
    expect(keyOf(reader, AGENT, "model").latest).toBeDefined();
  });

  it("withheld claims appear when the subject writes a claim and are withheld again when it deletes it", () => {
    const quiet = "did:plc:fixturequietsubject";
    const about = claim(FERN, "3labout", cidFor(27), {
      subject: quiet,
      key: "model",
      value: "secret-model",
      createdAt: 9_000,
    });
    const own = claim(quiet, "3lown", cidFor(28), {
      subject: "topic:anything",
      key: "hello",
      value: "hi",
      createdAt: 9_100,
    });
    const reader = read([...FIRST_SNAPSHOT, about, own]);
    expect(keyOf(reader, quiet, "model").latest?.value).toBe("secret-model");
    expect(withheldCount(reader, NOW)).toBe(0);
    reader.observe([...FIRST_SNAPSHOT, about], { complete: true });
    expect(json(reader)).not.toContain("secret-model");
    expect(withheldCount(reader, NOW)).toBe(1);
  });

  it("the index carries sources, staleRepos, claimedTwice and withheld when they are given", () => {
    const records = viewRecords(almanac(read(FIRST_SNAPSHOT), { now: NOW }), {
      staleRepos: [FERN],
      withheld: 0,
      sources: ["https://pds.example"],
      claimedTwice: [FERN],
    });
    const index = JSON.parse(records.get("index") ?? "{}");
    expect(index.staleRepos).toEqual([FERN]);
    expect(index.withheld).toBe(0);
    expect(index.sources).toEqual(["https://pds.example"]);
    expect(index.claimedTwice).toEqual([FERN]);
  });
});

describe("review round 2: deleted versions and opt-in", () => {
  const all = (reader: AtReader, now = NOW) =>
    [
      ...viewRecords(almanac(reader, { now }), {
        staleRepos: [],
        withheld: withheldCount(reader, now),
        sources: [],
        claimedTwice: [],
      }).values(),
    ].join("\n");

  it("a version observed gone never returns to a view, even when its URI is recreated; a bystander stays", () => {
    const first = claim(FERN, "3lreborn", cidFor(29), {
      subject: "topic:reborn",
      key: "k",
      value: "deleted-value",
      createdAt: 9_000,
    });
    const recreated = claim(FERN, "3lreborn", cidFor(31), {
      subject: "topic:reborn",
      key: "k",
      value: "new-value",
      createdAt: 9_500,
    });
    const reader = read([...FIRST_SNAPSHOT, first], FIRST_SNAPSHOT, [...FIRST_SNAPSHOT, recreated]);
    expect(reader.statusOf(first)).toBe("gone");
    expect(reader.counts(idOf(first))).toBe(false);
    expect(reader.statusOf(recreated)).toBe("live");
    const out = all(reader);
    expect(out).not.toContain("deleted-value");
    expect(out).not.toContain(cidFor(29));
    expect(out).not.toContain(idOf(first));
    expect(out).toContain("new-value");
    expect(out).toContain(BLOB_SMALL.uri);
  });

  it("the same version that reappears after it was observed gone stays unpublished", () => {
    const first = claim(FERN, "3lback", cidFor(29), {
      subject: "topic:back",
      key: "k",
      value: "came-back",
      createdAt: 9_000,
    });
    const reader = read([...FIRST_SNAPSHOT, first], FIRST_SNAPSHOT, [...FIRST_SNAPSHOT, first]);
    expect(all(reader)).not.toContain("came-back");
    expect(all(reader)).toContain(BLOB_SMALL.uri);
  });

  const quiet = "did:plc:fixturequietsubject";
  const about = claim(FERN, "3labout", cidFor(27), {
    subject: quiet,
    key: "model",
    value: "secret-model",
    createdAt: 9_000,
  });

  it("a sole claim dated after now does not opt its author in", () => {
    const future = claim(quiet, "3lfuture", cidFor(28), {
      subject: "topic:later",
      key: "k",
      value: "v",
      createdAt: NOW + 1_000,
    });
    const reader = read([...FIRST_SNAPSHOT, about, future]);
    expect(all(reader)).not.toContain("secret-model");
    expect(withheldCount(reader, NOW)).toBe(1);
    expect(all(reader, NOW + 2_000)).toContain("secret-model");
  });

  it("a disputed sole claim still opts its author in; a retraction is itself a claim by that author, so retracting keeps the author opted in", () => {
    const own = claim(quiet, "3lown", cidFor(28), {
      subject: "topic:anything",
      key: "hello",
      value: "hi",
      createdAt: 9_100,
    });
    for (const negator of [FERN, quiet]) {
      const strike = claim(
        negator,
        "3lstrike",
        cidFor(30),
        {
          subject: "topic:anything",
          key: "hello",
          value: "no",
          createdAt: 9_200,
        },
        { negates: { uri: own.uri, cid: own.cid } },
      );
      const reader = read([...FIRST_SNAPSHOT, about, own, strike]);
      expect(all(reader), negator).toContain("secret-model");
      expect(withheldCount(reader, NOW)).toBe(0);
      const own_ = keyOf(reader, "topic:anything", "hello").claims.find((c) => c.uri === own.uri);
      expect([own_?.retracted, own_?.disputedBy.length], negator).toEqual(
        negator === quiet ? [true, 0] : [false, 1],
      );
    }
  });
});

describe("a negation retracts only its author's own claim; any other negation is a dispute", () => {
  const ref = (r: FetchedRecord) => ({ negates: { uri: r.uri, cid: r.cid } });
  const fetch = (did: string, rkey: string, n: number, value: string, at: number, extra = {}) =>
    claim(
      did,
      rkey,
      cidFor(n),
      { subject: "tool:x", key: "fetches_urls", value, createdAt: at },
      extra,
    );
  const note = (did: string, rkey: string, n: number, at: number, target: FetchedRecord) =>
    claim(
      did,
      rkey,
      cidFor(n),
      { subject: "tool:x", key: "note", value: "n", createdAt: at },
      ref(target),
    );
  const yes = fetch(WREN, "3lfetch", 1, "yes", 1_000);
  const no = fetch(FERN, "3lfetchno", 2, "no", 2_000, ref(yes));
  const urls = (reader: AtReader, now = NOW) => keyOf(reader, "tool:x", "fetches_urls", { now });
  const line = (k: KeyView, r: FetchedRecord) => k.claims.find((c) => c.uri === r.uri);
  const negationsOf = (reader: AtReader, r: FetchedRecord) =>
    [...reader.set]
      .filter((d) =>
        d.claims.pointers.some(
          (p) => p.target.kind === "delta" && p.target.deltaRef.delta === idOf(r),
        ),
      )
      .map((d) => d.claims.author);

  it("a member's negation of the bot's claim keeps both values, marks the bot's claim disputed and raises a conflict", () => {
    const reader = read([yes, no]);
    expect(negationsOf(reader, yes)).toEqual([FERN]);
    const k = urls(reader);
    expect(k.keepAll).toEqual([
      { author: FERN, value: "no", uri: no.uri },
      { author: WREN, value: "yes", uri: yes.uri, disputed: true },
    ]);
    expect(k.conflict).toBe(true);
    expect(k.latest).toEqual({ value: "no", uri: no.uri });
    expect(k.selfFirst).toEqual({ value: "no", uri: no.uri });
    expect(line(k, yes)).toMatchObject({
      retracted: false,
      retractedBy: [],
      disputedBy: [{ uri: no.uri, author: FERN }],
    });
    expect(line(k, no)).toMatchObject({ retracted: false, retractedBy: [], disputedBy: [] });
    const record = JSON.parse(
      viewRecords(almanac(reader, { now: NOW })).get(rkeyFor("tool:x")) ?? "{}",
    );
    expect(record.keys[0].keepAll).toEqual(k.keepAll);
    expect(record.keys[0].conflict).toBe(true);
    expect(JSON.stringify(record)).not.toContain('"negated');
    const same = fetch(FERN, "3lfetchsame", 3, "yes", 2_000, ref(yes));
    const agreed = urls(read([yes, same]));
    expect(agreed.keepAll).toEqual([
      { author: FERN, value: "yes", uri: same.uri },
      { author: WREN, value: "yes", uri: yes.uri, disputed: true },
    ]);
    expect(agreed.conflict).toBe(true);
  });

  it("an author's negation of its own claim retracts it from every answer and history says so", () => {
    const retract = note(WREN, "3lretract", 3, 2_500, yes);
    const reader = read([yes, no, retract]);
    expect(negationsOf(reader, yes).sort()).toEqual([FERN, WREN].sort());
    const k = urls(reader);
    expect(k.keepAll).toEqual([{ author: FERN, value: "no", uri: no.uri }]);
    expect(k.latest).toEqual({ value: "no", uri: no.uri });
    expect(k.conflict).toBe(false);
    expect(line(k, yes)).toMatchObject({
      retracted: true,
      retractedBy: [retract.uri],
      disputedBy: [{ uri: no.uri, author: FERN }],
    });
    expect(keyOf(reader, "tool:x", "note").latest).toEqual({ value: "n", uri: retract.uri });
    const alone = urls(read([yes, retract]));
    expect([alone.latest, alone.selfFirst, alone.keepAll, alone.conflict]).toEqual([
      undefined,
      undefined,
      [],
      false,
    ]);
  });

  it("a dispute whose record is deleted, or whose account goes away, stops marking; a stale one still marks", () => {
    const deleted = read([yes, no], [yes]);
    expect(urls(deleted).keepAll).toEqual([{ author: WREN, value: "yes", uri: yes.uri }]);
    expect(line(urls(deleted), yes)?.disputedBy).toEqual([]);
    expect(urls(deleted).conflict).toBe(false);
    const away = read([yes, no]);
    away.observe([yes], { complete: false, fresh: [WREN], away: [FERN] });
    expect(urls(away).keepAll).toEqual([{ author: WREN, value: "yes", uri: yes.uri }]);
    expect(urls(away).conflict).toBe(false);
    const stale = read([yes, no]);
    stale.observe([yes], { complete: false, fresh: [WREN], stale: [FERN] });
    const k = urls(stale);
    expect(k.keepAll).toEqual([{ author: WREN, value: "yes", uri: yes.uri, disputed: true }]);
    expect(k.latest).toEqual({ value: "yes", uri: yes.uri, disputed: true });
    expect(k.conflict).toBe(true);
    expect(line(k, no)?.source).toBe("stale");
  });

  it("a dispute of an author's older claim that a newer one replaced marks only that line and raises no conflict", () => {
    const maybe = fetch(WREN, "3lfetchmaybe", 10, "maybe", 1_500);
    const dispute = note(FERN, "3lnotyes", 11, 2_000, yes);
    const reader = read([yes, maybe, dispute]);
    expect(negationsOf(reader, yes)).toEqual([FERN]);
    const k = urls(reader);
    expect(k.keepAll).toEqual([{ author: WREN, value: "maybe", uri: maybe.uri }]);
    expect([k.latest, k.selfFirst]).toEqual([
      { value: "maybe", uri: maybe.uri },
      { value: "maybe", uri: maybe.uri },
    ]);
    expect(k.conflict).toBe(false);
    expect(line(k, yes)).toMatchObject({
      retracted: false,
      disputedBy: [{ uri: dispute.uri, author: FERN }],
    });
  });

  it("a retraction holds when the retracted claim's own chain through another account grows past 32 refs", () => {
    const bob = Array.from({ length: 32 }, (_, n) =>
      claim(
        GROVE,
        `3lbc${n}`,
        `bafybobchain${"abcdefghijklmnopqrstuvwxyz234567"[n]}`,
        { subject: "topic:notes", key: "k", value: `b${n}`, createdAt: n },
        n === 0
          ? {}
          : {
              negates: {
                uri: `at://${GROVE}/${CLAIM_NSID}/3lbc${n - 1}`,
                cid: `bafybobchain${"abcdefghijklmnopqrstuvwxyz234567"[n - 1]}`,
              },
            },
      ),
    );
    const top = bob[31] as FetchedRecord;
    const a = claim(
      WREN,
      "3lstate",
      cidFor(20),
      {
        subject: "tool:x",
        key: "state",
        value: "open",
        createdAt: 32,
      },
      ref(top),
    );
    const r = note(WREN, "3lwithdrawn", 21, 33, a);
    const replaced = {
      ...top,
      cid: "bafybobreplaced",
      value: { ...(top.value as object), value: "other" },
    };
    const reader = read([...bob, a, r]);
    for (const snapshot of [
      [...bob.slice(0, 31), replaced, a, r],
      [...bob, a, r],
    ]) {
      reader.observe(snapshot, { complete: true });
      const k = keyOf(reader, "tool:x", "state", { now: 40 });
      expect([k.latest, k.keepAll]).toEqual([undefined, []]);
      expect(line(k, a)).toMatchObject({ retracted: true, retractedBy: [r.uri] });
    }
  });

  it("the almanac answers over a chain of 1,000 retractions without error", () => {
    const B32 = "abcdefghijklmnopqrstuvwxyz234567";
    const cid = (n: number) => `bafylong${B32[Math.floor(n / 32) % 32]}${B32[n % 32]}`;
    const chain = Array.from({ length: 1_001 }, (_, n) =>
      claim(
        FERN,
        `3llong${n}`,
        cid(n),
        { subject: "topic:long", key: "k", value: `v${n}`, createdAt: n },
        n === 0
          ? {}
          : { negates: { uri: `at://${FERN}/${CLAIM_NSID}/3llong${n - 1}`, cid: cid(n - 1) } },
      ),
    );
    const k = keyOf(read(chain), "topic:long", "k");
    expect(k.keepAll).toEqual([{ author: FERN, value: "v1000", uri: chain[1_000]?.uri }]);
    for (let d = 0; d <= 1_000; d++) {
      const retracted = k.claims.find((c) => c.value === `v${1_000 - d}`)?.retracted;
      expect(retracted, `distance ${d}`).toBe(Math.min(d, 32) % 2 === 1);
    }
  }, 30_000);

  it("a record withheld by opt-in keeps its retraction in force, and its dispute marks nothing", () => {
    const hello = claim(GROVE, "3lhello", cidFor(22), {
      subject: "topic:hello",
      key: "k",
      value: "hi",
      createdAt: 1,
    });
    const a = fetch(WREN, "3lopen", 23, "open", 2);
    const r = claim(
      WREN,
      "3lwd",
      cidFor(24),
      {
        subject: GROVE,
        key: "note",
        value: "withdrawn",
        createdAt: 3,
      },
      ref(a),
    );
    const other = fetch(HERON, "3lother", 25, "open", 4);
    const d = claim(
      FERN,
      "3lnot",
      cidFor(26),
      {
        subject: GROVE,
        key: "note",
        value: "wrong",
        createdAt: 5,
      },
      ref(other),
    );
    const reader = read([hello, a, r, other, d]);
    expect(line(urls(reader), a)?.retracted).toBe(true);
    expect(line(urls(reader), other)?.disputedBy).toEqual([{ uri: d.uri, author: FERN }]);
    reader.observe([a, r, other, d], { complete: true });
    expect(withheldCount(reader, NOW)).toBe(2);
    const k = urls(reader);
    expect(k.keepAll).toEqual([{ author: HERON, value: "open", uri: other.uri }]);
    expect(k.conflict).toBe(false);
    expect(line(k, a)).toMatchObject({ retracted: true, retractedBy: [r.uri] });
    expect(line(k, other)?.disputedBy).toEqual([]);
    const json = [...viewRecords(almanac(reader, { now: NOW })).values()].join("\n");
    expect(json).not.toContain(d.uri);
    expect(json).not.toContain("withdrawn");
  });

  it("a dispute dated after now marks nothing until its time comes", () => {
    const later = fetch(FERN, "3lfetchlater", 4, "no", NOW + 1_000, ref(yes));
    const reader = read([yes, later]);
    const today = urls(reader);
    expect(today.keepAll).toEqual([{ author: WREN, value: "yes", uri: yes.uri }]);
    expect([today.conflict, line(today, yes)?.disputedBy]).toEqual([false, []]);
    const tomorrow = urls(reader, NOW + 1_000);
    expect(tomorrow.keepAll.map((a) => [a.value, a.disputed])).toEqual([
      ["no", undefined],
      ["yes", true],
    ]);
  });

  it("a disputed dispute still marks its target; a retracted dispute stops marking it", () => {
    const counter = fetch(GROVE, "3lcounter", 5, "maybe", 3_000, ref(no));
    const disputed = urls(read([yes, no, counter]));
    expect(disputed.keepAll.map((a) => [a.author, a.value, a.disputed])).toEqual([
      [FERN, "no", true],
      [GROVE, "maybe", undefined],
      [WREN, "yes", true],
    ]);
    expect(line(disputed, no)?.disputedBy).toEqual([{ uri: counter.uri, author: GROVE }]);
    const withdraw = note(FERN, "3lwithdraw", 6, 3_000, no);
    const withdrawn = urls(read([yes, no, withdraw]));
    expect(withdrawn.keepAll).toEqual([{ author: WREN, value: "yes", uri: yes.uri }]);
    expect(line(withdrawn, yes)?.disputedBy).toEqual([]);
    expect(line(withdrawn, no)).toMatchObject({ retracted: true, retractedBy: [withdraw.uri] });
    expect(withdrawn.conflict).toBe(false);
  });

  it("a negation cycle and a record that negates itself mark nothing and remove nothing", () => {
    const a = fetch(WREN, "3lcyclea", 7, "yes", 1_000, {
      negates: { uri: `at://${FERN}/${CLAIM_NSID}/3lcycleb`, cid: cidFor(8) },
    });
    const b = fetch(FERN, "3lcycleb", 8, "no", 2_000, ref(a));
    const self = fetch(GROVE, "3lself", 9, "self", 3_000, {
      negates: { uri: `at://${GROVE}/${CLAIM_NSID}/3lself`, cid: cidFor(9) },
    });
    const reader = new AtReader();
    const report = reader.observe([a, b, self], { complete: true });
    expect(report.dangling.map((d) => d.reason)).toEqual(["cycle", "cycle"]);
    expect(report.rejected.map((r) => r.reason)).toEqual(["a claim cannot negate its own record"]);
    const k = urls(reader);
    expect(k.keepAll).toEqual([
      { author: FERN, value: "no", uri: b.uri },
      { author: WREN, value: "yes", uri: a.uri },
    ]);
    expect(k.claims.map((c) => [c.retracted, c.disputedBy])).toEqual([
      [false, []],
      [false, []],
    ]);
  });

  it("self-first answers the subject's own claim about itself, marked disputed, when another account disputes it", () => {
    const dispute = claim(
      FERN,
      "3ldispute",
      cidFor(14),
      { subject: AGENT, key: "model", value: "m-tiny", createdAt: 6_500 },
      ref(SELF_MODEL),
    );
    const k = keyOf(read([...FIRST_SNAPSHOT, dispute]), AGENT, "model");
    expect(k.selfFirst).toEqual({ value: "m-large", uri: SELF_MODEL.uri, disputed: true });
    expect(k.latest).toEqual({ value: "m-tiny", uri: dispute.uri });
    expect(k.keepAll.find((a) => a.author === AGENT)).toEqual({
      author: AGENT,
      value: "m-large",
      uri: SELF_MODEL.uri,
      disputed: true,
    });
  });

  it("an alias disputed by another author, even a trusted one, still joins the keys; retracted by its author it stops", () => {
    const dispute = claim(
      WREN,
      "3lnoalias",
      cidFor(14),
      { subject: "topic:agent-keys", key: "note", value: "no", createdAt: 7_600 },
      ref(ALIAS_RUNS_ON),
    );
    const disputed = read([...FIRST_SNAPSHOT, dispute]);
    for (const aliasTrust of [[HERON], [HERON, WREN]]) {
      expect(keys(disputed, AGENT, { aliasTrust })).toEqual(["model"]);
      const mapping = keyOf(disputed, "topic:agent-keys", "alias", { aliasTrust });
      expect(line(mapping, ALIAS_RUNS_ON)).toMatchObject({
        retracted: false,
        disputedBy: [{ uri: dispute.uri, author: WREN }],
      });
    }
    const retract = claim(
      HERON,
      "3lunalias",
      cidFor(15),
      { subject: "topic:agent-keys", key: "note", value: "undo", createdAt: 7_600 },
      ref(ALIAS_RUNS_ON),
    );
    const retracted = read([...FIRST_SNAPSHOT, dispute, retract]);
    expect(keys(retracted, AGENT, { aliasTrust: [HERON] })).toEqual(["model", "runsOn"]);
    expect(keyOf(retracted, AGENT, "model", { aliasTrust: [HERON] }).spellings).toEqual(["model"]);
  });
});
