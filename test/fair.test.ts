import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { DeltaSet } from "@bombadil/rhizomatic";
import {
  AtReader,
  CLAIM_NSID,
  MAX_RECORD_BYTES,
  VIEW_NSID,
  deltaSource,
  encodeRecord,
  mapRecord,
  type FetchedRecord,
} from "../src/index.js";
import {
  OMITTED_LIST,
  allocateBytes,
  allocateSubjects,
  almanac,
  answerCost,
  buildViewRecords,
  rkeyFor,
  subjectFrame,
  type SubjectView,
} from "../apps/almanac/almanac.js";
import { claim } from "../apps/almanac/fixture.js";

const ADA = "did:plc:fairada";
const BRAM = "did:plc:fairbram";
const NOW = 10_000_000;
const LETTERS = "abcdefghijklmnopqrstuvwxy";
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const b32 = (n: number): string => {
  let s = "";
  do {
    s = `${B32[n % 32]}${s}`;
    n = Math.floor(n / 32);
  } while (n > 0);
  return s;
};

let serial = 0;
function says(
  did: string,
  subject: string,
  key: string,
  value: string,
  createdAt: number,
  negates?: FetchedRecord,
): FetchedRecord {
  const n = serial++;
  return claim(
    did,
    `r${b32(n)}`,
    `bafyreifair${b32(n)}`,
    { subject, key, value, createdAt },
    negates === undefined ? {} : { negates: { uri: negates.uri, cid: negates.cid } },
  );
}

function viewsOf(records: readonly FetchedRecord[]): SubjectView[] {
  const reader = new AtReader();
  reader.observe(records, { complete: true });
  return almanac(reader, { now: NOW });
}

interface Entry {
  author: string;
  value: string;
  uri: string;
  disputed?: true;
}
interface KeyRecord {
  key: string;
  latest?: Entry;
  selfFirst?: Entry;
  keepAll: Entry[];
  conflict: boolean;
  claims: unknown[];
  answersTruncated?: true;
}
interface SubjectRecord {
  subject: string;
  keys?: KeyRecord[];
  tooLarge?: true;
  historyTruncated?: number;
  omitted?: { author: string; answers: number }[];
  omittedTruncated?: number;
}
interface IndexRecord {
  subjects: { subject: string; rkey: string }[];
  subjectsTruncated?: number;
  omitted?: { author: string; subjects: number }[];
  omittedTruncated?: number;
}

const parsed = <T>(records: Map<string, string>, rkey: string): T | undefined => {
  const json = records.get(rkey);
  return json === undefined ? undefined : (JSON.parse(json) as T);
};
const bytes = (s: string) => new TextEncoder().encode(s).length;
const KIB = (n: number) => `${String(n).padStart(4, "0")}${"v".repeat(1020)}`;

describe("allocateBytes: water-filling of a byte budget among authors", () => {
  const items = (author: string, ...costs: number[]) =>
    costs.map((cost, i) => ({ author, cost, id: `${author}${i}` }));
  const run = (groups: ReturnType<typeof items>[], budget: number) => {
    const by = new Map(groups.map((g) => [g[0]?.author ?? "", g]));
    return [...allocateBytes(by, (t) => t.cost, budget)].map((t) => t.id).sort();
  };

  it("two authors who both want more than half get equal shares, each a prefix in its own order", () => {
    expect(run([items("a", 10, 10, 10), items("b", 10, 10, 10)], 40)).toEqual([
      "a0",
      "a1",
      "b0",
      "b1",
    ]);
  });

  it("an author who needs less than its share leaves the rest to the others", () => {
    expect(run([items("a", 5), items("b", 10, 10, 10, 10)], 40)).toEqual(["a0", "b0", "b1", "b2"]);
  });

  it("one author alone gets every item that fits the whole budget", () => {
    expect(run([items("a", 10, 30, 10)], 30)).toEqual(["a0", "a2"]);
  });

  it("zero authors give an empty allocation", () => {
    expect(allocateBytes(new Map<string, { cost: number }[]>(), (t) => t.cost, 100).size).toBe(0);
  });

  it("an item larger than the whole budget is never kept; the others still are", () => {
    expect(run([items("a", 101), items("b", 10)], 100)).toEqual(["b0"]);
    expect(run([items("a", 101)], 100)).toEqual([]);
  });

  it("when every item is larger than an equal share, the leftover still keeps whole items", () => {
    const groups = ["a", "b", "c"].map((a) => items(a, 40));
    expect(run(groups, 100)).toEqual(["a0", "b0"]);
  });

  it("the leftover goes first to the author with the fewest kept bytes, not by DID", () => {
    const groups = [items("a", 30, 30), items("b", 20, 20, 20), items("c", 45, 45)];
    expect(run(groups, 120)).toEqual(["a0", "b0", "b1", "c0"]);
  });

  it("an author within an equal share keeps everything, also when a heavier author sorts first", () => {
    const heavy = items("a", ...Array.from({ length: 50 }, () => 7));
    const kept = run([heavy, items("z", 20, 25), items("c", 1000)], 150);
    expect(kept).toEqual(expect.arrayContaining(["z0", "z1"]));
  });

  it("the result does not depend on the order of the authors in the map", () => {
    const groups = [items("a", 3, 9, 4), items("b", 8, 8), items("c", 2, 2, 2, 30)];
    const forward = run(groups, 31);
    expect(run([...groups].reverse(), 31)).toEqual(forward);
    expect(run([groups[1], groups[2], groups[0]] as typeof groups, 31)).toEqual(forward);
  });
});

