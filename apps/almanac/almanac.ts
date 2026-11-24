import {
  DeltaSet,
  aliasClosure,
  applyPolicy,
  evalTerm,
  makeDelta,
  parsePred,
  negationWitnesses,
  parseSchema,
  parseTerm,
  viewCanonicalHex,
  type Delta,
  type HView,
  type HVEntry,
  type Pred,
  type View,
} from "@bombadil/rhizomatic";
import {
  MAX_RECORD_BYTES,
  PUBLISH_BOUNDS,
  ROLES,
  RecordTooLarge,
  VIEW_NSID,
  deltaSource,
  encodeRecord,
  msToDatetime,
  type AtReader,
  type AtValue,
  type SourceStatus,
  type TimeFrom,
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
  readonly disputed?: true;
}

export interface Dispute {
  readonly uri: string;
  readonly author: string;
}

export interface ClaimLine {
  readonly author: string;
  readonly spelling: string;
  readonly value: string;
  readonly uri: string;
  readonly cid: string;
  readonly createdAt: string;
  readonly timeFrom: TimeFrom;
  readonly retracted: boolean;
  readonly retractedBy: readonly string[];
  readonly disputedBy: readonly Dispute[];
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

const HISTORY = parseTerm({ op: "group", key: "byTargetContext", in: "input" });

const byTimestamp = { byTimestamp: "desc" };
const policyOf = (order: unknown) =>
  parseSchema({ props: {}, default: { pick: { order } } }).default;
const PICK_LATEST = policyOf(byTimestamp);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function validAt(set: DeltaSet, now: number): DeltaSet {
  const result = evalTerm(parseTerm("input"), set, now);
  if (result.sort !== "dset") throw new Error("the input term did not give a delta set");
  return result.set;
}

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

function aliasDeltas(current: DeltaSet): Delta[] {
  return [...current].flatMap((d) => {
    const subject = subjectOf(d);
    const fragment = stringAt(d, ROLES.value);
    if (subject?.key !== ALIAS_KEY || !subject.id.startsWith("topic:") || fragment === undefined) {
      return [];
    }
    return [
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
    ];
  });
}

function answerOf(view: View | undefined): Answer | undefined {
  if (view === undefined) return undefined;
  const v = view as Record<string, View>;
  const value = Object.hasOwn(v, ROLES.value) ? v[ROLES.value] : undefined;
  const uri = Object.hasOwn(v, ROLES.record) ? v[ROLES.record] : undefined;
  if (typeof value !== "string" || typeof uri !== "string") {
    throw new Error("a claim candidate lacks its value or record");
  }
  return { value, uri };
}

function answer(order: unknown, entries: readonly HVEntry[], root: string): Answer | undefined {
  const r = applyPolicy(policyOf(order), entries, root);
  return r.kind === "present" ? answerOf(r.value) : undefined;
}

interface Read {
  readonly reader: AtReader;
  readonly current: DeltaSet;
  readonly history: HView;
  readonly retractions: (id: string) => readonly Delta[];
  readonly disputes: (id: string) => readonly Delta[];
  readonly subject: string;
  readonly now: number;
  readonly trust: { json: unknown; pred: Pred } | undefined;
}

function keyView(read: Read, key: string, spellings: readonly string[]): KeyView {
  const { reader, subject } = read;
  const context =
    read.trust === undefined ? { exact: key } : { aliased: { name: key, trust: read.trust.json } };
  const term = parseTerm({
    op: "group",
    key: { const: key },
    in: {
      op: "select",
      pred: {
        hasPointer: { role: { exact: ROLES.subject }, targetEntity: { var: "root" }, context },
      },
      in: "input",
    },
  });
  const entries = hviewOf(term, read.current, read.now, subject).props.get(key) ?? [];
  const uriOf = (d: Delta) => reader.recordOf(d.id)?.uri ?? d.id;
  const disputed = new Set(
    entries.filter((e) => read.disputes(e.delta.id).length > 0).map((e) => uriOf(e.delta)),
  );
  const marked = (a: Answer | undefined): Answer | undefined =>
    a !== undefined && disputed.has(a.uri) ? { ...a, disputed: true } : a;
  const authors = [...new Set(entries.map((e) => e.delta.claims.author))].sort(cmp);
  const keepAll = authors.flatMap((author) => {
    const mine = entries.filter((e) => e.delta.claims.author === author);
    const r = applyPolicy(PICK_LATEST, mine, subject);
    const a = marked(r.kind === "present" ? answerOf(r.value) : undefined);
    return a === undefined ? [] : [{ author, ...a }];
  });
  const distinct = new Set(keepAll.map((a) => viewCanonicalHex(a.value)));
  const claims = spellings.flatMap((spelling) =>
    (read.history.props.get(spelling) ?? []).map((entry): ClaimLine => {
      const claim = reader.recordOf(entry.delta.id);
      if (claim === undefined) throw new Error(`delta ${entry.delta.id} has no source record`);
      const by = read.retractions(entry.delta.id).map(uriOf);
      const against = new Map(
        read.disputes(entry.delta.id).map((n) => [uriOf(n), n.claims.author] as const),
      );
      return {
        author: claim.author,
        spelling,
        value: claim.record.value,
        uri: claim.uri,
        cid: claim.cid,
        createdAt: msToDatetime(claim.at),
        timeFrom: claim.timeFrom,
        retracted: by.length > 0,
        retractedBy: [...new Set(by)].sort(cmp),
        disputedBy: [...against]
          .sort(([a], [b]) => cmp(a, b))
          .map(([uri, author]) => ({ uri, author })),
        source: reader.statusOf(claim),
        delta: entry.delta.id,
      };
    }),
  );
  claims.sort((a, b) => cmp(a.createdAt, b.createdAt) || cmp(a.uri, b.uri) || cmp(a.cid, b.cid));
  const latest = marked(answer(byTimestamp, entries, subject));
  const selfFirst = marked(
    answer({ chain: [{ byAuthorRank: [subject] }, byTimestamp] }, entries, subject),
  );
  return {
    key,
    spellings,
    ...(latest === undefined ? {} : { latest }),
    ...(selfFirst === undefined ? {} : { selfFirst }),
    keepAll,
    conflict: distinct.size > 1 || [latest, selfFirst, ...keepAll].some((a) => a?.disputed),
    claims,
  };
}

function publishable(
  reader: AtReader,
  now: number,
): { visible: (d: Delta) => boolean; withheld: number } {
  const optedIn = new Set<string>();
  for (const d of reader.set) {
    const record = reader.recordOf(d.id);
    const status = record === undefined ? undefined : reader.statusOf(record);
    if ((status === "live" || status === "stale") && record !== undefined && record.at <= now) {
      optedIn.add(d.claims.author);
    }
  }
  const out = (record: NonNullable<ReturnType<AtReader["recordOf"]>>) =>
    ["gone", "away"].includes(reader.statusOf(record));
  const shown = (record: ReturnType<AtReader["recordOf"]>): boolean => {
    if (record === undefined || out(record)) return false;
    const subject = record.record.subject;
    return !subject.startsWith("did:") || subject === record.author || optedIn.has(subject);
  };
  const withheld = new Set<string>();
  for (const d of reader.set) {
    const record = reader.recordOf(d.id);
    if (record !== undefined && record.delta.id === d.id && !out(record)) {
      if (!shown(record)) withheld.add(d.id);
    }
  }
  return { visible: (d) => shown(reader.recordOf(d.id)), withheld: withheld.size };
}

export function withheldCount(reader: AtReader, now: number): number {
  return publishable(reader, now).withheld;
}

export function almanac(reader: AtReader, options: AlmanacOptions): SubjectView[] {
  const trusted = options.aliasTrust ?? [];
  const json = { match: { field: "author", cmp: "inSet", const: [...trusted].sort(cmp) } };
  const trust = trusted.length === 0 ? undefined : { json, pred: parsePred(json) };
  const isClaim = (d: Delta) => subjectOf(d) !== undefined;
  const { visible } = publishable(reader, options.now);
  const retracting = (d: Delta) =>
    d.claims.pointers.some(
      (p) =>
        p.role === ROLES.negates &&
        p.target.kind === "delta" &&
        reader.set.get(p.target.deltaRef.delta)?.claims.author === d.claims.author,
    );
  const historySet = reader.set.filtered((d) =>
    isClaim(d) ? visible(d) : reader.counts(d.id) && (visible(d) || retracting(d)),
  );
  const source = deltaSource(historySet);
  const retractions = negationWitnesses(
    source,
    options.now,
    (negation, target) => negation.claims.author === target.claims.author,
  );
  const validHistory = validAt(historySet, options.now);
  const disputes = (id: string): Delta[] =>
    source.negators(id).flatMap((n) => {
      const negation = validHistory.get(n);
      const differs = negation?.claims.author !== source.get(id)?.claims.author;
      return negation !== undefined && differs && retractions(n).length === 0 ? [negation] : [];
    });
  const live = reader.set.filtered(
    (d) => reader.counts(d.id) && visible(d) && retractions(d.id).length === 0,
  );
  const current = trust === undefined ? live : live.union(DeltaSet.from(aliasDeltas(live)));
  const valid = validAt(current, options.now);
  const subjects = new Set<string>();
  for (const d of historySet) {
    const s = isClaim(d) ? subjectOf(d) : undefined;
    if (s !== undefined) subjects.add(s.id);
  }
  return [...subjects]
    .sort(cmp)
    .map((subject) => {
      const history = hviewOf(HISTORY, historySet, options.now, subject);
      const read: Read = {
        reader,
        current,
        history,
        retractions,
        disputes,
        subject,
        now: options.now,
        trust,
      };
      const spellings = [...history.props.keys()].sort(cmp);
      const liveSpellings = spellings.filter((s) =>
        (history.props.get(s) ?? []).some(
          (e) => reader.isLive(e.delta.id) && retractions(e.delta.id).length === 0,
        ),
      );
      const groups = new Map<string, { name: string; members: string[] }>();
      for (const spelling of liveSpellings) {
        const closure =
          trust === undefined
            ? [spelling]
            : aliasClosure(valid, { name: spelling, trust: trust.pred }, subject);
        const members = spellings.filter((s) => closure.includes(s));
        const id = JSON.stringify(members.filter((s) => liveSpellings.includes(s)));
        const group = groups.get(id);
        if (group === undefined) groups.set(id, { name: spelling, members });
        else group.members = [...new Set([...group.members, ...members])].sort(cmp);
      }
      const grouped = new Set([...groups.values()].flatMap((g) => g.members));
      for (const s of spellings) {
        if (!grouped.has(s)) groups.set(JSON.stringify(["history", s]), { name: s, members: [s] });
      }
      const keys = [...groups.values()]
        .sort((a, b) => cmp(a.name, b.name))
        .map((g) => keyView(read, g.name, g.members));
      return { subject, aliasing: trust !== undefined, keys };
    })
    .filter((v) => v.keys.length > 0);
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

export interface IndexFacts {
  readonly staleRepos: readonly string[];
  readonly withheld: number;
  readonly sources: readonly string[];
  readonly claimedTwice: readonly string[];
}

export interface ViewReport {
  readonly records: Map<string, string>;
  readonly truncated: readonly { readonly rkey: string; readonly count: number }[];
  readonly tooLarge: readonly string[];
  readonly skipped: readonly string[];
}

type Json = { [k: string]: AtValue };

function largest(n: number, fits: (k: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function tryEncode(record: Json, maxBytes: number): string | undefined {
  try {
    return encodeRecord(record, maxBytes);
  } catch (e) {
    if (e instanceof RecordTooLarge) return undefined;
    throw e;
  }
}

function subjectRecord(
  view: SubjectView,
  maxBytes: number,
): { json: string; truncated: number; tooLarge: boolean } {
  const keys = [...view.keys].sort((a, b) => cmp(a.key, b.key));
  const base = { $type: VIEW_NSID, kind: "subject", ...view };
  const lines = keys.flatMap((k) => k.claims);
  const newest = [...lines].sort(
    (a, b) => cmp(b.createdAt, a.createdAt) || cmp(b.uri, a.uri) || cmp(b.cid, a.cid),
  );
  const build = (n: number): Json => {
    const keep = new Set(newest.slice(0, n));
    const record = {
      ...base,
      keys: keys.map((k) => ({ ...k, claims: k.claims.filter((c) => keep.has(c)) })),
    };
    return (n < lines.length
      ? { ...record, historyTruncated: lines.length - n }
      : record) as unknown as Json;
  };
  const full = tryEncode(build(lines.length), maxBytes);
  if (full !== undefined) return { json: full, truncated: 0, tooLarge: false };
  const n = largest(lines.length - 1, (k) => tryEncode(build(k), maxBytes) !== undefined);
  const json = tryEncode(build(n), maxBytes);
  if (json !== undefined) return { json, truncated: lines.length - n, tooLarge: false };
  const minimal = { $type: VIEW_NSID, kind: "subject", subject: view.subject, tooLarge: true };
  return { json: encodeRecord(minimal), truncated: lines.length, tooLarge: true };
}

function indexRecord(
  index: readonly { subject: string; rkey: string }[],
  facts: IndexFacts | undefined,
  maxBytes: number,
  capped: number,
): string {
  const stale = facts === undefined ? [] : [...facts.staleRepos].sort(cmp);
  const twice = facts === undefined ? [] : [...facts.claimedTwice].sort(cmp);
  const build = (n: number, s: number, c: number): Json => ({
    $type: VIEW_NSID,
    kind: "index",
    subjects: index.slice(0, n),
    ...(index.length - n + capped > 0 ? { subjectsTruncated: index.length - n + capped } : {}),
    ...(facts === undefined
      ? {}
      : {
          sources: [...facts.sources],
          staleRepos: stale.slice(0, s),
          ...(s < stale.length ? { staleReposTruncated: stale.length - s } : {}),
          claimedTwice: twice.slice(0, c),
          ...(c < twice.length ? { claimedTwiceTruncated: twice.length - c } : {}),
          withheld: facts.withheld,
        }),
  });
  const fits = (n: number, s: number, c: number) =>
    tryEncode(build(n, s, c), maxBytes) !== undefined;
  const all = [index.length, stale.length, twice.length] as const;
  if (fits(...all)) return encodeRecord(build(...all));
  const s = fits(0, stale.length, 0) ? stale.length : largest(stale.length, (k) => fits(0, k, 0));
  const c = fits(0, s, twice.length) ? twice.length : largest(twice.length, (k) => fits(0, s, k));
  const n = largest(index.length, (k) => fits(k, s, c));
  return encodeRecord(build(n, s, c));
}

export const MAX_SUBJECTS = PUBLISH_BOUNDS.records - 1;

export function buildViewRecords(
  views: readonly SubjectView[],
  facts?: IndexFacts,
  maxBytes = MAX_RECORD_BYTES,
  maxSubjects = MAX_SUBJECTS,
): ViewReport {
  const out = new Map<string, string>();
  const index: { subject: string; rkey: string }[] = [];
  const truncated: { rkey: string; count: number }[] = [];
  const tooLarge: string[] = [];
  const skipped: string[] = [];
  let capped = 0;
  for (const view of [...views].sort((a, b) => cmp(a.subject, b.subject))) {
    if (index.length >= maxSubjects) {
      capped++;
      continue;
    }
    const rkey = rkeyFor(view.subject);
    if (rkey.length > 512 || out.has(rkey) || rkey === INDEX_RKEY) {
      skipped.push(rkey.slice(0, 512));
      continue;
    }
    try {
      const r = subjectRecord(view, maxBytes);
      out.set(rkey, r.json);
      index.push({ subject: view.subject, rkey });
      if (r.tooLarge) tooLarge.push(rkey);
      else if (r.truncated > 0) truncated.push({ rkey, count: r.truncated });
    } catch {
      skipped.push(rkey);
    }
  }
  out.set(INDEX_RKEY, indexRecord(index, facts, maxBytes, capped));
  return {
    records: new Map([...out].sort(([a], [b]) => cmp(a, b))),
    truncated,
    tooLarge,
    skipped,
  };
}

export function viewRecords(
  views: readonly SubjectView[],
  facts?: IndexFacts,
): Map<string, string> {
  return buildViewRecords(views, facts).records;
}
