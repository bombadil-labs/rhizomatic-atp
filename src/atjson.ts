export type AtValue =
  string | number | boolean | null | readonly AtValue[] | { readonly [key: string]: AtValue };

export const MAX_RECORD_BYTES = 100_000;
export const MAX_STRING_BYTES = 4096;

const utf8 = new TextEncoder();

export const MAX_KEY_BYTES = 256;

function checkString(v: string, what: string, max: number): void {
  if (!v.isWellFormed()) throw new Error(`${what} is not well-formed Unicode`);
  if (utf8.encode(v).length > max) throw new Error(`${what} is longer than ${max} UTF-8 bytes`);
}

function encode(v: unknown, path: string): string {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`${path} is not a safe integer: ${v}`);
    return JSON.stringify(v);
  }
  if (typeof v === "string") {
    checkString(v, path, MAX_STRING_BYTES);
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    const items: string[] = [];
    for (let i = 0; i < v.length; i++) {
      if (!Object.hasOwn(v, i)) throw new Error(`${path}[${i}] is a hole`);
      items.push(encode(v[i], `${path}[${i}]`));
    }
    return `[${items.join(",")}]`;
  }
  if (typeof v === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    const entries = Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const body = entries.map(([k, x]) => {
      checkString(k, `a property name in ${path}`, MAX_KEY_BYTES);
      return `${JSON.stringify(k)}:${encode(x, `${path}.${k}`)}`;
    });
    return `{${body.join(",")}}`;
  }
  throw new Error(`${path} is not in the AT data model: ${typeof v}`);
}

export class RecordTooLarge extends Error {}

export function encodeRecord(
  record: { readonly [key: string]: AtValue },
  maxBytes = MAX_RECORD_BYTES,
): string {
  const json = encode(record, "record");
  const size = utf8.encode(json).length;
  const bound = Math.min(maxBytes, MAX_RECORD_BYTES);
  if (size > bound) throw new RecordTooLarge(`record is ${size} bytes; the bound is ${bound}`);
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
