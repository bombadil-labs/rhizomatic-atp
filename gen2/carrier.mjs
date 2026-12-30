// Signed claims as AT records: rhizomatic spec/alg2/17-at-records.md.

import {
  COLLECTION,
  inspectJsonDelivery,
  MAX_BLOB,
  MAX_REPLY,
  prepareJsonRecord,
  readRecordReply,
} from "rhizomatic/at";
import { exportClaim, inspectFile } from "rhizomatic/file";
import { Refusal } from "./pds.mjs";

const PAGE = 100;
export const MAX_PAGES = 64;
const MAX_PAGE_OCTETS = 8_388_608;
export const MAX_RECORDS = 2_000;
export const MAX_MEMBER_OCTETS = 134_217_728;
/** One blob body, its 167-octet proof and the file framing, with room to spare. */
export const MAX_FILE = MAX_BLOB + 1_024;

const MIME = "application/octet-stream";
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const isCid = (cid) => typeof cid === "string" && /^bafyrei[a-z2-7]{51}[aeimquy4]$/.test(cid);
const isKey = (text) => /^[0-9a-f]{64}$/.test(text);
const uriOf = (did, key) => `at://${did}/${COLLECTION}/${key}`;

/** The exact claim file of one assertion and its author's proof by the named author. */
export function claimFile(members) {
  const body = members.find(({ outcome }) => outcome.kind === "body");
  const proof = members.find(({ outcome }) => outcome.kind === "proof");
  if (members.length !== 2 || !body || !proof) {
    throw new Refusal("a claim needs exactly one assertion and one author proof");
  }
  const author = hex(body.outcome.body.author);
  if (hex(proof.outcome.signer) !== author) {
    throw new Refusal("the proof signer is not the author");
  }
  const file = exportClaim(body.bytes, [proof.bytes]);
  if (!file.ok) throw new Refusal(`a claim did not verify: ${file.reason}`);
  return { bytes: file.bytes, author };
}

/** Reads and checks one member at its exact location. Success needs the record and any blob. */
export async function readMember(pds, did, key, cid) {
  const reply = await pds.get(
    "com.atproto.repo.getRecord",
    { repo: did, collection: COLLECTION, rkey: key },
    { max: MAX_REPLY },
  );
  const read = readRecordReply(did, key, reply);
  if (!read.ok) throw new Refusal(`record ${key}: the reply is not usable`);
  if (read.delivery.cid !== cid) throw new Refusal(`record ${key}: a different record is there`);
  let result = inspectJsonDelivery(read.delivery);
  if (!result.ok && result.reason === "blob-unavailable") {
    // This refusal comes after the strict record check, so the descriptor has its exact shape.
    const { blob } = JSON.parse(Buffer.from(read.delivery.record).toString());
    const bytes = await pds.get(
      "com.atproto.sync.getBlob",
      { did, cid: blob.ref.$link },
      { max: blob.size, type: MIME },
    );
    result = inspectJsonDelivery({ ...read.delivery, blob: bytes });
  }
  if (!result.ok) throw new Refusal(`record ${key}: ${result.reason}`);
  return { bytes: result.member, outcome: result.outcome };
}

/** The commit the PDS reports. An unhosted DID fails here, so no read goes to another service. */
export async function latestCommit(pds, did) {
  const { cid, rev } = await pds.getJson("com.atproto.sync.getLatestCommit", { did });
  if (!isCid(cid) || typeof rev !== "string" || !/^[2-7a-j][2-7a-z]{12}$/.test(rev)) {
    throw new Refusal("com.atproto.sync.getLatestCommit answered with an invalid commit");
  }
  return { cid, rev };
}

/** Checks a claim file and prepares its records. No network. */
export function prepareClaim(file, signer) {
  const read = inspectFile(file);
  if (!read.ok) throw new Refusal(`not a claim file: ${read.reason}`);
  const claim = claimFile(read.members);
  if (claim.author !== signer) throw new Refusal("a claim is not from the expected signer");
  if (Buffer.compare(claim.bytes, file) !== 0) {
    throw new Refusal("the file is not the exact claim export");
  }
  return read.members.map(({ bytes, outcome }) => {
    const record = prepareJsonRecord(bytes);
    if (!record.ok) throw new Refusal(`the ${outcome.kind} does not fit this carrier`);
    return { ...record, bytes, kind: outcome.kind };
  });
}

async function uploadBlob(pds, token, { blob }) {
  const { blob: got } = await pds.post("com.atproto.repo.uploadBlob", token, MIME, blob.bytes);
  const exact =
    typeof got === "object" &&
    got !== null &&
    Object.keys(got).length === 4 &&
    got.$type === "blob" &&
    typeof got.ref === "object" &&
    got.ref !== null &&
    Object.keys(got.ref).length === 1 &&
    got.ref.$link === blob.cid &&
    got.mimeType === MIME &&
    got.size === blob.bytes.length;
  if (!exact) throw new Refusal("the PDS returned a different blob descriptor");
}

