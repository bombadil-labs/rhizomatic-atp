// Synthetic only: a fake PDS on loopback. The injected fetch maps the pinned HTTPS origin to it,
// so statuses, redirects and body streams are real. `npm test` runs this file with node --test.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { localSigner } from "rhizomatic/algebra";
import { signAssertion } from "rhizomatic/assertion";
import { COLLECTION, MAX_BLOB, MAX_INLINE, prepareJsonRecord } from "rhizomatic/at";
import { encodeFile, exportClaim, readFile as members } from "rhizomatic/file";
import { run } from "../command.mjs";
import { strictJson } from "../pds.mjs";

const ORIGIN = "https://pds.test";
const DID = "did:example:x";
const TOKEN = "aaaa.SECRET.cccc";
// The published RFC 8032 test key that signs the chapter 16 and 17 vectors.
const SEED = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex");
const SIGNER = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const HEAD = { cid: `bafyrei${"a".repeat(52)}`, rev: "3jzfcijpj2z2b" };

const at = (path) => new URL(path, import.meta.url);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const CLAIM = new Uint8Array(await readFile(at("claim.cbor")));
const [PROOF, BODY] = members(CLAIM).members;
const REF = sha(BODY);

/** Chapter 17 vectors §5: body A with its Bool replaced by `count` x octets of Text. */
function textBody(header, count) {
  const cut = BODY.length - 4;
  const head = Buffer.from(`8202${header}`, "hex");
  return new Uint8Array(
    Buffer.concat([BODY.subarray(0, cut), head, Buffer.alloc(count, "x"), BODY.subarray(-1)]),
  );
}
const claimOf = (body) => exportClaim(body, [signAssertion(body, "author", SEED).proof]).bytes;
const LARGE = textBody("797fb1", 32_689);

let server;
let port;
let dir;
let pds;

const json = (status, value) => ({ status, type: "application/json", body: JSON.stringify(value) });
const missing = json(400, { error: "RecordNotFound", message: TOKEN });

/** Holds records as AT JSON text. `on[method]` may replace an answer; it gets the default one. */
function fakePds() {
  const state = { records: new Map(), blobs: new Map(), requests: [], on: {}, pageSize: 1 };
  state.hold = (member) => {
    const { key, cid, json: value, blob } = prepareJsonRecord(member);
    state.records.set(key, { cid, value: Buffer.from(value).toString() });
    if (blob) state.blobs.set(blob.cid, Buffer.from(blob.bytes));
  };
  const reply = (key, { cid, value }) =>
    `{"uri":"at://${DID}/${COLLECTION}/${key}","cid":"${cid}","value":${value}}`;
  state.answers = {
    getLatestCommit: () => json(200, HEAD),
    listRecords: (query) => {
      const keys = [...state.records.keys()].sort().reverse();
      const start = query.has("cursor") ? keys.indexOf(query.get("cursor")) + 1 : 0;
      const page = keys.slice(start, start + state.pageSize);
      const rows = page.map((key) => reply(key, state.records.get(key))).join();
      const cursor = page.length ? `,"cursor":"${page.at(-1)}"` : "";
      return { ...json(200), body: `{"records":[${rows}]${cursor}}` };
    },
    getRecord: (query) => {
      const key = query.get("rkey");
      const record = state.records.get(key);
      return record ? { ...json(200), body: reply(key, record) } : missing;
    },
    getBlob: (query) => {
      const body = state.blobs.get(query.get("cid"));
      return body ? { status: 200, type: "application/octet-stream", body } : missing;
    },
    uploadBlob: (_query, body) => {
      const { blob } = prepareJsonRecord(new Uint8Array(body));
      state.blobs.set(blob.cid, body);
      const ref = { $link: blob.cid };
      const mimeType = "application/octet-stream";
      return json(200, { blob: { $type: "blob", ref, mimeType, size: body.length } });
    },
    createRecord: (_query, body) => {
      const input = JSON.parse(body);
      if (state.records.has(input.rkey)) return json(500, { error: TOKEN });
      const member = input.record.data
        ? Buffer.from(input.record.data.$bytes, "base64")
        : state.blobs.get(input.record.blob.ref.$link);
      state.hold(new Uint8Array(member));
      const { cid } = state.records.get(input.rkey);
      return json(200, { uri: `at://${input.repo}/${input.collection}/${input.rkey}`, cid });
    },
  };
  return state;
}

