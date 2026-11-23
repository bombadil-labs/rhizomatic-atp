import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { AtReader, CLAIM_NSID, pollRepos, type PollState } from "../../src/index.js";
import { almanac, viewRecords } from "./almanac.js";

const args = process.argv.slice(2);
const at = args.indexOf("--state");
const statePath = at === -1 ? undefined : args[at + 1];
const rest = at === -1 ? args : args.filter((_, i) => i !== at && i !== at + 1);
const [pdsUrl, ...aliasTrust] = rest;
if (pdsUrl === undefined || (at !== -1 && statePath === undefined)) {
  process.stderr.write(
    "usage: npm run poll -- <pds-url> [--state <file>] [alias-trusted-did ...]\n",
  );
  process.exit(2);
}
const state =
  statePath !== undefined && existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, "utf8")) as PollState)
    : undefined;
const polled = await pollRepos({
  fetch,
  pdsUrl,
  collection: CLAIM_NSID,
  ...(state === undefined ? {} : { state }),
});
if (statePath !== undefined) writeFileSync(statePath, JSON.stringify(polled.state));
for (const e of polled.errors) process.stderr.write(`poll error (${e.stage}): ${e.message}\n`);
const reader = new AtReader();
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
