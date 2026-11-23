import { CLAIM_NSID, msToDatetime, type FetchedRecord, type StrongRef } from "../../src/index.js";

export const AGENT = "did:plc:fixtureagentquill";
export const FERN = "did:plc:fixtureobserverfern";
export const GROVE = "did:plc:fixtureobservergrove";
export const HERON = "did:plc:fixturemapperheron";
export const WREN = "did:plc:fixturetoolwren";

export const cidFor = (n: number): string =>
  `bafyreifixture${"abcdefghijklmnopqrstuvwxyz234567"[n]}`;

export function claim(
  did: string,
  rkey: string,
  cid: string,
  fields: { subject: string; key: string; value: string; createdAt: number },
  extra: { negates?: StrongRef; source?: string } = {},
): FetchedRecord {
  return {
    uri: `at://${did}/${CLAIM_NSID}/${rkey}`,
    cid,
    value: { $type: CLAIM_NSID, ...fields, createdAt: msToDatetime(fields.createdAt), ...extra },
  };
}

const ref = (r: FetchedRecord): StrongRef => ({ uri: r.uri, cid: r.cid });

export const QUOTA = claim(
  WREN,
  "3lquota",
  cidFor(1),
  { subject: "tool:at_mcp", key: "write_quota_hr", value: "16", createdAt: 1_000 },
  { source: "https://example.com/at-mcp/limits" },
);
export const JETSTREAM_FALSE = claim(FERN, "3ljet", cidFor(2), {
  subject: "topic:spaces-beta",
  key: "has_jetstream",
  value: "false",
  createdAt: 2_000,
});
export const RELAY_TRUE = claim(WREN, "3lrelay", cidFor(3), {
  subject: "topic:spaces-beta",
  key: "has_relay",
  value: "true",
  createdAt: 2_500,
});
export const JETSTREAM_PROTOTYPE = claim(
  GROVE,
  "3ljetfix",
  cidFor(4),
  { subject: "topic:spaces-beta", key: "has_jetstream", value: "prototype", createdAt: 3_000 },
  { negates: ref(JETSTREAM_FALSE) },
);
export const BLOB_SMALL = claim(FERN, "3lblob", cidFor(5), {
  subject: "pds:example.test",
  key: "max_blob_kb",
  value: "1000",
  createdAt: 4_000,
});
export const BLOB_LARGE = claim(GROVE, "3lblob", cidFor(6), {
  subject: "pds:example.test",
  key: "max_blob_kb",
  value: "5000",
  createdAt: 4_100,
});
export const SELF_MODEL = claim(AGENT, "3lself", cidFor(7), {
  subject: AGENT,
  key: "model",
  value: "m-large",
  createdAt: 5_000,
});
export const RUNS_ON = claim(GROVE, "3lruns", cidFor(8), {
  subject: AGENT,
  key: "runsOn",
  value: "m-small",
  createdAt: 5_500,
});
export const OTHER_MODEL = claim(FERN, "3lmodel", cidFor(9), {
  subject: AGENT,
  key: "model",
  value: "m-small",
  createdAt: 6_000,
});
export const ALIAS_MODEL = claim(HERON, "3lalias1", cidFor(10), {
  subject: "topic:agent-keys",
  key: "alias",
  value: "model",
  createdAt: 7_000,
});
export const ALIAS_RUNS_ON = claim(HERON, "3lalias2", cidFor(11), {
  subject: "topic:agent-keys",
  key: "alias",
  value: "runsOn",
  createdAt: 7_001,
});
export const UNSEEN: StrongRef = {
  uri: `at://${FERN}/${CLAIM_NSID}/3lneverlisted`,
  cid: cidFor(30),
};
export const DANGLING = claim(
  WREN,
  "3lnote",
  cidFor(12),
  { subject: "tool:at_mcp", key: "burst_note", value: "bursty", createdAt: 8_000 },
  { negates: UNSEEN },
);

export const FIRST_SNAPSHOT: readonly FetchedRecord[] = [
  QUOTA,
  JETSTREAM_FALSE,
  RELAY_TRUE,
  JETSTREAM_PROTOTYPE,
  BLOB_SMALL,
  BLOB_LARGE,
  SELF_MODEL,
  RUNS_ON,
  OTHER_MODEL,
  ALIAS_MODEL,
  ALIAS_RUNS_ON,
  DANGLING,
];

export const QUOTA_REPLACED = claim(WREN, "3lquota", cidFor(13), {
  subject: "tool:at_mcp",
  key: "write_quota_hr",
  value: "24",
  createdAt: 9_000,
});

export const SECOND_SNAPSHOT: readonly FetchedRecord[] = [
  ...FIRST_SNAPSHOT.filter((r) => r !== QUOTA && r !== BLOB_LARGE),
  QUOTA_REPLACED,
];

export const NOW = 100_000;