describe("allocateSubjects: water-filling of subject slots among authors", () => {
  const by = (entries: [string, string[]][]) => new Map(entries);

  it("two authors who both want more than half get equal shares, each in its own order", () => {
    const picks = allocateSubjects(
      by([
        ["a", ["a1", "a2", "a3"]],
        ["b", ["b1", "b2", "b3"]],
      ]),
      4,
    );
    expect(picks.map((p) => p.subject).sort()).toEqual(["a1", "a2", "b1", "b2"]);
  });

  it("an author who needs less than its share leaves the rest to the others", () => {
    const picks = allocateSubjects(
      by([
        ["a", ["a1"]],
        ["b", ["b1", "b2", "b3", "b4"]],
      ]),
      4,
    );
    expect(picks.map((p) => p.subject).sort()).toEqual(["a1", "b1", "b2", "b3"]);
  });

  it("a subject that two authors wrote is charged once, and the second author goes on to its next", () => {
    const picks = allocateSubjects(
      by([
        ["a", ["shared", "a2"]],
        ["b", ["shared", "b2", "b3"]],
      ]),
      3,
    );
    expect(picks).toEqual([
      { subject: "shared", author: "a" },
      { subject: "b2", author: "b" },
      { subject: "a2", author: "a" },
    ]);
  });

  it("one author alone gets every slot; zero authors or zero slots give nothing", () => {
    expect(allocateSubjects(by([["a", ["x", "y", "z"]]]), 2).map((p) => p.subject)).toEqual([
      "x",
      "y",
    ]);
    expect(allocateSubjects(by([]), 5)).toEqual([]);
    expect(allocateSubjects(by([["a", ["x"]]]), 0)).toEqual([]);
  });

  it("the result does not depend on the order of the authors in the map", () => {
    const entries: [string, string[]][] = [
      ["c", ["s1", "c2"]],
      ["a", ["a1", "s1", "a3"]],
      ["b", ["b1", "b2", "b3", "b4"]],
    ];
    const forward = allocateSubjects(by(entries), 5);
    expect(allocateSubjects(by([...entries].reverse()), 5)).toEqual(forward);
  });
});

