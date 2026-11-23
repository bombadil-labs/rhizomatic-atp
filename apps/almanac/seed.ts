import { readFileSync } from "node:fs";
import { createSession, describeFailure } from "../../src/index.js";
import { parseArgs } from "./args.js";
import { readCredentials } from "./env.js";
import { parseSeeds, writeSeeds } from "./seeder.js";

const USAGE = "usage: npm run seed -- --file <seeds.json> (--env <file> | --dry-run)\n";
const out = (line: string) => process.stdout.write(`${line}\n`);
function fail(message: string, usage = true): never {
  process.stderr.write(`${message}\n${usage ? USAGE : ""}`);
  process.exit(2);
}

const parsedArgs = parseArgs(process.argv.slice(2), {
  values: ["--file", "--env"],
  switches: ["--dry-run"],
});
if (!parsedArgs.ok) fail(parsedArgs.reason);
const file = parsedArgs.flags["--file"];
const envPath = parsedArgs.flags["--env"];
const dryRun = "--dry-run" in parsedArgs.flags;
if (file === undefined || dryRun === (envPath !== undefined)) {
  fail("give --file, and either --env or --dry-run");
}

let input: unknown;
try {
  input = JSON.parse(readFileSync(file, "utf8"));
} catch {
  fail("the seed file is not readable JSON", false);
}
const parsed = parseSeeds(input);
if (!parsed.ok) fail(`nothing written: ${parsed.reason}`, false);
if (dryRun) {
  for (const { rkey, record } of parsed.seeds) {
    out(`${rkey} ${record.subject} ${record.key} = ${(record.value ?? "").slice(0, 60)}`);
  }
  out(`${parsed.seeds.length} seeds are valid; dry run, nothing written`);
  process.exit(0);
}
const creds = readCredentials(envPath as string);
if (!creds.ok) fail(creds.code, false);
const login = await createSession({ fetch, ...creds.value });
if (!login.ok) fail(login.message, false);
const r = await writeSeeds(fetch, login.session, input, Date.now());
out(
  `created ${r.created.length}, replaced ${r.replaced.length}, unchanged ${r.unchanged.length}, ` +
    `refused ${r.occupied.length}`,
);
for (const rkey of r.occupied) out(`refused: seed_rkey_occupied ${rkey}`);
if (r.occupied.length > 0) process.exitCode = 1;
if (r.failed !== undefined) {
  out(`failed: ${describeFailure(r.failed)}; not attempted: ${r.pending.length}`);
  process.exitCode = 1;
}
