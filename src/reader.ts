import { DeltaSet, type Delta, type DeltaSource } from "@bombadil/rhizomatic";
import { encodeRecord, type AtValue } from "./atjson.js";
import { parseAtUri, type FetchedRecord, type StrongRef } from "./lexicon.js";
import { mapRecord, negationDelta, refKey, type MappedClaim } from "./map.js";

export type SourceStatus = "live" | "replaced" | "gone" | "ambiguous" | "stale" | "away";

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
  readonly reason: "unseen" | "cycle";
}

export interface ObserveReport {
  readonly added: readonly string[];
  readonly rejected: readonly Rejection[];
  readonly dangling: readonly Dangling[];
}

export interface ObserveOptions {
  readonly complete: boolean;
  readonly fresh?: readonly string[];
  readonly stale?: readonly string[];
  readonly away?: readonly string[];
}

interface Seen {
  readonly cid: string | null;
  readonly stale: boolean;
  readonly away?: boolean;
}

const AMBIGUOUS = "uri appears with more than one cid in one snapshot";
const CHANGED = "this uri and cid were read before with different content";

function rawOf(value: unknown): string {
  try {
    return encodeRecord(value as { [key: string]: AtValue });
  } catch {
    return "\0unencodable";
  }
}

const didOf = (uri: string): string => {
  const parsed = parseAtUri(uri);
  return parsed.ok ? parsed.value.did : "";
};

export class AtReader {
  private readonly admitted = new Map<string, { claim: MappedClaim; raw: string }>();
  private readonly seen = new Map<string, Seen>();
  private readonly goneVersions = new Set<string>();
  private derived = { set: new DeltaSet(), recordOf: new Map<string, MappedClaim>() };
  private dangling: readonly Dangling[] = [];

  get set(): DeltaSet {
    return this.derived.set;
  }

  observe(records: readonly FetchedRecord[], options: ObserveOptions): ObserveReport {
    const before = new Set(this.set.ids());
    const rejected: Rejection[] = [];
    const stale = new Set(options.stale ?? []);
    const fresh = new Set(options.fresh ?? []);
    const away = new Set(options.away ?? []);
    const groups = new Map<string, FetchedRecord[]>();
    for (const input of records) {
      const uri = String(input.uri);
      groups.set(uri, [...(groups.get(uri) ?? []), input]);
    }
    const listed = new Map<string, Seen>();
    for (const [uri, group] of groups) {
      const reject = (reason: string) => {
        for (const r of group) rejected.push({ uri, cid: String(r.cid), reason });
      };
      const first = group[0] as FetchedRecord;
      const cid = String(first.cid);
      const raw = rawOf(first.value);
      const known = this.admitted.get(refKey({ uri, cid }));
      if (group.some((r) => String(r.cid) !== cid || rawOf(r.value) !== raw)) {
        listed.set(uri, { cid: null, stale: false });
        reject(AMBIGUOUS);
        continue;
      }
      if (known !== undefined && known.raw !== raw) {
        listed.set(uri, { cid: null, stale: false });
        reject(CHANGED);
        continue;
      }
      listed.set(uri, { cid, stale: stale.has(didOf(uri)) });
      if (known !== undefined) continue;
      const mapped = mapRecord(first);
      if (mapped.ok) this.admitted.set(refKey({ uri, cid }), { claim: mapped.value, raw });
      else reject(mapped.reason);
    }
    for (const uri of [...this.seen.keys()]) {
      if (listed.has(uri)) continue;
      const did = didOf(uri);
      const was = this.seen.get(uri);
      if (stale.has(did) && was !== undefined && was.away !== true)
        this.seen.set(uri, { cid: was.cid, stale: true });
      else if (stale.has(did)) continue;
      else if (away.has(did) && was !== undefined)
        this.seen.set(uri, { cid: was.cid, stale: false, away: true });
      else if (options.complete || fresh.has(did)) {
        this.seen.delete(uri);
        for (const { claim } of this.admitted.values()) {
          if (claim.uri === uri) this.goneVersions.add(refKey(claim));
        }
      }
    }
    for (const [uri, status] of listed) this.seen.set(uri, status);
    this.derive();
    return {
      added: this.set.ids().filter((id) => !before.has(id)),
      rejected: rejected.sort(byUriCid),
      dangling: this.dangling,
    };
  }