describe("the size bounds cut an account's own volume first", () => {
  it("attack 1: 33 answers of 1 KiB by one account on a subject leave another account's 1 KiB answer published; the excess is omitted and named", () => {
    const ada = says(ADA, "topic:shared", "boiling_point", KIB(99), 1_000);
    const flood = Array.from({ length: 33 }, (_, i) =>
      says(BRAM, "topic:shared", `k${String(i).padStart(2, "0")}`, KIB(i), 2_000 + i),
    );
    const report = buildViewRecords(viewsOf([ada, ...flood]));
    const json = report.records.get(rkeyFor("topic:shared")) ?? "";
    expect(bytes(json)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    const record = JSON.parse(json) as SubjectRecord;
    expect(record.tooLarge).toBeUndefined();
    expect(report.tooLarge).toEqual([]);
    const key = record.keys?.find((k) => k.key === "boiling_point");
    expect(key?.keepAll).toEqual([{ author: ADA, value: KIB(99), uri: ada.uri }]);
    expect(key?.latest).toEqual({ value: KIB(99), uri: ada.uri });
    expect(key?.answersTruncated).toBeUndefined();
    const keptFlood = (record.keys ?? []).filter((k) => k.key !== "boiling_point");
    const omitted = 33 - keptFlood.length;
    expect(omitted).toBeGreaterThan(0);
    expect(record.omitted).toEqual([{ author: BRAM, answers: omitted }]);
    expect(keptFlood.map((k) => k.key).sort()).toEqual(
      Array.from({ length: 33 - omitted }, (_, i) => `k${String(32 - i).padStart(2, "0")}`).sort(),
    );
    expect(record.historyTruncated).toBe(34);
    expect(report.answersOmitted).toEqual([{ rkey: rkeyFor("topic:shared"), count: omitted }]);
  });

  it("attack 2: subjects that sort first, written by one account, do not push out another account's subject; the excess is omitted and named in the index", () => {
    const flood = Array.from({ length: 20 }, (_, i) =>
      says(BRAM, `topic:a${String(i).padStart(2, "0")}`, "k", "v", 2_000 + i),
    );
    const ada = says(ADA, "topic:zz", "k", "mine", 1_000);
    const report = buildViewRecords(viewsOf([...flood, ada]), undefined, MAX_RECORD_BYTES, 20);
    const own = parsed<SubjectRecord>(report.records, rkeyFor("topic:zz"));
    expect(own?.keys?.[0]?.keepAll).toEqual([{ author: ADA, value: "mine", uri: ada.uri }]);
    const index = parsed<IndexRecord>(report.records, "index");
    expect(index?.subjects.map((s) => s.subject)).toContain("topic:zz");
    expect(index?.subjects.length).toBe(20);
    expect(index?.omitted).toEqual([{ author: BRAM, subjects: 1 }]);
    expect(index?.subjectsTruncated).toBe(1);
    expect(report.records.has(rkeyFor("topic:a00"))).toBe(false);
    expect(report.records.has(rkeyFor("topic:a19"))).toBe(true);
    expect(report.subjectsOmitted).toBe(1);
  });

  it("attack 2 at full scale: 9,999 subjects by one account leave another account's subject published", () => {
    const flood = Array.from({ length: 9_999 }, (_, i) =>
      says(BRAM, `topic:a${String(i).padStart(5, "0")}`, "k", "v", 2_000 + i),
    );
    const ada = says(ADA, "topic:zz", "k", "mine", 1_000);
    const report = buildViewRecords(viewsOf([...flood, ada]));
    expect(parsed<SubjectRecord>(report.records, rkeyFor("topic:zz"))?.keys?.[0]?.keepAll).toEqual([
      { author: ADA, value: "mine", uri: ada.uri },
    ]);
    expect(report.records.size).toBe(10_000);
    expect(parsed<IndexRecord>(report.records, "index")?.omitted).toEqual([
      { author: BRAM, subjects: 1 },
    ]);
    expect(report.records.has(rkeyFor("topic:a00000"))).toBe(false);
  }, 60_000);

  it("a single answer larger than the whole budget gives tooLarge; next to a small answer it is omitted and the small one kept", () => {
    const big = says(BRAM, "topic:t", "k", "x".repeat(600), 2_000);
    const alone = buildViewRecords(viewsOf([big]), undefined, 700);
    expect(parsed<SubjectRecord>(alone.records, rkeyFor("topic:t"))).toEqual({
      $type: "pub.rhizomatic.almanac.view",
      kind: "subject",
      subject: "topic:t",
      tooLarge: true,
    });
    expect(alone.tooLarge).toEqual([rkeyFor("topic:t")]);
    const ada = says(ADA, "topic:t", "j", "small", 1_000);
    const both = buildViewRecords(viewsOf([big, ada]), undefined, 700);
    const record = parsed<SubjectRecord>(both.records, rkeyFor("topic:t"));
    expect(record?.tooLarge).toBeUndefined();
    expect(record?.keys?.map((k) => [k.key, k.keepAll])).toEqual([
      ["j", [{ author: ADA, value: "small", uri: ada.uri }]],
    ]);
    expect(record?.omitted).toEqual([{ author: BRAM, answers: 1 }]);
    expect(both.tooLarge).toEqual([]);
  });

  it("a truncated key: latest and selfFirst are absent when their answer is omitted, keepAll holds the kept answers, conflict is over the full data, answersTruncated is set", () => {
    const ada = says(ADA, "topic:t", "k", "a", 1_000);
    const bramK = says(BRAM, "topic:t", "k", "b".repeat(300), 2_000);
    const dispute = says(BRAM, "topic:other", "note", "no", 2_500, ada);
    const flood = Array.from({ length: 6 }, (_, i) =>
      says(BRAM, "topic:t", `f${i}`, "w".repeat(300), 3_000 + i),
    );
    const views = viewsOf([ada, bramK, dispute, ...flood]);
    const full = views.find((v) => v.subject === "topic:t")?.keys.find((k) => k.key === "k");
    expect(full?.latest).toEqual({ value: "b".repeat(300), uri: bramK.uri });
    const record = parsed<SubjectRecord>(
      buildViewRecords(views, undefined, frameOf("topic:t") + 2_800).records,
      rkeyFor("topic:t"),
    );
    const key = record?.keys?.find((k) => k.key === "k");
    expect(key).toEqual({
      key: "k",
      spellings: ["k"],
      keepAll: [{ author: ADA, value: "a", uri: ada.uri, disputed: true }],
      conflict: true,
      claims: [],
      answersTruncated: true,
    });
    expect(record?.omitted?.[0]?.author).toBe(BRAM);
    const keptFlood = record?.keys?.filter((k) => k.key.startsWith("f")) ?? [];
    expect(keptFlood.length).toBeGreaterThan(0);
    for (const k of keptFlood) {
      expect(k.answersTruncated).toBeUndefined();
      expect(k.latest).toEqual(
        k.keepAll[0] && { value: k.keepAll[0].value, uri: k.keepAll[0].uri },
      );
    }
  });

  it("the omitted list names at most OMITTED_LIST authors, the most omitted first, and counts the rest", () => {
    const authors = Array.from({ length: OMITTED_LIST + 3 }, (_, i) => `did:plc:fairmany${b32(i)}`);
    const records = authors.flatMap((did, i) =>
      Array.from({ length: i + 10 }, (_, j) =>
        says(did, "topic:crowd", `k${j}`, KIB(j), 1_000 + j),
      ),
    );
    const record = parsed<SubjectRecord>(
      buildViewRecords(viewsOf(records)).records,
      rkeyFor("topic:crowd"),
    );
    expect(record?.omitted?.length).toBe(OMITTED_LIST);
    const counts = record?.omitted?.map((o) => o.answers) ?? [];
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    expect(new Set(counts).size).toBeGreaterThan(1);
    expect(record?.omittedTruncated).toBe(3);
  });
});

const A = "did:plc:a";
const B = "did:plc:b";
const X = (n: number) => "x".repeat(n);
const MAX_DID = `did:a:${"a".repeat(512 - `at:///${CLAIM_NSID}/a`.length - 6)}`;
const worstCost = (key: string, a: { author: string; value: string; uri: string }) => {
  const copy = { value: a.value, uri: a.uri, disputed: true };
  const alone = {
    key,
    spellings: [key],
    keepAll: [{ ...a, disputed: true }],
    claims: [],
    conflict: false,
    answersTruncated: true,
    latest: copy,
    selfFirst: copy,
  };
  return bytes(encodeRecord(alone)) + 1;
};
const frameOf = (subject: string) =>
  bytes(
    encodeRecord({
      $type: VIEW_NSID,
      kind: "subject",
      subject,
      aliasing: false,
      keys: [],
      historyTruncated: Number.MAX_SAFE_INTEGER,
      omitted: Array.from({ length: 10 }, () => ({
        author: MAX_DID,
        answers: Number.MAX_SAFE_INTEGER,
      })),
      omittedTruncated: Number.MAX_SAFE_INTEGER,
    }),
  );
const answerOf = (r: FetchedRecord) => {
  const v = r.value as { value: string };
  return { author: r.uri.split("/")[2] as string, value: v.value, uri: r.uri };
};
const keptAt = (records: Map<string, string>, subject: string, key: string, uri: string) =>
  parsed<SubjectRecord>(records, rkeyFor(subject))
    ?.keys?.find((k) => k.key === key)
    ?.keepAll.some((e) => e.uri === uri) === true;

const fixed = (did: string, rkey: string, key: string, value: string, at: number, cid = rkey) =>
  claim(did, rkey, `bafyrei${cid}`, { subject: "topic:t", key, value, createdAt: at });

describe("an answer's cost and the frame do not depend on other accounts' writes", () => {
  it("the exported cost and frame equal the definitions in the README", () => {
    const r = says(A, "topic:t", "a", X(100), 1);
    const key = viewsOf([r])[0]?.keys[0];
    if (key === undefined) throw new Error("no key");
    expect(answerCost(key, key.keepAll[0] as never)).toBe(worstCost("a", answerOf(r)));
    expect(subjectFrame("topic:t", false)).toBe(frameOf("topic:t"));
    expect(frameOf("topic:t")).toBe(5_437);
  });

  it("finding 1: an answer within its share, or kept below it, stays published when another account disputes it, or retracts its own newer answer on that key", () => {
    const a = says(A, "topic:t", "a", X(100), 1);
    const bKeys = Array.from({ length: 10 }, (_, i) =>
      says(B, "topic:t", "bcdefghijk"[i] as string, X(100), 2 + i),
    );
    const bOnA = says(B, "topic:t", "a", X(100), 20);
    const states = [
      viewsOf([a, ...bKeys, bOnA]),
      viewsOf([a, ...bKeys, bOnA, says(B, "topic:u", "d", "x", 21, a)]),
      viewsOf([a, ...bKeys, bOnA, says(B, "topic:u", "d", "x", 22, bOnA)]),
    ];
    const least = frameOf("topic:t") + 2 * worstCost("a", answerOf(a));
    for (let bound = least; bound <= least + 40; bound++) {
      for (const views of states) {
        expect(
          keptAt(buildViewRecords(views, undefined, bound).records, "topic:t", "a", a.uri),
        ).toBe(true);
      }
    }
    const pairs = [
      [viewsOf([a, ...bKeys]), viewsOf([a, ...bKeys, says(B, "topic:u", "d", "x", 21, a)])],
      [states[0] ?? [], states[2] ?? []],
    ];
    for (const [before = [], after = []] of pairs) {
      for (let bound = least - 200; bound < least; bound++) {
        if (!keptAt(buildViewRecords(before, undefined, bound).records, "topic:t", "a", a.uri))
          continue;
        expect(
          keptAt(buildViewRecords(after, undefined, bound).records, "topic:t", "a", a.uri),
        ).toBe(true);
      }
    }
  }, 60_000);

  it("finding 2: when the allocator must cut, an answer within its share stays published after another account adds one more key, and the other account keeps exactly what the constant frame allows", () => {
    const z = fixed("did:plc:z", "kz", "z", X(100), 1);
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        fixed("did:plc:a", `k${LETTERS[i]}`, LETTERS[i] as string, X(100), 2 + i),
      );
    const least = frameOf("topic:t") + 2 * worstCost("z", answerOf(z));
    for (const views of [viewsOf([z, ...many(24)]), viewsOf([z, ...many(25)])]) {
      for (let bound = least; bound <= least + 40; bound++) {
        const report = buildViewRecords(views, undefined, bound);
        expect(report.answersOmitted.length).toBe(1);
        expect(keptAt(report.records, "topic:t", "z", z.uri)).toBe(true);
        const keys = views[0]?.keys ?? [];
        const items = new Map(
          ["did:plc:a", "did:plc:z"].map((author) => [
            author,
            keys
              .filter((k) => k.keepAll.some((e) => e.author === author))
              .sort((x, y) => cmp(y.claims[0]?.createdAt ?? "", x.claims[0]?.createdAt ?? ""))
              .map((k) => ({ cost: worstCost(k.key, k.keepAll[0] as never) })),
          ]),
        );
        const expectedKept = allocateBytes(items, (c) => c.cost, bound - frameOf("topic:t")).size;
        const record = parsed<SubjectRecord>(report.records, rkeyFor("topic:t"));
        expect(record?.keys?.reduce((n, k) => n + k.keepAll.length, 0)).toBe(expectedKept);
      }
    }
  });

  it("finding 3: when the allocator must cut, an answer whose cost equals its share exactly is kept", () => {
    const z = fixed("did:plc:z", "kz", "z", X(100), 1);
    const heavy = Array.from({ length: 25 }, (_, i) =>
      fixed("did:plc:a", `k${LETTERS[i]}`, LETTERS[i] as string, X(100), 2 + i),
    );
    const bound = frameOf("topic:t") + 2 * worstCost("z", answerOf(z));
    const report = buildViewRecords(viewsOf([z, ...heavy]), undefined, bound);
    expect(report.answersOmitted.length).toBe(1);
    expect(keptAt(report.records, "topic:t", "z", z.uri)).toBe(true);
  });

  it("finding 3: when no answer fits its worst-case cost, the answer whose current version is newest is published alone, not the one with the newest replaced version", () => {
    const oldA = fixed(A, "ra", "a", X(100), 3, "aold");
    const curA = fixed(A, "ra", "a", X(100), 1, "anew");
    const b = fixed(A, "rb", "b", X(100), 2);
    const reader = new AtReader();
    reader.observe([oldA, b], { complete: true });
    reader.observe([curA, b], { complete: true });
    const report = buildViewRecords(almanac(reader, { now: NOW }), undefined, 782);
    const json = report.records.get(rkeyFor("topic:t")) ?? "";
    expect(bytes(json)).toBeLessThanOrEqual(782);
    const record = JSON.parse(json) as SubjectRecord;
    expect(record.tooLarge).toBeUndefined();
    expect(record.keys?.map((k) => k.key)).toEqual(["b"]);
    expect(record.historyTruncated).toBe(3);
    expect(record.omitted).toEqual([{ author: A, answers: 1 }]);
    expect(report.tooLarge).toEqual([]);
    expect(report.answersOmitted).toEqual([{ rkey: rkeyFor("topic:t"), count: 1 }]);
  });
});

