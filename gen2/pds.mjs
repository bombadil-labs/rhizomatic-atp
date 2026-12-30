// Bounded HTTPS requests to one pinned PDS origin. No redirects, no fallback host.

/** A refusal with a message that is safe to print: it never holds a header or a server's text. */
export class Refusal extends Error {}

const TIMEOUT_MS = 120_000;
const MAX_CONTROL = 65_536;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** One UTF-8 JSON value in which no object repeats a name. */
export function strictJson(bytes) {
  const text = utf8.decode(bytes);
  const value = JSON.parse(text, (name, item, context) => {
    if (!name.isWellFormed() || (typeof item === "string" && !item.isWellFormed())) {
      throw new SyntaxError("invalid Unicode");
    }
    if (
      typeof item === "number" &&
      (!Number.isSafeInteger(item) || String(item) !== context.source)
    ) {
      throw new SyntaxError("expected decimal integer");
    }
    return item;
  });
  // The text is valid JSON here, so a string right before a colon is a member name.
  const names = [];
  let last = "";
  for (const [token] of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}:]/g)) {
    if (token === "{") names.push(new Set());
    else if (token === "}") names.pop();
    else if (token === ":") {
      const name = JSON.parse(last);
      if (names.at(-1).has(name)) throw new SyntaxError("repeated name");
      names.at(-1).add(name);
    } else last = token;
  }
  return value;
}

export class Pds {
  #origin;
  #fetch;
  #signal;

  /** `signal` bounds the whole run. Each request also has its own time limit. */
  constructor(origin, { fetch = globalThis.fetch, signal } = {}) {
    this.#origin = origin;
    this.#fetch = fetch;
    this.#signal = signal;
  }

  /** The exact octets of a 200 answer with the expected media type and at most `max` octets. */
  async get(method, params, { max = MAX_CONTROL, type = "application/json" } = {}) {
    return this.#request(`${method}?${new URLSearchParams(params)}`, method, {}, max, type);
  }

  async getJson(method, params, options) {
    return json(method, await this.get(method, params, options));
  }

  async post(method, token, contentType, body) {
    const headers = { authorization: `Bearer ${token}`, "content-type": contentType };
    const init = { method: "POST", headers, body };
    return json(method, await this.#request(method, method, init, MAX_CONTROL, "application/json"));
  }

  async #request(path, method, init, max, type) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const signal = this.#signal ? AbortSignal.any([timeout, this.#signal]) : timeout;
    try {
      const response = await this.#fetch(`${this.#origin}/xrpc/${path}`, {
        ...init,
        headers: { "accept-encoding": "identity", ...init.headers },
        redirect: "manual",
        signal,
      });
      const media = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      let problem;
      if (response.status !== 200) problem = `answered HTTP ${response.status}`;
      else if (media !== type) problem = "answered with an unexpected media type";
      const chunks = [];
      let size = 0;
      if (problem === undefined) {
        for await (const chunk of response.body ?? []) {
          size += chunk.length;
          if (size > max) {
            problem = `answered with more than ${max} octets`;
            break;
          }
          chunks.push(chunk);
        }
      } else {
        await response.body?.cancel();
      }
      if (problem !== undefined) throw new Refusal(`${method} ${problem}`);
      return new Uint8Array(Buffer.concat(chunks));
    } catch (error) {
      if (error instanceof Refusal) throw error;
      const code = error?.cause?.code;
      const detail = typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? ` (${code})` : "";
      throw new Refusal(`${method} did not complete${detail}`);
    }
  }
}

function json(method, bytes) {
  try {
    const value = strictJson(bytes);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  } catch {
    // Refused below.
  }
  throw new Refusal(`${method} answered with invalid JSON`);
}
