import { readFileSync } from "node:fs";
import { createSession, describeFailure } from "../../src/index.js";
import { readCredentials } from "./env.js";
import { parseSeeds, writeSeeds } from "./seeder.js";

const USAGE = "usage: npm run seed -- --file <seeds.json> (--env <file> | --dry-run)\n";
const out = (line: string) => process.stdout.write(`${line}\n`);
function fail(message: string, usage = true): never {
  process.stderr.write(`${message}\n${usage ? USAGE : ""}`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
const file = flag("--file");
const envPath = flag("--env");
const dryRun = argv.includes("--dry-run");
const known = argv.every(
  (a, i) =>
    ["--file", "--env", "--dry-run"].includes(a) || ["--file", "--env"].includes(argv[i - 1] ?? ""),
);
if (!known || file === undefined || dryRun === (envPath !== undefined)) fail("bad arguments");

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
const r = await writeSeeds(fetch, login.session, parsed.seeds, Date.now());
out(`created ${r.created.length}, replaced ${r.replaced.length}, unchanged ${r.unchanged.length}`);
if (r.failed !== undefined) {
  out(`failed: ${describeFailure(r.failed)}; not attempted: ${r.pending.length}`);
  process.exitCode = 1;
}