describe("claim times are numbers, and stay within years 0000 to 9999", () => {
  it("a claim whose time falls after year 9999 in UTC is refused; one in the last second of 9999 is admitted (finding 3 of round 2)", () => {
    const last = fixed(A, "ra", "a", X(100), 0);
    const late = fixed(A, "rb", "b", X(100), 0);
    const at = (r: FetchedRecord, createdAt: string) => ({
      ...r,
      value: { ...(r.value as object), createdAt },
    });
    const kept = mapRecord(at(last, "9999-12-31T23:59:59Z"));
    const refused = mapRecord(at(late, "9999-12-31T23:00:00-01:00"));
    expect(kept.ok).toBe(true);
    expect(refused).toEqual({
      ok: false,
      reason: "the claim's time falls outside the years 0000 to 9999 in UTC",
    });
    expect(mapRecord(at(late, "0000-01-01T00:30:00+01:00")).ok).toBe(false);
    const reader = new AtReader();
    reader.observe([at(last, "9999-12-31T23:59:59Z"), at(late, "9999-12-31T23:00:00-01:00")], {
      complete: true,
    });
    const view = almanac(reader, { now: 253402300800000 })[0];
    expect(view?.keys.map((k) => [k.key, k.latest?.uri])).toEqual([["a", last.uri]]);
    const record = parsed<SubjectRecord>(
      buildViewRecords(almanac(reader, { now: 253402300800000 }), undefined, 782).records,
      rkeyFor("topic:t"),
    );
    expect(record?.keys?.map((k) => k.key)).toEqual(["a"]);
  });

  it("history, the single-answer fallback and the subject order compare times as numbers, also for a time whose ISO form has six digits of year", () => {
    const line = (key: string, createdAt: string) => ({
      author: A,
      spelling: key,
      value: X(100),
      uri: `at://${A}/${CLAIM_NSID}/r${key}`,
      cid: `bafyrei${key}`,
      createdAt,
      timeFrom: "record" as const,
      retracted: false,
      retractedBy: [],
      disputedBy: [],
      source: "live" as const,
      delta: `d${key}`,
    });
    const keyOf = (key: string, createdAt: string) => {
      const l = line(key, createdAt);
      const answer = { value: l.value, uri: l.uri };
      return {
        key,
        spellings: [key],
        latest: answer,
        selfFirst: answer,
        keepAll: [{ author: A, ...answer }],
        conflict: false,
        claims: [l],
      };
    };
    const view = (subject: string, at: string): SubjectView => ({
      subject,
      aliasing: false,
      keys: [keyOf("a", "9999-12-31T23:59:59.000Z"), keyOf("b", at)],
    });
    const late = "+010000-01-01T00:00:00.000Z";
    const one = buildViewRecords([view("topic:t", late)], undefined, 782);
    expect(parsed<SubjectRecord>(one.records, rkeyFor("topic:t"))?.keys?.map((k) => k.key)).toEqual(
      ["b"],
    );
    const two = buildViewRecords(
      [view("topic:t", "9999-01-01T00:00:00.000Z"), view("topic:u", late)],
      undefined,
      MAX_RECORD_BYTES,
      1,
    );
    expect(two.records.has(rkeyFor("topic:u"))).toBe(true);
  });
});

