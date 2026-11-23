import { beforeAll, describe, expect, it } from "vitest";
import { CLAIM_NSID, VIEW_NSID } from "../src/index.js";
import { INDEX_RKEY, rkeyFor } from "../apps/almanac/almanac.js";
import { SUBJECTS, keyOf, rehearse, type Rehearsal, type Step } from "../apps/almanac/rehearsal.js";

let r: Rehearsal;
const step = (name: string): Step => {
  const s = r.steps[name];
  if (s === undefined) throw new Error(`no step ${name}`);
  return s;
};
const ONLY_LIST_REPOS = (s: Step) =>
  Object.keys(s.cycle.requests).every((m) => m === "com.atproto.sync.listRepos");

describe("the rehearsal against a local PDS", () => {
  beforeAll(async () => {
    r = await rehearse();
  }, 60_000);

  it("no cycle reports an error", () => {
    for (const s of Object.values(r.steps)) expect(s.cycle.errors, s.name).toEqual([]);
  });

  it("the PDS stores a claim of an unknown Lexicon with validationStatus unknown", () => {
    expect(r.writes.river?.response.validationStatus).toBe("unknown");
    expect(r.writes.correction?.response.validationStatus).toBe("unknown");
  });

  it("listRepos shows the rev of a write as soon as the write returns", () => {
    expect(typeof r.revOnWrite.commitRev).toBe("string");
    expect(r.revOnWrite.listedRev).toBe(r.revOnWrite.commitRev);
  });

  it("cycle 1 gives seven claim deltas and one negation by the correcting author", () => {
    expect(r.deltas.afterFirst).toBe(8);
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

  it("cycle 1 writes the index and one view per subject, and they read back byte for byte", () => {
    expect(step("cycle 1: first read").cycle.writes.put.map((w) => w.rkey)).toEqual(
      [INDEX_RKEY, rkeyFor(r.dids.cy as string), ...Object.values(SUBJECTS).map(rkeyFor)].sort(),
    );
    expect(r.fetched.index?.status).toBe(200);
    expect(r.roundTrip).toBe(true);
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

  it("cycle 2 after a publish writes nothing and reads only the almanac's own repository", () => {
    const c = step("cycle 2: quiet").cycle;
    expect(c.writes).toEqual({ put: [], delete: [] });
    expect(c.requests).toEqual({
      "com.atproto.sync.listRepos": 2,
      "com.atproto.repo.listRecords": 1,
    });
    expect(c.reads).toEqual([`${r.dids.almanac} ${CLAIM_NSID}`]);
  });

  it("cycle 2b writes nothing and costs only the listRepos pages", () => {
    const c = step("cycle 2b: quiet");
    expect(c.cycle.writes).toEqual({ put: [], delete: [] });
    expect(ONLY_LIST_REPOS(c)).toBe(true);
    expect(c.cycle.requests["com.atproto.sync.listRepos"]).toBe(2);
  });

  it("deleting the correction brings the first claim back and rewrites only the lake view", () => {
    const c = step("cycle 3: correction deleted").cycle;
    expect(c.writes.put.map((w) => w.rkey)).toEqual([rkeyFor(SUBJECTS.lake)]);
    expect(c.writes.delete).toEqual([]);
    const area = keyOf(r.views["lake 3"], "area");
    expect(area.latest?.value).toBe("10 km2");
    expect(area.conflict).toBe(false);
    expect(area.claims.find((x) => x.uri === r.writes.correction?.uri)?.source).toBe("gone");
    expect(r.views["river 3"]).toEqual(r.views["river 1"]);
  });

  it("a deleted record cannot be fetched by its CID", () => {
    expect(r.fetched.deletedByCid?.status).toBe(400);
    expect(r.fetched.deletedByCid?.body.error).toBe("RecordNotFound");
  });

  it("a record replaced in place answers its new value and history marks the old one replaced", () => {
    const c = step("cycle 4: claim replaced in place").cycle;
    expect(c.writes.put.map((w) => w.rkey)).toEqual([rkeyFor(SUBJECTS.river)]);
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
    expect(r.fetched.oldByCid?.body.error).toBe("RecordNotFound");
    expect(r.fetched.oldBlock?.status).toBe(400);
  });

  it("the PDS stores an unknown field and a bad createdAt; the reader rejects both; no answer moves", () => {
    expect(r.writes.extraField?.response.validationStatus).toBe("unknown");
    expect(r.writes.badDate?.response.validationStatus).toBe("unknown");
    const c = step("cycle 5: two invalid records").cycle;
    const reasons = new Map(c.observe.rejected.map((x) => [x.uri, x.reason]));
    expect(reasons.get(r.writes.extraField?.uri as string)).toBe("unknown field mood");
    expect(reasons.get(r.writes.badDate?.uri as string)).toMatch(/^createdAt must be/);
    expect(c.writes).toEqual({ put: [], delete: [] });
    expect(r.views["river 5"]).toEqual(r.views["river 4"]);
    expect(r.views["bridge 5"]).toEqual(r.views["bridge 1"]);
  });

  it("the last quiet cycle writes nothing and costs only the listRepos pages", () => {
    const c = step("cycle 6: quiet");
    expect(c.cycle.writes).toEqual({ put: [], delete: [] });
    expect(c.cycle.publish.put).toEqual([]);
    expect(ONLY_LIST_REPOS(c)).toBe(true);
  });

  it("each changing cycle measures write-to-visible time", () => {
    for (const name of [
      "cycle 1: first read",
      "cycle 3: correction deleted",
      "cycle 4: claim replaced in place",
    ]) {
      expect(step(name).visibleMs).toBeGreaterThan(0);
    }
  });
});