  private derive(): void {
    const negating = (c: MappedClaim) => this.negates(c);
    const targetOf = (c: MappedClaim) =>
      c.record.negates === undefined
        ? undefined
        : this.admitted.get(refKey(c.record.negates))?.claim;
    const onCycle = new Set<string>();
    const done = new Set<string>();
    for (const { claim } of this.admitted.values()) {
      const path = new Map<string, number>();
      let at: MappedClaim | undefined = negating(claim) ? claim : undefined;
      while (at !== undefined && !done.has(refKey(at)) && !path.has(refKey(at))) {
        path.set(refKey(at), path.size);
        const next = targetOf(at);
        at = next !== undefined && negating(next) ? next : undefined;
      }
      const start = at === undefined ? undefined : path.get(refKey(at));
      for (const [key, index] of path) {
        if (start !== undefined && index >= start) onCycle.add(key);
        done.add(key);
      }
    }
    const dangling: Dangling[] = [];
    const memo = new Map<string, readonly (readonly [Delta, number])[]>();
    const deltasOf = (top: MappedClaim): readonly (readonly [Delta, number])[] => {
      const pending: MappedClaim[] = [];
      for (let at: MappedClaim | undefined = top; at !== undefined && !memo.has(refKey(at));) {
        pending.push(at);
        const target = targetOf(at);
        const onward: boolean = negating(at) && !onCycle.has(refKey(at));
        at = target !== undefined && onward && negating(target) ? target : undefined;
      }
      for (const claim of pending.reverse()) {
        const out: (readonly [Delta, number])[] = [[claim.delta, 0]];
        const ref = claim.record.negates;
        const target = targetOf(claim);
        if (ref !== undefined && negating(claim)) {
          const reason = onCycle.has(refKey(claim))
            ? "cycle"
            : target === undefined
              ? "unseen"
              : undefined;
          if (reason !== undefined) dangling.push({ uri: claim.uri, cid: claim.cid, ref, reason });
          else if (target !== undefined) {
            const below = negating(target) ? deltasOf(target) : [[target.delta, 0] as const];
            for (const [d, level] of below) {
              if (level < MAX_NEGATION_CHAIN) out.push([negationDelta(claim, d.id), level + 1]);
            }
          }
        }
        memo.set(refKey(claim), out);
      }
      return memo.get(refKey(top)) ?? [];
    };
    const set = new DeltaSet();
    const recordOf = new Map<string, MappedClaim>();
    for (const { claim } of this.admitted.values()) {
      for (const [d] of deltasOf(claim)) {
        set.add(d);
        recordOf.set(d.id, claim);
      }
    }
    this.derived = { set, recordOf };
    this.dangling = dangling.sort(byUriCid);
  }

  recordOf(deltaId: string): MappedClaim | undefined {
    return this.derived.recordOf.get(deltaId);
  }

  statusOf(claim: { uri: string; cid: string }): SourceStatus {
    const now = this.seen.get(claim.uri);
    if (now === undefined || this.goneVersions.has(refKey(claim))) return "gone";
    if (now.away === true) return "away";
    if (now.cid === null) return "ambiguous";
    if (now.cid !== claim.cid) return "replaced";
    return now.stale ? "stale" : "live";
  }

  private negates(claim: MappedClaim): boolean {
    const status = this.statusOf(claim);
    return status === "live" || status === "stale";
  }

  counts(deltaId: string): boolean {
    const record = this.recordOf(deltaId);
    if (record === undefined) return false;
    return record.delta.id === deltaId ? this.statusOf(record) === "live" : this.negates(record);
  }

  isLive(deltaId: string): boolean {
    const record = this.recordOf(deltaId);
    return record !== undefined && this.statusOf(record) === "live";
  }
}

export function deltaSource(set: DeltaSet): DeltaSource {
  const negators = new Map<string, string[]>();
  const targets = new Map<string, string[]>();
  const append = (index: Map<string, string[]>, key: string, id: string) => {
    const list = index.get(key);
    if (list === undefined) index.set(key, [id]);
    else list.push(id);
  };
  for (const d of set) {
    for (const p of d.claims.pointers) {
      if (p.role === "negates" && p.target.kind === "delta") {
        append(negators, p.target.deltaRef.delta, d.id);
      }
      if (p.target.kind === "entity") append(targets, p.target.entity.id, d.id);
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