describe("no record exceeds the caller's bound", () => {
  it("finding 4: when even the minimal subject record exceeds the bound, there is no record and the rkey is reported unfit", () => {
    const report = buildViewRecords(viewsOf([says(A, "topic:t", "a", "x", 1)]), undefined, 91);
    expect(report.records.has(rkeyFor("topic:t"))).toBe(false);
    expect(report.unfit).toContain(rkeyFor("topic:t"));
    for (const json of report.records.values()) expect(bytes(json)).toBeLessThanOrEqual(91);
  });

  it("finding 4: the index summarises its omitted authors to fit, and is unfit only when nothing fits", () => {
    const views = viewsOf([says(A, "topic:t", "a", "x", 1), says(B, "topic:u", "b", "x", 2)]);
    const report = buildViewRecords(views, undefined, 120, 1);
    const index = report.records.get("index") ?? "";
    expect(bytes(index)).toBeLessThanOrEqual(120);
    const parsedIndex = JSON.parse(index) as IndexRecord;
    expect((parsedIndex.omitted?.length ?? 0) + (parsedIndex.omittedTruncated ?? 0)).toBe(1);
    expect(report.unfit).toEqual([]);
    const tiny = buildViewRecords(views, undefined, 40, 1);
    expect(tiny.records.size).toBe(0);
    expect(tiny.unfit).toContain("index");
  });

  it("finding 5: a subject override above the publisher's bound is clamped, so at most 9,999 subjects and the index are built", () => {
    const flood = Array.from({ length: 10_000 }, (_, i) =>
      says(A, `topic:${String(i).padStart(4, "0")}`, "k", "x", 1 + i),
    );
    const report = buildViewRecords(viewsOf(flood), undefined, MAX_RECORD_BYTES, 10_000);
    expect(report.records.size).toBe(10_000);
    expect(report.subjectsOmitted).toBe(1);
  }, 60_000);
});

