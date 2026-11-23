import { DeltaSet, type Delta, type DeltaSource } from "@bombadil/rhizomatic";
import { encodeRecord, type AtValue } from "./atjson.js";
import type { FetchedRecord, StrongRef } from "./lexicon.js";
import { mapRecord, negationDelta, refKey, type MappedClaim } from "./map.js";

export type SourceStatus = "live" | "replaced" | "gone" | "ambiguous";

export const MAX_NEGATION_CHAIN = 32;

export interface Rejection {
  readonly uri: string;
  readonly cid: string;
  readonly reason: string;
}

export interface Dangling {
  readonly uri: string;
  readonly cid: string;
  readonly ref: StrongRef;
  readonly reason: "unseen" | "cycle" | "too deep";
}

export interface ObserveReport {
  readonly added: readonly string[];
  readonly rejected: readonly Rejection[];
  readonly dangling: readonly Dangling[];
}

const AMBIGUOUS = "uri appears with more than one cid in one snapshot";

function rawOf(value: unknown): string | undefined {
  try {
    return encodeRecord(value as { [key: string]: AtValue });
  } catch {
    return undefined;
  }
}

export class AtReader {
  readonly set = new DeltaSet();
  private readonly byRef = new Map<string, { claim: MappedClaim; raw: string | undefined }>();
  private readonly recordOfDelta = new Map<string, MappedClaim>();
  private observed = new Map<string, string | null>();

  observe(records: readonly FetchedRecord[], options: { complete: boolean }): ObserveReport {
    const added: string[] = [];
    const rejected: Rejection[] = [];
    const groups = new Map<string, FetchedRecord[]>();
    for (const input of records) {
      const uri = String(input.uri);
      groups.set(uri, [...(groups.get(uri) ?? []), input]);
    }
    const seen = new Map<string, string | null>();
    for (const [uri, group] of groups) {
      const reject = (r: FetchedRecord, reason: string) =>
        rejected.push({ uri, cid: String(r.cid), reason });
      const cids = new Set(group.map((r) => String(r.cid)));
      const raws = new Set(group.map((r) => rawOf(r.value) ?? "\0"));
      if (cids.size > 1 || raws.size > 1) {
        seen.set(uri, null);
        for (const r of group) reject(r, AMBIGUOUS);
        continue;
      }
      const input = group[0] as FetchedRecord;
      seen.set(uri, String(input.cid));
      const mapped = mapRecord(input);
      if (!mapped.ok) {
        reject(input, mapped.reason);
        continue;
      }
      const claim = mapped.value;
      const raw = rawOf(input.value);
      const known = this.byRef.get(refKey(claim));
      if (known !== undefined && (known.claim.delta.id !== claim.delta.id || known.raw !== raw)) {
        seen.set(uri, null);
        reject(input, "this uri and cid were read before with different content");
        continue;
      }
      this.byRef.set(refKey(claim), { claim, raw });
      this.recordOfDelta.set(claim.delta.id, claim);
      if (this.set.add(claim.delta)) added.push(claim.delta.id);
    }
    if (options.complete) this.observed = seen;
    else for (const [uri, cid] of seen) this.observed.set(uri, cid);
    const dangling = this.resolveNegations(added);
    return { added, rejected: rejected.sort(byUriCid), dangling: dangling.sort(byUriCid) };
  }

  private blockedChains(): Map<string, Dangling["reason"]> {
    const blocked = new Map<string, Dangling["reason"]>();
    for (const { claim } of this.byRef.values()) {
      const path = new Set<string>();
      let at: MappedClaim | undefined = claim;
      while (at?.record.negates !== undefined) {
        if (path.has(refKey(at))) {
          blocked.set(refKey(claim), "cycle");
          break;
        }
        if (path.size >= MAX_NEGATION_CHAIN) {
          blocked.set(refKey(claim), "too deep");
          break;
        }
        path.add(refKey(at));
        at = this.byRef.get(refKey(at.record.negates))?.claim;
      }
    }
    return blocked;
  }

  private resolveNegations(added: string[]): Dangling[] {
    const dangling: Dangling[] = [];
    const blocked = this.blockedChains();
    const memo = new Map<string, readonly Delta[]>();
    const deltasOf = (claim: MappedClaim): readonly Delta[] => {
      const key = refKey(claim);
      const done = memo.get(key);
      if (done !== undefined) return done;
      const out: Delta[] = [claim.delta];
      const ref = claim.record.negates;
      const reason = blocked.get(key);
      if (ref !== undefined && reason !== undefined) {
        dangling.push({ uri: claim.uri, cid: claim.cid, ref, reason });
      } else if (ref !== undefined) {
        const target = this.byRef.get(refKey(ref))?.claim;
        if (target === undefined) {
          dangling.push({ uri: claim.uri, cid: claim.cid, ref, reason: "unseen" });
        } else {
          for (const d of deltasOf(target)) out.push(negationDelta(claim, d.id));
        }
      }
      memo.set(key, out);
      return out;
    };
    for (const { claim } of this.byRef.values()) {
      for (const d of deltasOf(claim)) {
        if (d.id === claim.delta.id) continue;
        this.recordOfDelta.set(d.id, claim);
        if (this.set.add(d)) added.push(d.id);
      }
    }
    return dangling;
  }

  recordOf(deltaId: string): MappedClaim | undefined {
    return this.recordOfDelta.get(deltaId);
  }

  statusOf(claim: { uri: string; cid: string }): SourceStatus {
    const now = this.observed.get(claim.uri);
    if (now === undefined) return "gone";
    if (now === null) return "ambiguous";
    return now === claim.cid ? "live" : "replaced";
  }

  isLive(deltaId: string): boolean {
    const record = this.recordOf(deltaId);
    return record !== undefined && this.statusOf(record) === "live";
  }
}

export function deltaSource(set: DeltaSet): DeltaSource {
  const negators = new Map<string, string[]>();
  const targets = new Map<string, string[]>();
  for (const d of set) {
    for (const p of d.claims.pointers) {
      if (p.role === "negates" && p.target.kind === "delta") {
        const t = p.target.deltaRef.delta;
        negators.set(t, [...(negators.get(t) ?? []), d.id]);
      }
      if (p.target.kind === "entity") {
        const e = p.target.entity.id;
        targets.set(e, [...(targets.get(e) ?? []), d.id]);
      }
    }
  }
  return {
    get: (id) => set.get(id),
    targets: (entity) => targets.get(entity) ?? [],
    negators: (id) => negators.get(id) ?? [],
  };
}

const byUriCid = (a: { uri: string; cid: string }, b: { uri: string; cid: string }): number =>
  a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0;
