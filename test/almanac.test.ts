import { describe, expect, it } from "vitest";
import { AtReader, CLAIM_NSID, mapRecord, writesNeeded, type FetchedRecord } from "../src/index.js";
import {
  almanac,
  rkeyFor,
  viewRecords,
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
    expect(OTHER_MODEL.value).toMatchObject({ createdAt: 6_000 });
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
  it("a negated claim leaves the default answer, a bystander survives, and history keeps the negated claim", () => {
    const reader = read(FIRST_SNAPSHOT);
    expect(reader.set.has(idOf(JETSTREAM_FALSE))).toBe(true);
    const k = keyOf(reader, "topic:spaces-beta", "has_jetstream");
    expect(k.latest).toEqual({ value: "prototype", uri: JETSTREAM_PROTOTYPE.uri });
    expect(k.keepAll.map((a) => a.value)).toEqual(["prototype"]);
    expect(k.conflict).toBe(false);
    const negated = k.claims.find((c) => c.uri === JETSTREAM_FALSE.uri);
    expect(negated).toMatchObject({ value: "false", negated: true });
    expect(negated?.negatedBy).toEqual([JETSTREAM_PROTOTYPE.uri]);
    const bystander = keyOf(reader, "topic:spaces-beta", "has_relay");
    expect(bystander.latest).toEqual({ value: "true", uri: RELAY_TRUE.uri });
    expect(bystander.claims.map((c) => c.negated)).toEqual([false]);
  });

  it("a dangling negation is reported, negates nothing, and its own claim still answers", () => {
    const reader = new AtReader();
    const report = reader.observe(FIRST_SNAPSHOT, { complete: true });
    expect(report.dangling).toEqual([{ uri: DANGLING.uri, cid: DANGLING.cid, ref: UNSEEN }]);
    const negations = [...reader.set].filter((d) =>
      d.claims.pointers.some((p) => p.role === "negates"),
    );
    expect(negations.map((d) => d.claims.author)).toEqual([GROVE]);
    const k = keyOf(reader, "tool:at_mcp", "burst_note");
    expect(k.latest?.value).toBe("bursty");
    const quota = keyOf(reader, "tool:at_mcp", "write_quota_hr");
    expect(quota.claims.map((c) => c.negated)).toEqual([false]);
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

  it("negating one mapping claim splits the keys again while the other mapping claim survives in history", () => {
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
    expect(mapping.claims.map((c) => [c.uri, c.negated])).toEqual([
      [ALIAS_MODEL.uri, false],
      [ALIAS_RUNS_ON.uri, true],
    ]);
  });
});

describe("replaced and deleted records", () => {
  it("the reader keeps the replaced and the deleted claim and the view marks their sources", () => {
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
    expect(blob.claims.map((c) => [c.uri, c.source])).toEqual([
      [BLOB_SMALL.uri, "live"],
      [BLOB_LARGE.uri, "gone"],
    ]);
  });
});

describe("view records", () => {
  const options = { now: NOW, aliasTrust: [HERON] };

  it("are byte-identical when the reader reads the same records in another order", () => {
    const forward = viewRecords(almanac(read(FIRST_SNAPSHOT), options));
    const backward = viewRecords(almanac(read([...FIRST_SNAPSHOT].reverse()), options));
    const shuffled = [...FIRST_SNAPSHOT].sort((a, b) => (a.cid < b.cid ? 1 : -1));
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
    for (const json of records.values()) expect(json).not.toMatch(/\d\.\d|undefined/);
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
    expect(CLAIM_NSID).toBe("example.rhizomatic.claim");
  });
});