describe("the cost of a subject is linear in its claims", () => {
  it("the delta index of one entity with 100,000 deltas is built in under 2 seconds (about 10 ms here; about 35 seconds when each delta copies the list)", () => {
    const deltas = Array.from({ length: 100_000 }, (_, i) => ({
      id: `d${i}`,
      claims: {
        pointers: [{ role: "s", target: { kind: "entity", entity: { id: "topic:one" } } }],
      },
    }));
    const start = performance.now();
    expect(deltaSource(deltas as unknown as DeltaSet).targets("topic:one").length).toBe(100_000);
    expect(performance.now() - start).toBeLessThan(2_000);
  }, 120_000);

  const work = (n: number): number => {
    const records = Array.from({ length: n }, (_, i) =>
      says(BRAM, "topic:heavy", `k${i}`, "v", 1_000 + i),
    );
    const reader = new AtReader();
    reader.observe(records, { complete: true });
    let count = 0;
    const proto = DeltaSet.prototype;
    const filtered = proto.filtered;
    const subset = proto.subset;
    const iterate = proto[Symbol.iterator];
    const spies = [
      vi.spyOn(proto, "filtered").mockImplementation(function (this: DeltaSet, p) {
        count += this.size;
        return filtered.call(this, p);
      }),
      vi.spyOn(proto, "subset").mockImplementation(function (this: DeltaSet, ids) {
        const list = [...ids];
        count += list.length;
        return subset.call(this, list);
      }),
      vi.spyOn(proto, Symbol.iterator).mockImplementation(function (this: DeltaSet) {
        count += this.size;
        return iterate.call(this);
      }),
    ];
    try {
      buildViewRecords(almanac(reader, { now: NOW }));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return count;
  };

  it("5,000 claims by one account on one subject, each on its own key, cost less than 6 times the delta-set work of 1,250 (4 when linear, 16 when each key scans the subject)", () => {
    const small = work(1_250);
    const large = work(5_000);
    expect(small).toBeGreaterThan(1_250);
    expect(large / small).toBeLessThan(6);
  }, 60_000);
});

const OTHERS = ["did:plc:fairb", "did:plc:fairc", "did:plc:faird"];
const SUBJECTS = ["topic:p", "topic:q", "topic:r", "topic:s", "topic:t", "topic:u"];
const KEYS = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];

