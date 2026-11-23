export type AtValue =
  string | number | boolean | null | readonly AtValue[] | { readonly [key: string]: AtValue };

export const MAX_RECORD_BYTES = 100_000;
export const MAX_STRING_BYTES = 4096;

const utf8 = new TextEncoder();

function encode(v: unknown, path: string): string {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`${path} is not a safe integer: ${v}`);
    return JSON.stringify(v);
  }
  if (typeof v === "string") {
    if (utf8.encode(v).length > MAX_STRING_BYTES) {
      throw new Error(`${path} is longer than ${MAX_STRING_BYTES} UTF-8 bytes`);
    }
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map((x, i) => encode(x, `${path}[${i}]`)).join(",")}]`;
  if (typeof v === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    const keys = Object.keys(v).sort();
    const body = keys.map((k) => `${JSON.stringify(k)}:${encode((v as never)[k], `${path}.${k}`)}`);
    return `{${body.join(",")}}`;
  }
  throw new Error(`${path} is not in the AT data model: ${typeof v}`);
}

export function encodeRecord(record: { readonly [key: string]: AtValue }): string {
  const json = encode(record, "record");
  const size = utf8.encode(json).length;
  if (size > MAX_RECORD_BYTES)
    throw new Error(`record is ${size} bytes; the bound is ${MAX_RECORD_BYTES}`);
  return json;
}

export interface Writes {
  readonly put: readonly { readonly rkey: string; readonly json: string }[];
  readonly delete: readonly string[];
}

export function writesNeeded(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): Writes {
  const put = [...next]
    .filter(([rkey, json]) => previous.get(rkey) !== json)
    .map(([rkey, json]) => ({ rkey, json }))
    .sort((a, b) => (a.rkey < b.rkey ? -1 : 1));
  const del = [...previous.keys()].filter((rkey) => !next.has(rkey)).sort();
  return { put, delete: del };
}
