import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import {
  CLAIM_NSID,
  VIEW_NSID,
  call,
  checkOrigin,
  describeFailure,
  isDid,
  isHandle,
  isMap,
  isNsid,
  isSnapshotRecord,
  listCollection,
  mapRecord,
  request,
} from "../../src/index.js";
import { INDEX_RKEY } from "./almanac.js";
import { insideGitTree } from "./env.js";
import { serveFiles } from "./loop.js";
import { LocalNet, type Agent } from "./rehearsal.js";
import { writeSeeds } from "./seeder.js";

export interface StageAccount {
  readonly handle: string;
  readonly did: string;
  readonly pds: string;
  readonly env: string;
}

export interface StageInfo {
  readonly plc: string;
  readonly pdsOne: string;
  readonly pdsTwo: string;
  readonly appview: string;
  readonly claimCollection: string;
  readonly viewCollection: string;
  readonly indexRkey: string;
  readonly bot: StageAccount;
  readonly members: readonly StageAccount[];
}

export interface StageOptions {
  readonly dir: string;
  readonly portBase?: number;
  readonly members?: number;
  readonly botPds?: "one" | "two";
  readonly seeds?: unknown;
  readonly intervalMs: number;
  readonly maxRps?: number;
  readonly clean?: boolean;
  readonly signal?: AbortSignal;
  readonly log: (line: string) => void;
}

export interface Stage {
  readonly info: StageInfo;
  readonly done: Promise<string | undefined>;
  stop(): Promise<string | undefined>;
}

export const portFree = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = createServer();
    s.once("error", () => ok(false));
    s.listen(port, "127.0.0.1", () => s.close(() => ok(true)));
  });

function newDir(path: string): string {
  const abs = resolve(path);
  const rest = [basename(abs)];
  let base = dirname(abs);
  while (!existsSync(base) && dirname(base) !== base) {
    rest.unshift(basename(base));
    base = dirname(base);
  }
  const real = join(realpathSync(base), ...rest);
  if (insideGitTree(join(real, "stage.json"))) throw new Error("stage_dir_inside_git_tree");
  if (existsSync(abs) || existsSync(real)) throw new Error("stage_dir_exists");
  return real;
}