interface Plan {
  mine: { subject: number; key: number; value: string }[];
  theirs: {
    did: number;
    subject: number;
    key: number;
    size: number;
    disputes: number | null;
  }[];
  maxBytes: number;
  maxSubjects: number;
  seed: number;
}

const plan: fc.Arbitrary<Plan> = fc.record({
  mine: fc.array(
    fc.record({
      subject: fc.integer({ min: 0, max: SUBJECTS.length - 1 }),
      key: fc.integer({ min: 0, max: 2 }),
      value: fc.constantFrom("x", "y", "zz"),
    }),
    { minLength: 1, maxLength: 3 },
  ),
  theirs: fc.array(
    fc.record({
      did: fc.integer({ min: 0, max: OTHERS.length - 1 }),
      subject: fc.integer({ min: 0, max: 3 }),
      key: fc.integer({ min: 0, max: KEYS.length - 1 }),
      size: fc.integer({ min: 1, max: 1024 }),
      disputes: fc.option(fc.integer({ min: 0, max: 2 }), { nil: null, freq: 3 }),
    }),
    { minLength: 5, maxLength: 50 },
  ),
  maxBytes: fc.integer({ min: 7_000, max: 12_000 }),
  maxSubjects: fc.integer({ min: 2, max: 8 }),
  seed: fc.integer({ min: 1, max: 1_000_000 }),
});

