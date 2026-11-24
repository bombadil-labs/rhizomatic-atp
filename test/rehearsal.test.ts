import { beforeAll, describe, expect, it } from "vitest";
import { CLAIM_NSID, VIEW_NSID } from "../src/index.js";
import { INDEX_RKEY, rkeyFor } from "../apps/almanac/almanac.js";
import {
  SUBJECTS,
  keyOf,
  rehearse,
  type Rehearsal,
  type ServeRehearsal,
  type Step,
} from "../apps/almanac/rehearsal.js";
import { seedRkey } from "../apps/almanac/seeder.js";

let r: Rehearsal;
const step = (name: string): Step => {
  const s = Object.values(r.steps).find((x) => x.name.startsWith(`${name}:`));
  if (s === undefined) throw new Error(`no step ${name}`);
  return s;
};
const puts = (s: Step) => s.cycle.publish?.writes.put.map((w) => w.rkey) ?? [];
const deletes = (s: Step) => s.cycle.publish?.writes.delete ?? [];
const LIST_REPOS = "com.atproto.sync.listRepos";
const LIST_RECORDS = "com.atproto.repo.listRecords";
const WRITE_METHODS = ["com.atproto.repo.putRecord", "com.atproto.repo.deleteRecord"];

describe("the rehearsal against a local PDS", () => {
  beforeAll(async () => {
    r = await rehearse();
  }, 60_000);

  it("only the cycles with an injected fault report errors", () => {
    for (const s of Object.values(r.steps)) {
      if (["cycle 0", "cycle 6", "cycle 7"].some((n) => s.name.startsWith(`${n}:`))) continue;
      expect(s.cycle.errors, s.name).toEqual([]);
    }
  });

  it("the PDS stores a claim of an unknown Lexicon with validationStatus unknown", () => {
    expect(r.writes.river?.validationStatus).toBe("unknown");
    expect(r.writes.correction?.validationStatus).toBe("unknown");
  });

  it("listRepos shows the rev of a write as soon as the write returns", () => {
    expect(r.revOnWrite.commitRev).toMatch(/^[a-z2-7]{13}$/);
    expect(r.revOnWrite.listedRev).toBe(r.revOnWrite.commitRev);
  });

  it("a cold start whose listing fails publishes nothing, deletes nothing and says so", () => {
    const c = step("cycle 0").cycle;
    expect(c.skipped).toBe("listing_incomplete");
    expect(c.publish).toBeUndefined();
    for (const m of [...WRITE_METHODS, LIST_RECORDS]) expect(c.requests[m], m).toBeUndefined();
    expect(r.fetched.ghostAfter0?.status).toBe(200);
  });

  it("cycle 1 gives nine claim deltas and one negation by the correcting author", () => {
    expect(r.deltas.afterFirst).toBe(10);
    expect(r.deltas.negations).toEqual([r.dids.cy]);
  });

  it("the almanac's own view records give no delta: the poll reads only the claim collection", () => {
    expect(r.deltas.authors).toEqual([r.dids.ada, r.dids.bo, r.dids.cy].sort());
    for (const s of Object.values(r.steps)) {
      for (const read of s.cycle.reads) {
        expect(
          read.endsWith(` ${CLAIM_NSID}`) || read === `${r.dids.almanac} ${VIEW_NSID}`,
          read,
        ).toBe(true);
      }
    }
  });

  it("cycle 1 lists the existing view, deletes the stale one, and leaves the other collection alone", () => {
    const s = step("cycle 1");
    expect(deletes(s)).toEqual([rkeyFor(SUBJECTS.ghost)]);
    expect(r.fetched.ghostAfter1?.status).toBe(400);
    expect(r.fetched.ghostAfter1?.error).toBe("RecordNotFound");
    expect(r.fetched.foreignAfter1?.status).toBe(200);
  });

  it("cycle 1 writes the index and one view per published subject", () => {
    expect(puts(step("cycle 1"))).toEqual(
      [
        INDEX_RKEY,
        rkeyFor(r.dids.cy as string),
        ...[SUBJECTS.river, SUBJECTS.bridge, SUBJECTS.lake, SUBJECTS.pond].map(rkeyFor),
      ].sort(),
    );
    expect(step("cycle 1").index?.staleRepos).toEqual([]);
  });

  it("a claim about a DID with no claim of its own is withheld and only counted in the index", () => {
    expect(r.views["dana 1"]).toBeUndefined();
    expect(step("cycle 1").index?.withheld).toBe(1);
    for (const json of Object.values(r.published)) {
      expect(json).not.toContain("withheld-value");
      expect(json).not.toContain(r.writes.aboutDana?.uri);
    }
  });

  it("a fact from one agent answers the same under all three policies, with no conflict", () => {
    const depth = keyOf(r.views["river 1"], "depth");
    expect(depth.latest?.value).toBe("3 m");
    expect(depth.selfFirst?.value).toBe("3 m");
    expect(depth.keepAll.map((a) => a.value)).toEqual(["3 m"]);
    expect(depth.conflict).toBe(false);
  });

  it("two agents who disagree give a conflict, and keepAll keeps both values", () => {
    const color = keyOf(r.views["bridge 1"], "color");
    expect(color.latest?.value).toBe("blue");
    expect(color.conflict).toBe(true);
    expect(color.keepAll.map((a) => [a.author, a.value]).sort()).toEqual(
      [
        [r.dids.ada, "red"],
        [r.dids.bo, "blue"],
      ].sort(),
    );
  });

  it("a self-claim wins selfFirst while the later contradiction wins latest", () => {
    const model = keyOf(r.views["model 1"], "model");
    expect(model.latest?.value).toBe("sonnet");
    expect(model.selfFirst?.value).toBe("opus");
    expect(model.conflict).toBe(true);
  });

  it("a correction removes the corrected value from every answer and keeps it in history", () => {
    const area = keyOf(r.views["lake 1"], "area");
    expect(area.latest?.value).toBe("12 km2");
    expect(area.selfFirst?.value).toBe("12 km2");
    expect(area.keepAll.map((a) => a.value)).toEqual(["12 km2"]);
    const corrected = area.claims.find((c) => c.uri === r.writes.lake?.uri);
    expect(corrected).toMatchObject({ value: "10 km2", negated: true, source: "live" });
    expect(keyOf(r.views["river 1"], "depth").latest?.value).toBe("3 m");
  });

  it("cycle 2 after a publish writes nothing and reads only the almanac's own repository: its claims once, its views in two pages", () => {
    const c = step("cycle 2").cycle;
    expect(c.publish?.writes).toEqual({ put: [], delete: [] });
    expect(c.requests).toEqual({ [LIST_REPOS]: 2, [LIST_RECORDS]: 3 });
    const own = `${r.dids.almanac} ${VIEW_NSID}`;
    expect(c.reads).toEqual([`${r.dids.almanac} ${CLAIM_NSID}`, own, own]);
  });

  it("cycle 2b writes nothing and costs exactly the two listRepos pages and the two pages of its own views", () => {
    expect(step("cycle 2b").cycle.requests).toEqual({ [LIST_REPOS]: 2, [LIST_RECORDS]: 2 });
    expect(step("cycle 2b").cycle.publish?.writes).toEqual({ put: [], delete: [] });
  });

  it("a deleted correction leaves the lake view entirely; the first claim answers again", () => {
    const s = step("cycle 3");
    expect(puts(s)).toEqual([INDEX_RKEY, rkeyFor(SUBJECTS.lake)]);
    const area = keyOf(r.views["lake 3"], "area");
    expect(area.latest?.value).toBe("10 km2");
    expect(area.conflict).toBe(false);
    const json = r.published["lake 3"] ?? "";
    expect(json).not.toContain(r.writes.correction?.uri);
    expect(json).not.toContain(r.writes.correction?.cid);
    expect(json).not.toContain("12 km2");
    expect(json).toContain(r.writes.lake?.uri);
    expect(r.views["river 3"]).toEqual(r.views["river 1"]);
  });

  it("a subject whose only claim is deleted loses its view record and leaves the index", () => {
    const s = step("cycle 3");
    expect(r.views["pond 1"]).toBeDefined();
    expect(deletes(s)).toEqual([rkeyFor(SUBJECTS.pond)]);
    expect(r.views["pond 3"]).toBeUndefined();
    expect(s.index?.subjects.map((x) => x.subject)).not.toContain(SUBJECTS.pond);
    expect(s.index?.subjects.map((x) => x.subject)).toContain(SUBJECTS.lake);
  });

  it("a deleted record cannot be fetched by its CID", () => {
    expect(r.fetched.deletedByCid?.status).toBe(400);
    expect(r.fetched.deletedByCid?.error).toBe("RecordNotFound");
  });

  it("a record replaced in place answers its new value and history marks the old one replaced", () => {
    expect(puts(step("cycle 4"))).toEqual([rkeyFor(SUBJECTS.river)]);
    const depth = keyOf(r.views["river 4"], "depth");
    expect(depth.latest?.value).toBe("4 m");
    const byCid = new Map(depth.claims.map((x) => [x.cid, x.source]));
    expect(byCid.get(r.writes.river?.cid as string)).toBe("replaced");
    expect(byCid.get(r.writes.riverNew?.cid as string)).toBe("live");
  });

  it("after putRecord the PDS serves the new CID and not the old one", () => {
    expect(r.writes.riverNew?.uri).toBe(r.writes.river?.uri);
    expect(r.fetched.newByCid?.status).toBe(200);
    expect(r.fetched.oldByCid?.status).toBe(400);
    expect(r.fetched.oldByCid?.error).toBe("RecordNotFound");
    expect(r.fetched.oldBlock?.status).toBe(400);
  });

  it("the PDS stores an unknown field and a bad createdAt; the reader rejects both; no answer moves", () => {
    expect(r.writes.extraField?.validationStatus).toBe("unknown");
    expect(r.writes.badDate?.validationStatus).toBe("unknown");
    const c = step("cycle 5").cycle;
    const reasons = new Map(c.rejected.map((x) => [x.uri, x.reason]));
    expect(reasons.get(r.writes.extraField?.uri as string)).toBe("unknown field mood");
    expect(reasons.get(r.writes.badDate?.uri as string)).toMatch(/^createdAt must be/);
    expect(c.publish?.writes).toEqual({ put: [], delete: [] });
    expect(r.views["river 5"]).toEqual(r.views["river 4"]);
    expect(r.views["bridge 5"]).toEqual(r.views["bridge 1"]);
  });

  it("a rejected record is reported once per process, and counted after that", () => {
    for (const name of ["cycle 8", "cycle 9", "cycle 12"]) {
      expect(step(name).cycle.rejected, name).toEqual([]);
    }
    const counts = step("cycle 12").cycle.state.rejections;
    expect(counts.get(`${r.writes.badDate?.uri} ${r.writes.badDate?.cid}`)).toBeGreaterThan(1);
  });

  it("one failed repository does not stop publication; the index names it and its claims stop answering", () => {
    const s = step("cycle 6");
    expect(s.cycle.stale).toEqual([r.dids.bo]);
    expect(s.cycle.publish?.put.length).toBeGreaterThan(0);
    expect(s.index?.staleRepos).toEqual([r.dids.bo]);
    expect(keyOf(r.views["bridge 6"], "color").latest?.value).toBe("red");
    expect(keyOf(r.views["river 6"], "depth").latest?.value).toBe("4 m");
    expect(r.views["meadow 6"]).toBeUndefined();
    expect(step("cycle 7").index?.staleRepos).toEqual([r.dids.bo]);
  });

  it("when the failed repository is read again its claims answer and the index clears it", () => {
    const s = step("cycle 8");
    expect(s.index?.staleRepos).toEqual([]);
    expect(keyOf(r.views["bridge 8"], "color").latest?.value).toBe("blue");
  });

  it("withheld claims appear when the subject writes a claim and are withheld again when it deletes it", () => {
    expect(step("cycle 9").index?.withheld).toBe(0);
    expect(puts(step("cycle 9"))).toContain(rkeyFor(r.dids.dana as string));
    expect(deletes(step("cycle 10"))).toContain(rkeyFor(r.dids.dana as string));
    expect(r.views["dana 10"]).toBeUndefined();
    expect(step("cycle 10").index?.withheld).toBe(1);
  });

  it("the cycle after a publish reads the almanac's own repository once and writes nothing", () => {
    const c = step("cycle 11").cycle;
    expect(c.requests).toEqual({ [LIST_REPOS]: 2, [LIST_RECORDS]: 3 });
    expect(c.publish?.writes).toEqual({ put: [], delete: [] });
  });

  it("the last quiet cycle writes nothing and costs exactly the two listRepos pages and the two pages of its own views", () => {
    const c = step("cycle 12").cycle;
    expect(c.requests).toEqual({ [LIST_REPOS]: 2, [LIST_RECORDS]: 2 });
    expect(c.publish?.writes).toEqual({ put: [], delete: [] });
    expect(c.publish?.put).toEqual([]);
  });

  it("each changing cycle measures write-to-visible time", () => {
    for (const name of ["cycle 1", "cycle 3", "cycle 4", "cycle 8", "cycle 9"]) {
      expect(step(name).visibleMs, name).toBeGreaterThan(0);
    }
  });

  describe("the serve loop and the seed writer", () => {
    let v: ServeRehearsal;
    const claimReads = (c: ServeRehearsal["first"][number]) =>
      c.result?.reads.filter((x) => x.endsWith(` ${CLAIM_NSID}`)).length;
    beforeAll(() => {
      if (r.serve === undefined) throw new Error("the rehearsal ran no serve scenario");
      v = r.serve;
    });

    it("seeding twice writes two claims, then zero, although the clock moved an hour", () => {
      expect(v.seedWrites).toEqual([2, 0]);
      expect(v.seeded[0]?.created).toEqual(v.seeds.map((x) => seedRkey(x.subject, x.key)));
      expect(v.seeded[1]?.unchanged.length).toBe(2);
      expect(v.seeded.map((x) => x.failed)).toEqual([undefined, undefined]);
    });

    it("an expired token is refreshed against the real PDS and the write is retried with the new token", () => {
      const c = v.first[0];
      expect(c?.result?.requests["com.atproto.server.refreshSession"]).toBe(1);
      expect(v.retryUsedNewToken).toBe(true);
      expect(c?.code).toBeUndefined();
      expect(c?.result?.publish?.failed).toEqual([]);
      expect(c?.result?.errors).toEqual([]);
    });

    it("the seeded claims appear in the views the loop publishes", () => {
      for (const seed of v.seeds) {
        const answer = v.views[seed.subject]?.keys[0]?.latest;
        expect(answer?.value).toBe(seed.value);
        expect(answer?.uri.startsWith(`at://${v.keeper}/${CLAIM_NSID}/seed.`)).toBe(true);
      }
    });

    it("the loop publishes once, then writes zero records; the quiet cycle reads only listRepos and its own views", () => {
      const puts = v.first.map((c) => c.result?.publish?.writes.put.length);
      expect(puts[0]).toBeGreaterThan(2);
      expect(puts.slice(1)).toEqual([0, 0]);
      expect(v.first.map((c) => c.result?.publish?.writes.delete.length)).toEqual([0, 0, 0]);
      expect(Object.keys(v.first[2]?.result?.requests ?? {})).toEqual([LIST_REPOS, LIST_RECORDS]);
      expect(v.first[2]?.result?.reads.every((x) => x === `${v.keeper} ${VIEW_NSID}`)).toBe(true);
      expect(v.first.map((c) => c.code)).toEqual([undefined, undefined, undefined]);
    });

    it("a restart from the saved state reads no claim repository again and writes nothing", () => {
      expect(claimReads(v.first[0] as ServeRehearsal["first"][number])).toBeGreaterThan(4);
      const c = v.restart[0];
      expect(claimReads(c as ServeRehearsal["first"][number])).toBe(0);
      expect(c?.result?.reads.length).toBeGreaterThan(0);
      expect(c?.result?.reads.every((x) => x === `${v.keeper} ${VIEW_NSID}`)).toBe(true);
      expect(c?.result?.publish?.writes).toEqual({ put: [], delete: [] });
      expect(c?.code).toBeUndefined();
    });

    it("every serve line is one cycle line with fixed fields", () => {
      expect(v.lines.length).toBe(4);
      for (const line of v.lines) {
        expect(line).toMatch(
          /^\S+Z cycle ok requests \S+ puts=\d+ deletes=\d+ stale=0 errors=0 ms=\d+ next=\d+$/,
        );
      }
    });
  });
});