function writePrivate(path: string, text: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

export async function startStage(o: StageOptions): Promise<Stage> {
  const base = o.portBase ?? 2580;
  const dir = newDir(o.dir);
  const ports = { plc: base, one: base + 1, two: base + 2, appview: base + 3 };
  for (const p of Object.values(ports)) {
    if (!(await portFree(p))) throw new Error(`stage_port_taken ${p}`);
  }
  mkdirSync(join(dir, "accounts"), { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const halt = () => {
    if (o.signal?.aborted === true) throw new Error("stage_stopped");
  };
  let net: LocalNet | undefined;
  try {
    halt();
    const n = (net = await LocalNet.start(ports));
    halt();
    const home = o.botPds === "two" ? n.two : n.one;
    const account = async (a: Agent, pds: string): Promise<StageAccount> => {
      const made = await call(a.session, fetch, "com.atproto.server.createAppPassword", {
        name: "stage",
      });
      const password = made.ok ? made.value.password : undefined;
      if (typeof password !== "string" || !/^[\x21-\x7e]+$/.test(password)) {
        const why = made.ok ? "bad_response" : describeFailure(made.failure);
        throw new Error(`stage_app_password_failed ${a.handle} ${why}`);
      }
      const env = join("accounts", `${a.handle}.env`);
      const lines = [
        `AT_MCP_HANDLE=${a.handle}`,
        `AT_MCP_APP_PASSWORD=${password}`,
        `AT_MCP_SERVICE=${pds}`,
        "AT_MCP_NETWORK=bluesky",
        `ATP_IDENTIFIER=${a.handle}`,
        `ATP_APP_PASSWORD=${password}`,
        `ATP_PDS_URL=${pds}`,
      ];
      writePrivate(join(dir, env), `${lines.join("\n")}\n`);
      return { handle: a.handle, did: a.did, pds, env };
    };
    const members: StageAccount[] = [];
    for (let i = 1; i <= (o.members ?? 4); i++) {
      members.push(await account(await n.one.account(`m${String(i).padStart(2, "0")}`), n.one.url));
    }
    const agent = await home.account("almanac");
    const bot = await account(agent, home.url);
    const info: StageInfo = {
      plc: `http://localhost:${ports.plc}`,
      pdsOne: n.one.url,
      pdsTwo: n.two.url,
      appview: `http://127.0.0.1:${ports.appview}`,
      claimCollection: CLAIM_NSID,
      viewCollection: VIEW_NSID,
      indexRkey: INDEX_RKEY,
      bot,
      members,
    };
    writePrivate(join(dir, "stage.json"), `${JSON.stringify(info, null, 2)}\n`);
    if (o.seeds !== undefined) {
      const r = await writeSeeds(fetch, agent.session, o.seeds, Date.now());
      if (r.failed !== undefined)
        throw new Error(`stage_seeds_failed ${describeFailure(r.failed)}`);
      if (r.occupied.length > 0) throw new Error("stage_seeds_failed seed_rkey_occupied");
      o.log(`seeds created=${r.created.length}`);
    }
    halt();
    o.log(`stage ready dir=${dir} pds_one=${n.one.url} pds_two=${n.two.url} bot=${bot.did}`);
    const controller = new AbortController();
    const done = serveFiles({
      sources: o.botPds === "two" ? n.sources : [n.one.url],
      intervalMs: o.intervalMs,
      maxRps: o.maxRps ?? 5,
      signal: controller.signal,
      log: o.log,
      envPath: join(dir, bot.env),
      statePath: join(dir, "state.json"),
    });
    let stopping: Promise<string | undefined> | undefined;
    const stop = () =>
      (stopping ??= (async () => {
        controller.abort();
        let code = await done.catch(() => "loop_threw");
        await n.stop().catch(() => {
          code ??= "stop_failed";
        });
        if (o.clean === true) rmSync(dir, { recursive: true, force: true });
        return code;
      })());
    o.signal?.addEventListener("abort", () => void stop(), { once: true });
    return { info, done, stop };
  } catch (e) {
    await net?.stop().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

const TEXT = 200;
const MAX_LIST = 1000;
const MAX_VIEWS = 10_001;
const MAX_COLLECTIONS = 64;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ENVELOPE = "poll_envelope: the poll refuses this entry, so the read of this repository fails";

const text = (v: unknown): string | undefined =>
  typeof v === "string" ? v.slice(0, TEXT) : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, MAX_LIST) : []);
const all = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function loopback(v: unknown): string {
  const origin = typeof v === "string" ? checkOrigin(v) : undefined;
  if (origin === undefined || !LOOPBACK.has(new URL(origin).hostname)) {
    throw new Error("stage_json_unreadable");
  }
  return origin;
}

function readInfo(dir: string): StageInfo {
  const path = join(dir, "stage.json");
  let raw: unknown;
  try {
    if (statSync(path).size > 1_000_000) throw new Error("too large");
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("stage_json_unreadable");
  }
  const r = isMap(raw) ? raw : {};
  const account = (v: unknown): StageAccount => {
    const a = isMap(v) ? v : {};
    if (!isHandle(a.handle) || !isDid(a.did)) throw new Error("stage_json_unreadable");
    return { handle: a.handle, did: a.did, pds: loopback(a.pds), env: text(a.env) ?? "" };
  };
  return {
    plc: loopback(r.plc),
    pdsOne: loopback(r.pdsOne),
    pdsTwo: loopback(r.pdsTwo),
    appview: loopback(r.appview),
    claimCollection: CLAIM_NSID,
    viewCollection: VIEW_NSID,
    indexRkey: INDEX_RKEY,
    bot: account(r.bot),
    members: list(r.members).map(account),
  };
}

async function getJson(
  pds: string,
  nsid: string,
  params: Record<string, string>,
): Promise<Record<string, unknown> | string> {
  const url = `${pds}/xrpc/${nsid}?${new URLSearchParams(params)}`;
  const a = await request(fetch, url, {}, { deadlineMs: 10_000, maxBytes: 4_000_000 });
  if (a.status !== 200 || a.text === undefined) return a.error ?? `http_${a.status}`;
  try {
    const v: unknown = JSON.parse(a.text);
    return isMap(v) ? v : "not_json_object";
  } catch {
    return "not_json";
  }
}

export interface Listing {
  readonly records: readonly unknown[];
  readonly error?: string;
}

async function readCollection(pds: string, did: string, collection: string, max = MAX_LIST) {
  const listed = await listCollection(
    {
      fetch,
      pdsUrl: pds,
      collection,
      maxRecordsPerRepo: max,
      shrink: true,
      maxPages: Math.ceil(max / 100) + 2,
      deadlineMs: 10_000,
    },
    did,
  );
  const records = listed.items.slice(0, max);
  return listed.error === undefined ? { records } : { records, error: listed.error };
}

function rkeyOf(item: unknown, did: string, collection: string): string {
  const uri = isMap(item) ? item.uri : undefined;
  if (typeof uri !== "string") return "";
  const prefix = `at://${did}/${collection}/`;
  return (uri.startsWith(prefix) ? uri.slice(prefix.length) : uri).slice(0, 1024);
}

export interface ViewsSeen {
  readonly lines: ReadonlySet<string>;
  readonly lineUris: ReadonlySet<string>;
  readonly answers: ReadonlyMap<string, ReadonlySet<string>>;
  readonly complete: boolean;
}

export function seenInViews(items: readonly unknown[], error?: string): ViewsSeen {
  const lines = new Set<string>();
  const lineUris = new Set<string>();
  const answers = new Map<string, Set<string>>();
  let complete = error === undefined;
  for (const item of items) {
    const v = isMap(item) ? item.value : undefined;
    if (!isMap(v) || v.tooLarge === true || "historyTruncated" in v || "omitted" in v) {
      complete = false;
      continue;
    }
    for (const k of all(v.keys)) {
      const key = isMap(k) ? k : {};
      for (const c of all(key.claims)) {
        if (isMap(c) && typeof c.uri === "string" && typeof c.cid === "string") {
          lines.add(`${c.uri} ${c.cid}`);
          lineUris.add(c.uri);
        }
      }
      for (const a of [key.latest, key.selfFirst, ...all(key.keepAll)]) {
        if (isMap(a) && typeof a.uri === "string" && typeof a.value === "string") {
          const values = answers.get(a.uri) ?? new Set<string>();
          answers.set(a.uri, values.add(a.value));
        }
      }
    }
  }
  return { lines, lineUris, answers, complete };
}

export type InView = "yes" | "old_version" | "no" | "unknown";

function inViewOf(seen: ViewsSeen, uri: string, cid: string, value: string): InView {
  if (seen.lines.has(`${uri} ${cid}`)) return "yes";
  if (seen.lineUris.has(uri)) return "old_version";
  const answered = seen.answers.get(uri);
  if (answered !== undefined) return answered.has(value) ? "yes" : "old_version";
  return seen.complete ? "no" : "unknown";
}

export interface ClaimEntry {
  readonly rkey: string;
  readonly valid: boolean;
  readonly error?: string;
  readonly inView?: InView;
}

export interface RecordRef {
  readonly collection: string;
  readonly rkey: string;
}

export interface MemberReport {
  readonly handle: string;
  readonly did: string;
  readonly pds: string;
  readonly collections: readonly string[];
  readonly claims: readonly ClaimEntry[];
  readonly wrongCollection: readonly RecordRef[];
  readonly otherNamespace: readonly RecordRef[];
  readonly summary: {
    readonly scan: string;
    readonly valid: number;
    readonly invalid: number;
    readonly wrongCollection: number;
    readonly otherNamespace: number;
    readonly inView: InView;
  };
}

function classifyClaim(did: string, item: unknown, rkey: string, seen: ViewsSeen): ClaimEntry {
  if (!isSnapshotRecord(did, CLAIM_NSID, item)) return { rkey, valid: false, error: ENVELOPE };
  const mapped = mapRecord(item);
  if (!mapped.ok) return { rkey, valid: false, error: mapped.reason.slice(0, TEXT) };
  const { uri, cid, record } = mapped.value;
  return { rkey, valid: true, inView: inViewOf(seen, uri, cid, record.value) };
}

export function classifyMember(
  m: StageAccount,
  read: ReadonlyMap<string, Listing>,
  incomplete: readonly string[],
  seen: ViewsSeen,
  collections: readonly string[] = [...read.keys()].sort(cmp),
): MemberReport {
  const reasons = [...incomplete];
  const claims: ClaimEntry[] = [];
  const wrongCollection: RecordRef[] = [];
  const otherNamespace: RecordRef[] = [];
  for (const [collection, listing] of [...read].sort(([a], [b]) => cmp(a, b))) {
    if (listing.error !== undefined) reasons.push(`listRecords ${collection} ${listing.error}`);
    const entries = listing.records
      .map((item) => ({ item, rkey: rkeyOf(item, m.did, collection) }))
      .sort((a, b) => cmp(a.rkey, b.rkey));
    for (const { item, rkey } of entries) {
      const value = isMap(item) ? item.value : undefined;
      if (collection === CLAIM_NSID) claims.push(classifyClaim(m.did, item, rkey, seen));
      else if (isMap(value) && "subject" in value && "key" in value) {
        wrongCollection.push({ collection, rkey });
      } else if (collection.startsWith("pub.rhizomatic.")) {
        otherNamespace.push({ collection, rkey });
      }
    }
  }
  const states = claims.flatMap((c) => (c.valid && c.inView !== undefined ? [c.inView] : []));
  const inView: InView = states.includes("yes")
    ? "yes"
    : reasons.length > 0 || states.includes("unknown")
      ? "unknown"
      : states.includes("old_version")
        ? "old_version"
        : "no";
  return {
    handle: m.handle,
    did: m.did,
    pds: m.pds,
    collections,
    claims,
    wrongCollection,
    otherNamespace,
    summary: {
      scan: reasons.length === 0 ? "complete" : `incomplete (${reasons.join(", ")})`,
      valid: states.length,
      invalid: claims.length - states.length,
      wrongCollection: wrongCollection.length,
      otherNamespace: otherNamespace.length,
      inView,
    },
  };
}

export interface KeyReport {
  readonly key: string;
  readonly latest?: string;
  readonly selfFirst?: string;
  readonly keepAll: readonly string[];
  readonly disputed: readonly string[];
  readonly claims: number;
  readonly disputedClaims: number;
  readonly retractedClaims: number;
  readonly conflict: boolean;
  readonly answersTruncated?: true;
}

export interface Cuts {
  readonly tooLarge?: true;
  readonly historyTruncated?: number;
  readonly subjectsTruncated?: number;
  readonly omitted?: readonly string[];
  readonly omittedTruncated?: number;
}

export interface BotReport {
  readonly handle: string;
  readonly did: string;
  readonly pds: string;
  readonly index?: {
    readonly subjects: number;
    readonly staleRepos: readonly string[];
    readonly withheld: number;
    readonly claimedTwice: readonly string[];
    readonly cuts?: Cuts;
  };
  readonly views: readonly {
    readonly rkey: string;
    readonly subject: string;
    readonly keys: readonly KeyReport[];
    readonly cuts?: Cuts;
  }[];
  readonly errors: readonly string[];
}

export interface StageReport {
  readonly pdsOne: string;
  readonly pdsTwo: string;
  readonly members: readonly MemberReport[];
  readonly bot: BotReport;
}

const strings = (v: unknown) => list(v).flatMap((x) => text(x) ?? []);
const answer = (v: unknown) => text(isMap(v) ? v.value : undefined);
const disputedAnswer = (v: unknown) => isMap(v) && v.disputed === true;
const count = (v: unknown) => (typeof v === "number" ? v : undefined);

export function cutsOf(v: { readonly [k: string]: unknown }): Cuts {
  const omitted = list(v.omitted).flatMap((o) => {
    const n = isMap(o) ? (count(o.answers) ?? count(o.subjects)) : undefined;
    const author = isMap(o) ? text(o.author) : undefined;
    return author === undefined || n === undefined ? [] : [`${author}:${n}`];
  });
  const fields = ["historyTruncated", "subjectsTruncated", "omittedTruncated"] as const;
  return {
    ...(v.tooLarge === true ? { tooLarge: true } : {}),
    ...Object.fromEntries(fields.flatMap((f) => (count(v[f]) === undefined ? [] : [[f, v[f]]]))),
    ...(omitted.length === 0 ? {} : { omitted }),
  };
}

const withCuts = (v: { readonly [k: string]: unknown }) => {
  const cuts = cutsOf(v);
  return Object.keys(cuts).length === 0 ? {} : { cuts };
};

const cutsLine = (c: Cuts | undefined): string =>
  c === undefined
    ? ""
    : [
        c.tooLarge === true ? "tooLarge" : "",
        c.historyTruncated === undefined ? "" : `historyTruncated=${c.historyTruncated}`,
        c.subjectsTruncated === undefined ? "" : `subjectsTruncated=${c.subjectsTruncated}`,
        c.omitted === undefined ? "" : `omitted=[${c.omitted.map(safe).join(" ")}]`,
        c.omittedTruncated === undefined ? "" : `omittedTruncated=${c.omittedTruncated}`,
      ]
        .filter((x) => x !== "")
        .join(" ");

export function keyReport(k: unknown): KeyReport {
  const m = isMap(k) ? k : {};
  const latest = answer(m.latest);
  const selfFirst = answer(m.selfFirst);
  const keepAll = list(m.keepAll);
  const claims = all(m.claims).map((c) => (isMap(c) ? c : {}));
  return {
    key: text(m.key) ?? "",
    ...(latest === undefined ? {} : { latest }),
    ...(selfFirst === undefined ? {} : { selfFirst }),
    keepAll: keepAll.flatMap((x) => answer(x) ?? []),
    disputed: [
      ...(disputedAnswer(m.latest) ? ["latest"] : []),
      ...(disputedAnswer(m.selfFirst) ? ["selfFirst"] : []),
      ...keepAll.flatMap((x, i) => (disputedAnswer(x) ? [`keepAll[${i}]`] : [])),
    ],
    claims: claims.length,
    disputedClaims: claims.filter((c) => all(c.disputedBy).length > 0).length,
    retractedClaims: claims.filter((c) => c.retracted === true).length,
    conflict: m.conflict === true,
    ...(m.answersTruncated === true ? { answersTruncated: true } : {}),
  };
}

async function botReport(bot: StageAccount, views: Listing): Promise<BotReport> {
  const errors: string[] = [];
  const got = await getJson(bot.pds, "com.atproto.repo.getRecord", {
    repo: bot.did,
    collection: VIEW_NSID,
    rkey: INDEX_RKEY,
  });
  if (typeof got === "string") errors.push(`index ${got}`);
  const iv = typeof got === "string" ? undefined : got.value;
  const index = isMap(iv)
    ? {
        subjects: all(iv.subjects).length,
        staleRepos: strings(iv.staleRepos),
        withheld: typeof iv.withheld === "number" ? iv.withheld : 0,
        claimedTwice: strings(iv.claimedTwice),
        ...withCuts(iv),
      }
    : undefined;
  if (views.error !== undefined) errors.push(`views ${views.error}`);
  const shown = views.records
    .map((item) => ({ item, rkey: rkeyOf(item, bot.did, VIEW_NSID) }))
    .sort((a, b) => cmp(a.rkey, b.rkey))
    .flatMap(({ item, rkey }) => {
      const value = isMap(item) ? item.value : undefined;
      if (rkey === INDEX_RKEY || !isMap(value)) return [];
      const keys = list(value.keys).map(keyReport);
      return [{ rkey, subject: text(value.subject) ?? "", keys, ...withCuts(value) }];
    });
  return {
    handle: bot.handle,
    did: bot.did,
    pds: bot.pds,
    ...(index === undefined ? {} : { index }),
    views: shown,
    errors,
  };
}

async function memberReport(m: StageAccount, seen: ViewsSeen, max: number) {
  const incomplete: string[] = [];
  const described = await getJson(m.pds, "com.atproto.repo.describeRepo", { repo: m.did });
  if (typeof described === "string") incomplete.push(`describeRepo ${described}`);
  else if (!Array.isArray(described.collections)) incomplete.push("describeRepo no_collections");
  const named = typeof described === "string" ? [] : all(described.collections).filter(isNsid);
  const collections = [...new Set(named)].sort(cmp);
  const others = collections.filter((c) => c !== CLAIM_NSID && c !== VIEW_NSID);
  if (others.length > max) incomplete.push(`more than ${max} other collections`);
  const read = new Map<string, Listing>();
  for (const c of [CLAIM_NSID, VIEW_NSID, ...others.slice(0, max)]) {
    read.set(c, await readCollection(m.pds, m.did, c));
  }
  return classifyMember(m, read, incomplete, seen, collections);
}

export async function stageReport(
  dir: string,
  options: { readonly maxCollections?: number } = {},
): Promise<StageReport> {
  const info = readInfo(dir);
  const views = await readCollection(info.bot.pds, info.bot.did, VIEW_NSID, MAX_VIEWS);
  const seen = seenInViews(views.records, views.error);
  const bot = await botReport(info.bot, views);
  const members: MemberReport[] = [];
  for (const m of info.members) {
    members.push(await memberReport(m, seen, options.maxCollections ?? MAX_COLLECTIONS));
  }
  return { pdsOne: info.pdsOne, pdsTwo: info.pdsTwo, members, bot };
}

export const jsonReport = (r: StageReport): string =>
  JSON.stringify(r, null, 2).replace(
    /[\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const safe = (s: string) =>
  s.replace(/[^\x20-\x7e]/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);
const quoted = (s: string | undefined) => (s === undefined ? "none" : `"${safe(s)}"`);

export function formatReport(r: StageReport): string {
  const out = [`stage pds_one=${r.pdsOne} pds_two=${r.pdsTwo}`];
  for (const m of r.members) {
    out.push(`member ${m.handle} ${m.did} pds=${m.pds}`);
    out.push(`  scan: ${safe(m.summary.scan)}`);
    out.push(`  collections: ${m.collections.join(", ") || "none"}`);
    for (const c of m.claims) {
      out.push(
        c.valid
          ? `  claim ${safe(c.rkey)}: valid, in_view=${c.inView ?? "unknown"}`
          : `  claim ${safe(c.rkey)}: invalid: ${safe(c.error ?? "")}`,
      );
    }
    for (const w of m.wrongCollection) {
      out.push(`  claim attempt in the wrong collection: ${w.collection} ${safe(w.rkey)}`);
    }
    for (const w of m.otherNamespace) {
      out.push(`  record in another pub.rhizomatic. collection: ${w.collection} ${safe(w.rkey)}`);
    }
  }
  const b = r.bot;
  out.push(`bot ${b.handle} ${b.did} pds=${b.pds}`);
  if (b.index === undefined) out.push("  index: none");
  else {
    const i = b.index;
    out.push(
      `  index: subjects=${i.subjects} withheld=${i.withheld} ` +
        `staleRepos=[${i.staleRepos.map(safe).join(" ")}] ` +
        `claimedTwice=[${i.claimedTwice.map(safe).join(" ")}]`,
    );
    if (cutsLine(i.cuts) !== "") out.push(`  index cut: ${cutsLine(i.cuts)}`);
  }
  for (const v of b.views) {
    out.push(`  view ${quoted(v.subject)} rkey=${safe(v.rkey)}`);
    if (cutsLine(v.cuts) !== "") out.push(`    cut: ${cutsLine(v.cuts)}`);
    for (const k of v.keys) {
      out.push(
        `    key ${quoted(k.key)}: latest=${quoted(k.latest)} selfFirst=${quoted(k.selfFirst)} ` +
          `keepAll=[${k.keepAll.map(quoted).join(", ")}] disputed=[${k.disputed.join(" ")}] ` +
          `claims=${k.claims} disputed_claims=${k.disputedClaims} ` +
          `retracted_claims=${k.retractedClaims} conflict=${k.conflict ? "yes" : "no"}` +
          (k.answersTruncated === true ? " answers_truncated" : ""),
      );
    }
  }
  for (const e of b.errors) out.push(`  error: ${e}`);
  out.push("summary");
  for (const m of r.members) {
    const s = m.summary;
    const n = (name: string, v: number) => `${name}${s.scan === "complete" ? "=" : ">="}${v}`;
    out.push(
      `  ${m.handle} summary: scan=${safe(s.scan)} ${n("valid", s.valid)} ${n("invalid", s.invalid)} ` +
        `${n("wrong_collection", s.wrongCollection)} ` +
        `${n("other_namespace_records", s.otherNamespace)} in_view=${s.inView}`,
    );
  }
  return out.join("\n");
}