function recordsOf(p: Plan): { mine: FetchedRecord[]; all: FetchedRecord[] } {
  const mine = p.mine.map((m, i) =>
    says(ADA, SUBJECTS[m.subject] as string, KEYS[m.key] as string, m.value, 1_000 + i),
  );
  const theirs = p.theirs.map((t, i) => {
    const target = t.disputes === null ? undefined : mine[t.disputes % mine.length];
    return says(
      OTHERS[t.did] as string,
      SUBJECTS[t.subject] as string,
      KEYS[t.key] as string,
      "w".repeat(t.size),
      500 + 7 * i,
      target,
    );
  });
  return { mine, all: [...mine, ...theirs] };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

describe("fairness properties", () => {
  const expected = (records: readonly FetchedRecord[]) =>
    viewsOf(records).flatMap((v) =>
      v.keys.flatMap((k) =>
        k.keepAll.map((e) => ({
          subject: v.subject,
          key: k.key,
          author: e.author,
          value: e.value,
          uri: e.uri,
        })),
      ),
    );
  type Expected = ReturnType<typeof expected>;
  const within = (p: Plan, views: SubjectView[], mine: Expected) => {
    const authors = new Set(
      views.flatMap((v) => v.keys.flatMap((k) => k.claims.map((c) => c.author))),
    );
    const subjects = new Set(mine.map((m) => m.subject));
    if (subjects.size > Math.floor(p.maxSubjects / authors.size)) return false;
    return [...subjects].every((subject) => {
      const view = views.find((v) => v.subject === subject);
      const n = new Set(view?.keys.flatMap((k) => k.keepAll.map((e) => e.author))).size;
      const demand = mine
        .filter((m) => m.subject === subject)
        .reduce((sum, m) => sum + worstCost(m.key, m), 0);
      return demand <= Math.floor((p.maxBytes - frameOf(subject)) / n);
    });
  };
  const published = (records: Map<string, string>, mine: Expected) =>
    mine.map((m) => {
      const e = parsed<SubjectRecord>(records, rkeyFor(m.subject))
        ?.keys?.find((k) => k.key === m.key)
        ?.keepAll.find((x) => x.author === m.author);
      return e === undefined ? undefined : { ...m, value: e.value, uri: e.uri };
    });

  it("property F: an account within its fair share at both levels keeps every answer it would have alone, with its value and URI, whatever other accounts write", () => {
    let floods = 0;
    let subjectFloods = 0;
    fc.assert(
      fc.property(plan, (p) => {
        const { mine, all } = recordsOf(p);
        const alone = expected(mine);
        const views = viewsOf(all);
        fc.pre(within(p, views, alone));
        const report = buildViewRecords(views, undefined, p.maxBytes, p.maxSubjects);
        if (report.answersOmitted.length > 0) floods++;
        if (report.subjectsOmitted > 0) subjectFloods++;
        expect(published(report.records, alone)).toEqual(alone);
      }),
      { numRuns: 1000, maxSkipsPerRun: 1000 },
    );
    expect(floods).toBeGreaterThan(200);
    expect(subjectFloods).toBeGreaterThan(20);
  }, 120_000);

  it("property S (500 runs): within its share, an account keeps the same answers when other accounts add disputes, retract their own claims or add keys, while the authors with answers on each subject stay the same", () => {
    let changed = 0;
    fc.assert(
      fc.property(
        plan,
        fc.array(
          fc.record({
            did: fc.integer({ min: 0, max: OTHERS.length - 1 }),
            kind: fc.constantFrom("dispute", "retract", "key"),
            target: fc.nat(),
            subject: fc.nat(),
            size: fc.integer({ min: 1, max: 1024 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (p, moves) => {
          const { mine, all } = recordsOf(p);
          const extra = moves.flatMap((m, i) => {
            const did = OTHERS[m.did] as string;
            const own = all.filter((r) => r.uri.startsWith(`at://${did}/`));
            const target =
              m.kind === "dispute"
                ? all[m.target % all.length]
                : m.kind === "retract"
                  ? own[m.target % Math.max(own.length, 1)]
                  : undefined;
            const home = own[m.subject % Math.max(own.length, 1)]?.value as
              { subject: string } | undefined;
            if ((m.kind !== "key" && target === undefined) || home === undefined) return [];
            return [says(did, home.subject, `extra${i}`, X(m.size), 600 + i, target)];
          });
          const before = viewsOf(all);
          const after = viewsOf([...all, ...extra]);
          const authorsAt = (views: SubjectView[]) =>
            JSON.stringify(
              views.map((v) => [
                v.subject,
                [...new Set(v.keys.flatMap((k) => k.keepAll.map((e) => e.author)))].sort(),
              ]),
            );
          const alone = expected(mine);
          fc.pre(authorsAt(before) === authorsAt(after));
          fc.pre(within(p, before, alone) && within(p, after, alone));
          const one = buildViewRecords(before, undefined, p.maxBytes, p.maxSubjects);
          const two = buildViewRecords(after, undefined, p.maxBytes, p.maxSubjects);
          if ([...one.records].join() !== [...two.records].join()) changed++;
          expect(published(one.records, alone)).toEqual(alone);
          expect(published(two.records, alone)).toEqual(alone);
        },
      ),
      { numRuns: 500, maxSkipsPerRun: 1000 },
    );
    expect(changed).toBeGreaterThan(100);
  }, 120_000);

  it("property O: the published bytes are a function of the records, not of the order they were read in or of the order of the views", () => {
    fc.assert(
      fc.property(plan, (p) => {
        const { all } = recordsOf(p);
        const once = buildViewRecords(viewsOf(all), undefined, p.maxBytes, p.maxSubjects);
        const reader = new AtReader();
        const order = shuffled(all, p.seed);
        const cut = p.seed % (order.length + 1);
        reader.observe(order.slice(0, cut), { complete: false });
        reader.observe(order.slice(cut), { complete: false });
        reader.observe(shuffled(all, p.seed * 7), { complete: true });
        const views = shuffled(almanac(reader, { now: NOW }), p.seed * 13);
        const again = buildViewRecords(views, undefined, p.maxBytes, p.maxSubjects);
        expect([...again.records]).toEqual([...once.records]);
      }),
      { numRuns: 1000 },
    );
  }, 60_000);
});
