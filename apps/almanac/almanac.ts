import {
  DeltaSet,
  aliasClosure,
  applyPolicy,
  evalTerm,
  makeDelta,
  parsePred,
  parseSchema,
  parseTerm,
  resolveView,
  viewCanonicalHex,
  type Delta,
  type HView,
  type HVEntry,
  type Pred,
  type View,
} from "@bombadil/rhizomatic";
import {
  ROLES,
  VIEW_NSID,
  encodeRecord,
  type AtReader,
  type AtValue,
  type SourceStatus,
} from "../../src/index.js";

export const ALIAS_KEY = "alias";
export const POLICY_NAMES = ["latest", "self-first", "keep-all"] as const;

export interface AlmanacOptions {
  readonly now: number;
  readonly aliasTrust?: readonly string[];
}

export interface Answer {
  readonly value: string;
  readonly uri: string;
}

export interface ClaimLine {
  readonly author: string;
  readonly spelling: string;
  readonly value: string;
  readonly uri: string;
  readonly cid: string;
  readonly createdAt: number;
  readonly negated: boolean;
  readonly negatedBy: readonly string[];
  readonly source: SourceStatus;
  readonly delta: string;
}

export interface KeyView {
  readonly key: string;
  readonly spellings: readonly string[];
  readonly latest?: Answer;
  readonly selfFirst?: Answer;
  readonly keepAll: readonly (Answer & { readonly author: string })[];
  readonly conflict: boolean;
  readonly claims: readonly ClaimLine[];
}

export interface SubjectView {
  readonly subject: string;
  readonly aliasing: boolean;
  readonly keys: readonly KeyView[];
}

const LIVE = parseTerm({ op: "mask", policy: "drop", in: "input" });
const HISTORY = parseTerm({
  op: "group",
  key: "byTargetContext",
  in: { op: "mask", policy: "annotate", in: "input" },
});

const byTimestamp = { byTimestamp: "desc" };
const pick = (order: unknown) => ({ pick: { order } });
const PICK_LATEST = parseSchema({ props: {}, default: pick(byTimestamp) }).default;

function hviewOf(term: ReturnType<typeof parseTerm>, set: DeltaSet, now: number, root: string) {
  const result = evalTerm(term, set, now, root);
  if (result.sort !== "hview") throw new Error("the almanac term did not give a HyperView");
  return result.hview;
}

function stringAt(delta: Delta, role: string): string | undefined {
  const p = delta.claims.pointers.find((x) => x.role === role);
  return p?.target.kind === "primitive" && typeof p.target.value === "string"
    ? p.target.value
    : undefined;
}

function subjectOf(delta: Delta): { id: string; key: string } | undefined {
  const p = delta.claims.pointers.find((x) => x.role === ROLES.subject);
  if (p?.target.kind !== "entity" || p.target.entity.context === undefined) return undefined;
  return { id: p.target.entity.id, key: p.target.entity.context };
}

function aliasMappings(set: DeltaSet, now: number): Delta[] {
  const live = evalTerm(LIVE, set, now);
  if (live.sort !== "dset") throw new Error("the live term did not give a delta set");
  const out: Delta[] = [];
  for (const d of live.set) {
    const subject = subjectOf(d);
    const fragment = stringAt(d, ROLES.value);
    if (subject?.key !== ALIAS_KEY || !subject.id.startsWith("topic:") || fragment === undefined) {
      continue;
    }
    out.push(
      makeDelta({
        ...d.claims,
        pointers: [
          { role: "rhizomatic.alias.fragment", target: { kind: "primitive", value: fragment } },
          {
            role: "rhizomatic.alias.slot",
            target: {
              kind: "entity",
              entity: { id: `${subject.id}#key`, context: "rhizomatic.alias.mappings" },
            },
          },
          { role: "almanac.from", target: { kind: "delta", deltaRef: { delta: d.id } } },
        ],
      }),
    );
  }
  return out;
}

function answerOf(view: View | undefined): Answer | undefined {
  if (view === undefined) return undefined;
  const v = view as Record<string, View>;
  const value = v[ROLES.value];
  const uri = v[ROLES.record];
  if (typeof value !== "string" || typeof uri !== "string") {
    throw new Error("a claim candidate lacks its value or record");
  }
  return { value, uri };
}

