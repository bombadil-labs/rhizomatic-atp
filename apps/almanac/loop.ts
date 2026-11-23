import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import {
  AtReader,
  describeFailure,
  type HttpLike,
  type PollState,
  type Session,
  type SessionResult,
} from "../../src/index.js";
import { runCycle, type CycleResult, type CycleState } from "./cycle.js";

export const MAX_BACKOFF_MS = 600_000;
const SHOWN_RKEYS = 20;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export function rateLimit(fetch: HttpLike, maxRps: number, now: () => number, sleep: Sleep) {
  const gap = 1000 / maxRps;
  let next = -Infinity;
  const limited: HttpLike = async (url, init) => {
    const t = now();
    const at = Math.max(t, next);
    next = at + gap;
    if (at > t) await sleep(at - t);
    return fetch(url, init);
  };
  return limited;
}

export function loadState(path: string): PollState | undefined {
  if (!existsSync(path)) return undefined;
  const s = JSON.parse(readFileSync(path, "utf8")) as Partial<PollState> | null;
  const isMap = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (
    typeof s?.pdsUrl !== "string" ||
    typeof s.collection !== "string" ||
    !isMap(s.repos) ||
    !isMap(s.failures)
  ) {
    throw new Error("state_unreadable");
  }
  return s as PollState;
}

export function saveState(path: string, state: PollState): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(state));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const at = Date.parse(header);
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
  readonly sleep: Sleep;
  readonly signal: AbortSignal;
  readonly poll?: PollState;
  readonly save: (poll: PollState) => void;
  readonly log: (line: string) => void;
  readonly onCycle?: (r: CycleResult | undefined, code: string | undefined) => void;
}

export async function serveLoop(o: LoopOptions): Promise<void> {
  let state: CycleState = {
    reader: new AtReader(),
    rejections: new Map(),
    ...(o.poll === undefined ? {} : { poll: o.poll }),
  };
  let saved = JSON.stringify(o.poll);
  let session: Session | undefined;
  let failures = 0;
  while (!o.signal.aborted) {
    const started = o.now();
    let limitMs: number | undefined;
    const fetch: HttpLike = async (url, init) => {
      const res = await o.fetch(url, init);
      if (res.status === 429) {
        const ms = retryAfterMs(res.headers.get("retry-after"), o.now()) ?? o.intervalMs;
        limitMs = Math.max(limitMs ?? 0, ms);
      }
      return res;
    };
    let code: string | undefined;
    let result: CycleResult | undefined;
    if (o.login !== undefined && (session === undefined || session.expired)) {
      const r = await o.login(fetch);
      session = r.ok ? r.session : undefined;
      if (!r.ok) code = `login_failed ${describeFailure(r.failure)}`;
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
    if (limitMs !== undefined) code ??= "rate_limited";
    const json = JSON.stringify(state.poll);
    if (state.poll !== undefined && json !== saved) {
      try {
        o.save(state.poll);
        saved = json;
      } catch {
        code ??= "state_save_failed";
      }
    }
    failures = code === undefined ? 0 : failures + 1;
    const elapsed = o.now() - started;
    let wait =
      code === undefined
        ? Math.max(0, o.intervalMs - elapsed)
        : Math.min(o.intervalMs * 2 ** failures, MAX_BACKOFF_MS);
    if (limitMs !== undefined) wait = Math.max(wait, Math.min(limitMs, MAX_BACKOFF_MS));
    const writes = result?.publish?.writes ?? result?.planned;
    const requests = Object.entries(result?.requests ?? {})
      .map(([m, n]) => `${m.replace(/^.*\./, "")}=${n}`)
      .join(",");
    o.log(
      `${new Date(o.now()).toISOString()} cycle ${code ?? "ok"} requests ${requests || "none"} ` +
        `puts=${writes?.put.length ?? 0} deletes=${writes?.delete.length ?? 0} ` +
        `stale=${result?.stale.length ?? 0} errors=${result?.errors.length ?? 0} ` +
        `ms=${Math.round(elapsed)} next=${Math.round(wait)}`,
    );
    if (result?.planned !== undefined) {
      const p = result.planned;
      if (p.put.length > 0) {
        o.log(
          `  would put: ${shown(p.put.map((w) => `${w.rkey}(${Buffer.byteLength(w.json)}B)`))}`,
        );
      }
      if (p.delete.length > 0) o.log(`  would delete: ${shown(p.delete)}`);
    }
    o.onCycle?.(result, code);
    if (!o.signal.aborted) await o.sleep(wait, o.signal);
  }
}