/**
 * Create-only delivery. A member counts as delivered only after an exact read of its record and
 * blob, so an occupied key or a lost acknowledgment resolves the same way.
 */
export async function publish(pds, { did, token, records, report }) {
  await latestCommit(pds, did);
  // Every blob comes before every record: a blob the PDS will not carry stops new records.
  let blobFailure;
  for (const record of records) {
    if (record.blob === null) continue;
    try {
      await uploadBlob(pds, token, record);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      blobFailure = error;
    }
  }
  for (const record of records) {
    const { key, cid, kind } = record;
    let failure = blobFailure;
    if (failure === undefined) {
      const body =
        `{"repo":${JSON.stringify(did)},"collection":"${COLLECTION}","rkey":"${key}",` +
        `"record":${Buffer.from(record.json).toString()}}`;
      let answer;
      try {
        answer = await pds.post(
          "com.atproto.repo.createRecord",
          token,
          "application/json",
          Buffer.from(body),
        );
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        failure = error;
      }
      if (answer && (answer.uri !== uriOf(did, key) || answer.cid !== cid)) {
        throw new Refusal(`${kind} ${key}: the PDS acknowledged a different record`);
      }
    }
    try {
      const observed = await readMember(pds, did, key, cid);
      if (Buffer.compare(observed.bytes, record.bytes) !== 0) throw new Refusal("member conflict");
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const cause = failure ? `${failure.message}; ` : "";
      throw new Refusal(`${kind} ${key} is unresolved: ${cause}${error.message}`);
    }
    report(`${failure ? "recovered" : "created"} ${kind} ${key}`);
  }
}

export async function listPage(pds, did, cursor) {
  const answer = await pds.getJson(
    "com.atproto.repo.listRecords",
    {
      repo: did,
      collection: COLLECTION,
      limit: PAGE,
      ...(cursor == null ? {} : { cursor }),
    },
    { max: MAX_PAGE_OCTETS },
  );
  if (!Array.isArray(answer.records) || answer.records.length > PAGE) {
    throw new Refusal("the record list is invalid");
  }
  const records = answer.records.map((entry) => {
    const uri = entry?.uri;
    const key = typeof uri === "string" ? uri.slice(-64) : "";
    if (!isKey(key) || uri !== uriOf(did, key) || !isCid(entry.cid)) {
      throw new Refusal("the record list has an invalid entry");
    }
    return { key, cid: entry.cid };
  });
  const next = answer.cursor;
  if (
    next !== undefined &&
    (typeof next !== "string" || next.length === 0 || next.length > 1_024)
  ) {
    throw new Refusal("the record list has an invalid cursor");
  }
  return { records, next };
}

/** The keys and CIDs the collection lists, within fixed bounds. */
async function listRecords(pds, did) {
  const listed = new Map();
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { records, next } = await listPage(pds, did, cursor);
    for (const { key, cid } of records) {
      if (listed.has(key)) throw new Refusal("the record list repeats a key");
      if (listed.size === MAX_RECORDS) throw new Refusal(`more than ${MAX_RECORDS} records`);
      listed.set(key, cid);
    }
    if (next === undefined) return listed;
    cursor = next;
    if (cursors.has(cursor)) throw new Refusal("the record list repeats a cursor");
    cursors.add(cursor);
  }
  throw new Refusal(`the record list did not end within ${MAX_PAGES} pages`);
}

/** Every listed member as claim files by body Ref, or a refusal of the whole pull. */
export async function pull(pds, { did, signer }) {
  const before = await latestCommit(pds, did);
  const groups = new Map();
  let octets = 0;
  for (const [key, cid] of await listRecords(pds, did)) {
    const member = await readMember(pds, did, key, cid);
    octets += member.bytes.length;
    if (octets > MAX_MEMBER_OCTETS) {
      throw new Refusal(`more than ${MAX_MEMBER_OCTETS} octets of members`);
    }
    const { kind, ref } = member.outcome;
    if (kind !== "body" && kind !== "proof") {
      throw new Refusal(`record ${key} is neither an assertion nor a proof`);
    }
    const name = hex(ref);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(member);
  }
  const after = await latestCommit(pds, did);
  if (after.cid !== before.cid || after.rev !== before.rev) {
    throw new Refusal("the repository changed during the pull");
  }
  if (groups.size === 0) throw new Refusal("the PDS lists no records in this collection");
  const files = new Map();
  for (const [ref, members] of groups) {
    try {
      // Check other authors too. An incomplete group invalidates the entire observation.
      const claim = claimFile(members);
      if (claim.author === signer) files.set(ref, claim.bytes);
    } catch (error) {
      if (error instanceof Refusal) throw new Refusal(`claim ${ref}: ${error.message}`);
      throw error;
    }
  }
  if (!files.size) throw new Refusal("no claim from the expected signer");
  return { files, commit: after };
}
