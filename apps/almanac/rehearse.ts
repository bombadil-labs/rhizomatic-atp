import { rehearse } from "./rehearsal.js";

const started = performance.now();
const FAULTED = ["cycle 0", "cycle 6", "cycle 7", "cycle 16"];
const line = (s: string) => process.stdout.write(`${s}\n`);
const r = await rehearse(line);
line("");
line(`createRecord validationStatus: ${r.writes.river?.validationStatus ?? "absent"}`);
line(`rev on write: commit ${r.revOnWrite.commitRev}, listRepos ${r.revOnWrite.listedRev}`);
for (const [name, x] of Object.entries(r.fetched)) {
  line(`${name}: HTTP ${x.status} ${x.error ?? "found"}`);
}
for (const [name, home] of Object.entries(r.homes)) line(`account ${name} is on PDS ${home}`);
line(`account keeper is on PDS ${r.serve?.keeperHome}`);
line(`deactivateAccount for cora: ${r.deactivation.deactivate}`);
line(`listRepos for deactivated cora: ${JSON.stringify(r.deactivation.listed)}`);
line(`listRecords for deactivated cora: ${JSON.stringify(r.deactivation.records)}`);
line(`activateAccount for cora: ${r.deactivation.activate}`);
for (const f of r.forwarded) line(`forwarded to the appview: ${f}`);
const quiet = Object.values(r.steps).find((s) => s.name.startsWith("cycle 19:"));
for (const [origin, counts] of Object.entries(quiet?.origins ?? {})) {
  line(`quiet cycle 19, PDS ${origin}: ${JSON.stringify(counts)}`);
}
const errors = Object.values(r.steps).flatMap((s) =>
  FAULTED.some((n) => s.name.startsWith(`${n}:`)) ? [] : s.cycle.errors,
);
line(`unexpected cycle errors: ${errors.length}`);
line(`total ${(performance.now() - started).toFixed(0)} ms`);
if (errors.length > 0) process.exitCode = 1;
