export const CLAIM_NSID = "example.rhizomatic.claim";
export const VIEW_NSID = "example.rhizomatic.view";

export const LIMITS = {
  subject: 128,
  key: 64,
  value: 1024,
  source: 2048,
  uri: 512,
  cid: 128,
} as const;

export const SUBJECT_PREFIXES = ["topic:", "tool:", "pds:", "did:"] as const;

export interface StrongRef {
  readonly uri: string;
  readonly cid: string;
}

export interface ClaimRecord {
  readonly $type: typeof CLAIM_NSID;
  readonly subject: string;
  readonly key: string;
  readonly value: string;
  readonly negates?: StrongRef;
  readonly source?: string;
  readonly createdAt: number;
}

export interface FetchedRecord {
  readonly uri: string;
  readonly cid: string;
  readonly value: unknown;
}

export interface AtUri {
  readonly did: string;
  readonly collection: string;
  readonly rkey: string;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

const DID = /^did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-]$/;
const NSID = /^[a-zA-Z]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/;
const RKEY = /^[A-Za-z0-9._:~-]{1,512}$/;
const CID = /^b[a-z2-7]+$/;
const SOURCE = /^(https?:\/\/|at:\/\/)\S+$/;
const RECORD_FIELDS = new Set([
  "$type",
  "subject",
  "key",
  "value",
  "negates",
  "source",
  "createdAt",
]);
const REF_FIELDS = new Set(["$type", "uri", "cid"]);
const STRONG_REF_TYPE = "com.atproto.repo.strongRef";

const utf8Length = (s: string): number => new TextEncoder().encode(s).length;
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function boundedString(v: unknown, field: string, max: number): string | { reason: string } {
  if (typeof v !== "string") return { reason: `${field} must be a string` };
  if (v.length === 0) return { reason: `${field} must not be empty` };
  if (!v.isWellFormed()) return { reason: `${field} is not well-formed Unicode` };
  if (utf8Length(v) > max) return { reason: `${field} is longer than ${max} UTF-8 bytes` };
  return v;
}

export function parseAtUri(uri: string): Checked<AtUri> {
  if (typeof uri !== "string") return fail("uri must be a string");
  if (!uri.isWellFormed()) return fail("uri is not well-formed Unicode");
  if (utf8Length(uri) > LIMITS.uri) return fail(`uri is longer than ${LIMITS.uri} bytes`);
  const m = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
  if (m === null) return fail("uri must have the form at://<did>/<collection>/<rkey>");
  const [, did = "", collection = "", rkey = ""] = m;
  if (!DID.test(did)) return fail("uri authority must be a DID");
  if (!NSID.test(collection)) return fail("uri collection must be an NSID");
  if (!RKEY.test(rkey) || rkey === "." || rkey === "..") return fail("uri rkey is not valid");
  return { ok: true, value: { did, collection, rkey } };
}

export function checkCid(cid: unknown, field = "cid"): Checked<string> {
  const s = boundedString(cid, field, LIMITS.cid);
  if (typeof s !== "string") return fail(s.reason);
  if (!CID.test(s)) return fail(`${field} must be a base32 CID string`);
  return { ok: true, value: s };
}

function checkRef(v: unknown): Checked<StrongRef> {
  if (!isPlainObject(v)) return fail("negates must be an object with uri and cid");
  for (const k of Object.keys(v))
    if (!REF_FIELDS.has(k)) return fail(`negates has unknown field ${k}`);
  if ("$type" in v && v.$type !== STRONG_REF_TYPE) {
    return fail(`negates.$type must be ${STRONG_REF_TYPE}`);
  }
  if (typeof v.uri !== "string") return fail("negates.uri must be a string");
  const uri = parseAtUri(v.uri);
  if (!uri.ok) return fail(`negates.${uri.reason}`);
  if (uri.value.collection !== CLAIM_NSID) return fail(`negates.uri must name a ${CLAIM_NSID}`);
  const cid = checkCid(v.cid, "negates.cid");
  if (!cid.ok) return cid;
  return { ok: true, value: { uri: v.uri, cid: cid.value } };
}

export function validateClaim(value: unknown): Checked<ClaimRecord> {
  if (!isPlainObject(value)) return fail("record must be an object");
  for (const k of Object.keys(value)) if (!RECORD_FIELDS.has(k)) return fail(`unknown field ${k}`);
  if (value.$type !== CLAIM_NSID) return fail(`$type must be ${CLAIM_NSID}`);
  const subject = boundedString(value.subject, "subject", LIMITS.subject);
  if (typeof subject !== "string") return fail(subject.reason);
  if (!SUBJECT_PREFIXES.some((p) => subject.startsWith(p) && subject.length > p.length)) {
    return fail(`subject must start with one of ${SUBJECT_PREFIXES.join(", ")}`);
  }
  if (subject.startsWith("did:") && !DID.test(subject)) return fail("subject is not a valid DID");
  const key = boundedString(value.key, "key", LIMITS.key);
  if (typeof key !== "string") return fail(key.reason);
  const val = boundedString(value.value, "value", LIMITS.value);
  if (typeof val !== "string") return fail(val.reason);
  const createdAt = value.createdAt;
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    return fail("createdAt must be a non-negative integer of milliseconds");
  }
  let claim: ClaimRecord = { $type: CLAIM_NSID, subject, key, value: val, createdAt };
  if ("source" in value) {
    const source = boundedString(value.source, "source", LIMITS.source);
    if (typeof source !== "string") return fail(source.reason);
    if (!SOURCE.test(source)) return fail("source must be an https://, http:// or at:// reference");
    claim = { ...claim, source };
  }
  if ("negates" in value) {
    const ref = checkRef(value.negates);
    if (!ref.ok) return ref;
    claim = { ...claim, negates: ref.value };
  }
  return { ok: true, value: claim };
}
