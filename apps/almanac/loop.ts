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
  describeFailure,
  isRepoFailure,
  isRepoSnapshot,
  type HttpLike,
  type PollState,
  type Session,
  type SessionResult,
} from "../../src/index.js";
import { runCycle, type CycleResult, type CycleState } from "./cycle.js";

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
  let last = -Infinity;
  let queue = Promise.resolve();
  return (url, init) => {
    const turn = queue.then(async () => {
      const wait = last + gap - clock();
      if (wait > 0) await sleep(wait, signal);
      last = clock();
    });
    queue = turn.catch(() => undefined);
    return turn.then(() => {
      if (signal?.aborted === true) throw new Error("stopped");
      return fetch(url, init);
    });
  };
}

export function loadState(path: string): PollState | undefined {
  if (!existsSync(path)) return undefined;
  let s: Partial<Record<keyof PollState, unknown>> | null;
  try {
    s = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("state_unreadable");
  }
  const ok =
    typeof s === "object" &&
    s !== null &&
    typeof s.pdsUrl === "string" &&
    typeof s.collection === "string" &&
    typeof s.repos === "object" &&
    s.repos !== null &&
    typeof s.failures === "object" &&
    s.failures !== null &&
    Object.entries(s.repos).every(([did, r]) => isRepoSnapshot(did, r)) &&
    Object.values(s.failures).every(isRepoFailure);
  if (!ok) throw new Error("state_unreadable");
  return s as unknown as PollState;
}

export function saveState(
  path: string,
  state: PollState,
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
  if (p !== undefined && (p.failed.length > 0 || p.pending.length > 0)) return "publish_failed";
  return undefined;
}

const shown = (items: readonly string[]) =>
  items.slice(0, SHOWN_RKEYS).join(" ") +
  (items.length > SHOWN_RKEYS ? ` +${items.length - SHOWN_RKEYS} more` : "");

export interface LoopOptions {
  readonly fetch: HttpLike;
  readonly pdsUrl?: string;
  readonly login?: (fetch: HttpLike) => Promise<SessionResult>;
  readonly intervalMs: number;
  readonly now: () => number;
  readonly clock: () => number;
  readonly sleep: Sleep;
  readonly signal: AbortSignal;
  readonly poll?: PollState;
  readonly save: (poll: PollState) => void;
  readonly log: (line: string) => void;
  readonly onCycle?: (r: CycleResult | undefined, code: string | undefined) => void;
}

export async function serveLoop(o: LoopOptions): Promise<string | undefined> {
  let state: CycleState | Omit<CycleState, "reader"> = {
    rejections: new Map(),
    ...(o.poll === undefined ? {} : { poll: o.poll }),
  };
  let saved = JSON.stringify(o.poll);
  let saveFailed = false;
  let session: Session | undefined;
  let first: string | undefined;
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
      const r = await o.login(fetch);
      session = r.ok ? r.session : undefined;
      const who = r.ok ? `${r.session.origin} ${r.session.did}` : undefined;
      first ??= who;
      if (who !== undefined && who !== first) {
        code = "login_changed";
        fatal = code;
        session = undefined;
      }
      if (!r.ok) code = `login_failed ${describeFailure(r.failure)}`;
      if (!r.ok && r.failure.code === "login_rejected" && r.failure.status === 401) {
        fatal = "login_rejected";
      }
    }
    if (code === undefined) {
      try {
        result = await runCycle({
          fetch,
          now: o.now(),
          signal: o.signal,
          state,
          ...(session === undefined ? { pdsUrl: o.pdsUrl as string } : { session }),
        });
        state = result.state;
        code = failureCode(result);
      } catch {
        code = "cycle_threw";
      }
    }
    if (limitMs !== undefined && fatal === undefined) code = "rate_limited";
    const json = JSON.stringify(state.poll);
    if (json === saved) saveFailed = false;
    else if (state.poll !== undefined) {
      try {
        o.save(state.poll);
        saved = json;
        saveFailed = false;
      } catch {
        saveFailed = true;
        code = "state_save_failed";
      }
    }
    failures = code === undefined ? 0 : failures + 1;
    const elapsed = Math.max(0, o.clock() - started);
    let wait =
      code === undefined
        ? Math.max(0, o.intervalMs - elapsed)
        : Math.max(o.intervalMs, Math.min(o.intervalMs * 2 ** failures, MAX_BACKOFF_MS));
    if (limitMs !== undefined) wait = Math.max(wait, Math.min(limitMs, MAX_BACKOFF_MS));
    const p = result?.publish;
    const counts = Object.entries(requests)
      .map(([m, n]) => `${m}=${n}`)
      .join(",");
    o.log(
      `${new Date(o.now()).toISOString()} cycle ${code ?? "ok"} requests ${counts || "none"} ` +
        `puts=${p?.put.length ?? 0} deletes=${p?.deleted.length ?? 0} ` +
        `stale=${result?.stale.length ?? 0} errors=${result?.errors.length ?? 0} ` +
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
