import { AtReader, CLAIM_NSID, pollRepos } from "../../src/index.js";
import { almanac, viewRecords } from "./almanac.js";

const [pdsUrl, ...aliasTrust] = process.argv.slice(2);
if (pdsUrl === undefined) {
  process.stderr.write("usage: npm run poll -- <pds-url> [alias-trusted-did ...]\n");
  process.exit(2);
}
const polled = await pollRepos({ fetch, pdsUrl, collection: CLAIM_NSID });
for (const e of polled.errors) process.stderr.write(`poll error (${e.stage}): ${e.message}\n`);
const reader = new AtReader();
const report = reader.observe(polled.records, { complete: polled.errors.length === 0 });
for (const r of report.rejected) process.stderr.write(`rejected ${r.uri}: ${r.reason}\n`);
for (const d of report.dangling) process.stderr.write(`dangling ${d.uri} -> ${d.ref.uri}\n`);
for (const [rkey, json] of viewRecords(almanac(reader, { now: Date.now(), aliasTrust }))) {
  process.stdout.write(`${rkey}\t${json}\n`);
}
if (polled.errors.length > 0) process.exitCode = 1;
