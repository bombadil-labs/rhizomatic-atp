import { readFileSync } from "node:fs";
import { parseArgs } from "./args.js";
import { exitCode } from "./loop.js";
import { parseSeeds } from "./seeder.js";
import { startStage } from "./staging.js";

const USAGE =
  "usage: npm run stage -- --dir <new path> [--port-base <n>] [--members <1-99>] " +
  "[--bot-pds one|two] [--seeds <file>] [--interval <1-86400 seconds>] [--clean]\n";

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}`);
  process.exit(2);
}

const parsed = parseArgs(process.argv.slice(2), {
  values: ["--dir", "--port-base", "--members", "--bot-pds", "--seeds", "--interval"],
  switches: ["--clean"],
});
if (!parsed.ok) fail(parsed.reason);
const flags = parsed.flags;
const integer = (flag: string, fallback: number, min: number, max: number) => {
  const n = Number(flags[flag] ?? fallback);
  if (!Number.isInteger(n) || n < min || n > max) fail(`${flag} must be from ${min} to ${max}`);
  return n;
};
const dir = flags["--dir"];
if (dir === undefined) fail("--dir is required");
const botPds = flags["--bot-pds"] ?? "one";
if (botPds !== "one" && botPds !== "two") fail("--bot-pds must be one or two");
let seeds: unknown;
if (flags["--seeds"] !== undefined) {
  try {
    seeds = JSON.parse(readFileSync(flags["--seeds"], "utf8"));
  } catch {
    fail("the seed file is not readable JSON");
  }
  const checked = parseSeeds(seeds);
  if (!checked.ok) fail(`nothing started: ${checked.reason}`);
}

const log = (line: string) => process.stdout.write(`${line}\n`);
const controller = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => controller.abort());
let stage;
try {
  stage = await startStage({
    dir,
    portBase: integer("--port-base", 2580, 1024, 65_532),
    members: integer("--members", 4, 1, 99),
    botPds,
    intervalMs: integer("--interval", 10, 1, 86_400) * 1000,
    clean: "--clean" in flags,
    signal: controller.signal,
    log,
    ...(seeds === undefined ? {} : { seeds }),
  });
} catch (e) {
  if (e instanceof Error && e.message === "stage_stopped") {
    log(`${new Date().toISOString()} stopped during startup`);
    process.exit(0);
  }
  const code = e instanceof Error && /^stage_[a-z_]+( \S+)*$/.test(e.message) ? e.message : "";
  process.stderr.write(`stage not started${code === "" ? "" : `: ${code}`}\n`);
  process.exit(1);
}
await stage.done.catch(() => undefined);
const stopped = await stage.stop();
log(`${new Date().toISOString()} stopped${stopped === undefined ? "" : ` ${stopped}`}`);
process.exit(exitCode(stopped));
