import { checkOrigin, createSession, type HttpLike, type PollState } from "../../src/index.js";
import { parseArgs } from "./args.js";
import { readCredentials } from "./env.js";
import { loadState, rateLimit, saveState, serveLoop, sleepFor } from "./loop.js";

const USAGE =
  "usage: npm run serve -- (--env <file> | --no-publish --pds <url>) [--state <file>] " +
  "[--interval <1-86400 seconds>] [--max-rps <0.1-50>]\n";

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}`);
  process.exit(2);
}

const parsed = parseArgs(process.argv.slice(2), {
  values: ["--env", "--pds", "--state", "--interval", "--max-rps"],
  switches: ["--no-publish"],
});
if (!parsed.ok) fail(parsed.reason);
const flags = parsed.flags;
const number = (flag: string, fallback: number, min: number, max: number) => {
  const n = Number(flags[flag] ?? fallback);
  if (!(n >= min && n <= max)) fail(`${flag} must be from ${min} to ${max}`);
  return n;
};
const intervalMs = number("--interval", 60, 1, 86_400) * 1000;
const maxRps = number("--max-rps", 5, 0.1, 50);
const envPath = flags["--env"];
const statePath = flags["--state"];
let pdsUrl: string | undefined;
if ("--no-publish" in flags) {
  if (envPath !== undefined) fail("--no-publish needs no credentials; do not pass --env");
  pdsUrl = checkOrigin(flags["--pds"] ?? "");
  if (pdsUrl === undefined) fail("--pds must be https, or http on a loopback host");
} else {
  if (envPath === undefined) fail("--env is required unless --no-publish is given");
  if ("--pds" in flags) fail("--pds is read from the --env file when publishing");
  const checked = readCredentials(envPath);
  if (!checked.ok) fail(checked.code);
}

let poll: PollState | undefined;
try {
  poll = statePath === undefined ? undefined : loadState(statePath);
} catch {
  fail("state_unreadable: the --state file is not a poll state");
}

const controller = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => controller.abort());
const clock = () => performance.now();
const log = (line: string) => process.stdout.write(`${line}\n`);

const stopped = await serveLoop({
  fetch: rateLimit(globalThis.fetch, maxRps, clock, sleepFor, controller.signal),
  intervalMs,
  now: () => Date.now(),
  clock,
  sleep: sleepFor,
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
log(`${new Date().toISOString()} stopped${stopped === undefined ? "" : ` ${stopped}`}`);
process.exit(stopped === undefined ? 0 : 1);
