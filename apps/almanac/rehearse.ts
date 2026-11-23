import { rehearse } from "./rehearsal.js";

const started = performance.now();
const r = await rehearse((line) => process.stdout.write(`${line}\n`));
const line = (s: string) => process.stdout.write(`${s}\n`);
line("");
line(`createRecord validationStatus: ${String(r.writes.river?.response.validationStatus)}`);
line(
  `rev on write: commit ${String(r.revOnWrite.commitRev)}, listRepos ${String(r.revOnWrite.listedRev)}`,
);
for (const [name, x] of Object.entries(r.fetched)) {
  if (name === "index") continue;
  line(
    `${name === "oldBlock" ? "sync.getBlocks" : "getRecord"} ${name}: HTTP ${x.status} ${String(x.body.error ?? "found")}`,
  );
}
const errors = Object.values(r.steps).flatMap((s) => s.cycle.errors);
line(`cycle errors: ${errors.length}`);
line(`total ${(performance.now() - started).toFixed(0)} ms`);
if (errors.length > 0) process.exitCode = 1;
