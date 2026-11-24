import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import {
  CLAIM_NSID,
  boundTo,
  describeFailure,
  isSourcesState,
  type HttpLike,
  type Session,
  type SessionResult,
  type SourcesState,
} from "../../src/index.js";
import { runCycle, type CycleResult, type CycleState } from "./cycle.js";
import { credentialLogin } from "./env.js";

export const MAX_BACKOFF_MS = 600_000;
const SHOWN_RKEYS = 20;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const sleepFor: Sleep = (ms, signal) =>
  new Promise((done) => {
    const stop = () => {
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      done();
    }, ms);
    if (signal?.aborted === true) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });

export function rateLimit(
  fetch: HttpLike,
  maxRps: number,
  clock: () => number,
  sleep: Sleep,
  signal?: AbortSignal,
): HttpLike {
  const gap = 1000 / maxRps;
  const lanes = new Map<string, { last: number; queue: Promise<void> }>();
  return (url, init) => {
    const origin = new URL(url).origin;
    const lane = lanes.get(origin) ?? { last: -Infinity, queue: Promise.resolve() };
    lanes.set(origin, lane);
    const turn = lane.queue.then(async () => {
      const wait = lane.last + gap - clock();
      if (wait > 0) await sleep(wait, signal);
      lane.last = clock();
    });
    lane.queue = turn.catch(() => undefined);
    return turn.then(() => {
      if (signal?.aborted === true) throw new Error("stopped");
      return fetch(url, init);
    });
  };
}

export function loadState(path: string, sources: readonly string[]): SourcesState | undefined {
  if (!existsSync(path)) return undefined;
  let s: unknown;
  try {
    s = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("state_unreadable");
  }
  if (!isSourcesState(s)) throw new Error("state_unreadable");
  try {
    JSON.stringify(s);
  } catch {
    throw new Error("state_unreadable");
  }
  if (!boundTo(s, sources, CLAIM_NSID)) throw new Error("state_other_sources");
  return s;
}

export const exitCode = (stopped: string | undefined): number => (stopped === undefined ? 0 : 1);

