import { createHash } from "node:crypto";
import {
  CLAIM_NSID,
  call,
  checkCid,
  encodeRecord,
  listCollection,
  msToDatetime,
  validateClaim,
  type AtValue,
  type Failure,
  type HttpLike,
  type Session,
} from "../../src/index.js";

export interface Seed {
  readonly rkey: string;
  readonly record: { readonly [key: string]: string };
}

const FIELDS = new Set(["subject", "key", "value", "source"]);

export const seedRkey = (subject: string, key: string) =>
  `seed.${createHash("sha256")
    .update(JSON.stringify([subject, key]))
    .digest("hex")
    .slice(0, 32)}`;

export function parseSeeds(
  input: unknown,
): { ok: true; seeds: Seed[] } | { ok: false; reason: string } {
  if (!Array.isArray(input)) return { ok: false, reason: "the seed file must hold a JSON array" };
  const seeds: Seed[] = [];
  const rkeys = new Set<string>();
  for (const [i, item] of input.entries()) {
    const extra = Object.keys(item ?? {}).find((k) => !FIELDS.has(k));
    if (typeof item !== "object" || item === null || Array.isArray(item) || extra !== undefined) {
      return { ok: false, reason: `seed ${i}: an object with subject, key, value and source only` };
    }
    const record = { $type: CLAIM_NSID, ...(item as Record<string, string>) };
    const checked = validateClaim({ ...record, createdAt: msToDatetime(0) }, "seed.");
    if (!checked.ok) return { ok: false, reason: `seed ${i}: ${checked.reason}` };
    const rkey = seedRkey(checked.value.record.subject, checked.value.record.key);
    if (rkeys.has(rkey))
      return { ok: false, reason: `seed ${i}: a second seed for one subject and key` };
    rkeys.add(rkey);
    seeds.push({ rkey, record });
  }
  return { ok: true, seeds };
}

export interface SeedResult {
  readonly created: readonly string[];
  readonly replaced: readonly string[];
  readonly unchanged: readonly string[];
  readonly occupied: readonly string[];
  readonly failed?: Failure;
  readonly pending: readonly string[];
}

const encodeWithout = (v: Record<string, unknown>): string | undefined => {
  try {
    const rest = { ...(v as { [key: string]: AtValue }) };
    delete rest.createdAt;
    return encodeRecord(rest);
  } catch {
    return undefined;
  }
};

export async function writeSeeds(
  fetch: HttpLike,
  session: Session,
  input: unknown,
  now: number,
): Promise<SeedResult> {
  const repo = session.did;
  const collection = CLAIM_NSID;
  const out = {
    created: [] as string[],
    replaced: [] as string[],
    unchanged: [] as string[],
    occupied: [] as string[],
  };
  const parsed = parseSeeds(input);
  if (!parsed.ok)
    return { ...out, failed: { code: "refused", reason: parsed.reason }, pending: [] };
  const seeds = parsed.seeds;
  const listed = await listCollection({ fetch, pdsUrl: session.origin, collection }, repo);
  if (listed.error !== undefined) {
    return { ...out, failed: { code: "list_failed" }, pending: seeds.map((s) => s.rkey) };
  }
  const held = new Map<string, { cid: string; value: Record<string, unknown> }>();
  for (const item of listed.items) {
    const { uri, cid, value } = (item ?? {}) as Record<string, unknown>;
    const rkey = typeof uri === "string" ? uri.slice(`at://${repo}/${collection}/`.length) : "";
    if (uri === `at://${repo}/${collection}/${rkey}` && checkCid(cid).ok) {
      const obj = typeof value === "object" && value !== null ? value : {};
      held.set(rkey, { cid: cid as string, value: obj as Record<string, unknown> });
    }
  }
  for (const [i, { rkey, record }] of seeds.entries()) {
    const old = held.get(rkey);
    if (old !== undefined) {
      const v = old.value;
      if (v.$type !== CLAIM_NSID || v.subject !== record.subject || v.key !== record.key) {
        out.occupied.push(rkey);
        continue;
      }
      if (validateClaim(old.value, rkey).ok && encodeWithout(old.value) === encodeRecord(record)) {
        out.unchanged.push(rkey);
        continue;
      }
    }
    const body = { repo, collection, rkey, record: { ...record, createdAt: msToDatetime(now) } };
    const r = await (old === undefined
      ? call(session, fetch, "com.atproto.repo.createRecord", body)
      : call(session, fetch, "com.atproto.repo.putRecord", { ...body, swapRecord: old.cid }));
    const failed: Failure | undefined = !r.ok
      ? r.failure
      : r.value.uri !== `at://${repo}/${collection}/${rkey}` || !checkCid(r.value.cid).ok
        ? { code: "write_bad_response" }
        : undefined;
    if (failed !== undefined) {
      return {
        ...out,
        failed: { ...failed, op: "put", rkey },
        pending: seeds.slice(i + 1).map((s) => s.rkey),
      };
    }
    (old === undefined ? out.created : out.replaced).push(rkey);
  }
  return { ...out, pending: [] };
}
