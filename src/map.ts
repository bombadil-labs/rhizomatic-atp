import { makeDelta, type Delta, type Pointer } from "@bombadil/rhizomatic";
import {
  CLAIM_NSID,
  checkCid,
  parseAtUri,
  validateClaim,
  type Checked,
  type ClaimRecord,
  type FetchedRecord,
  type StrongRef,
  type TimeFrom,
} from "./lexicon.js";

export const ROLES = {
  subject: "subject",
  value: "value",
  source: "source",
  negates: "negates",
  record: "at.record",
  cid: "at.cid",
  negatesUri: "at.negates.uri",
  negatesCid: "at.negates.cid",
} as const;

export const RECORD_CONTEXTS = { claim: "at.claim", negation: "at.negation" } as const;

export interface MappedClaim {
  readonly uri: string;
  readonly cid: string;
  readonly author: string;
  readonly record: ClaimRecord;
  readonly at: number;
  readonly timeFrom: TimeFrom;
  readonly delta: Delta;
}

const primitive = (role: string, value: string): Pointer => ({
  role,
  target: { kind: "primitive", value },
});

const provenance = (uri: string, cid: string, context: string): Pointer[] => [
  { role: ROLES.record, target: { kind: "entity", entity: { id: uri, context } } },
  primitive(ROLES.cid, cid),
];

export function mapRecord(input: FetchedRecord): Checked<MappedClaim> {
  const uri = parseAtUri(input.uri);
  if (!uri.ok) return uri;
  if (uri.value.collection !== CLAIM_NSID) {
    return { ok: false, reason: `uri collection must be ${CLAIM_NSID}` };
  }
  const cid = checkCid(input.cid);
  if (!cid.ok) return cid;
  const dated = validateClaim(input.value, uri.value.rkey);
  if (!dated.ok) return dated;
  const { record: r, at, timeFrom } = dated.value;
  if (r.negates?.uri === input.uri && r.negates.cid === cid.value) {
    return { ok: false, reason: "a claim cannot negate its own record" };
  }
  const pointers: Pointer[] = [
    { role: ROLES.subject, target: { kind: "entity", entity: { id: r.subject, context: r.key } } },
    primitive(ROLES.value, r.value),
    ...(r.source === undefined ? [] : [primitive(ROLES.source, r.source)]),
    ...(r.negates === undefined
      ? []
      : [primitive(ROLES.negatesUri, r.negates.uri), primitive(ROLES.negatesCid, r.negates.cid)]),
    ...provenance(input.uri, cid.value, RECORD_CONTEXTS.claim),
  ];
  const author = uri.value.did;
  const delta = makeDelta({ author, timestamp: at, validFrom: at, pointers });
  return {
    ok: true,
    value: { uri: input.uri, cid: cid.value, author, record: r, at, timeFrom, delta },
  };
}

export function negationDelta(claim: MappedClaim, targetId: string): Delta {
  return makeDelta({
    author: claim.author,
    timestamp: claim.at,
    validFrom: claim.at,
    pointers: [
      { role: ROLES.negates, target: { kind: "delta", deltaRef: { delta: targetId } } },
      ...provenance(claim.uri, claim.cid, RECORD_CONTEXTS.negation),
    ],
  });
}

export const refKey = (ref: StrongRef): string => `${ref.uri} ${ref.cid}`;
