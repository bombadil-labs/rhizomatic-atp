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
  CLAIM_NSID,
  LIMITS,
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
const ms = (datetime: string): number => Date.parse(datetime);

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
  readonly scope: (key: string) => DeltaSet;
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
  const entries = hviewOf(term, read.scope(key), read.now, subject).props.get(key) ?? [];
  const uriOf = (d: Delta) => reader.recordOf(d.id)?.uri ?? d.id;
  const disputed = new Set(
    entries.filter((e) => read.disputes(e.delta.id).length > 0).map((e) => uriOf(e.delta)),
  );
  const marked = (a: Answer | undefined): Answer | undefined =>
    a !== undefined && disputed.has(a.uri) ? { ...a, disputed: true } : a;
  const byAuthor = new Map<string, HVEntry[]>();
  for (const e of entries) {
    const mine = byAuthor.get(e.delta.claims.author);
    if (mine === undefined) byAuthor.set(e.delta.claims.author, [e]);
    else mine.push(e);
  }
  const keepAll = [...byAuthor.keys()].sort(cmp).flatMap((author) => {
    const r = applyPolicy(PICK_LATEST, byAuthor.get(author) ?? [], subject);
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
  claims.sort(
    (a, b) => ms(a.createdAt) - ms(b.createdAt) || cmp(a.uri, b.uri) || cmp(a.cid, b.cid),
  );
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
  const mappings = trust === undefined ? [] : aliasDeltas(live);
  const current = trust === undefined ? live : live.union(DeltaSet.from(mappings));
  const currentSource = deltaSource(current);
  const slots = mappings.map((d) => d.id);
  const subjects = new Set<string>();
  for (const d of historySet) {
    const s = isClaim(d) ? subjectOf(d) : undefined;
    if (s !== undefined) subjects.add(s.id);
  }
  return [...subjects]
    .sort(cmp)
    .map((subject) => {
      const history = hviewOf(
        HISTORY,
        historySet.subset(source.targets(subject)),
        options.now,
        subject,
      );
      const here = current.subset([...currentSource.targets(subject), ...slots]);
      const valid = validAt(here, options.now);
      const contexts = hviewOf(HISTORY, here, options.now, subject);
      const scope = (key: string): DeltaSet => {
        const names =
          trust === undefined
            ? [key]
            : aliasClosure(valid, { name: key, trust: trust.pred }, subject);
        const ids = names.flatMap((n) => (contexts.props.get(n) ?? []).map((e) => e.delta.id));
        return here.subset([...ids, ...slots]);
      };
      const read: Read = {
        reader,
        scope,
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
      const spelled = new Set(spellings);
      const liveSet = new Set(liveSpellings);
      const groups = new Map<string, { name: string; members: string[] }>();
      for (const spelling of liveSpellings) {
        const closure =
          trust === undefined
            ? [spelling]
            : aliasClosure(valid, { name: spelling, trust: trust.pred }, subject);
        const members = [...new Set(closure.filter((s) => spelled.has(s)))].sort(cmp);
        const id = JSON.stringify(members.filter((s) => liveSet.has(s)));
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
  readonly answersOmitted: readonly { readonly rkey: string; readonly count: number }[];
  readonly subjectsOmitted: number;
  readonly tooLarge: readonly string[];
  readonly unfit: readonly string[];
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

export const OMITTED_LIST = 10;

export function allocateBytes<T>(
  byAuthor: ReadonlyMap<string, readonly T[]>,
  cost: (item: T) => number,
  budget: number,
): Set<T> {
  const kept = new Set<T>();
  const used = new Map<string, number>();
  let left = Math.max(0, budget);
  const take = (author: string, item: T) => {
    kept.add(item);
    used.set(author, (used.get(author) ?? 0) + cost(item));
    left -= cost(item);
  };
  const items = (author: string) => byAuthor.get(author) ?? [];
  const demand = new Map(
    [...byAuthor].map(([a, list]) => [a, list.reduce((n, t) => n + cost(t), 0)]),
  );
  let open = [...byAuthor.keys()].sort(cmp);
  for (;;) {
    const share = Math.floor(left / open.length);
    const done = new Set(open.filter((a) => (demand.get(a) ?? 0) <= share));
    if (done.size === 0) break;
    for (const a of done) for (const t of items(a)) take(a, t);
    open = open.filter((a) => !done.has(a));
  }
  const share = Math.floor(left / open.length);
  for (const a of open) {
    let room = share;
    for (const t of items(a)) {
      if (cost(t) > room) continue;
      take(a, t);
      room -= cost(t);
    }
  }
  const pending = new Map(open.map((a) => [a, items(a).filter((t) => !kept.has(t))]));
  for (;;) {
    let best: string | undefined;
    for (const a of open) {
      const rest = (pending.get(a) ?? []).filter((t) => cost(t) <= left);
      pending.set(a, rest);
      if (rest.length === 0) continue;
      if (best === undefined || (used.get(a) ?? 0) < (used.get(best) ?? 0)) best = a;
    }
    if (best === undefined) return kept;
    const [next, ...rest] = pending.get(best) ?? [];
    pending.set(best, rest);
    if (next !== undefined) take(best, next);
  }
}

export function allocateSubjects(
  byAuthor: ReadonlyMap<string, readonly string[]>,
  slots: number,
): { subject: string; author: string }[] {
  const picks: { subject: string; author: string }[] = [];
  const picked = new Set<string>();
  const at = new Map<string, number>();
  let open = [...byAuthor.keys()].sort(cmp);
  while (open.length > 0 && picks.length < slots) {
    const next: string[] = [];
    for (const author of open) {
      if (picks.length >= slots) break;
      const list = byAuthor.get(author) ?? [];
      let i = at.get(author) ?? 0;
      while (i < list.length && picked.has(list[i] as string)) i++;
      const subject = list[i];
      if (subject === undefined) continue;
      picked.add(subject);
      picks.push({ subject, author });
      at.set(author, i + 1);
      next.push(author);
    }
    open = next;
  }
  return picks;
}

function omittedList(
  counts: ReadonlyMap<string, number>,
  field: "answers" | "subjects",
  limit = OMITTED_LIST,
) {
  const named = [...counts].filter(([, n]) => n > 0).sort(([a, x], [b, y]) => y - x || cmp(a, b));
  return {
    ...(named.length === 0 || limit === 0
      ? {}
      : { omitted: named.slice(0, limit).map(([author, n]) => ({ author, [field]: n })) }),
    ...(named.length > limit ? { omittedTruncated: named.length - limit } : {}),
  };
}

const sizeOf = (record: Json): number => {
  const json = tryEncode(record, MAX_RECORD_BYTES);
  return json === undefined ? Infinity : new TextEncoder().encode(json).length;
};

const MAX_COUNT = Number.MAX_SAFE_INTEGER;
const MAX_DID = `did:a:${"a".repeat(LIMITS.uri - `at:///${CLAIM_NSID}/a`.length - 6)}`;

export function answerCost(key: KeyView, answer: KeyView["keepAll"][number]): number {
  const worst = { ...answer, disputed: true };
  const copy = { value: worst.value, uri: worst.uri, disputed: true };
  const alone = {
    key: key.key,
    spellings: key.spellings,
    keepAll: [worst],
    claims: [],
    conflict: false,
    answersTruncated: true,
    latest: copy,
    selfFirst: copy,
  };
  return sizeOf(alone as unknown as Json) + 1;
}

export function subjectFrame(subject: string, aliasing: boolean): number {
  return sizeOf({
    $type: VIEW_NSID,
    kind: "subject",
    subject,
    aliasing,
    keys: [],
    historyTruncated: MAX_COUNT,
    omitted: Array.from({ length: OMITTED_LIST }, () => ({ author: MAX_DID, answers: MAX_COUNT })),
    omittedTruncated: MAX_COUNT,
  });
}

interface Item {
  readonly key: KeyView;
  readonly answer: KeyView["keepAll"][number];
  readonly at: number;
}

function answerRecord(
  view: SubjectView,
  maxBytes: number,
): { json: string; omitted: number } | undefined {
  const lines = view.keys.flatMap((k) => k.claims);
  const items = new Map<string, Item[]>();
  const costs = new Map<Item, number>();
  for (const key of view.keys) {
    const times = new Map<string, number>();
    for (const c of key.claims) if (c.source === "live") times.set(c.uri, ms(c.createdAt));
    for (const answer of key.keepAll) {
      const item = { key, answer, at: times.get(answer.uri) ?? -Infinity };
      costs.set(item, answerCost(key, answer));
      const mine = items.get(answer.author);
      if (mine === undefined) items.set(answer.author, [item]);
      else mine.push(item);
    }
  }
  const newest = (a: Item, b: Item) =>
    b.at - a.at || cmp(a.key.key, b.key.key) || cmp(a.answer.author, b.answer.author);
  for (const list of items.values()) list.sort(newest);
  const budget = Math.min(maxBytes, MAX_RECORD_BYTES) - subjectFrame(view.subject, view.aliasing);
  const record = (kept: ReadonlySet<Item>) => {
    const shown = new Set([...kept].map((t) => t.answer));
    const keys = [...view.keys]
      .sort((a, b) => cmp(a.key, b.key))
      .flatMap((k) => {
        const keepAll = k.keepAll.filter((a) => shown.has(a));
        if (keepAll.length === 0) return [];
        const has = (a: Answer | undefined) => keepAll.some((x) => x.uri === a?.uri);
        const { latest, selfFirst, ...rest } = k;
        return [
          {
            ...rest,
            keepAll,
            claims: [],
            ...(latest !== undefined && has(latest) ? { latest } : {}),
            ...(selfFirst !== undefined && has(selfFirst) ? { selfFirst } : {}),
            ...(keepAll.length < k.keepAll.length ? { answersTruncated: true } : {}),
          },
        ];
      });
    const omitted = new Map(
      [...items].map(([a, list]) => [a, list.filter((t) => !kept.has(t)).length]),
    );
    const json = tryEncode(
      {
        $type: VIEW_NSID,
        kind: "subject",
        subject: view.subject,
        aliasing: view.aliasing,
        keys,
        historyTruncated: lines.length,
        ...omittedList(omitted, "answers"),
      } as unknown as Json,
      maxBytes,
    );
    const count = [...omitted.values()].reduce((a, b) => a + b, 0);
    return json === undefined ? undefined : { json, omitted: count };
  };
  const kept = allocateBytes(items, (t) => costs.get(t) ?? Infinity, budget);
  if (kept.size > 0) return record(kept);
  for (const item of [...items.values()].flat().sort(newest)) {
    const single = record(new Set([item]));
    if (single !== undefined) return single;
  }
  return undefined;
}

function subjectRecord(
  view: SubjectView,
  maxBytes: number,
): { json?: string; truncated: number; omitted: number; tooLarge: boolean } {
  const keys = [...view.keys].sort((a, b) => cmp(a.key, b.key));
  const base = { $type: VIEW_NSID, kind: "subject", ...view };
  const lines = keys.flatMap((k) => k.claims);
  const newest = [...lines].sort(
    (a, b) => ms(b.createdAt) - ms(a.createdAt) || cmp(b.uri, a.uri) || cmp(b.cid, a.cid),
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
  if (full !== undefined) return { json: full, truncated: 0, omitted: 0, tooLarge: false };
  const n = largest(lines.length - 1, (k) => tryEncode(build(k), maxBytes) !== undefined);
  const json = tryEncode(build(n), maxBytes);
  if (json !== undefined) {
    return { json, truncated: lines.length - n, omitted: 0, tooLarge: false };
  }
  const partial = answerRecord(view, maxBytes);
  if (partial !== undefined) return { ...partial, truncated: lines.length, tooLarge: false };
  const minimal = tryEncode(
    { $type: VIEW_NSID, kind: "subject", subject: view.subject, tooLarge: true },
    maxBytes,
  );
  return {
    ...(minimal === undefined ? {} : { json: minimal }),
    truncated: lines.length,
    omitted: 0,
    tooLarge: true,
  };
}

function indexRecord(
  index: readonly { subject: string; rkey: string }[],
  facts: IndexFacts | undefined,
  maxBytes: number,
  total: number,
  omitted: ReadonlyMap<string, number>,
): string | undefined {
  const stale = facts === undefined ? [] : [...facts.staleRepos].sort(cmp);
  const twice = facts === undefined ? [] : [...facts.claimedTwice].sort(cmp);
  const build = (n: number, s: number, c: number, o: number): Json => ({
    $type: VIEW_NSID,
    kind: "index",
    subjects: index.slice(0, n).sort((a, b) => cmp(a.subject, b.subject)),
    ...(total - n > 0 ? { subjectsTruncated: total - n } : {}),
    ...omittedList(omitted, "subjects", o),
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
  const fits = (n: number, s: number, c: number, o: number) =>
    tryEncode(build(n, s, c, o), maxBytes) !== undefined;
  const all = [index.length, stale.length, twice.length, OMITTED_LIST] as const;
  if (fits(...all)) return encodeRecord(build(...all));
  if (!fits(0, 0, 0, 0)) return undefined;
  const o = largest(OMITTED_LIST, (k) => fits(0, 0, 0, k));
  const s = largest(stale.length, (k) => fits(0, k, 0, o));
  const c = largest(twice.length, (k) => fits(0, s, k, o));
  const n = largest(index.length, (k) => fits(k, s, c, o));
  return encodeRecord(build(n, s, c, o));
}

export const MAX_SUBJECTS = PUBLISH_BOUNDS.records - 1;

function subjectsByAuthor(views: readonly SubjectView[]): Map<string, string[]> {
  const newest = new Map<string, Map<string, number>>();
  for (const view of views) {
    const lines = view.keys.flatMap((k) => k.claims);
    const authors = lines.length === 0 ? [{ author: "", createdAt: "" }] : lines;
    for (const line of authors) {
      const mine = newest.get(line.author) ?? new Map<string, number>();
      newest.set(line.author, mine);
      const at = ms(line.createdAt) || 0;
      if ((mine.get(view.subject) ?? -Infinity) <= at) mine.set(view.subject, at);
    }
  }
  return new Map(
    [...newest].map(([author, at]) => [
      author,
      [...at].sort(([s, x], [t, y]) => y - x || cmp(s, t)).map(([s]) => s),
    ]),
  );
}

export function buildViewRecords(
  views: readonly SubjectView[],
  facts?: IndexFacts,
  maxBytes = MAX_RECORD_BYTES,
  maxSubjects = MAX_SUBJECTS,
): ViewReport {
  const out = new Map<string, string>();
  const index: { subject: string; rkey: string }[] = [];
  const truncated: { rkey: string; count: number }[] = [];
  const answersOmitted: { rkey: string; count: number }[] = [];
  const tooLarge: string[] = [];
  const skipped: string[] = [];
  const unfit: string[] = [];
  const valid = new Map<string, SubjectView>();
  for (const view of [...views].sort((a, b) => cmp(a.subject, b.subject))) {
    const rkey = rkeyFor(view.subject);
    if (rkey.length > 512 || valid.has(view.subject) || rkey === INDEX_RKEY) {
      skipped.push(rkey.slice(0, 512));
    } else valid.set(view.subject, view);
  }
  const contributions = subjectsByAuthor([...valid.values()]);
  const picks = allocateSubjects(contributions, Math.min(maxSubjects, MAX_SUBJECTS));
  const published = new Set(picks.map((p) => p.subject));
  for (const { subject } of picks) {
    const view = valid.get(subject) as SubjectView;
    const rkey = rkeyFor(subject);
    try {
      const r = subjectRecord(view, maxBytes);
      if (r.json === undefined) {
        unfit.push(rkey);
        continue;
      }
      out.set(rkey, r.json);
      index.push({ subject, rkey });
      if (r.tooLarge) tooLarge.push(rkey);
      else if (r.truncated > 0) truncated.push({ rkey, count: r.truncated });
      if (r.omitted > 0) answersOmitted.push({ rkey, count: r.omitted });
    } catch {
      skipped.push(rkey);
    }
  }
  const omitted = new Map(
    [...contributions].map(([a, list]) => [a, list.filter((s) => !published.has(s)).length]),
  );
  const indexJson = indexRecord(index, facts, maxBytes, valid.size, omitted);
  if (indexJson === undefined) unfit.push(INDEX_RKEY);
  else out.set(INDEX_RKEY, indexJson);
  const byRkey = (a: { rkey: string }, b: { rkey: string }) => cmp(a.rkey, b.rkey);
  return {
    records: new Map([...out].sort(([a], [b]) => cmp(a, b))),
    truncated: truncated.sort(byRkey),
    answersOmitted: answersOmitted.sort(byRkey),
    subjectsOmitted: valid.size - published.size,
    tooLarge: tooLarge.sort(cmp),
    unfit: unfit.sort(cmp),
    skipped: skipped.sort(cmp),
  };
}

export function viewRecords(
  views: readonly SubjectView[],
  facts?: IndexFacts,
): Map<string, string> {
  return buildViewRecords(views, facts).records;
}
