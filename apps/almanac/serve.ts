import { checkOrigin, createSession, type HttpLike, type PollState } from "../../src/index.js";
import { readCredentials } from "./env.js";
import { loadState, rateLimit, saveState, serveLoop, type Sleep } from "./loop.js";

const USAGE =
  "usage: npm run serve -- (--env <file> | --no-publish --pds <url>) [--state <file>] " +
  "[--interval <seconds>] [--max-rps <n>]\n";

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}`);
  process.exit(2);
}

const flags = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i] as string;
  if (a === "--no-publish") flags.set(a, "");
  else if (["--env", "--pds", "--state", "--interval", "--max-rps"].includes(a)) {
    const v = argv[++i];
    if (v === undefined) fail(`${a} needs a value`);
    flags.set(a, v);
  } else fail(`unknown argument ${JSON.stringify(a)}`);
}
const number = (flag: string, fallback: number) => {
  const n = Number(flags.get(flag) ?? fallback);
  if (!Number.isFinite(n) || n <= 0) fail(`${flag} must be a positive number`);
  return n;
};
const intervalMs = number("--interval", 60) * 1000;
const maxRps = number("--max-rps", 5);
const noPublish = flags.has("--no-publish");
const envPath = flags.get("--env");
const statePath = flags.get("--state");
let pdsUrl: string | undefined;
if (noPublish) {
  if (envPath !== undefined) fail("--no-publish needs no credentials; do not pass --env");
  pdsUrl = checkOrigin(flags.get("--pds") ?? "");
  if (pdsUrl === undefined) fail("--pds must be https, or http on a loopback host");
} else {
  if (envPath === undefined) fail("--env is required unless --no-publish is given");
  if (flags.has("--pds")) fail("--pds is read from the --env file when publishing");
  const checked = readCredentials(envPath);
  if (!checked.ok) fail(checked.code);
}

let poll: PollState | undefined;
try {
  poll = statePath === undefined ? undefined : loadState(statePath);
} catch {
  fail("state_unreadable: the --state file is not a poll state");
}

const sleep: Sleep = (ms, signal) =>
  new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
  });
const controller = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => controller.abort());
const now = () => Date.now();
const fetch: HttpLike = rateLimit(globalThis.fetch, maxRps, now, sleep);
const log = (line: string) => process.stdout.write(`${line}\n`);

await serveLoop({
  fetch,
  intervalMs,
  now,
  sleep,
  signal: controller.signal,
  log,
  save: (s) => {
    if (statePath !== undefined) saveState(statePath, s);
  },
  ...(poll === undefined ? {} : { poll }),
  ...(pdsUrl === undefined ? {} : { pdsUrl }),
  ...(envPath === undefined
    ? {}
    : {
        login: async (f: HttpLike) => {
          const c = readCredentials(envPath);
          if (!c.ok) {
            const failure = { code: "refused" as const, reason: c.code };
            return { ok: false as const, failure, message: c.code };
          }
          return createSession({ fetch: f, ...c.value });
        },
      }),
});
log(`${new Date().toISOString()} stopped`);
process.exit(0);
