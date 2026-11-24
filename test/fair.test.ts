import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DeltaSet } from "@bombadil/rhizomatic";
import { AtReader, MAX_RECORD_BYTES, deltaSource, type FetchedRecord } from "../src/index.js";
import {
  OMITTED_LIST,
  allocateBytes,
  allocateSubjects,
  almanac,
  buildViewRecords,
  rkeyFor,
  type SubjectView,
} from "../apps/almanac/almanac.js";
import { claim } from "../apps/almanac/fixture.js";

const ADA = "did:plc:fairada";
const BRAM = "did:plc:fairbram";
const NOW = 10_000_000;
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

  it("when every item is larger than an equal share, the leftover still keeps whole items, the lightest author first", () => {
    const groups = ["a", "b", "c"].map((a) => items(a, 40));
    expect(run(groups, 100)).toEqual(["a0", "b0"]);
  });

  it("an author within an equal share keeps everything whatever the others want", () => {
    const heavy = items("b", ...Array.from({ length: 50 }, () => 7));
    const kept = run([items("a", 20, 25), heavy, items("c", 1000)], 100);
    expect(kept).toEqual(expect.arrayContaining(["a0", "a1"]));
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
    const bramK = says(BRAM, "topic:t", "k", "b", 2_000);
    const dispute = says(BRAM, "topic:other", "note", "no", 2_500, ada);
    const flood = Array.from({ length: 6 }, (_, i) =>
      says(BRAM, "topic:t", `f${i}`, "w".repeat(300), 3_000 + i),
    );
    const views = viewsOf([ada, bramK, dispute, ...flood]);
    const full = views.find((v) => v.subject === "topic:t")?.keys.find((k) => k.key === "k");
    expect(full?.latest).toEqual({ value: "b", uri: bramK.uri });
    const record = parsed<SubjectRecord>(
      buildViewRecords(views, undefined, 3_000).records,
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
    expect(record?.omittedTruncated).toBeGreaterThan(0);
  });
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

  const timed = (n: number): number => {
    const records = Array.from({ length: n }, (_, i) =>
      says(BRAM, "topic:heavy", `k${i}`, "v", 1_000 + i),
    );
    const start = performance.now();
    buildViewRecords(viewsOf(records));
    return performance.now() - start;
  };

  it("5,000 claims by one account on one subject, each on its own key, take less than 8 times as long as 1,250, and less than 20 seconds", () => {
    timed(200);
    const small = timed(1_250);
    const large = timed(5_000);
    expect(large).toBeLessThan(20_000);
    expect(large / small).toBeLessThan(8);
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
  maxBytes: fc.integer({ min: 6_500, max: 9_000 }),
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
  it("property F: an account within its fair share at both levels keeps every keepAll answer, with its value, URI and dispute mark, whatever other accounts write", () => {
    let floods = 0;
    let subjectFloods = 0;
    fc.assert(
      fc.property(plan, (p) => {
        const { all } = recordsOf(p);
        const views = viewsOf(all);
        const authors = new Set(
          views.flatMap((v) => v.keys.flatMap((k) => k.claims.map((c) => c.author))),
        );
        const mineAt = views.filter((v) =>
          v.keys.some((k) => k.claims.some((c) => c.author === ADA)),
        );
        fc.pre(mineAt.length <= Math.floor(p.maxSubjects / authors.size));
        const report = buildViewRecords(views, undefined, p.maxBytes, p.maxSubjects);
        if (report.answersOmitted.length > 0) floods++;
        if (report.subjectsOmitted > 0) subjectFloods++;
        for (const v of mineAt) {
          const record = parsed<SubjectRecord>(report.records, rkeyFor(v.subject));
          expect(record?.tooLarge).toBeUndefined();
          for (const k of v.keys) {
            for (const a of k.keepAll.filter((x) => x.author === ADA)) {
              const kept = record?.keys?.find((x) => x.key === k.key)?.keepAll;
              expect(kept).toContainEqual(a);
            }
          }
        }
      }),
      { numRuns: 1000, maxSkipsPerRun: 1000 },
    );
    expect(floods).toBeGreaterThan(200);
    expect(subjectFloods).toBeGreaterThan(20);
  }, 60_000);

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
