import { checkOrigin, sourceList, type SourcesState } from "../../src/index.js";
import { parseArgs } from "./args.js";
import { credentialLogin, readCredentials } from "./env.js";
import { exitCode, loadState, rateLimit, saveState, serveLoop, sleepFor } from "./loop.js";

const USAGE =
  "usage: npm run serve -- --source <url> [--source <url> ...] " +
  "(--env <file> --state <file> | --no-publish [--state <file>]) " +
  "[--interval <1-86400 seconds>] [--max-rps <0.1-50>]\n";

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}`);
  process.exit(2);
}

const parsed = parseArgs(process.argv.slice(2), {
  values: ["--env", "--state", "--interval", "--max-rps"],
  switches: ["--no-publish"],
  lists: ["--source"],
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
const sources = (parsed.lists["--source"] ?? []).map((url) => checkOrigin(url));
if (sources.length === 0) fail("give at least one --source");
if (sources.some((url) => url === undefined)) {
  fail("each --source must be https, or http on a loopback host");
}
if (new Set(sources).size !== sources.length) fail("a --source is given twice");
try {
  sourceList(sources as string[]);
} catch (e) {
  fail(e instanceof Error ? e.message : "refused: the sources");
}
if ("--no-publish" in flags) {
  if (envPath !== undefined) fail("--no-publish needs no credentials; do not pass --env");
} else {
  if (envPath === undefined) fail("--env is required unless --no-publish is given");
  if (statePath === undefined) fail("--state is required when publishing");
  const checked = readCredentials(envPath);
  if (!checked.ok) fail(checked.code);
}

let poll: SourcesState | undefined;
try {
  poll = statePath === undefined ? undefined : loadState(statePath, sources as string[]);
} catch (e) {
  fail(
    e instanceof Error && e.message === "state_other_sources"
      ? "state_other_sources: the --state file is for another set of sources"
      : "state_unreadable: the --state file is not a poll state",
  );
}

const controller = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => controller.abort());
const clock = () => performance.now();
const log = (line: string) => process.stdout.write(`${line}\n`);

const stopped = await serveLoop({
  fetch: rateLimit(globalThis.fetch, maxRps, clock, sleepFor, controller.signal),
  sources: sources as string[],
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
  ...(envPath === undefined ? {} : { login: credentialLogin(envPath) }),
});
log(`${new Date().toISOString()} stopped${stopped === undefined ? "" : ` ${stopped}`}`);
process.exit(exitCode(stopped));
