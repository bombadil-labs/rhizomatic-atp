import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AtReader, CLAIM_NSID, type FetchedRecord } from "../src/index.js";
import {
  almanac,
  viewRecords,
  type AlmanacOptions,
  type SubjectView,
} from "../apps/almanac/almanac.js";
import { tidAtMs } from "./tid.js";

const DIDS = ["did:plc:propa", "did:plc:propb", "did:plc:propc", "did:plc:propd"];
const NOW = 1_500;
const LETTERS = "abcdefghijklmnop";
const ALIAS = { now: NOW, aliasTrust: [DIDS[0] as string] };
const PLAIN = { now: NOW };
const RUNS = { numRuns: 1000 };

interface Content {
  subject: string;
  key: string;
  value: string;
  base: number;
  negates?: { slot: number; version: number };
  invalid: boolean;
  dateless: boolean;
}

interface Step {
  versions: (number | null)[];
  stale: boolean[];
  away: boolean[];
  mutate: boolean[];
}

interface World {
  dids: number;
  slots: { did: number; versions: Content[]; keyBase: number | null }[];
  steps: Step[];
}

const oneIn = (n: number) => fc.integer({ min: 1, max: n }).map((x) => x === 1);

const content = (slots: number): fc.Arbitrary<Content> =>
  fc
    .record({
      kind: fc.constantFrom("claim", "claim", "claim", "alias"),
      subject: fc.constantFrom("topic:p", "topic:q", DIDS[0] as string),
      key: fc.constantFrom("a", "b"),
      value: fc.constantFrom("x", "y"),
      base: fc.integer({ min: 0, max: 20 }),
      negates: fc.option(
        fc.record({
          slot: fc.integer({ min: 0, max: slots - 1 }),
          version: fc.constantFrom(0, 0, 0, 1, 2),
        }),
        { nil: undefined },
      ),
      invalid: oneIn(10),
      dateless: oneIn(3),
    })
    .map(({ kind, subject, key, value, base, negates, invalid, dateless }) => ({
      subject: kind === "alias" ? "topic:k" : subject,
      key: kind === "alias" ? "alias" : key,
      value: kind === "alias" ? (value === "x" ? "a" : "b") : value,
      base,
      ...(negates === undefined ? {} : { negates }),
      invalid,
      dateless,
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
          keyBase: fc.option(fc.integer({ min: 0, max: 20 }), { nil: null, freq: 2 }),
        }),
        { minLength: slotCount, maxLength: slotCount },
      ),
      steps: fc.array(
        fc.record({
          versions: fc.array(fc.option(fc.constantFrom(0, 0, 0, 1, 2), { nil: null, freq: 4 }), {
            minLength: slotCount,
            maxLength: slotCount,
          }),
          stale: fc.array(oneIn(6), { minLength: dids, maxLength: dids }),
          away: fc.array(oneIn(5), { minLength: dids, maxLength: dids }),
          mutate: fc.array(oneIn(20), { minLength: slotCount, maxLength: slotCount }),
        }),
        { minLength: 1, maxLength: 4 },
      ),
    }),
  );

const didOfSlot = (w: World, slot: number): string => DIDS[w.slots[slot]?.did ?? 0] as string;
const keyTimeOf = (w: World, slot: number): number | undefined => {
  const keyBase = w.slots[slot]?.keyBase;
  return keyBase === null || keyBase === undefined ? undefined : keyBase * 100 + slot * 4 + 3;
};
const uriOf = (w: World, slot: number): string => {
  const keyTime = keyTimeOf(w, slot);
  const rkey = keyTime === undefined ? `r${slot}` : tidAtMs(keyTime, 999, slot);
  return `at://${didOfSlot(w, slot)}/${CLAIM_NSID}/${rkey}`;
};
const cidOf = (slot: number, version: number): string =>
  `bafyprop${LETTERS[slot]}${LETTERS[version]}`;
const timeOf = (c: Content, slot: number, version: number): number =>
  c.base * 100 + slot * 4 + version;

interface Cycle {
  records: FetchedRecord[];
  stale: string[];
  away: string[];
}

