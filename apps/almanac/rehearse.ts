import { rehearse } from "./rehearsal.js";

const started = performance.now();
const line = (s: string) => process.stdout.write(`${s}\n`);
const r = await rehearse(line);
line("");
line(`createRecord validationStatus: ${r.writes.river?.validationStatus ?? "absent"}`);
line(`rev on write: commit ${r.revOnWrite.commitRev}, listRepos ${r.revOnWrite.listedRev}`);
for (const [name, x] of Object.entries(r.fetched)) {
  line(`${name}: HTTP ${x.status} ${x.error ?? "found"}`);
}
const errors = Object.values(r.steps).flatMap((s) =>
  ["cycle 0", "cycle 6", "cycle 7"].some((n) => s.name.startsWith(`${n}:`)) ? [] : s.cycle.errors,
);
line(`unexpected cycle errors: ${errors.length}`);
line(`total ${(performance.now() - started).toFixed(0)} ms`);
if (errors.length > 0) process.exitCode = 1;
