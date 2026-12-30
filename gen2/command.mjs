// Publishes one signed claim file to a PDS, or pulls one signer's claims from it. See README.md.

import { lstat, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MAX_FILE, prepareClaim, publish, pull } from "./carrier.mjs";
import { Pds, Refusal } from "./pds.mjs";

const USAGE = `usage:
  node gen2/cli.mjs publish --pds <https-origin> --did <did> --signer <hex> --file <path> --cleared
  node gen2/cli.mjs pull --pds <https-origin> --did <did> --signer <hex> --out <new-dir> [--state <private-dir> [--steps <1..2000>]]
publish reads the access JWT from standard input.`;

const PULL_MS = 900_000;
const MAX_TOKEN = 8_192;

class Usage extends Error {}

function readArgs(argv) {
  const [command, ...args] = argv;
  if (command !== "publish" && command !== "pull") throw new Usage("name publish or pull");
  const names = ["pds", "did", "signer", command === "publish" ? "file" : "out"];
  // `multiple` makes a repeated option visible instead of letting the last one win.
  const options = Object.fromEntries(names.map((n) => [n, { type: "string", multiple: true }]));
  if (command === "publish") options.cleared = { type: "boolean" };
  else {
    options.state = { type: "string", multiple: true };
    options.steps = { type: "string", multiple: true };
  }
  let values;
  try {
    ({ values } = parseArgs({ args, options, strict: true, allowPositionals: false }));
  } catch {
    throw new Usage("an option is unknown or malformed"); // The value may be a secret.
  }
  const out = { command };
  for (const name of names) {
    if (values[name]?.length !== 1 || values[name][0] === "") {
      throw new Usage(`give --${name} exactly once`);
    }
    out[name] = values[name][0];
  }
  if (values.state || values.steps) {
    if (values.state?.length !== 1 || !values.state[0])
      throw new Usage("give --state exactly once");
    out.state = resolve(values.state[0]);
    if (values.steps) {
      if (
        values.steps.length !== 1 ||
        !/^[1-9][0-9]{0,3}$/.test(values.steps[0]) ||
        Number(values.steps[0]) > 2000
      )
        throw new Usage("--steps must be 1 to 2000");
      out.steps = Number(values.steps[0]);
    }
  }
  const url = URL.canParse(out.pds) ? new URL(out.pds) : null;
  if (url?.protocol !== "https:" || url.origin !== out.pds) {
    throw new Usage(
      "--pds must be an exact HTTPS origin with no path, such as https://pds.example",
    );
  }
  if (out.did.length > 2_048 || !/^did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-]$/.test(out.did)) {
    throw new Usage("--did must be a DID");
  }
  if (!/^[0-9a-f]{64}$/.test(out.signer)) {
    throw new Usage("--signer must be 64 lowercase hex digits");
  }
  if (command === "publish" && values.cleared !== true) {
    throw new Usage(
      "--cleared must confirm that this claim may be public; copies cannot be recalled",
    );
  }
  return out;
}

async function readClaimFile(path) {
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE) throw new Refusal("--file is not a claim file");
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== stat.size) throw new Refusal("--file size changed");
    return bytes.subarray(0, used);
  } finally {
    await handle.close();
  }
}

async function readToken(stdin) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stdin) {
    size += chunk.length;
    if (size > MAX_TOKEN) break;
    chunks.push(Buffer.from(chunk));
  }
  const token = Buffer.concat(chunks)
    .toString("latin1")
    .replace(/\r?\n$/, "");
  if (size > MAX_TOKEN || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new Refusal("standard input does not hold one access JWT");
  }
  return token;
}

async function requireNew(path) {
  try {
    await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Refusal("--out already exists");
}

/** Writes every file to a sibling directory, then renames it into place. */
async function writeNew(out, files) {
  const staging = await mkdtemp(`${out}.partial-`);
  try {
    for (const [ref, bytes] of files) {
      await writeFile(join(staging, `${ref}.cbor`), bytes, { flag: "wx", flush: true });
    }
    await requireNew(out);
    await rename(staging, out);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function run(argv, { stdin, stdout, stderr, fetch }) {
  const say = (line) => stdout.write(`${line}\n`);
  try {
    const args = readArgs(argv);
    if (args.command === "publish") {
      const records = prepareClaim(await readClaimFile(args.file), args.signer);
      const token = await readToken(stdin);
      const pds = new Pds(args.pds, { fetch });
      await publish(pds, { did: args.did, token, records, report: say });
      say(`published ${records.find(({ kind }) => kind === "body").key}`);
    } else {
      const out = resolve(args.out);
      await requireNew(out);
      await lstat(dirname(out)); // A missing parent fails before any request.
      const pds = new Pds(args.pds, { fetch, signal: AbortSignal.timeout(PULL_MS) });
      if (args.state) {
        const { resume } = await import("./resume.mjs");
        const result = await resume(pds, args, out, requireNew);
        if (!result.done) {
          say(`paused at reported revision ${result.rev}, rerun with the same options`);
          return 3;
        }
        say(`pulled ${result.count} claims at reported revision ${result.rev}`);
        return 0;
      }
      const { files, commit } = await pull(pds, args);
      await writeNew(out, files);
      say(`pulled ${files.size} claims at reported revision ${commit.rev}`);
    }
    return 0;
  } catch (error) {
    if (error instanceof Usage) {
      stderr.write(`error: ${error.message}\n${USAGE}\n`);
      return 2;
    }
    // Any other error may quote an input, so print only its name and code.
    const known = error instanceof Refusal;
    stderr.write(
      `error: ${known ? error.message : `${error?.name} ${error?.code ?? ""}`.trim()}\n`,
    );
    return 1;
  }
}