before(async () => {
  server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://x");
    const method = url.pathname.split(".").at(-1);
    const body = Buffer.concat(await request.toArray());
    pds.requests.push({ method, authorization: request.headers.authorization });
    const usual = () => pds.answers[method](url.searchParams, body);
    const answer = pds.on[method] ? pds.on[method](usual, url.searchParams) : usual();
    if (answer === null) return request.socket.destroy();
    const headers = { "content-type": answer.type, ...answer.headers };
    response.writeHead(answer.status, headers).end(answer.body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  port = server.address().port;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  pds = fakePds();
  dir = await mkdtemp(join(tmpdir(), "gen2-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const localFetch = (url, init) => {
  assert.ok(url.startsWith(`${ORIGIN}/xrpc/`));
  return fetch(url.replace(ORIGIN, `http://127.0.0.1:${port}`), init);
};

async function cli(argv, stdin = "") {
  let out = "";
  let err = "";
  const code = await run(argv, {
    stdin: Readable.from([Buffer.from(stdin)]),
    stdout: { write: (text) => (out += text) },
    stderr: { write: (text) => (err += text) },
    fetch: localFetch,
  });
  assert.ok(!(out + err).includes("SECRET"), "no output holds the token or server text");
  return { code, out, err };
}
const common = ["--pds", ORIGIN, "--did", DID, "--signer", SIGNER];
async function publish(file, { token = `${TOKEN}\n`, options = common } = {}) {
  const path = join(dir, "in.cbor");
  await writeFile(path, file);
  return cli(["publish", ...options, "--file", path, "--cleared"], token);
}
const pull = () => cli(["pull", ...common, "--out", join(dir, "out")]);
async function refusesPull(pattern) {
  const result = await pull();
  assert.equal(result.code, 1, result.out);
  assert.match(result.err, pattern);
  assert.deepEqual(
    (await readdir(dir)).filter((name) => name.startsWith("out")),
    [],
  );
}
const writes = () => pds.requests.filter(({ method }) => /upload|create/.test(method));

test("the Lexicon is the chapter 17 file and matches the package", async () => {
  const bytes = await readFile(at("../lexicon/pub.rhizomatic.object2p1.json"));
  assert.equal(sha(bytes), "d68f4caaccc3447ab125ed2041b2618a8c919daf3239e389c31b4650abef9856");
  const lexicon = JSON.parse(bytes);
  assert.equal(lexicon.id, COLLECTION);
  const { data, blob } = lexicon.defs.main.record.properties;
  assert.deepEqual([data.maxLength, blob.maxSize], [MAX_INLINE, MAX_BLOB]);
});

test("the vector claim is published at the vector keys and CIDs, then pulled byte for byte", async () => {
  const sent = await publish(CLAIM);
  assert.equal(sent.code, 0, sent.err);
  assert.deepEqual(Object.fromEntries([...pds.records].map(([key, { cid }]) => [key, cid])), {
    e37208280cc02adb1b4aa5bb87ed817ea8e0b5ca18a2f5e8f42c897c36502655:
      "bafyreibkvuqtzrbzg2ekuq55vh6c2qj2tbw76vm2x37bwybwqcxec6icuy",
    a7a26f6c2598ada039677ab7a46f0a36f0f844d47a18fefc08f229c4d27592ff:
      "bafyreidojqf3wujja6lzgylce6jewavrlbk5vwxphqeb5mvyopsfdv7zku",
  });
  for (const { method, authorization } of pds.requests) {
    assert.equal(authorization, method === "createRecord" ? `Bearer ${TOKEN}` : undefined);
  }
  const got = await pull();
  assert.equal(got.code, 0, got.err);
  assert.deepEqual(await readdir(join(dir, "out")), [`${REF}.cbor`]);
  assert.deepEqual(new Uint8Array(await readFile(join(dir, "out", `${REF}.cbor`))), CLAIM);
});

test("blob claims round trip at both ends of the blob range, beside an inline claim", async () => {
  assert.equal(
    sha(claimOf(LARGE)),
    "efefd01f95eea03ad881faac4d77c0425f3ab9228ff65e4f1beb4c867ff2d583",
  );
  const maximum = claimOf(textBody("7a007fffae", 8_388_526));
  const files = [CLAIM, claimOf(LARGE), maximum];
  for (const file of files) {
    const sent = await publish(file);
    assert.equal(sent.code, 0, sent.err);
  }
  assert.equal(pds.blobs.size, 2);
  const got = await pull();
  assert.equal(got.code, 0, got.err);
  const names = await readdir(join(dir, "out"));
  const pulled = await Promise.all(
    names.map(async (n) => sha(await readFile(join(dir, "out", n)))),
  );
  assert.deepEqual(pulled.sort(), files.map(sha).sort());
});

test("the executable reports usage instead of silently succeeding", () => {
  for (const command of ["publish", "pull"]) {
    const result = spawnSync(process.execPath, [fileURLToPath(at("../cli.mjs")), command], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /usage:/);
  }
});

test("arguments must be explicit and exact, and refusals make no request", async () => {
  const path = join(dir, "in.cbor");
  await writeFile(path, CLAIM);
  const swap = (name, value) => common.map((v, i) => (common[i - 1] === name ? value : v));
  const file = ["--file", path];
  const cases = [
    ["publish", ...common, ...file],
    ["publish", ...common, ...file, "--cleared", `--token=${TOKEN}`],
    ["publish", ...common, ...common, ...file, "--cleared"],
    ["pull", ...common, "--out", join(dir, "out"), "--cleared"],
    ["pull", ...common],
    ["other", ...common],
    ...[
      "http://pds.test",
      `${ORIGIN}/`,
      `${ORIGIN}/x`,
      "https://a:b@pds.test",
      "HTTPS://pds.test",
    ].map((origin) => ["publish", ...swap("--pds", origin), ...file, "--cleared"]),
    ["publish", ...swap("--did", "alice.test"), ...file, "--cleared"],
    ["publish", ...swap("--signer", SIGNER.toUpperCase()), ...file, "--cleared"],
  ];
  for (const argv of cases) assert.equal((await cli(argv, TOKEN)).code, 2, argv.join(" "));
  for (const token of ["", "SECRET", `${TOKEN} ${TOKEN}`, `${TOKEN}\n\n`, "a".repeat(9_000)]) {
    assert.equal((await publish(CLAIM, { token })).code, 1);
  }
  assert.deepEqual(pds.requests, []);
});

test("publish refuses any file but one exact claim by the expected signer", async () => {
  const other = signAssertion(BODY, "co-sign", Buffer.alloc(32, 7)).proof;
  const wrongProof = signAssertion(LARGE, "author", SEED).proof;
  const forged = Uint8Array.from(PROOF);
  forged[forged.length - 40] ^= 1;
  const over = claimOf(textBody("7a007fffaf", 8_388_527));
  const files = [
    encodeFile([BODY]).bytes,
    encodeFile([PROOF]).bytes,
    exportClaim(BODY, [PROOF, other]).bytes,
    encodeFile([BODY, other]).bytes,
    encodeFile([BODY, wrongProof]).bytes,
    encodeFile([BODY, forged]).bytes,
    BODY,
    CLAIM.subarray(0, -1),
    over,
  ];
  for (const file of files) assert.equal((await publish(file)).code, 1);
  const options = common.map((v) => (v === SIGNER ? "0".repeat(64) : v));
  assert.match((await publish(CLAIM, { options })).err, /expected signer/);
  assert.deepEqual(pds.requests, []);
});

test("a lost acknowledgment and an occupied key both resolve by an exact read", async () => {
  const file = claimOf(LARGE);
  pds.on.createRecord = (usual) => (usual(), null);
  const lost = await publish(file);
  assert.equal(lost.code, 0, lost.err);
  assert.equal(lost.out.match(/recovered/g).length, 2);
  delete pds.on.createRecord;
  // The record stays but its blob is gone: the same bytes are uploaded and read again.
  pds.blobs.clear();
  const again = await publish(file);
  assert.equal(again.code, 0, again.err);
  assert.equal(pds.records.size, 2);
});

test("a different occupant, a missing record and an unusable reply stay unresolved", async () => {
  const { key } = prepareJsonRecord(PROOF);
  const { cid, json: value } = prepareJsonRecord(LARGE);
  pds.records.set(key, { cid, value: Buffer.from(value).toString() });
  const taken = await publish(CLAIM);
  assert.equal(taken.code, 1);
  assert.match(taken.err, /unresolved: .*HTTP 500; .*different record/);
  assert.equal(pds.records.get(key).cid, cid);
  assert.equal(pds.records.size, 1);

  pds = fakePds();
  pds.on.createRecord = () => json(503, {});
  assert.match((await publish(CLAIM)).err, /unresolved: .*HTTP 503; .*getRecord answered HTTP 400/);
  assert.equal(writes().length, 1, "no second write follows an unresolved one");

  pds = fakePds();
  pds.on.getRecord = (usual) => {
    const answer = usual();
    return { ...answer, body: answer.body.replace("{", '{"extra":1,') };
  };
  assert.match((await publish(CLAIM)).err, /reply is not usable/);
});

test("a false acknowledgment is refused", async () => {
  pds.on.createRecord = (usual) => {
    const answer = usual();
    return { ...answer, body: answer.body.replace(DID, "did:example:y") };
  };
  assert.match((await publish(CLAIM)).err, /acknowledged a different record/);
});

test("a changed blob descriptor stops every record write", async () => {
  pds.on.uploadBlob = (usual) => {
    const answer = usual();
    return { ...answer, body: answer.body.replace("octet-stream", "dicom") };
  };
  const result = await publish(claimOf(LARGE));
  assert.equal(result.code, 1);
  assert.match(result.err, /different blob descriptor/);
  assert.deepEqual(
    writes().map(({ method }) => method),
    ["uploadBlob"],
  );
});

test("redirects are not followed, for writes or reads", async () => {
  const redirect = () => ({
    ...json(307),
    headers: { location: `http://127.0.0.1:${port}/x.stolen` },
  });
  pds.on.createRecord = redirect;
  assert.match((await publish(CLAIM)).err, /HTTP 307/);
  pds.on = { listRecords: redirect };
  await refusesPull(/HTTP 307/);
  assert.ok(!pds.requests.some(({ method }) => method === "stolen"));
});

test("pull refuses an incomplete, unpaired, foreign or empty collection", async () => {
  await refusesPull(/no records/);
  pds.hold(BODY);
  await refusesPull(/exactly one assertion and one author proof/);
  pds.hold(PROOF);
  pds.hold(signAssertion(LARGE, "author", SEED).proof);
  await refusesPull(/exactly one assertion and one author proof/);

  pds = fakePds();
  for (const member of [BODY, PROOF]) pds.hold(member);
  pds.hold(signAssertion(BODY, "co-sign", Buffer.alloc(32, 7)).proof);
  await refusesPull(/exactly one/);

  pds = fakePds();
  pds.hold(BODY);
  pds.hold(signAssertion(BODY, "co-sign", Buffer.alloc(32, 7)).proof);
  await refusesPull(/signer is not the author/);

  pds = fakePds();
  for (const member of [BODY, PROOF]) pds.hold(member);
  // A chapter 05 Text value: a valid member that is no part of a claim.
  pds.hold(
    new Uint8Array(
      Buffer.from("85707268697a6f6d617469632e76616c75650269707265766965772e31026178", "hex"),
    ),
  );
  await refusesPull(/neither an assertion nor a proof/);
});

test("a shared DID yields only the selected author's claims after every group verifies", async () => {
  const seed = Buffer.alloc(32, 7);
  const author = Buffer.from(localSigner(seed).key);
  const body = Buffer.from(BODY);
  author.copy(body, body.indexOf(Buffer.from(SIGNER, "hex")));
  const proof = signAssertion(body, "author", seed).proof;
  pds.hold(proof);
  pds.hold(body);
  await refusesPull(/no claim from the expected signer/);
  pds.hold(BODY);
  pds.hold(PROOF);
  assert.equal((await pull()).code, 0);
  assert.deepEqual(await readdir(join(dir, "out")), [REF + ".cbor"]);
  const second = join(dir, "second");
  const options = common.map((v) => (v === SIGNER ? author.toString("hex") : v));
  assert.equal((await cli(["pull", ...options, "--out", second])).code, 0);
  assert.deepEqual(await readdir(second), [sha(body) + ".cbor"]);
  await rm(join(dir, "out"), { recursive: true });
  pds.records.delete(sha(proof));
  await refusesPull(/exactly one/);
  proof[proof.length - 40] ^= 1;
  pds.hold(proof);
  await refusesPull(/did not verify/);
});

test("pull refuses a repository that changes and a commit that is malformed", async () => {
  for (const member of [BODY, PROOF]) pds.hold(member);
  let calls = 0;
  pds.on.getLatestCommit = () => json(200, calls++ ? { ...HEAD, rev: "3jzfcijpj2z2c" } : HEAD);
  await refusesPull(/changed during the pull/);
  calls = 0;
  const cid = prepareJsonRecord(BODY).cid;
  pds.on.getLatestCommit = () => json(200, calls++ ? { ...HEAD, cid } : HEAD);
  await refusesPull(/changed during the pull/);
  pds.on.getLatestCommit = () => json(200, { ...HEAD, rev: "new" });
  await refusesPull(/invalid commit/);
});

test("pull stops at the record limit before retrieving members", async () => {
  let count = 0;
  pds.on.listRecords = () => {
    const records = Array.from({ length: 100 }, () => ({
      uri: `at://${DID}/${COLLECTION}/${sha(String(count++))}`,
      cid: HEAD.cid,
    }));
    return json(200, { records, cursor: String(count) });
  };
  await refusesPull(/more than 2000 records/);
  assert.ok(!pds.requests.some(({ method }) => method === "getRecord"));
});

test("pull refuses hostile lists", async () => {
  for (const member of [BODY, PROOF]) pds.hold(member);
  const row = { uri: `at://${DID}/${COLLECTION}/${REF}`, cid: pds.records.get(REF).cid };
  const lists = [
    [{ records: [row, row] }, /repeats a key/],
    [{ records: [{ ...row, uri: row.uri.replace(DID, "did:example:y") }] }, /invalid entry/],
    [{ records: [{ ...row, uri: `at://${DID}/${COLLECTION}/../${REF}` }] }, /invalid entry/],
    [{ records: [{ ...row, uri: row.uri.toUpperCase() }] }, /invalid entry/],
    [{ records: [null] }, /invalid entry/],
    [{ records: [], cursor: "same" }, /repeats a cursor/],
    [{ records: [], cursor: 1 }, /invalid cursor/],
    [{ records: Array(101).fill(row) }, /list is invalid/],
    [{}, /list is invalid/],
    [{ records: [{ ...row, cid: HEAD.cid }] }, /different record/],
  ];
  for (const [value, pattern] of lists) {
    pds.on.listRecords = () => json(200, value);
    await refusesPull(pattern);
  }
  let page = 0;
  pds.on.listRecords = () => json(200, { records: [], cursor: String((page += 1)) });
  await refusesPull(/within 64 pages/);
  assert.equal(page, 64);
  pds.on.listRecords = () => ({ ...json(200), body: '{"records":[],"\\u0072ecords":[]}' });
  await refusesPull(/invalid JSON/);
  pds.on.listRecords = () => ({ ...json(200), body: " ".repeat(8_388_609) });
  await refusesPull(/more than 8388608 octets/);
  pds.on.listRecords = () => ({ ...json(200, { records: [] }), type: "text/html" });
  await refusesPull(/media type/);
});

test("pull refuses altered records and blobs", async () => {
  for (const member of [LARGE, signAssertion(LARGE, "author", SEED).proof]) pds.hold(member);
  const [[cid, blob]] = pds.blobs;
  pds.blobs.set(cid, blob.subarray(1));
  await refusesPull(/blob-mismatch/);
  pds.blobs.set(cid, Buffer.concat([blob, Buffer.from("x")]));
  await refusesPull(/more than 32769 octets/);
  pds.blobs.clear();
  await refusesPull(/getBlob answered HTTP 400/);
  pds.blobs.set(cid, blob);
  pds.on.getRecord = (usual) => {
    const answer = usual();
    return { ...answer, body: answer.body.replace('"value":{', '"value":{"extra":1,') };
  };
  await refusesPull(/invalid-record/);
});

test("pull never writes into an existing path", async () => {
  await mkdir(join(dir, "out"));
  const { code, err } = await pull();
  assert.equal(code, 1);
  assert.match(err, /already exists/);
  assert.deepEqual(pds.requests, []);
  assert.deepEqual(await readdir(join(dir, "out")), []);
  assert.equal((await cli(["pull", ...common, "--out", join(dir, "no", "out")])).code, 1);
  assert.ok(!existsSync(join(dir, "no")));
});

test("control JSON has no repeated name at any depth", () => {
  const parse = (text) => strictJson(Buffer.from(text));
  assert.deepEqual(parse('{"a":{"a":"{\\"a\\":"},"b":[{"a":1},{"a":2}]}').b.length, 2);
  for (const text of [
    '{"size":32769.0}',
    '{"size":32769e0}',
    '{"a":1,"a":2}',
    '{"b":[{"a":1,"\\u0061":2}]}',
    "\ufeff{}",
    "{} {}",
  ]) {
    assert.throws(() => parse(text));
  }
  assert.throws(() => strictJson(Uint8Array.of(0x22, 0xff, 0x22)));
});

const resume = (steps = 2000, out = "out", options = common) =>
  cli([
    "pull",
    ...options,
    "--state",
    join(dir, "state"),
    "--out",
    join(dir, out),
    "--steps",
    String(steps),
  ]);
function hold(body) {
  const proof = signAssertion(body, "author", SEED).proof;
  pds.hold(body);
  pds.hold(proof);
  return sha(proof);
}

test("one step per restart preserves pages, split pairs and partial output", async () => {
  hold(BODY);
  hold(LARGE);
  let result;
  for (let i = 0; i < 20; i++) {
    result = await resume(1);
    if (result.code !== 3) break;
    assert.ok(!existsSync(join(dir, "out")));
  }
  assert.equal(result.code, 0, result.err);
  assert.equal(pds.requests.filter((r) => r.method === "getRecord").length, 4);
  assert.deepEqual(await readFile(join(dir, "out", REF + ".cbor")), Buffer.from(CLAIM));
  assert.deepEqual(
    await readFile(join(dir, "out", sha(LARGE) + ".cbor")),
    Buffer.from(claimOf(LARGE)),
  );
});

test("a feed over 2000 records survives a lost response and a bounded pause", async () => {
  pds.pageSize = 100;
  const expected = new Set();
  for (let i = 0; i < 1001; i++) {
    const body = Buffer.from(textBody("64", 4));
    body.write(String(i).padStart(4, "0"), body.length - 5);
    hold(body);
    expected.add(sha(body) + ".cbor");
  }
  let calls = 0;
  pds.on.getRecord = (usual) => (++calls === 1000 ? null : usual());
  const interrupted = await resume();
  assert.equal(interrupted.code, 1, interrupted.err);
  assert.match(interrupted.err, /getRecord did not complete/);
  assert.ok(!existsSync(join(dir, "out")));
  const paused = await resume();
  assert.equal(paused.code, 3, paused.err);
  assert.ok(!existsSync(join(dir, "out")));
  const result = await resume();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(new Set(await readdir(join(dir, "out"))), expected);
  assert.equal(calls, 2003);
});

test("a changed listing reuses matching CIDs, excludes deletions and keeps the earlier export", async () => {
  hold(BODY);
  const largeProof = hold(LARGE);
  assert.equal((await resume()).code, 0);
  const first = join(dir, "out");
  assert.equal((await readdir(first)).length, 2);
  pds.requests = [];
  for (const key of [sha(LARGE), largeProof]) pds.records.delete(key);
  const newer = { cid: prepareJsonRecord(LARGE).cid, rev: "3jzfcijpj2z2c" };
  pds.on.getLatestCommit = () => json(200, newer);
  const second = await resume(2000, "next");
  assert.equal(second.code, 0, second.err);
  assert.deepEqual(await readdir(join(dir, "next")), [REF + ".cbor"]);
  assert.equal((await readdir(first)).length, 2);
  assert.ok(!pds.requests.some((r) => r.method === "getRecord" || r.method === "getBlob"));
  pds.on.getLatestCommit = () => json(200, HEAD);
  assert.match((await resume(2000, "third")).err, /older/);
  pds.on.getLatestCommit = () => json(200, { ...newer, cid: HEAD.cid });
  assert.match((await resume(2000, "third")).err, /conflicting/);
  pds.on.getLatestCommit = () => json(200, newer);
  assert.match((await resume(2000, "third")).err, /conflicting/);
  assert.ok(!existsSync(join(dir, "third")));
});

test("a head change at publication cannot leak a partial or combine two listings", async () => {
  hold(BODY);
  let newer = false;
  const changed = { cid: prepareJsonRecord(LARGE).cid, rev: "3jzfcijpj2z2c" };
  pds.on.getLatestCommit = () => json(200, newer ? changed : HEAD);
  pds.on.getRecord = (usual) => {
    newer = true;
    return usual();
  };
  assert.match((await resume()).err, /changed during/);
  assert.ok(!existsSync(join(dir, "out")));
  pds.records.clear();
  hold(LARGE);
  const retry = await resume();
  assert.equal(retry.code, 0, retry.err);
  assert.deepEqual(await readdir(join(dir, "out")), [sha(LARGE) + ".cbor"]);
});

test("a checkpoint binds the origin, DID and author before making requests", async () => {
  hold(BODY);
  assert.equal((await resume(1)).code, 3);
  pds.requests = [];
  for (const [v, r] of [
    [SIGNER, "0".repeat(64)],
    [DID, "did:example:y"],
    [ORIGIN, "https://other.test"],
  ]) {
    assert.match(
      (
        await resume(
          10,
          "out",
          common.map((x) => (x === v ? r : x)),
        )
      ).err,
      /different subscription/,
    );
  }
  for (const n of [0, 2001, "2e1"]) assert.equal((await resume(n)).code, 2);
  assert.deepEqual(pds.requests, []);
  assert.equal((await resume()).code, 0);
});

test("a failed page rolls back the whole page without skipping a claim", async () => {
  hold(BODY);
  pds.pageSize = 2;
  pds.on.listRecords = (usual) => {
    const { records } = JSON.parse(usual().body);
    return json(200, { records: [records[0], records[0]] });
  };
  assert.match((await resume()).err, /repeats a key/);
  assert.ok(!existsSync(join(dir, "out")));
  delete pds.on.listRecords;
  assert.equal((await resume()).code, 0);
});

test("a repeated cursor across restarts is refused and long runs of empty pages pause", async () => {
  let n = 0;
  pds.on.listRecords = () => json(200, { records: [], cursor: String((n++ % 64) + 1) });
  assert.equal((await resume()).code, 3);
  assert.match((await resume()).err, /repeats a cursor/);
  assert.ok(!existsSync(join(dir, "out")));
});

test("a suspended pull rejects broken proofs even for other authors", async () => {
  hold(BODY);
  const seed = Buffer.alloc(32, 7);
  const body = Buffer.from(BODY);
  Buffer.from(localSigner(seed).key).copy(body, body.indexOf(Buffer.from(SIGNER, "hex")));
  const proof = signAssertion(body, "author", seed).proof;
  proof[proof.length - 40] ^= 1;
  pds.hold(body);
  pds.hold(proof);
  assert.equal((await resume(2)).code, 3);
  assert.match((await resume()).err, /did not verify/);
  assert.ok(!existsSync(join(dir, "out")));
});

test("a moving head leaves at most one unfinished export", async () => {
  hold(BODY);
  hold(LARGE);
  const stages = async () =>
    (await readdir(join(dir, "state"))).filter((n) => n.startsWith("partial-"));
  let n = 0;
  pds.on.getLatestCommit = () =>
    json(200, { ...HEAD, rev: "3jzfcijpj2z2" + "bcdef"[Math.ceil(n++ / 2)] });
  for (let i = 0; i < 4; i++) {
    assert.match((await resume()).err, /changed during/);
    assert.ok((await stages()).length <= 1);
  }
  pds.on.getLatestCommit = () => json(200, { ...HEAD, rev: "3jzfcijpj2z2f" });
  assert.equal((await resume()).code, 0);
  assert.deepEqual(await stages(), []);
});

test("removing 100 small claims fits in a single refresh", async () => {
  pds.pageSize = 100;
  for (let i = 0; i < 100; i++) hold(textBody("78" + (i + 24).toString(16), i + 24));
  assert.equal((await resume()).code, 0);
  pds.records.clear();
  hold(BODY);
  pds.on.getLatestCommit = () => json(200, { ...HEAD, rev: "3jzfcijpj2z2c" });
  assert.equal((await resume(2000, "next")).code, 0);
  assert.deepEqual(await readdir(join(dir, "next")), [REF + ".cbor"]);
});

test("a second proof is refused as a claim error", async () => {
  hold(BODY);
  pds.hold(signAssertion(BODY, "co-sign", Buffer.alloc(32, 7)).proof);
  assert.match((await resume()).err, /exactly one assertion/);
});
