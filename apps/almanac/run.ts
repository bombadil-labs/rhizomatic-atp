import { CLAIM_NSID, pollSources, sourceList, type SourcesState } from "../../src/index.js";
import { almanac, viewRecords } from "./almanac.js";
import { parseArgs } from "./args.js";
import { primed } from "./cycle.js";
import { loadState, saveState } from "./loop.js";

function fail(message: string): never {
  process.stderr.write(
    `${message}\nusage: npm run poll -- --source <url> [--source <url> ...] [--state <file>] ` +
      "[--alias-trust <did> ...]\n",
  );
  process.exit(2);
}

const parsed = parseArgs(process.argv.slice(2), {
  values: ["--state"],
  switches: [],
  lists: ["--source", "--alias-trust"],
});
if (!parsed.ok) fail(parsed.reason);
const statePath = parsed.flags["--state"];
const aliasTrust = parsed.lists["--alias-trust"] ?? [];
let sources: string[] = [];
try {
  sources = sourceList(parsed.lists["--source"] ?? []);
} catch {
  fail("give at least one --source, and each one once");
}
let state: SourcesState | undefined;
try {
  state = statePath === undefined ? undefined : loadState(statePath, sources);
} catch (e) {
  fail(e instanceof Error && e.message === "state_other_sources" ? e.message : "state_unreadable");
}
const polled = await pollSources({
  fetch,
  sources,
  collection: CLAIM_NSID,
  ...(state === undefined ? {} : { state }),
});
if (statePath !== undefined) {
  try {
    saveState(statePath, polled.state);
  } catch {
    process.stderr.write("state_save_failed\n");
    process.exitCode = 1;
  }
}
for (const e of polled.errors) {
  process.stderr.write(`poll error (${e.stage}) ${e.source ?? ""}: ${e.message}\n`);
}
for (const did of polled.claimedTwice) process.stderr.write(`did_claimed_twice ${did}\n`);
const reader = primed(state, sources);
const report = reader.observe(polled.records, {
  complete: polled.complete,
  fresh: polled.fresh,
  stale: polled.stale,
});
for (const r of report.rejected) process.stderr.write(`rejected ${r.uri}: ${r.reason}\n`);
for (const d of report.dangling) {
  process.stderr.write(`dangling (${d.reason}) ${d.uri} -> ${d.ref.uri}\n`);
}
for (const [rkey, json] of viewRecords(almanac(reader, { now: Date.now(), aliasTrust }))) {
  process.stdout.write(`${rkey}\t${json}\n`);
}
if (polled.errors.length > 0) process.exitCode = 1;
