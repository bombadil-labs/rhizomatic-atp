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
  listCollection,
  parseAtUri,
  request,
  validateClaim,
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
  let net: LocalNet | undefined;
  try {
    const n = (net = await LocalNet.start(ports));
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
        const code = await done;
        await n.stop();
        if (o.clean === true) rmSync(dir, { recursive: true, force: true });
        return code;
      })());
    return { info, done, stop };
  } catch (e) {
    await net?.stop();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

const TEXT = 200;
const MAX_LIST = 1000;
const MAX_COLLECTIONS = 64;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const text = (v: unknown): string | undefined =>
  typeof v === "string" ? v.slice(0, TEXT) : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, MAX_LIST) : []);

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

async function records(pds: string, did: string, collection: string) {
  const listed = await listCollection(
    {
      fetch,
      pdsUrl: pds,
      collection,
      maxRecordsPerRepo: MAX_LIST,
      maxPages: 20,
      deadlineMs: 10_000,
    },
    did,
  );
  const out = listed.items.slice(0, MAX_LIST).map((item) => {
    const r = isMap(item) ? item : {};
    const uri = typeof r.uri === "string" ? parseAtUri(r.uri) : undefined;
    return { rkey: uri?.ok === true ? uri.value.rkey : "unreadable", value: r.value };
  });
  out.sort((a, b) => (a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0));
  return { records: out, ...(listed.error === undefined ? {} : { error: listed.error }) };
}

export interface ClaimEntry {
  readonly rkey: string;
  readonly valid: boolean;
  readonly error?: string;
  readonly inView?: boolean;
}

export interface MemberReport {
  readonly handle: string;
  readonly did: string;
  readonly pds: string;
  readonly collections: readonly string[];
  readonly claims: readonly ClaimEntry[];
  readonly wrongCollection: readonly { readonly collection: string; readonly rkey: string }[];
  readonly errors: readonly string[];
  readonly summary: {
    readonly valid: number;
    readonly invalid: number;
    readonly wrongCollection: number;
    readonly inView: boolean;
  };
}