export function saveState(
  path: string,
  state: SourcesState,
  suffix = randomBytes(6).toString("hex"),
  write: (fd: number, data: Uint8Array) => number = writeSync,
): void {
  const tmp = `${path}.${process.pid}.${suffix}.tmp`;
  const data = Buffer.from(JSON.stringify(state));
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      if (write(fd, data) !== data.length) throw new Error("short write");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

const MONTHS = "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec";
const IMF_FIXDATE = new RegExp(
  `^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \\d{2} (${MONTHS}) \\d{4} \\d{2}:\\d{2}:\\d{2} GMT$`,
);

function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const at = IMF_FIXDATE.test(header) ? Date.parse(header) : NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function failureCode(r: CycleResult): string | undefined {
  if (r.skipped !== undefined && r.skipped !== "stopped") return r.skipped;
  const p = r.publish;
  if (p?.refused !== undefined) return `publish_${p.refused.code}`;
  if (p !== undefined && p.pending.length === 0 && p.failed.length > 0) {
    if (p.failed.every((f) => f.code === "swap_refused")) return "swap_refused";
  }
  if (p !== undefined && (p.failed.length > 0 || p.pending.length > 0)) return "publish_failed";
  return undefined;
}

const shown = (items: readonly string[]) =>
  items.slice(0, SHOWN_RKEYS).join(" ") +
  (items.length > SHOWN_RKEYS ? ` +${items.length - SHOWN_RKEYS} more` : "");

export interface LoopOptions {
  readonly fetch: HttpLike;
  readonly sources: readonly string[];
  readonly login?: (fetch: HttpLike, origin?: string) => Promise<SessionResult | "login_changed">;
  readonly intervalMs: number;
  readonly now: () => number;
  readonly clock: () => number;
  readonly sleep: Sleep;
  readonly signal: AbortSignal;
  readonly poll?: SourcesState;
  readonly save: (poll: SourcesState) => void;
  readonly log: (line: string) => void;
  readonly onCycle?: (r: CycleResult | undefined, code: string | undefined) => void;
}

export async function serveLoop(o: LoopOptions): Promise<string | undefined> {
  let state: CycleState | Omit<CycleState, "reader"> = {
    rejections: new Map(),
    ...(o.poll === undefined ? {} : { poll: o.poll }),
  };
  let saved: string | undefined;
  try {
    saved = JSON.stringify(o.poll);
  } catch {
    saved = undefined;
  }
  let saveFailed = false;
  let session: Session | undefined;
  let first: Session | undefined;
  let failures = 0;
  while (!o.signal.aborted) {
    const started = o.clock();
    let limitMs: number | undefined;
    const requests: Record<string, number> = {};
    const fetch: HttpLike = async (url, init) => {
      const method = new URL(url).pathname.replace(/^.*\./, "");
      requests[method] = (requests[method] ?? 0) + 1;
      const res = await o.fetch(url, init);
      if (res.status === 429) {
        const ms = retryAfterMs(res.headers.get("retry-after"), o.now()) ?? o.intervalMs;
        limitMs = Math.max(limitMs ?? 0, ms);
      }
      return res;
    };
    let code: string | undefined;
    let fatal: string | undefined;
    let result: CycleResult | undefined;
    if (o.login !== undefined && (session === undefined || session.expired)) {
      const r = await o.login(fetch, first?.origin);
      session = r !== "login_changed" && r.ok ? r.session : undefined;
      first ??= session;
      if (
        r === "login_changed" ||
        (!r.ok && r.failure.code === "login_wrong_did") ||
        (session !== undefined &&
          `${session.origin} ${session.did}` !== `${first?.origin} ${first?.did}`)
      ) {
        fatal = "login_changed";
        session = undefined;
      } else if (!r.ok) {
        code = `login_failed ${describeFailure(r.failure)}`;
        if (r.failure.code === "login_rejected" && r.failure.status === 401)
          fatal = "login_rejected";
      }
      code ??= fatal;
    }
    if (code === undefined) {
      try {
        result = await runCycle({
          fetch,
          now: o.now(),
          signal: o.signal,
          state,
          sources: o.sources,
          ...(session === undefined ? {} : { session }),
        });
        state = result.state;
        code = failureCode(result);
      } catch {
        code = "cycle_threw";
      }
    }
    if (limitMs !== undefined && fatal === undefined && code !== "cycle_threw") {
      code = "rate_limited";
    }
    try {
      const json = JSON.stringify(state.poll);
      if (json === saved) saveFailed = false;
      else if (state.poll !== undefined) {
        o.save(state.poll);
        saved = json;
        saveFailed = false;
      }
    } catch {
      saveFailed = true;
      code = "state_save_failed";
    }
    const ok = code === undefined || code === "swap_refused";
    failures = ok ? 0 : failures + 1;
    const elapsed = Math.max(0, o.clock() - started);
    let wait = ok
      ? Math.max(0, o.intervalMs - elapsed)
      : Math.max(o.intervalMs, Math.min(o.intervalMs * 2 ** failures, MAX_BACKOFF_MS));
    if (limitMs !== undefined) wait = Math.max(wait, Math.min(limitMs, MAX_BACKOFF_MS));
    const p = result?.publish;
    const failedSources = (result?.sources ?? []).filter((x) => x.status !== "complete");
    const counts = Object.entries(requests)
      .map(([m, n]) => `${m}=${n}`)
      .join(",");
    o.log(
      `${new Date(o.now()).toISOString()} cycle ${code ?? "ok"} requests ${counts || "none"} ` +
        `puts=${p?.put.length ?? 0} deletes=${p?.deleted.length ?? 0} ` +
        `stale=${result?.stale.length ?? 0} errors=${result?.errors.length ?? 0} ` +
        (p?.failed.length ? `failed=${shown(p.failed.map((f) => f.rkey ?? ""))} ` : "") +
        (failedSources.length
          ? `sources_failed=${failedSources.map((x) => `${x.url}:${x.status}`).join(" ")} `
          : "") +
        (result?.claimedTwice.length ? `did_claimed_twice=${shown(result.claimedTwice)} ` : "") +
        `ms=${Math.round(elapsed)} next=${Math.round(wait)}`,
    );
    if (result?.planned !== undefined) {
      const planned = result.planned;
      if (planned.put.length > 0) {
        o.log(
          `  would put: ${shown(planned.put.map((w) => `${w.rkey}(${Buffer.byteLength(w.json)}B)`))}`,
        );
      }
      if (planned.delete.length > 0) o.log(`  would delete: ${shown(planned.delete)}`);
    }
    o.onCycle?.(result, code);
    if (fatal !== undefined) return fatal;
    if (!o.signal.aborted) await o.sleep(wait, o.signal);
  }
  return saveFailed ? "state_save_failed" : undefined;
}

export interface ServeFiles {
  readonly sources: readonly string[];
  readonly intervalMs: number;
  readonly maxRps: number;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  readonly envPath?: string;
  readonly statePath?: string;
  readonly poll?: SourcesState;
}

export function serveFiles(o: ServeFiles): Promise<string | undefined> {
  const clock = () => performance.now();
  return serveLoop({
    fetch: rateLimit(globalThis.fetch, o.maxRps, clock, sleepFor, o.signal),
    sources: o.sources,
    intervalMs: o.intervalMs,
    now: () => Date.now(),
    clock,
    sleep: sleepFor,
    signal: o.signal,
    log: o.log,
    save: (s) => {
      if (o.statePath !== undefined) saveState(o.statePath, s);
    },
    ...(o.poll === undefined ? {} : { poll: o.poll }),
    ...(o.envPath === undefined ? {} : { login: credentialLogin(o.envPath) }),
  });
}
