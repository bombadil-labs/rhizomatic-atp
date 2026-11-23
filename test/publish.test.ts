import { describe, expect, it } from "vitest";
import {
  Session,
  afterPublish,
  createSession,
  publishRecords,
  writesNeeded,
  type HttpLike,
  type Writes,
} from "../src/index.js";

const PDS = "https://pds.example";
const DID = "did:plc:almanac";
const TOKEN = "tok.SECRET-ACCESS-JWT.sig";
const PASSWORD = "pw-SECRET-123";
const COLLECTION = "pub.example.view";

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

function fake(answer: (sent: Sent) => Response | Promise<Response>): {
  fetch: HttpLike;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const fetch: HttpLike = async (url, init) => {
    const s: Sent = {
      url,
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    sent.push(s);
    return answer(s);
  };
  return { fetch, sent };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const ok = (s: Sent) =>
  json(200, {
    uri: `at://${String(s.body.repo)}/${String(s.body.collection)}/${String(s.body.rkey)}`,
    cid: "bafyfake",
  });

const record = (n: number) => JSON.stringify({ $type: COLLECTION, n });
const session = new Session(DID, "almanac.test", TOKEN);
const writes: Writes = {
  put: [
    { rkey: "a", json: record(1) },
    { rkey: "b", json: record(2) },
  ],
  delete: ["old"],
};
const publish = (fetch: HttpLike, w: Writes = writes, extra: object = {}) =>
  publishRecords({
    fetch,
    pdsUrl: PDS,
    session,
    repo: DID,
    collection: COLLECTION,
    writes: w,
    ...extra,
  });

describe("createSession", () => {
  it("posts the identifier and password and returns a session for the DID", async () => {
    const { fetch, sent } = fake(() =>
      json(200, { did: DID, handle: "almanac.test", accessJwt: TOKEN }),
    );
    const s = await createSession({
      fetch,
      pdsUrl: `${PDS}/`,
      identifier: "almanac.test",
      password: PASSWORD,
    });
    expect(sent[0]?.url).toBe(`${PDS}/xrpc/com.atproto.server.createSession`);
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.body).toEqual({ identifier: "almanac.test", password: PASSWORD });
    expect(s.ok && s.value.did).toBe(DID);
    expect(s.ok && s.value.authorization()).toBe(`Bearer ${TOKEN}`);
  });

  it("a session prints and serializes without its token", async () => {
    expect(JSON.stringify(session)).not.toContain(TOKEN);
    expect(String(session)).not.toContain(TOKEN);
    expect(JSON.stringify(Object.entries(session))).not.toContain(TOKEN);
  });

  it("a refused login reports the HTTP error and never the password, even if the server echoes it", async () => {
    const { fetch } = fake(() =>
      json(401, { error: "AuthenticationRequired", message: `bad ${PASSWORD}` }),
    );
    const s = await createSession({
      fetch,
      pdsUrl: PDS,
      identifier: "almanac.test",
      password: PASSWORD,
    });
    expect(s.ok).toBe(false);
    if (!s.ok) {
      expect(s.message).toContain("HTTP 401");
      expect(s.message).not.toContain(PASSWORD);
    }
  });

  it("a network failure that names the password is scrubbed", async () => {
    const fetch: HttpLike = () =>
      Promise.reject(new Error(`socket closed while sending ${PASSWORD}`));
    const s = await createSession({ fetch, pdsUrl: PDS, identifier: "x", password: PASSWORD });
    expect(!s.ok && s.message).toContain("socket closed");
    expect(!s.ok && s.message).not.toContain(PASSWORD);
  });

  it("an answer without an accessJwt is a failure", async () => {
    const { fetch } = fake(() => json(200, { did: DID }));
    const s = await createSession({ fetch, pdsUrl: PDS, identifier: "x", password: PASSWORD });
    expect(s.ok).toBe(false);
  });
});

describe("publishRecords", () => {
  it("sends each put and delete with the bearer token, to the given repo and collection", async () => {
    const { fetch, sent } = fake((s) => (s.url.endsWith("deleteRecord") ? json(200, {}) : ok(s)));
    const result = await publish(fetch);
    expect(result).toEqual({ put: ["a", "b"], deleted: ["old"], failed: [] });
    expect(sent.map((s) => s.url)).toEqual([
      `${PDS}/xrpc/com.atproto.repo.putRecord`,
      `${PDS}/xrpc/com.atproto.repo.putRecord`,
      `${PDS}/xrpc/com.atproto.repo.deleteRecord`,
    ]);
    for (const s of sent) {
      expect(s.method).toBe("POST");
      expect(s.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(s.body.repo).toBe(DID);
      expect(s.body.collection).toBe(COLLECTION);
    }
    expect(sent[0]?.body.record).toEqual({ $type: COLLECTION, n: 1 });
  });

  it("a failed put is reported and not counted as done, so the next writesNeeded retries it", async () => {
    const { fetch } = fake((s) =>
      s.body.rkey === "a"
        ? json(500, { error: "InternalServerError" })
        : s.url.endsWith("putRecord")
          ? ok(s)
          : json(200, {}),
    );
    const previous = new Map([["old", record(0)]]);
    const next = new Map([
      ["a", record(1)],
      ["b", record(2)],
    ]);
    const w = writesNeeded(previous, next);
    const result = await publish(fetch, w);
    expect(result.put).toEqual(["b"]);
    expect(result.failed).toEqual([
      { op: "put", rkey: "a", message: "HTTP 500: InternalServerError" },
    ]);
    const published = afterPublish(previous, w, result);
    expect([...published.keys()].sort()).toEqual(["b"]);
    expect(writesNeeded(published, next)).toEqual({
      put: [{ rkey: "a", json: record(1) }],
      delete: [],
    });
  });

  it("a failed delete is reported and stays published, so the next cycle deletes it again", async () => {
    const { fetch } = fake((s) => (s.url.endsWith("deleteRecord") ? json(502, {}) : ok(s)));
    const previous = new Map([["old", record(0)]]);
    const w: Writes = { put: [], delete: ["old"] };
    const result = await publish(fetch, w);
    expect(result.deleted).toEqual([]);
    expect(result.failed.map((f) => [f.op, f.rkey])).toEqual([["delete", "old"]]);
    expect(writesNeeded(afterPublish(previous, w, result), new Map()).delete).toEqual(["old"]);
  });

  it("a put answered for another uri is a failure", async () => {
    const { fetch } = fake(() =>
      json(200, { uri: `at://${DID}/${COLLECTION}/zzz`, cid: "bafyfake" }),
    );
    const result = await publish(fetch, { put: [{ rkey: "a", json: record(1) }], delete: [] });
    expect(result.put).toEqual([]);
    expect(result.failed[0]?.message).toContain("zzz");
  });

  it("no error message holds the token, even when the server or the network echoes it", async () => {
    const { fetch } = fake((s) =>
      s.body.rkey === "a"
        ? json(401, { error: "InvalidToken", message: `token ${TOKEN} expired` })
        : Promise.reject(new Error(`reset while sending Bearer ${TOKEN}`)),
    );
    const result = await publish(fetch);
    expect(result.failed).toHaveLength(3);
    for (const f of result.failed) expect(f.message).not.toContain(TOKEN);
    expect(result.failed[0]?.message).toContain("InvalidToken");
  });

  it("a long error message is cut after the token is removed, so no part of the token shows", async () => {
    const { fetch } = fake(() =>
      json(500, { error: "x", message: `${"a".repeat(270)}${TOKEN}${"b".repeat(100)}` }),
    );
    const result = await publish(fetch, { put: [{ rkey: "a", json: record(1) }], delete: [] });
    const message = result.failed[0]?.message ?? "";
    expect(message).toContain("<redacted>");
    expect(message).not.toContain(TOKEN.slice(0, 8));
  });

  it("refuses a record whose $type is not the given collection, and sends nothing", async () => {
    const { fetch, sent } = fake(ok);
    const w = {
      put: [{ rkey: "a", json: JSON.stringify({ $type: "pub.example.claim" }) }],
      delete: [],
    };
    const result = await publish(fetch, w);
    expect(result.refused).toContain("pub.example.claim");
    expect(sent).toEqual([]);
  });

  it("refuses a repo that is not the session's DID, and sends nothing", async () => {
    const { fetch, sent } = fake(ok);
    const result = await publish(fetch, writes, { repo: "did:plc:someone" });
    expect(result.refused).toContain("did:plc:someone");
    expect(sent).toEqual([]);
  });

  it("refuses a collection that is not an NSID and an rkey that is not valid", async () => {
    const { fetch, sent } = fake(ok);
    expect((await publish(fetch, writes, { collection: "../x" })).refused).toContain("NSID");
    expect((await publish(fetch, { put: [], delete: ["a/b"] })).refused).toContain("rkey");
    expect(sent).toEqual([]);
  });
});
