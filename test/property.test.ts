import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AtReader, CLAIM_NSID, type FetchedRecord } from "../src/index.js";
import { almanac, viewRecords, type SubjectView } from "../apps/almanac/almanac.js";

const DIDS = ["did:plc:propa", "did:plc:propb", "did:plc:propc", "did:plc:propd"];
const NOW = 15;
const LETTERS = "abcdefghijklmnop";
const OPTIONS = { now: NOW, aliasTrust: [DIDS[0] as string] };

interface Content {
  subject: string;
  key: string;
  value: string;
  createdAt: number;
  negates?: { slot: number; version: number };
  invalid: boolean;
}

interface World {
  dids: number;
  slots: { did: number; versions: Content[] }[];
  snapshots: (number | null)[][];
}

const content = (slots: number): fc.Arbitrary<Content> =>
  fc
    .record({
      kind: fc.constantFrom("claim", "claim", "claim", "alias"),
      subject: fc.constantFrom("topic:p", "topic:q", DIDS[0] as string),
      key: fc.constantFrom("a", "b"),
      value: fc.constantFrom("x", "y"),
      createdAt: fc.integer({ min: 0, max: 20 }),
      negates: fc.option(
        fc.record({
          slot: fc.integer({ min: 0, max: slots - 1 }),
          version: fc.constantFrom(0, 0, 0, 1, 2),
        }),
        { nil: undefined },
      ),
      bad: fc.integer({ min: 0, max: 9 }),
    })
    .map(({ kind, subject, key, value, createdAt, negates, bad }) => ({
      subject: kind === "alias" ? "topic:k" : subject,
      key: kind === "alias" ? "alias" : key,
      value: kind === "alias" ? (value === "x" ? "a" : "b") : value,
      createdAt,
      ...(negates === undefined ? {} : { negates }),
      invalid: bad === 0,
    }));

const world: fc.Arbitrary<World> = fc
  .record({ dids: fc.integer({ min: 2, max: 4 }), slotCount: fc.integer({ min: 1, max: 8 }) })
  .chain(({ dids, slotCount }) =>
    fc.record({
      dids: fc.constant(dids),
      slots: fc.array(
        fc.record({
          did: fc.integer({ min: 0, max: dids - 1 }),
          versions: fc.array(content(slotCount), { minLength: 1, maxLength: 3 }),
        }),
        { minLength: slotCount, maxLength: slotCount },
      ),
      snapshots: fc.array(
        fc.array(fc.option(fc.constantFrom(0, 0, 0, 1, 2), { nil: null, freq: 4 }), {
          minLength: slotCount,
          maxLength: slotCount,
        }),
        { minLength: 1, maxLength: 4 },
      ),
    }),
  );

const uriOf = (w: World, slot: number): string =>
  `at://${DIDS[w.slots[slot]?.did ?? 0]}/${CLAIM_NSID}/r${slot}`;
const cidOf = (slot: number, version: number): string =>
  `bafyprop${LETTERS[slot]}${LETTERS[version]}`;

function snapshot(w: World, n: number): FetchedRecord[] {
  const out: FetchedRecord[] = [];
  (w.snapshots[n] ?? []).forEach((version, slot) => {
    const c = version === null ? undefined : w.slots[slot]?.versions[version];
    if (version === null || c === undefined) return;
    const value: Record<string, unknown> = {
      $type: CLAIM_NSID,
      subject: c.subject,
      key: c.key,
      value: c.value,
      createdAt: c.invalid ? -1 : c.createdAt,
    };
    if (c.negates !== undefined) {
      value.negates = {
        uri: uriOf(w, c.negates.slot),
        cid: cidOf(c.negates.slot, c.negates.version),
      };
    }
    out.push({ uri: uriOf(w, slot), cid: cidOf(slot, version), value });
  });
  return out;
}

const didOf = (r: FetchedRecord): string => r.uri.split("/")[2] ?? "";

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

const records = (views: SubjectView[]): [string, string][] => [...viewRecords(views)];

function sequence(w: World): AtReader {
  const reader = new AtReader();
  w.snapshots.forEach((_, n) => reader.observe(snapshot(w, n), { complete: true }));
  return reader;
}

function current(views: SubjectView[]): unknown[] {
  return views.flatMap((v) =>
    v.keys
      .filter((k) => k.keepAll.length > 0 || k.latest !== undefined)
      .map((k) => [v.subject, k.key, k.latest, k.selfFirst, k.keepAll, k.conflict]),
  );
}

const RUNS = { numRuns: 1000 };

describe("reading is a function of the records, not of how they arrive", () => {
  it("property A': chunks read as partial snapshots before each complete snapshot change nothing", () => {
    fc.assert(
      fc.property(world, fc.integer({ min: 1, max: 1_000_000 }), (w, seed) => {
        const split = new AtReader();
        w.snapshots.forEach((_, n) => {
          const all = shuffled(snapshot(w, n), seed + n);
          const cut = seed % (all.length + 1);
          const cut2 = (seed >> 3) % (cut + 1);
          split.observe(all.slice(0, cut2), { complete: false });
          split.observe(all.slice(cut2, cut), { complete: false });
          split.observe(all.slice(cut), { complete: false });
          split.observe(shuffled(all, seed * 7 + n), { complete: true });
        });
        expect(records(almanac(split, OPTIONS))).toEqual(records(almanac(sequence(w), OPTIONS)));
      }),
      RUNS,
    );
  });

  it("property A: a snapshot split into per-repository reads equals one complete read", () => {
    fc.assert(
      fc.property(world, fc.integer({ min: 1, max: 1_000_000 }), (w, seed) => {
        const split = new AtReader();
        w.snapshots.forEach((_, n) => {
          const all = shuffled(snapshot(w, n), seed + n);
          const dids = shuffled(DIDS.slice(0, w.dids), seed + 31 * n);
          const cut = seed % (dids.length + 1);
          for (const part of [dids.slice(0, cut), dids.slice(cut)]) {
            split.observe(
              all.filter((r) => part.includes(didOf(r))),
              { complete: false, fresh: part },
            );
          }
        });
        expect(records(almanac(split, OPTIONS))).toEqual(records(almanac(sequence(w), OPTIONS)));
      }),
      RUNS,
    );
  });

  it("property B: a fresh reader of the final snapshot gives the same current answers", () => {
    fc.assert(
      fc.property(world, (w) => {
        const fresh = new AtReader();
        fresh.observe(snapshot(w, w.snapshots.length - 1), { complete: true });
        expect(current(almanac(fresh, OPTIONS))).toEqual(current(almanac(sequence(w), OPTIONS)));
      }),
      RUNS,
    );
  });
});
