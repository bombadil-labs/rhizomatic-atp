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

const QUIET = { one: { listRepos: 2 }, two: { listRepos: 2, listRecords: 2 } };
const AFTER_PUBLISH = { one: { listRepos: 2 }, two: { listRepos: 2, listRecords: 3 } };
const written = (s: Step) =>
  Object.keys(s.origins.one ?? {})
    .concat(Object.keys(s.origins.two ?? {}))
    .filter((m) => /(put|delete|create)Record$/.test(m));

describe("the rehearsal against two local PDSes that share one PLC", () => {
  beforeAll(async () => {
    r = await rehearse();
  }, 60_000);

  it("only the cycles with an injected fault report errors", () => {
    for (const s of Object.values(r.steps)) {
      if (["cycle 0", "cycle 6", "cycle 7", "cycle 16"].some((n) => s.name.startsWith(`${n}:`)))
        continue;
      expect(s.cycle.errors, s.name).toEqual([]);
    }
  });

  it("ada, bram and cora live on PDS one; dana, the almanac and the seed keeper live on PDS two", () => {
    expect(r.homes).toEqual({ ada: "one", bo: "one", cy: "one", dana: "two", almanac: "two" });
    expect(r.serve?.keeperHome).toBe("two");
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

  it("cycle 1 gives nine claim deltas and one negation by the retracting author", () => {
    expect(r.deltas.afterFirst).toBe(10);
    expect(r.deltas.negations).toEqual([r.dids.ada]);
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

  it("the index lists both source URLs and no DID claimed twice", () => {
    expect(step("cycle 1").index?.sources).toEqual(r.sources);
    expect(step("cycle 1").index?.claimedTwice).toEqual([]);
  });

  it("a claim about a DID with no claim of its own is withheld and only counted in the index", () => {
    expect(r.views["dana 1"]).toBeUndefined();
    expect(step("cycle 1").index?.withheld).toBe(1);
    const optedIn = ["dana 15", "dana 16"];
    for (const [name, json] of Object.entries(r.published)) {
      if (optedIn.includes(name)) continue;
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

  it("an author's retraction of its own claim removes it from every answer and keeps it in history", () => {
    const area = keyOf(r.views["lake 1"], "area");
    expect(area.latest).toEqual({ value: "12 km2", uri: r.writes.correction?.uri });
    expect(area.selfFirst?.value).toBe("12 km2");
    expect(area.keepAll.map((a) => [a.author, a.value])).toEqual([[r.dids.ada, "12 km2"]]);
    expect(area.conflict).toBe(false);
    const retracted = area.claims.find((c) => c.uri === r.writes.lake?.uri);
    expect(retracted).toMatchObject({
      value: "10 km2",
      retracted: true,
      retractedBy: [r.writes.correction?.uri],
      disputedBy: [],
      source: "live",
    });
    expect(keyOf(r.views["river 1"], "depth").latest?.value).toBe("3 m");
  });

  it("cycle 2 after a publish writes nothing and reads only the almanac's own repository: its claims once, its views in two pages", () => {
    const c = step("cycle 2").cycle;
    expect(c.publish?.writes).toEqual({ put: [], delete: [] });
    expect(c.requests).toEqual({ [LIST_REPOS]: 4, [LIST_RECORDS]: 3 });
    expect(step("cycle 2").origins).toEqual(AFTER_PUBLISH);
    const own = `${r.dids.almanac} ${VIEW_NSID}`;
    expect(c.reads).toEqual([`${r.dids.almanac} ${CLAIM_NSID}`, own, own]);
  });

  it("cycle 2b writes nothing and costs exactly the two listRepos pages and the two pages of its own views", () => {
    expect(step("cycle 2b").origins).toEqual(QUIET);
    expect(step("cycle 2b").cycle.publish?.writes).toEqual({ put: [], delete: [] });
  });

  it("a deleted retraction leaves the lake view entirely; the first claim answers again", () => {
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
    expect(step("cycle 11").origins).toEqual(AFTER_PUBLISH);
    expect(c.publish?.writes).toEqual({ put: [], delete: [] });
  });

  it("the last quiet cycle writes nothing and costs exactly the two listRepos pages and the two pages of its own views", () => {
    const c = step("cycle 12").cycle;
    expect(step("cycle 12").origins).toEqual(QUIET);
    expect(c.publish?.writes).toEqual({ put: [], delete: [] });
    expect(c.publish?.put).toEqual([]);
  });

  it("a: claims written on both PDSes answer in one view in the almanac's repository on PDS two", () => {
    const depth = keyOf(r.views["ford 13"], "depth");
    expect(depth.keepAll.map((a) => [a.author, a.value]).sort()).toEqual(
      [
        [r.dids.ada, "shallow"],
        [r.dids.dana, "deep"],
      ].sort(),
    );
    expect(depth.latest?.value).toBe("deep");
    expect(depth.conflict).toBe(true);
    expect(puts(step("cycle 13"))).toContain(rkeyFor(SUBJECTS.ford));
  });

  it("b: a negation written on PDS one disputes a claim written on PDS two; both values stay; deleting it removes the mark", () => {
    const disputed = keyOf(r.views["ford 14"], "depth");
    expect(disputed.latest).toEqual({ value: "deep", uri: r.writes.fordDana?.uri, disputed: true });
    expect(disputed.keepAll.map((a) => [a.author, a.value, a.disputed]).sort()).toEqual(
      [
        [r.dids.ada, "shallow", undefined],
        [r.dids.dana, "deep", true],
      ].sort(),
    );
    expect(disputed.conflict).toBe(true);
    const line = disputed.claims.find((c) => c.uri === r.writes.fordDana?.uri);
    expect(line).toMatchObject({
      value: "deep",
      retracted: false,
      disputedBy: [{ uri: r.writes.fordNegation?.uri, author: r.dids.ada }],
    });
    expect(r.published["ford 14"]).toContain('"disputed":true');
    const restored = keyOf(r.views["ford 15"], "depth");
    expect(restored.latest).toEqual({ value: "deep", uri: r.writes.fordDana?.uri });
    expect(restored.claims.find((c) => c.uri === r.writes.fordDana?.uri)?.disputedBy).toEqual([]);
  });

  it("c: a claim by ada on PDS one about dana on PDS two is withheld until dana writes a claim", () => {
    expect(r.homes.ada).toBe("one");
    expect(r.homes.dana).toBe("two");
    expect(r.views["dana 1"]).toBeUndefined();
    expect(puts(step("cycle 9"))).toContain(rkeyFor(r.dids.dana as string));
    expect(keyOf(r.views["dana 15"], "model").latest?.value).toBe("withheld-value");
  });

  it("d: when PDS one stops answering its listing the cycle publishes and deletes nothing; the next cycle recovers", () => {
    const s = step("cycle 16");
    expect(s.cycle.skipped).toBe("listing_incomplete");
    expect(s.cycle.publish).toBeUndefined();
    expect(written(s)).toEqual([]);
    expect(s.cycle.sources).toEqual([
      { url: r.sources[0], status: "http_500" },
      { url: r.sources[1], status: "complete" },
    ]);
    expect(r.views["ford 16"]).toEqual(r.views["ford 15"]);
    expect(r.views["dana 16"]).toEqual(r.views["dana 15"]);
    const next = step("cycle 17");
    expect(next.cycle.skipped).toBeUndefined();
    expect(deletes(next)).toEqual([rkeyFor(r.dids.dana as string)]);
    expect(keyOf(r.views["ford 17"], "depth").keepAll.map((a) => a.value)).toEqual(["shallow"]);
    expect(r.views["dana 17"]).toBeUndefined();
  });

  it("e: the repository that fails to read lives on PDS one, and the rest still publishes", () => {
    expect(r.homes.bo).toBe("one");
    expect(step("cycle 6").cycle.stale).toEqual([r.dids.bo]);
    expect(step("cycle 6").cycle.skipped).toBeUndefined();
    expect(puts(step("cycle 6")).length).toBeGreaterThan(0);
    expect(keyOf(r.views["river 6"], "depth").latest?.value).toBe("4 m");
  });

  it("f: a quiet cycle writes nothing; PDS one costs its listing, PDS two its listing and the own views", () => {
    const s = step("cycle 19");
    expect(s.origins).toEqual(QUIET);
    expect(written(s)).toEqual([]);
    expect(step("cycle 18").origins).toEqual(AFTER_PUBLISH);
  });

  it("the cross-PDS getRecord probe ran; PDS two serves the view record directly", () => {
    expect(r.fetched.crossAskedOfOne?.status).toBeGreaterThan(0);
    expect(r.fetched.crossAskedOfOneAnonymous?.status).toBeGreaterThan(0);
    expect(r.fetched.crossAskedOfTwo?.status).toBe(200);
  });

  it("a deactivated account that is activated again answers again in the views", () => {
    expect(r.deactivation.activate).toBe("HTTP 200");
    const model = keyOf(r.views["model 21"], "model");
    expect(model.selfFirst?.value).toBe("opus");
    expect(model.claims.find((c) => c.value === "opus")?.source).toBe("live");
  });

  it("each changing cycle measures write-to-visible time", () => {
    for (const name of ["cycle 1", "cycle 3", "cycle 4", "cycle 8", "cycle 9"]) {
      expect(step(name).visibleMs, name).toBeGreaterThan(0);
    }
  });

  it("a claim written with no createdAt and no record key gets a TID from the PDS and answers with the time of that key", () => {
    const w = r.writes.meadowKey;
    expect(w?.rkey).toMatch(/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
    const grass = keyOf(r.views["meadow 22"], "grass");
    expect(grass.latest).toEqual({ value: "short", uri: w?.uri });
    const line = grass.claims.find((c) => c.uri === w?.uri);
    expect(line?.timeFrom).toBe("key");
    const at = Date.parse(line?.createdAt ?? "");
    expect(at).toBeGreaterThanOrEqual(r.keyDated.before - 5_000);
    expect(at).toBeLessThanOrEqual(r.keyDated.after + 5_000);
    expect(grass.claims.find((c) => c.value === "tall")?.timeFrom).toBe("record");
    expect(step("cycle 22").cycle.rejected).toEqual([]);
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

    it("h: the seed keeper's claims on PDS two appear in the views the loop publishes", () => {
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
      expect(v.first[2]?.result?.requests[LIST_REPOS]).toBe(4);
      expect(v.first[2]?.result?.reads.every((x) => x === `${v.keeper} ${VIEW_NSID}`)).toBe(true);
      expect(v.first.map((c) => c.code)).toEqual([undefined, undefined, undefined]);
    });

    it("g: a restart from the saved state of both sources reads no claim repository again and writes nothing", () => {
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