export interface KeyReport {
  readonly key: string;
  readonly latest?: string;
  readonly selfFirst?: string;
  readonly keepAll: readonly string[];
  readonly claims: number;
  readonly conflict: boolean;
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
  };
  readonly views: readonly {
    readonly rkey: string;
    readonly subject: string;
    readonly keys: readonly KeyReport[];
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

async function botReport(bot: StageAccount, seen: Set<string>): Promise<BotReport> {
  const errors: string[] = [];
  const got = await getJson(bot.pds, "com.atproto.repo.getRecord", {
    repo: bot.did,
    collection: VIEW_NSID,
    rkey: INDEX_RKEY,
  });
  const iv = typeof got === "string" ? undefined : got.value;
  if (typeof got === "string") errors.push(`index ${got}`);
  const index = isMap(iv)
    ? {
        subjects: list(iv.subjects).length,
        staleRepos: strings(iv.staleRepos),
        withheld: typeof iv.withheld === "number" ? iv.withheld : 0,
        claimedTwice: strings(iv.claimedTwice),
      }
    : undefined;
  const listed = await records(bot.pds, bot.did, VIEW_NSID);
  if (listed.error !== undefined) errors.push(`views ${listed.error}`);
  const views = listed.records.flatMap(({ rkey, value }) => {
    if (rkey === INDEX_RKEY || !isMap(value)) return [];
    const keys = list(value.keys).map((k): KeyReport => {
      const m = isMap(k) ? k : {};
      const claims = list(m.claims);
      for (const c of claims) if (isMap(c) && typeof c.uri === "string") seen.add(c.uri);
      const latest = answer(m.latest);
      const selfFirst = answer(m.selfFirst);
      return {
        key: text(m.key) ?? "",
        ...(latest === undefined ? {} : { latest }),
        ...(selfFirst === undefined ? {} : { selfFirst }),
        keepAll: list(m.keepAll).flatMap((x) => answer(x) ?? []),
        claims: claims.length,
        conflict: m.conflict === true,
      };
    });
    return [{ rkey, subject: text(value.subject) ?? "", keys }];
  });
  return {
    handle: bot.handle,
    did: bot.did,
    pds: bot.pds,
    ...(index === undefined ? {} : { index }),
    views,
    errors,
  };
}

async function memberReport(m: StageAccount, seen: ReadonlySet<string>): Promise<MemberReport> {
  const errors: string[] = [];
  const described = await getJson(m.pds, "com.atproto.repo.describeRepo", { repo: m.did });
  if (typeof described === "string") errors.push(`describeRepo ${described}`);
  const all = typeof described === "string" ? [] : list(described.collections).filter(isNsid);
  const collections = [...new Set(all)].sort().slice(0, MAX_COLLECTIONS);
  const claims: ClaimEntry[] = [];
  const wrongCollection: { collection: string; rkey: string }[] = [];
  for (const collection of collections) {
    const listed = await records(m.pds, m.did, collection);
    if (listed.error !== undefined) errors.push(`listRecords ${collection} ${listed.error}`);
    for (const { rkey, value } of listed.records) {
      if (collection === CLAIM_NSID) {
        const checked = validateClaim(value);
        claims.push(
          checked.ok
            ? { rkey, valid: true, inView: seen.has(`at://${m.did}/${CLAIM_NSID}/${rkey}`) }
            : { rkey, valid: false, error: checked.reason.slice(0, TEXT) },
        );
      } else if (
        collection.startsWith("pub.rhizomatic") ||
        (isMap(value) && "subject" in value && "key" in value)
      ) {
        wrongCollection.push({ collection, rkey });
      }
    }
  }
  const valid = claims.filter((c) => c.valid);
  return {
    handle: m.handle,
    did: m.did,
    pds: m.pds,
    collections,
    claims,
    wrongCollection,
    errors,
    summary: {
      valid: valid.length,
      invalid: claims.length - valid.length,
      wrongCollection: wrongCollection.length,
      inView: valid.some((c) => c.inView === true),
    },
  };
}

export async function stageReport(dir: string): Promise<StageReport> {
  const info = readInfo(dir);
  const seen = new Set<string>();
  const bot = await botReport(info.bot, seen);
  const members: MemberReport[] = [];
  for (const m of info.members) members.push(await memberReport(m, seen));
  return { pdsOne: info.pdsOne, pdsTwo: info.pdsTwo, members, bot };
}

const safe = (s: string) =>
  s.replace(/[^\x20-\x7e]/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);
const quoted = (s: string | undefined) => (s === undefined ? "none" : `"${safe(s)}"`);

export function formatReport(r: StageReport): string {
  const out = [`stage pds_one=${r.pdsOne} pds_two=${r.pdsTwo}`];
  for (const m of r.members) {
    out.push(`member ${m.handle} ${m.did} pds=${m.pds}`);
    out.push(`  collections: ${m.collections.join(", ") || "none"}`);
    for (const c of m.claims) {
      out.push(
        c.valid
          ? `  claim ${safe(c.rkey)}: valid, ${c.inView === true ? "in a view" : "not in a view"}`
          : `  claim ${safe(c.rkey)}: invalid: ${safe(c.error ?? "")}`,
      );
    }
    for (const w of m.wrongCollection) {
      out.push(`  claim attempt in the wrong collection: ${w.collection} ${safe(w.rkey)}`);
    }
    for (const e of m.errors) out.push(`  error: ${e}`);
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
  }
  for (const v of b.views) {
    out.push(`  view ${quoted(v.subject)} rkey=${safe(v.rkey)}`);
    for (const k of v.keys) {
      out.push(
        `    key ${quoted(k.key)}: latest=${quoted(k.latest)} selfFirst=${quoted(k.selfFirst)} ` +
          `keepAll=[${k.keepAll.map(quoted).join(", ")}] claims=${k.claims} ` +
          `conflict=${k.conflict ? "yes" : "no"}`,
      );
    }
  }
  for (const e of b.errors) out.push(`  error: ${e}`);
  out.push("summary");
  for (const m of r.members) {
    const s = m.summary;
    out.push(
      `  ${m.handle} summary: valid=${s.valid} invalid=${s.invalid} ` +
        `wrong_collection=${s.wrongCollection} in_view=${s.inView ? "yes" : "no"}`,
    );
  }
  return out.join("\n");
}