function cycle(w: World, n: number): Cycle {
  const step = w.steps[n] as Step;
  const stale = DIDS.slice(0, w.dids).filter((_, d) => step.stale[d]);
  const away = DIDS.slice(0, w.dids).filter((_, d) => step.away[d] && !step.stale[d]);
  const records: FetchedRecord[] = [];
  step.versions.forEach((version, slot) => {
    const c = version === null ? undefined : w.slots[slot]?.versions[version];
    const did = didOfSlot(w, slot);
    if (version === null || c === undefined || stale.includes(did) || away.includes(did)) return;
    const value: Record<string, unknown> = {
      $type: CLAIM_NSID,
      subject: c.subject,
      key: c.key,
      value: step.mutate[slot] ? "z" : c.value,
    };
    if (c.invalid) value.createdAt = "not a datetime";
    else if (!c.dateless) value.createdAt = new Date(timeOf(c, slot, version)).toISOString();
    if (c.negates !== undefined) {
      value.negates = {
        uri: uriOf(w, c.negates.slot),
        cid: cidOf(c.negates.slot, c.negates.version),
      };
    }
    records.push({ uri: uriOf(w, slot), cid: cidOf(slot, version), value });
  });
  return { records, stale, away };
}

const didOf = (r: { uri: string }): string => r.uri.split("/")[2] ?? "";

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
  w.steps.forEach((_, n) => {
    const { records: rs, stale, away } = cycle(w, n);
    reader.observe(rs, { complete: true, stale, away });
  });
  return reader;
}

type Answer = [string, string, unknown, unknown, unknown, boolean];

function current(views: SubjectView[]): Answer[] {
  return views.flatMap((v) =>
    v.keys
      .filter((k) => k.latest !== undefined)
      .map((k): Answer => [v.subject, k.key, k.latest, k.selfFirst, k.keepAll, k.conflict]),
  );
}

interface ModelRecord {
  uri: string;
  cid: string;
  did: string;
  subject: string;
  key: string;
  value: string;
  at: number;
  negates?: { uri: string; cid: string };
}

function track(w: World) {
  const admitted = new Map<string, { record: ModelRecord; raw: string }>();
  type Status = { cid: string | null; stale: boolean; away: boolean };
  let status = new Map<string, Status>();
  const gone = new Set<string>();
  w.steps.forEach((_, n) => {
    const { records: rs, stale, away } = cycle(w, n);
    const next = new Map<string, Status>();
    for (const [uri, s] of status) {
      if (stale.includes(didOf({ uri })))
        next.set(uri, s.away ? s : { cid: s.cid, stale: true, away: false });
      else if (away.includes(didOf({ uri })))
        next.set(uri, { cid: s.cid, stale: false, away: true });
    }
    for (const r of rs) {
      const v = r.value as Record<string, unknown>;
      const raw = JSON.stringify(v);
      const key = `${r.uri} ${r.cid}`;
      const known = admitted.get(key);
      if (known !== undefined && known.raw !== raw) {
        next.set(r.uri, { cid: null, stale: false, away: false });
        continue;
      }
      next.set(r.uri, { cid: r.cid, stale: false, away: false });
      const slot = w.slots.findIndex((_, i) => uriOf(w, i) === r.uri);
      const at = "createdAt" in v ? Date.parse(String(v.createdAt)) : (keyTimeOf(w, slot) ?? NaN);
      const negates = v.negates as { uri: string; cid: string } | undefined;
      const self = negates?.uri === r.uri && negates.cid === r.cid;
      if (known === undefined && Number.isFinite(at) && !self) {
        admitted.set(key, {
          raw,
          record: {
            uri: r.uri,
            cid: r.cid,
            did: didOf(r),
            subject: String(v.subject),
            key: String(v.key),
            value: String(v.value),
            at,
            ...(negates === undefined ? {} : { negates }),
          },
        });
      }
    }
    for (const uri of status.keys()) {
      if (next.has(uri)) continue;
      for (const [key, a] of admitted) if (a.record.uri === uri) gone.add(key);
    }
    status = next;
  });
  const statusOf = (r: { uri: string; cid: string }) => {
    const s = status.get(r.uri);
    if (s === undefined || s.cid !== r.cid || gone.has(`${r.uri} ${r.cid}`)) return "other";
    return s.away ? "away" : s.stale ? "stale" : "live";
  };
  return { admitted, statusOf };
}

