import { DeltaSet } from "@bombadil/rhizomatic";
import type { FetchedRecord, StrongRef } from "./lexicon.js";
import { mapRecord, negationDelta, refKey, type MappedClaim } from "./map.js";

export type SourceStatus = "live" | "replaced" | "gone";

export interface Rejection {
  readonly uri: string;
  readonly cid: string;
  readonly reason: string;
}

export interface Dangling {
  readonly uri: string;
  readonly cid: string;
  readonly ref: StrongRef;
}

export interface ObserveReport {
  readonly added: readonly string[];
  readonly rejected: readonly Rejection[];
  readonly dangling: readonly Dangling[];
}

export class AtReader {
  readonly set = new DeltaSet();
  private readonly byRef = new Map<string, MappedClaim>();
  private readonly byDelta = new Map<string, MappedClaim>();
  private readonly negators = new Map<string, MappedClaim[]>();
  private readonly current = new Map<string, string>();

  observe(records: readonly FetchedRecord[], options: { complete: boolean }): ObserveReport {
    const added: string[] = [];
    const rejected: Rejection[] = [];
    const seen = new Map<string, string>();
    const add = (delta: MappedClaim["delta"]) => {
      if (this.set.add(delta)) added.push(delta.id);
    };
    for (const input of records) {
      const uri = String(input.uri);
      const cid = String(input.cid);
      const reject = (reason: string) => rejected.push({ uri, cid, reason });
      const earlier = seen.get(uri);
      if (earlier !== undefined) {
        reject(`uri appears twice in one snapshot (cid ${earlier} first)`);
        continue;
      }
      const mapped = mapRecord(input);
      if (!mapped.ok) {
        reject(mapped.reason);
        continue;
      }
      const claim = mapped.value;
      const known = this.byRef.get(refKey(claim));
      if (known !== undefined && known.delta.id !== claim.delta.id) {
        reject("this uri and cid were read before with different content");
        continue;
      }
      seen.set(uri, cid);
      this.byRef.set(refKey(claim), claim);
      this.byDelta.set(claim.delta.id, claim);
      add(claim.delta);
    }
    if (options.complete) this.current.clear();
    for (const [uri, cid] of seen) this.current.set(uri, cid);
    const dangling: Dangling[] = [];
    for (const claim of this.byRef.values()) {
      const ref = claim.record.negates;
      if (ref === undefined) continue;
      const target = this.byRef.get(refKey(ref));
      if (target === undefined) {
        dangling.push({ uri: claim.uri, cid: claim.cid, ref });
        continue;
      }
      const negation = negationDelta(claim, target.delta.id);
      if (this.set.has(negation.id)) continue;
      add(negation);
      this.negators.set(target.delta.id, [...(this.negators.get(target.delta.id) ?? []), claim]);
    }
    return { added, rejected, dangling: dangling.sort(byUriCid) };
  }

  claimOf(deltaId: string): MappedClaim | undefined {
    return this.byDelta.get(deltaId);
  }

  negatedBy(deltaId: string): readonly MappedClaim[] {
    return [...(this.negators.get(deltaId) ?? [])].sort(byUriCid);
  }

  statusOf(claim: { uri: string; cid: string }): SourceStatus {
    const now = this.current.get(claim.uri);
    if (now === undefined) return "gone";
    return now === claim.cid ? "live" : "replaced";
  }
}

const byUriCid = (a: { uri: string; cid: string }, b: { uri: string; cid: string }): number =>
  a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0;