function keyView(
  reader: AtReader,
  set: DeltaSet,
  history: HView,
  subject: string,
  spellings: readonly string[],
  options: { now: number; trust: { json: unknown; pred: Pred } | undefined },
): KeyView {
  const key = spellings[0] ?? "";
  const context =
    options.trust === undefined
      ? { exact: key }
      : { aliased: { name: key, trust: options.trust.json } };
  const term = parseTerm({
    op: "group",
    key: { const: key },
    in: {
      op: "select",
      pred: { hasPointer: { targetEntity: { var: "root" }, context } },
      in: { op: "mask", policy: "drop", in: "input" },
    },
  });
  const live = hviewOf(term, set, options.now, subject);
  const entries = live.props.get(key) ?? [];
  const resolve = (order: unknown) =>
    answerOf(
      (
        resolveView(parseSchema({ props: { [key]: pick(order) }, default: pick(order) }), live) as
          Record<string, View> | undefined
      )?.[key],
    );
  const authors = [...new Set(entries.map((e) => e.delta.claims.author))].sort();
  const keepAll = authors.flatMap((author) => {
    const mine = entries.filter((e) => e.delta.claims.author === author);
    const r = applyPolicy(PICK_LATEST, mine, subject);
    const a = r.kind === "present" ? answerOf(r.value) : undefined;
    return a === undefined ? [] : [{ author, ...a }];
  });
  const distinct = new Set(keepAll.map((a) => viewCanonicalHex(a.value)));
  const historyEntries: { spelling: string; entry: HVEntry }[] = spellings.flatMap((spelling) =>
    (history.props.get(spelling) ?? []).map((entry) => ({ spelling, entry })),
  );
  const claims = historyEntries.map(({ spelling, entry }): ClaimLine => {
    const claim = reader.claimOf(entry.delta.id);
    if (claim === undefined) throw new Error(`delta ${entry.delta.id} has no source record`);
    return {
      author: claim.author,
      spelling,
      value: claim.record.value,
      uri: claim.uri,
      cid: claim.cid,
      createdAt: claim.record.createdAt,
      negated: entry.negated,
      negatedBy: reader.negatedBy(entry.delta.id).map((n) => n.uri),
      source: reader.statusOf(claim),
      delta: entry.delta.id,
    };
  });
  claims.sort((a, b) => a.createdAt - b.createdAt || cmp(a.uri, b.uri) || cmp(a.cid, b.cid));
  const latest = resolve(byTimestamp);
  const selfFirst = resolve({ chain: [{ byAuthorRank: [subject] }, byTimestamp] });
  return {
    key,
    spellings,
    ...(latest === undefined ? {} : { latest }),
    ...(selfFirst === undefined ? {} : { selfFirst }),
    keepAll,
    conflict: distinct.size > 1,
    claims,
  };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function almanac(reader: AtReader, options: AlmanacOptions): SubjectView[] {
  const trusted = options.aliasTrust ?? [];
  const json = { match: { field: "author", cmp: "inSet", const: [...trusted].sort() } };
  const trust = trusted.length === 0 ? undefined : { json, pred: parsePred(json) };
  const set =
    trust === undefined
      ? reader.set
      : reader.set.union(DeltaSet.from(aliasMappings(reader.set, options.now)));
  const subjects = new Set<string>();
  for (const d of reader.set) {
    const s = subjectOf(d);
    if (s !== undefined) subjects.add(s.id);
  }
  return [...subjects].sort(cmp).map((subject) => {
    const history = hviewOf(HISTORY, set, options.now, subject);
    const spellings = [...history.props.keys()].sort(cmp);
    const groups = new Map<string, string[]>();
    for (const spelling of spellings) {
      const closure =
        trust === undefined
          ? [spelling]
          : aliasClosure(set, { name: spelling, trust: trust.pred }, subject);
      const members = spellings.filter((s) => closure.includes(s));
      groups.set(members.join("\n"), members);
    }
    const keys = [...groups.values()].map((members) =>
      keyView(reader, set, history, subject, members, { now: options.now, trust }),
    );
    return { subject, aliasing: trust !== undefined, keys };
  });
}

export function rkeyFor(subject: string): string {
  let out = "s.";
  for (const byte of new TextEncoder().encode(subject)) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9._:-]/.test(c) ? c : `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

export const INDEX_RKEY = "index";

export function viewRecords(views: readonly SubjectView[]): Map<string, string> {
  const out = new Map<string, string>();
  const index: { subject: string; rkey: string }[] = [];
  for (const view of [...views].sort((a, b) => cmp(a.subject, b.subject))) {
    const rkey = rkeyFor(view.subject);
    if (rkey.length > 512) throw new Error(`the rkey for ${view.subject} is longer than 512`);
    if (out.has(rkey) || rkey === INDEX_RKEY) throw new Error(`rkey collision on ${rkey}`);
    index.push({ subject: view.subject, rkey });
    const record = {
      $type: VIEW_NSID,
      kind: "subject",
      ...view,
      keys: [...view.keys].sort((a, b) => cmp(a.key, b.key)),
    };
    out.set(rkey, encodeRecord(record as unknown as { [k: string]: AtValue }));
  }
  out.set(INDEX_RKEY, encodeRecord({ $type: VIEW_NSID, kind: "index", subjects: index }));
  return new Map([...out].sort(([a], [b]) => cmp(a, b)));
}