function model(w: World): Answer[] {
  const { admitted, statusOf } = track(w);
  const admittedRecords = [...admitted.values()].map((a) => a.record);
  const optedIn = new Set(
    admittedRecords
      .filter((r) => ["live", "stale"].includes(statusOf(r)) && r.at <= NOW)
      .map((r) => r.did),
  );
  const all = admittedRecords;
  const published = (r: ModelRecord) =>
    !r.subject.startsWith("did:") || r.subject === r.did || optedIn.has(r.subject);
  const negating = (r: ModelRecord) => ["live", "stale"].includes(statusOf(r));
  const targetOf = (r: ModelRecord) =>
    r.negates === undefined
      ? undefined
      : all.find((t) => t.uri === r.negates?.uri && t.cid === r.negates.cid);
  const onCycle = (r: ModelRecord): boolean => {
    const path: ModelRecord[] = [];
    for (let at: ModelRecord | undefined = r; at !== undefined && negating(at);) {
      if (path.includes(at)) return at === r;
      path.push(at);
      at = targetOf(at);
    }
    return false;
  };
  const negator = (m: ModelRecord) => {
    const target = targetOf(m);
    return (
      target !== undefined &&
      (published(m) || m.did === target.did) &&
      negating(m) &&
      m.at <= NOW &&
      !onCycle(m)
    );
  };
  const memo = new Map<ModelRecord, boolean>();
  const alive = (m: ModelRecord): boolean => {
    const known = memo.get(m);
    if (known !== undefined) return known;
    const result = negator(m) && !all.some((o) => targetOf(o) === m && o.did === m.did && alive(o));
    memo.set(m, result);
    return result;
  };
  const by = (t: ModelRecord, same: boolean) =>
    all.some((m) => targetOf(m) === t && (m.did === t.did) === same && alive(m));
  const shown = all.filter(
    (r) => published(r) && statusOf(r) === "live" && r.at <= NOW && !by(r, true),
  );
  const groups = new Map<string, ModelRecord[]>();
  for (const r of shown) {
    const k = JSON.stringify([r.subject, r.key]);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const newest = (rs: ModelRecord[]) =>
    rs.reduce((a, b) => (b.at > a.at ? b : a), rs[0] as ModelRecord);
  const out: Answer[] = [];
  for (const [k, rs] of groups) {
    const [subject, key] = JSON.parse(k) as [string, string];
    const answer = (r: ModelRecord) => ({
      value: r.value,
      uri: r.uri,
      ...(by(r, false) ? { disputed: true } : {}),
    });
    const latest = newest(rs);
    const own = rs.filter((r) => r.did === subject);
    const self = own.length > 0 ? newest(own) : latest;
    const authors = [...new Set(rs.map((r) => r.did))].sort();
    const heads = authors.map((did) => newest(rs.filter((r) => r.did === did)));
    const keepAll = heads.map((r) => ({ author: r.did, ...answer(r) }));
    out.push([
      subject,
      key,
      answer(latest),
      answer(self),
      keepAll,
      new Set(keepAll.map((a) => a.value)).size > 1 ||
        [latest, self, ...heads].some((r) => by(r, false)),
    ]);
  }
  const order = (a: Answer) => JSON.stringify([a[0], a[1]]);
  return out.sort((a, b) => (order(a) < order(b) ? -1 : 1));
}

function recreates(w: World): boolean {
  return w.slots.some((_, slot) => {
    const uri = uriOf(w, slot);
    const present = w.steps.map((_, n) => cycle(w, n).records.some((r) => r.uri === uri));
    const firstGap = present.findIndex((p, i) => !p && present.slice(0, i).some(Boolean));
    return firstGap !== -1 && present.slice(firstGap).some(Boolean);
  });
}

function goneVersions(w: World): Set<string> {
  const out = new Set<string>();
  const seen = new Map<string, Set<string>>();
  w.steps.forEach((_, n) => {
    const { records: rs, stale, away } = cycle(w, n);
    const listed = new Set(rs.map((r) => r.uri));
    for (const [uri, cids] of seen) {
      if (listed.has(uri) || stale.includes(didOf({ uri })) || away.includes(didOf({ uri })))
        continue;
      for (const cid of cids) out.add(`${uri} ${cid}`);
      seen.delete(uri);
    }
    for (const r of rs) seen.set(r.uri, new Set([...(seen.get(r.uri) ?? []), r.cid]));
  });
  return out;
}

describe("reading is a function of the records, not of how they arrive", () => {
  it("the generator produces records that are deleted and then recreated at the same URI", () => {
    expect(fc.sample(world, { numRuns: 500, seed: 7 }).filter(recreates).length).toBeGreaterThan(
      20,
    );
  });

  it("the generator produces claims dated by a TID key before and after now, and dateless claims refused at other keys", () => {
    const seen = { past: 0, future: 0, refused: 0 };
    for (const w of fc.sample(world, { numRuns: 500, seed: 11 })) {
      const reader = sequence(w);
      for (const id of reader.set.ids()) {
        const r = reader.recordOf(id);
        if (r?.delta.id !== id || r.timeFrom !== "key") continue;
        if (r.at <= NOW) seen.past++;
        else seen.future++;
      }
      w.steps.forEach((_, n) => {
        for (const r of cycle(w, n).records) {
          const v = r.value as Record<string, unknown>;
          if (!("createdAt" in v) && /\/r\d+$/.test(r.uri)) seen.refused++;
        }
      });
    }
    expect(Math.min(seen.past, seen.future, seen.refused)).toBeGreaterThan(20);
  });

  it("property W: a version whose account was only away is never gone and answers again when it returns", () => {
    fc.assert(
      fc.property(world, (w) => {
        const reader = sequence(w);
        const gone = goneVersions(w);
        const { statusOf } = track(w);
        for (const id of reader.set.ids()) {
          const r = reader.recordOf(id);
          if (r === undefined || r.delta.id !== id) continue;
          const status = reader.statusOf(r);
          if (status === "gone") expect(gone.has(`${r.uri} ${r.cid}`)).toBe(true);
          const expected = statusOf(r);
          if (expected === "live" || expected === "away") expect(status).toBe(expected);
        }
      }),
      RUNS,
    );
  });

  it("property D: a version observed gone appears in no view record, whatever comes later", () => {
    fc.assert(
      fc.property(world, (w) => {
        const reader = sequence(w);
        const json = records(almanac(reader, ALIAS))
          .map(([, j]) => j)
          .join("\n");
        for (const key of goneVersions(w)) {
          const [uri = "", cid = ""] = key.split(" ");
          const admitted = reader.set.ids().some((id) => {
            const r = reader.recordOf(id);
            return r?.uri === uri && r.cid === cid;
          });
          if (admitted) expect(reader.statusOf({ uri, cid })).toBe("gone");
          expect(json).not.toContain(`"cid":"${cid}"`);
        }
      }),
      RUNS,
    );
  });

  it("property M: the current answers equal a naive reference model of the final state (no aliases; the generator's chains hold at most 8 records, so the 32-level cap of a negation is never reached)", () => {
    fc.assert(
      fc.property(world, (w) => {
        expect(current(almanac(sequence(w), PLAIN))).toEqual(model(w));
      }),
      RUNS,
    );
  });

  it("property R: when the other account is not trusted for aliases, its writes change no value, spelling or retraction of an account's own claims, nor the key when no alias merges keys [gap: a negation cycle through the account's own records, possible only with forged CIDs, stops a retraction on it]", () => {
    const [mine, theirs] = [DIDS[0] as string, DIDS[1] as string];
    const own = (w: World, options: AlmanacOptions) =>
      almanac(sequence(w), options)
        .flatMap((v) =>
          v.keys.flatMap((k) => {
            const key = options.aliasTrust?.length === 0 ? k.key : "";
            const spelling = (uri: string) => k.claims.find((c) => c.uri === uri)?.spelling;
            return [
              ...k.keepAll
                .filter((a) => a.author === mine)
                .map((a) =>
                  JSON.stringify(["answer", v.subject, key, spelling(a.uri), a.value, a.uri]),
                ),
              ...k.claims
                .filter((c) => c.author === mine)
                .map((c) =>
                  JSON.stringify([
                    "line",
                    v.subject,
                    key,
                    c.spelling,
                    c.uri,
                    c.cid,
                    c.retracted,
                    c.retractedBy,
                    c.source,
                  ]),
                ),
            ];
          }),
        )
        .sort();
    const without = (w: World): World => ({
      ...w,
      steps: w.steps.map((step) => ({
        ...step,
        versions: step.versions.map((v, slot) => (didOfSlot(w, slot) === theirs ? null : v)),
      })),
    });
    const ownCycleFree = (w: World) => {
      const reader = new AtReader();
      const reports = w.steps.map((_, n) => {
        const { records: rs, stale, away } = cycle(w, n);
        return reader.observe(rs, { complete: true, stale, away });
      });
      const dangling = reports.at(-1)?.dangling ?? [];
      return dangling.every((d) => d.reason !== "cycle" || didOf(d) !== mine);
    };
    fc.assert(
      fc.property(world, fc.subarray(DIDS), (w, aliasTrust) => {
        fc.pre(!aliasTrust.includes(theirs));
        fc.pre(w.slots.some((s) => DIDS[s.did] === theirs) && ownCycleFree(w));
        const options = { now: NOW, aliasTrust };
        expect(own(w, options)).toEqual(own(without(w), options));
      }),
      { ...RUNS, maxSkipsPerRun: 1000 },
    );
  });

  it("property A': chunks read as partial snapshots before each complete snapshot change nothing", () => {
    fc.assert(
      fc.property(world, fc.integer({ min: 1, max: 1_000_000 }), (w, seed) => {
        const split = new AtReader();
        w.steps.forEach((_, n) => {
          const { records: rs, stale, away } = cycle(w, n);
          const all = shuffled(rs, seed + n);
          const cut = seed % (all.length + 1);
          const cut2 = (seed >> 3) % (cut + 1);
          split.observe(all.slice(0, cut2), { complete: false });
          split.observe(all.slice(cut2, cut), { complete: false });
          split.observe(all.slice(cut), { complete: false });
          split.observe(shuffled(all, seed * 7 + n), { complete: true, stale, away });
        });
        expect(records(almanac(split, ALIAS))).toEqual(records(almanac(sequence(w), ALIAS)));
      }),
      RUNS,
    );
  });

  it("property A: a snapshot split into per-repository reads equals one complete read", () => {
    fc.assert(
      fc.property(world, fc.integer({ min: 1, max: 1_000_000 }), (w, seed) => {
        const split = new AtReader();
        w.steps.forEach((_, n) => {
          const { records: rs, stale, away } = cycle(w, n);
          const all = shuffled(rs, seed + n);
          const dids = shuffled(
            DIDS.slice(0, w.dids).filter((d) => !stale.includes(d) && !away.includes(d)),
            seed + 31 * n,
          );
          const cut = seed % (dids.length + 1);
          split.observe([], { complete: false, stale, away });
          for (const part of [dids.slice(0, cut), dids.slice(cut)]) {
            split.observe(
              all.filter((r) => part.includes(didOf(r))),
              { complete: false, fresh: part },
            );
          }
        });
        expect(records(almanac(split, ALIAS))).toEqual(records(almanac(sequence(w), ALIAS)));
      }),
      RUNS,
    );
  });

  it("property B: on complete fresh snapshots, a fresh reader of the final one gives the same current answers", () => {
    fc.assert(
      fc.property(world, (w) => {
        fc.pre(
          w.steps.every(
            (s) => s.stale.every((b) => !b) && s.away.every((b) => !b) && s.mutate.every((b) => !b),
          ),
        );
        fc.pre(!recreates(w));
        const fresh = new AtReader();
        fresh.observe(cycle(w, w.steps.length - 1).records, { complete: true });
        expect(current(almanac(fresh, ALIAS))).toEqual(current(almanac(sequence(w), ALIAS)));
      }),
      { ...RUNS, maxSkipsPerRun: 1000 },
    );
  });
});
