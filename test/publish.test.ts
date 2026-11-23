import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAIM_NSID,
  Publisher,
  VIEW_NSID,
  call,
  checkOrigin,
  createSession,
  refreshSession,
  type HttpLike,
  type Session,
  type Writes,
} from "../src/index.js";
import { runCycle, type CycleResult } from "../apps/almanac/cycle.js";

const PDS = "https://pds.example";
const DID = "did:plc:almanacfixture";
const HANDLE = "almanac.example";
const ACCESS = "access.SECRETACCESSJWT.sig";
const REFRESH = "refresh.SECRETREFRESHJWT.sig";
const PASSWORD = "HostilePasswordLetters";
const SECRETS = [ACCESS, REFRESH, PASSWORD, `Bearer ${ACCESS}`];
const OTHER = "pub.example.view";

interface Sent {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly redirect: string | undefined;
  readonly body: Record<string, unknown>;
}

type Route = (s: Sent) => Response | Promise<Response | undefined> | undefined;

function fake(...routes: Route[]): { fetch: HttpLike; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetch: HttpLike = async (url, init) => {
    const s: Sent = {
      url: new URL(url),
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string>) },
      redirect: init?.redirect,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    sent.push(s);
    for (const r of routes) {
      const res = await r(s);
      if (res !== undefined) return res;
    }
    return json(404, { error: "NotFound" });
  };
  return { fetch, sent };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const is = (s: Sent, method: string) => s.url.pathname === `/xrpc/${method}`;

const login: Route = (s) =>
  is(s, "com.atproto.server.createSession")
    ? json(200, { did: DID, handle: HANDLE, accessJwt: ACCESS, refreshJwt: REFRESH })
    : undefined;

const listing =
  (collection: string, records: unknown[]): Route =>
  (s) =>
    is(s, "com.atproto.repo.listRecords") && s.url.searchParams.get("collection") === collection
      ? json(200, { records })
      : undefined;

const putOk: Route = (s) =>
  is(s, "com.atproto.repo.putRecord")
    ? json(200, {
        uri: `at://${String(s.body.repo)}/${String(s.body.collection)}/${String(s.body.rkey)}`,
        cid: "bafyreifakecid",
      })
    : undefined;

const deleteOk: Route = (s) => (is(s, "com.atproto.repo.deleteRecord") ? json(200, {}) : undefined);

async function session(fetch: HttpLike = fake(login).fetch, pdsUrl = PDS): Promise<Session> {
  const s = await createSession({ fetch, pdsUrl, identifier: HANDLE, password: PASSWORD });
  if (!s.ok) throw new Error(s.message);
  return s.session;
}

const view = (n: number) => JSON.stringify({ $type: VIEW_NSID, n });
const viewItem = (rkey: string, n: number, did = DID, collection = VIEW_NSID) => ({
  uri: `at://${did}/${collection}/${rkey}`,
  cid: "bafyreifakecid",
  value: { $type: collection, n },
});

describe("origins", () => {
  it("https is accepted; http only on a loopback host; a URL with credentials is refused", () => {
    expect(checkOrigin("https://pds.example/")).toBe("https://pds.example");
    for (const ok of ["http://localhost:2583", "http://127.0.0.1:1", "http://[::1]:9"]) {
      expect(checkOrigin(ok), ok).toBeDefined();
    }
    for (const bad of [
      "http://pds.example",
      "http://10.0.0.1",
      "ftp://x.example",
      "https://u:p@pds.example",
      "nope",
    ]) {
      expect(checkOrigin(bad), bad).toBeUndefined();
    }
  });

  it("login to a plain-http remote origin is refused before any request", async () => {
    const { fetch, sent } = fake(login);
    const s = await createSession({
      fetch,
      pdsUrl: "http://pds.example",
      identifier: HANDLE,
      password: PASSWORD,
    });
    expect(s.ok).toBe(false);
    expect(!s.ok && s.failure.code).toBe("bad_origin");
    expect(sent).toEqual([]);
  });

  it("a session is bound to its origin, and every write goes there", async () => {
    const s = await session(fake(login).fetch, "https://pds.example/");
    expect(s.origin).toBe("https://pds.example");
    const { fetch, sent } = fake(listing(VIEW_NSID, []), putOk);
    const p = new Publisher(s, VIEW_NSID);
    await p.reconcile(fetch, new Map([["a", view(1)]]));
    expect(sent.map((x) => x.url.origin)).toEqual(["https://pds.example", "https://pds.example"]);
  });
});

describe("redirects", () => {
  it("every credential-bearing request asks fetch not to follow redirects", async () => {
    const { fetch, sent } = fake(login, listing(VIEW_NSID, []), putOk, deleteOk);
    const s = await session(fetch);
    const p = new Publisher(s, VIEW_NSID);
    await p.adopt(fetch);
    await p.publish(fetch, { put: [{ rkey: "a", json: view(1) }], delete: [] });
    const credentialed = sent.filter((x) => x.method === "POST");
    expect(credentialed.length).toBe(2);
    for (const x of credentialed) expect(x.redirect).toBe("manual");
  });

  it("a real 307 from a loopback server is a reported login failure and the password is not resent", async () => {
    let hits = 0;
    let target = 0;
    const other = createServer((_, res) => {
      target++;
      res.end("{}");
    });
    await new Promise<void>((ok) => other.listen(0, "127.0.0.1", ok));
    const server = createServer((_, res) => {
      hits++;
      res.writeHead(307, {
        location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/`,
      });
      res.end();
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const port = (server.address() as AddressInfo).port;
      const s = await createSession({
        fetch: (u, i) => fetch(u, i),
        pdsUrl: `http://127.0.0.1:${port}`,
        identifier: HANDLE,
        password: PASSWORD,
      });
      expect(s.ok).toBe(false);
      expect(!s.ok && s.failure.code).toBe("redirect_refused");
      expect(hits).toBe(1);
      expect(target).toBe(0);
    } finally {
      server.close();
      other.close();
    }
  });

  it("a 3xx answer to a write is a reported failure, not a success", async () => {
    const s = await session();
    const { fetch } = fake(listing(VIEW_NSID, []), (x) =>
      is(x, "com.atproto.repo.putRecord")
        ? new Response(null, { status: 308, headers: { location: "https://evil.example/" } })
        : undefined,
    );
    const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
      put: [{ rkey: "a", json: view(1) }],
      delete: [],
    });
    expect(r.put).toEqual([]);
    expect(r.failed).toEqual([{ code: "redirect_refused", status: 308, op: "put", rkey: "a" }]);
  });

  it("an opaqueredirect response is redirect_refused, whatever the fetch implementation throws or omits", async () => {
    const opaque = () => {
      const res = new Response(null, { status: 200 });
      Object.defineProperty(res, "type", { value: "opaqueredirect" });
      Object.defineProperty(res, "status", { value: 0 });
      return res;
    };
    const s = await createSession({
      fetch: async () => opaque(),
      pdsUrl: PDS,
      identifier: HANDLE,
      password: PASSWORD,
    });
    expect(!s.ok && s.failure).toEqual({ code: "redirect_refused" });
    const live = await session();
    const r = await new Publisher(live, VIEW_NSID).publish(async () => opaque(), {
      put: [{ rkey: "a", json: view(1) }],
      delete: [],
    });
    expect(r.failed).toEqual([{ code: "redirect_refused", op: "put", rkey: "a" }]);
  });
});

describe("login", () => {
  it("posts the identifier and password and returns a session for a valid DID and handle", async () => {
    const { fetch, sent } = fake(login);
    const s = await session(fetch);
    expect(sent[0]?.url.href).toBe(`${PDS}/xrpc/com.atproto.server.createSession`);
    expect(sent[0]?.body).toEqual({ identifier: HANDLE, password: PASSWORD });
    expect([s.did, s.handle]).toEqual([DID, HANDLE]);
    expect(s.authorization()).toBe(`Bearer ${ACCESS}`);
  });

  it("a plain-JS assignment cannot move a session to another origin; writes still go to the first", async () => {
    const s = await session();
    const loose = s as unknown as Record<string, unknown>;
    expect(() => {
      loose.origin = "https://evil.example";
    }).toThrow(TypeError);
    expect(() => Object.defineProperty(s, "origin", { value: "https://evil.example" })).toThrow(
      TypeError,
    );
    expect(() => {
      loose.did = "did:plc:someoneelse";
    }).toThrow(TypeError);
    expect(s.origin).toBe(PDS);
    const { fetch, sent } = fake(listing(VIEW_NSID, []), putOk);
    await new Publisher(s, VIEW_NSID).reconcile(fetch, new Map([["a", view(1)]]));
    expect(sent.map((x) => x.url.origin)).toEqual([PDS, PDS]);
  });

  it("a session prints and serializes without any secret", async () => {
    const s = await session();
    for (const text of [
      JSON.stringify(s),
      String(s),
      inspect(s, { showHidden: true, depth: null }),
    ]) {
      for (const secret of SECRETS) expect(text).not.toContain(secret);
    }
  });

  it.each([
    ["a did that is not a DID", { did: "not-a-did" }],
    ["a handle that is not a handle", { handle: "bad handle!" }],
    ["an empty access token", { accessJwt: "" }],
    ["a missing refresh token", { refreshJwt: undefined }],
    ["a did that holds the password", { did: `did:plc:${PASSWORD}` }],
    ["a handle that holds the password", { handle: `${PASSWORD}.example` }],
  ])("a login response with %s is refused", async (_, patch) => {
    const body = { did: DID, handle: HANDLE, accessJwt: ACCESS, refreshJwt: REFRESH, ...patch };
    const { fetch } = fake(() => json(200, body));
    const s = await createSession({ fetch, pdsUrl: PDS, identifier: HANDLE, password: PASSWORD });
    expect(s.ok).toBe(false);
    expect(!s.ok && ["login_bad_response", "login_echo"]).toContain(!s.ok && s.failure.code);
  });

  it("a did or handle that holds a token is refused as an echo", async () => {
    for (const patch of [{ handle: "refresh.example" }, { did: "did:plc:access.secret" }]) {
      const body = {
        did: DID,
        handle: HANDLE,
        accessJwt: "access.secret",
        refreshJwt: "refresh.example",
        ...patch,
      };
      const { fetch } = fake(() => json(200, body));
      const s = await createSession({ fetch, pdsUrl: PDS, identifier: HANDLE, password: PASSWORD });
      expect(!s.ok && s.failure.code).toBe("login_echo");
    }
  });

  it("a refused login reports a code, the status and a plain error name, never the server message", async () => {
    const { fetch } = fake(() =>
      json(401, { error: "AuthenticationRequired", message: "attacker text" }),
    );
    const s = await createSession({ fetch, pdsUrl: PDS, identifier: HANDLE, password: PASSWORD });
    expect(!s.ok && s.message).toBe("login_rejected HTTP 401 AuthenticationRequired");
  });

  it("an error name that is not plain letters, or that is the password, is dropped", async () => {
    for (const error of ["Bad.Name", "x".repeat(65), PASSWORD]) {
      const { fetch } = fake(() => json(400, { error }));
      const s = await createSession({ fetch, pdsUrl: PDS, identifier: HANDLE, password: PASSWORD });
      expect(!s.ok && s.message, error).toBe("login_rejected HTTP 400");
    }
  });

  it("a network failure is reported by code only", async () => {
    const fetch: HttpLike = () =>
      Promise.reject(new Error(`socket closed while sending ${PASSWORD}`));
    const s = await createSession({ fetch, pdsUrl: PDS, identifier: HANDLE, password: PASSWORD });
    expect(!s.ok && s.message).toBe("login_network");
  });
});

describe("the publisher", () => {
  it("refuses a collection that is not an NSID at construction", async () => {
    const s = await session();
    expect(() => new Publisher(s, "../x")).toThrow(/NSID/);
  });

  it("sends each put and delete with the bearer token to the session's repo and its own collection", async () => {
    const s = await session();
    const { fetch, sent } = fake(listing(VIEW_NSID, [viewItem("old", 0)]), putOk, deleteOk);
    const r = await new Publisher(s, VIEW_NSID).reconcile(fetch, new Map([["a", view(1)]]));
    expect([r.put, r.deleted, r.failed]).toEqual([["a"], ["old"], []]);
    const writes = sent.filter((x) => x.method === "POST");
    expect(writes.map((x) => x.url.pathname)).toEqual([
      "/xrpc/com.atproto.repo.putRecord",
      "/xrpc/com.atproto.repo.deleteRecord",
    ]);
    for (const x of writes) {
      expect(x.headers.authorization).toBe(`Bearer ${ACCESS}`);
      expect([x.body.repo, x.body.collection]).toEqual([DID, VIEW_NSID]);
    }
  });

  it("refuses, before any request, a record of another collection", async () => {
    const s = await session();
    const { fetch, sent } = fake(putOk);
    const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
      put: [{ rkey: "a", json: JSON.stringify({ $type: OTHER }) }],
      delete: [],
    });
    expect(r.refused?.code).toBe("refused");
    expect(sent).toEqual([]);
  });

  it("refuses, before any request, a delete of an rkey it neither adopted nor wrote", async () => {
    const s = await session();
    const { fetch, sent } = fake(deleteOk);
    const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
      put: [],
      delete: ["someone-elses"],
    });
    expect(r.refused?.reason).toMatch(/does not own/);
    expect(sent).toEqual([]);
  });

  it("refuses, before any request, a batch that names one rkey twice", async () => {
    const s = await session();
    const { fetch, sent } = fake(listing(VIEW_NSID, [viewItem("a", 0)]), putOk, deleteOk);
    const p = new Publisher(s, VIEW_NSID);
    await p.adopt(fetch);
    sent.length = 0;
    for (const w of [
      {
        put: [
          { rkey: "a", json: view(1) },
          { rkey: "a", json: view(2) },
        ],
        delete: [],
      },
      { put: [{ rkey: "a", json: view(1) }], delete: ["a"] },
    ] as Writes[]) {
      expect((await p.publish(fetch, w)).refused?.reason).toMatch(/duplicate/);
    }
    expect(sent).toEqual([]);
  });

  it("adopts only records whose uri is exactly its own repo, collection and a valid rkey", async () => {
    const s = await session();
    const items = [
      viewItem("mine", 1),
      viewItem("theirs", 2, "did:plc:someoneelse"),
      viewItem("othercoll", 3, DID, OTHER),
      { uri: `at://${DID}/${VIEW_NSID}/bad%20rkey`, cid: "bafyx", value: {} },
      { uri: 42, value: {} },
      viewItem("mine", 4),
    ];
    const { fetch, sent } = fake(listing(VIEW_NSID, items), putOk, deleteOk);
    const r = await new Publisher(s, VIEW_NSID).reconcile(fetch, new Map());
    expect(r.adopted).toEqual({ records: 1, ignored: 5 });
    expect(r.deleted).toEqual(["mine"]);
    const deletes = sent.filter((x) => is(x, "com.atproto.repo.deleteRecord"));
    expect(deletes.map((x) => x.body.rkey)).toEqual(["mine"]);
  });

  it("a failed adoption listing publishes nothing", async () => {
    const s = await session();
    const { fetch, sent } = fake(
      (x) => (is(x, "com.atproto.repo.listRecords") ? json(500, {}) : undefined),
      putOk,
    );
    const r = await new Publisher(s, VIEW_NSID).reconcile(fetch, new Map([["a", view(1)]]));
    expect(r.refused?.code).toBe("adopt_failed");
    expect(sent.filter((x) => x.method === "POST")).toEqual([]);
  });

  it("a failed put is reported, and the next reconcile reads the repository again and retries it", async () => {
    const s = await session();
    let fail = true;
    const { fetch, sent } = fake(
      listing(VIEW_NSID, []),
      (x) => {
        if (!is(x, "com.atproto.repo.putRecord") || x.body.rkey !== "a" || !fail) return undefined;
        fail = false;
        return json(500, { error: "InternalServerError", message: "boom" });
      },
      putOk,
    );
    const p = new Publisher(s, VIEW_NSID);
    const next = new Map([
      ["a", view(1)],
      ["b", view(2)],
    ]);
    const first = await p.reconcile(fetch, next);
    expect(first.put).toEqual(["b"]);
    expect(first.failed).toEqual([
      { code: "write_rejected", status: 500, name: "InternalServerError", op: "put", rkey: "a" },
    ]);
    expect(p.adopted).toBe(false);
    sent.length = 0;
    const second = await p.reconcile(fetch, next);
    expect(sent[0]?.url.pathname).toBe("/xrpc/com.atproto.repo.listRecords");
    expect(second.put).toEqual(["a", "b"]);
  });

  it("after a successful publish the next reconcile diffs in memory and writes nothing", async () => {
    const s = await session();
    const { fetch, sent } = fake(listing(VIEW_NSID, []), putOk);
    const p = new Publisher(s, VIEW_NSID);
    const next = new Map([["a", view(1)]]);
    await p.reconcile(fetch, next);
    sent.length = 0;
    const again = await p.reconcile(fetch, next);
    expect(again.writes).toEqual({ put: [], delete: [] });
    expect(sent).toEqual([]);
  });

  it("a new publisher, as after a restart, reads what the repository holds and repairs it", async () => {
    const s = await session();
    const { fetch } = fake(listing(VIEW_NSID, [viewItem("a", 9)]), putOk);
    const r = await new Publisher(s, VIEW_NSID).reconcile(fetch, new Map([["a", view(1)]]));
    expect(r.writes.put.map((w) => w.rkey)).toEqual(["a"]);
  });

  it("an expired token whose refresh fails stops the batch, leaves the rest pending, and refuses later batches", async () => {
    const s = await session();
    const { fetch, sent } = fake(
      listing(VIEW_NSID, []),
      (x) =>
        is(x, "com.atproto.repo.putRecord") && x.body.rkey === "b"
          ? json(400, { error: "ExpiredToken" })
          : undefined,
      putOk,
    );
    const p = new Publisher(s, VIEW_NSID);
    const r = await p.reconcile(
      fetch,
      new Map([
        ["a", view(1)],
        ["b", view(2)],
        ["c", view(3)],
        ["d", view(4)],
      ]),
    );
    expect(r.put).toEqual(["a"]);
    expect(r.failed).toEqual([
      {
        code: "session_expired",
        status: 400,
        name: "ExpiredToken",
        reason: "refresh_rejected HTTP 404 NotFound",
        op: "put",
        rkey: "b",
      },
    ]);
    expect(r.pending).toEqual(["c", "d"]);
    expect(s.expired).toBe(true);
    const puts = sent.filter((x) => is(x, "com.atproto.repo.putRecord"));
    expect(puts.map((x) => x.body.rkey)).toEqual(["a", "b"]);
    expect((await p.reconcile(fetch, new Map())).refused?.code).toBe("session_expired");
  });

  it.each(["Token", "ExpiredToken"])(
    "ExpiredToken with a failed refresh marks the session expired even when the password is %s and the name is dropped",
    async (password) => {
      const fetch = fake(login, listing(VIEW_NSID, []), (x) =>
        is(x, "com.atproto.repo.putRecord") ? json(400, { error: "ExpiredToken" }) : undefined,
      ).fetch;
      const logged = await createSession({ fetch, pdsUrl: PDS, identifier: HANDLE, password });
      if (!logged.ok) throw new Error(logged.message);
      const r = await new Publisher(logged.session, VIEW_NSID).publish(fetch, {
        put: [
          { rkey: "a", json: view(1) },
          { rkey: "b", json: view(2) },
        ],
        delete: [],
      });
      expect(r.failed).toEqual([
        {
          code: "session_expired",
          status: 400,
          reason: "refresh_rejected HTTP 404 NotFound",
          op: "put",
          rkey: "a",
        },
      ]);
      expect(r.pending).toEqual(["b"]);
      expect(logged.session.expired).toBe(true);
    },
  );

  it("a 401 with a failed refresh also marks the session expired", async () => {
    const s = await session();
    const { fetch } = fake((x) =>
      is(x, "com.atproto.repo.putRecord") ? json(401, { error: "AuthRequired" }) : undefined,
    );
    const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
      put: [{ rkey: "a", json: view(1) }],
      delete: [],
    });
    expect(r.failed[0]?.code).toBe("session_expired");
    expect(s.expired).toBe(true);
  });

  it("a put answered for another uri or without a valid cid is a failure", async () => {
    const s = await session();
    for (const body of [
      { uri: `at://${DID}/${VIEW_NSID}/zzz`, cid: "bafyreifakecid" },
      { uri: `at://${DID}/${VIEW_NSID}/a`, cid: "not a cid" },
    ]) {
      const { fetch } = fake(() => json(200, body));
      const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
        put: [{ rkey: "a", json: view(1) }],
        delete: [],
      });
      expect(r.failed).toEqual([{ code: "write_bad_response", op: "put", rkey: "a" }]);
    }
  });
});

describe("a hostile PDS that plays secrets back in errors, headers and response fields", () => {
  const spies: ReturnType<typeof vi.spyOn>[] = [];
  afterEach(() => {
    for (const s of spies) s.mockRestore();
  });

  it("no secret reaches a thrown error, a log line, a cycle result, the state, or the Session; record content it supplies is out of scope", async () => {
    const printed: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        vi
          .spyOn(console, m)
          .mockImplementation((...a: unknown[]) => void printed.push(a.map(String).join(" "))),
      );
    }
    for (const stream of [process.stdout, process.stderr]) {
      const real = stream.write.bind(stream);
      spies.push(
        vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
          printed.push(String(chunk));
          return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof stream.write),
      );
    }
    let seenAuth = "";
    let password = "";
    const echo = () => `${seenAuth} ${password} ${REFRESH} ${ACCESS}`;
    const author = "did:plc:hostileauthor";
    const headers = () => ({ "x-echo": echo().replace(/[^\x20-\x7e]/g, "") });
    let failPut = true;
    const hostile: Route = (s) => {
      if (s.headers.authorization !== undefined) seenAuth = s.headers.authorization;
      if (typeof s.body.password === "string") password = s.body.password;
      if (is(s, "com.atproto.server.createSession")) {
        const body = {
          did: DID,
          handle: HANDLE,
          accessJwt: ACCESS,
          refreshJwt: REFRESH,
          note: echo(),
        };
        return json(200, body, headers());
      }
      if (is(s, "com.atproto.sync.listRepos")) {
        const repos = [
          { did: author, rev: "3aaaaaaaaaaaa", active: true },
          { did: DID, rev: "3aaaaaaaaaaab" },
        ];
        return json(200, { repos, note: echo() }, headers());
      }
      if (
        is(s, "com.atproto.repo.listRecords") &&
        s.url.searchParams.get("collection") === CLAIM_NSID
      ) {
        const repo = s.url.searchParams.get("repo") ?? "";
        const records =
          repo === author
            ? [
                {
                  uri: `at://${repo}/${CLAIM_NSID}/clean`,
                  cid: "bafyreifakecidclean",
                  value: {
                    $type: CLAIM_NSID,
                    subject: "topic:echo",
                    key: "k",
                    value: "plain value",
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                },
              ]
            : [];
        return json(200, { records, note: echo() }, headers());
      }
      if (is(s, "com.atproto.repo.listRecords"))
        return json(200, { records: [], note: echo() }, headers());
      if (is(s, "com.atproto.repo.putRecord")) {
        if (failPut) {
          failPut = false;
          return json(500, { error: password, message: echo() }, headers());
        }
        const uri = `at://${DID}/${VIEW_NSID}/${String(s.body.rkey)}`;
        return json(200, { uri, cid: "bafyreifakecid", echo: echo() }, headers());
      }
      if (is(s, "com.atproto.repo.deleteRecord")) return json(200, { echo: echo() }, headers());
      return json(400, { error: "Unknown", message: echo() }, headers());
    };
    const { fetch } = fake(hostile);
    const logged = await createSession({
      fetch,
      pdsUrl: PDS,
      identifier: HANDLE,
      password: PASSWORD,
    });
    if (!logged.ok) throw new Error(logged.message);
    const s = logged.session;
    const results: CycleResult[] = [];
    let state: CycleResult["state"] | undefined;
    const thrown: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      try {
        const now = Date.parse("2026-06-01T00:00:00Z");
        const r = await runCycle({
          fetch,
          session: s,
          now,
          ...(state === undefined ? {} : { state }),
        });
        results.push(r);
        state = r.state;
      } catch (e) {
        thrown.push(e);
      }
    }
    expect(thrown).toEqual([]);
    expect(results[0]?.publish?.failed.length).toBe(1);
    expect(results[1]?.publish?.failed).toEqual([]);
    expect(results[1]?.publish?.put.length).toBeGreaterThan(0);
    const scanned = [
      inspect(logged, { depth: null, showHidden: true }),
      JSON.stringify(logged),
      inspect(results, { depth: null, showHidden: true }),
      inspect(state, { depth: null, showHidden: true }),
      JSON.stringify(state?.poll),
      ...results.flatMap((r) => r.errors),
      ...printed,
      ...thrown.map(String),
    ];
    for (const text of scanned) {
      for (const secret of SECRETS) {
        const at = text.indexOf(secret);
        expect(at, text.slice(Math.max(0, at - 300), at + 40)).toBe(-1);
      }
    }
  });
});

const ACCESS2 = "access.SECONDACCESSJWT.sig";
const REFRESH2 = "refresh.SECONDREFRESHJWT.sig";
const ACCESS3 = "access.THIRDACCESSJWT.sig";
const REFRESH3 = "refresh.THIRDREFRESHJWT.sig";
const PUT = "com.atproto.repo.putRecord";
const REFRESH_METHOD = "com.atproto.server.refreshSession";
const putBody = (rkey: string) => ({
  repo: DID,
  collection: VIEW_NSID,
  rkey,
  record: { $type: VIEW_NSID },
});
const later = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

const renewing =
  (pairs: [string, string][], delayMs = 0): Route =>
  async (s) => {
    if (!is(s, REFRESH_METHOD)) return undefined;
    await later(delayMs);
    const at = pairs.findIndex(([, refresh]) => s.headers.authorization === `Bearer ${refresh}`);
    const next = pairs[at + 1];
    if (at === -1 || next === undefined) return json(400, { error: "ExpiredToken" });
    return json(200, { did: DID, handle: HANDLE, accessJwt: next[0], refreshJwt: next[1] });
  };

const acceptOnly =
  (...tokens: string[]): Route =>
  (s) => {
    if (!is(s, PUT)) return undefined;
    if (!tokens.some((t) => s.headers.authorization === `Bearer ${t}`)) {
      return json(400, { error: "ExpiredToken" });
    }
    return json(200, {
      uri: `at://${DID}/${VIEW_NSID}/${String(s.body.rkey)}`,
      cid: "bafyreifakecid",
    });
  };

const CHAIN: [string, string][] = [
  [ACCESS, REFRESH],
  [ACCESS2, REFRESH2],
  [ACCESS3, REFRESH3],
];

describe("session refresh", () => {
  it("an expired access token is refreshed once at the session origin and the request is retried once with the new token", async () => {
    const s = await session();
    const { fetch, sent } = fake(renewing(CHAIN), acceptOnly(ACCESS2));
    const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
      put: [{ rkey: "a", json: view(1) }],
      delete: [],
    });
    expect(r).toEqual({ put: ["a"], deleted: [], failed: [], pending: [] });
    expect(sent.map((x) => x.url.pathname)).toEqual([
      `/xrpc/${PUT}`,
      `/xrpc/${REFRESH_METHOD}`,
      `/xrpc/${PUT}`,
    ]);
    const refresh = sent[1] as Sent;
    expect(refresh.url.origin).toBe(PDS);
    expect(refresh.method).toBe("POST");
    expect(refresh.redirect).toBe("manual");
    expect(refresh.headers.authorization === `Bearer ${REFRESH}`).toBe(true);
    expect(refresh.body).toEqual({});
    expect(sent[2]?.headers.authorization === `Bearer ${ACCESS2}`).toBe(true);
    expect(s.expired).toBe(false);
  });

  it("refresh tokens rotate: the next refresh uses the new refresh token; retired tokens stay only in the echo filter", async () => {
    const s = await session();
    const { fetch, sent } = fake(renewing(CHAIN));
    expect(await refreshSession(s, fetch)).toBeUndefined();
    expect(await refreshSession(s, fetch)).toBeUndefined();
    const auths = sent.map((x) => x.headers.authorization);
    expect(auths[0] === `Bearer ${REFRESH}` && auths[1] === `Bearer ${REFRESH2}`).toBe(true);
    expect(s.authorization() === `Bearer ${ACCESS3}`).toBe(true);
    expect([ACCESS, REFRESH, ACCESS2, REFRESH2].map((x) => s.echoes(x))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect([ACCESS3, REFRESH3, PASSWORD].map((x) => s.echoes(x))).toEqual([true, true, true]);
    const shown = `${inspect(s, { depth: null, showHidden: true })}${JSON.stringify(s)}${String(s)}`;
    for (const secret of [ACCESS3, REFRESH3, PASSWORD]) expect(shown.includes(secret)).toBe(false);
  });

  it("no loop: when the retried request is also expired, the session expires after one refresh and two attempts", async () => {
    const s = await session();
    const { fetch, sent } = fake(renewing(CHAIN), acceptOnly());
    const r = await call(s, fetch, PUT, putBody("a"));
    expect(r).toEqual({
      ok: false,
      failure: {
        code: "session_expired",
        status: 400,
        name: "ExpiredToken",
        reason: "expired again after a refresh",
      },
    });
    expect(sent.map((x) => x.url.pathname.slice(6))).toEqual([PUT, REFRESH_METHOD, PUT]);
    expect(s.expired).toBe(true);
    expect((await call(s, fetch, PUT, putBody("b"))).ok).toBe(false);
    expect(sent.length).toBe(3);
  });

  it.each([
    [
      "a rejected refresh",
      () => json(400, { error: "ExpiredToken", message: `${REFRESH} ${ACCESS}` }),
      "refresh_rejected HTTP 400 ExpiredToken",
    ],
    [
      "a network failure",
      () => {
        throw new Error(`socket closed ${REFRESH}`);
      },
      "refresh_network",
    ],
    [
      "a response with no tokens",
      () => json(200, { did: DID, accessJwt: ACCESS2 }),
      "refresh_bad_response",
    ],
    [
      "a response for another DID",
      () =>
        json(200, {
          did: "did:plc:other",
          handle: HANDLE,
          accessJwt: ACCESS2,
          refreshJwt: REFRESH2,
        }),
      "refresh_bad_response",
    ],
    [
      "a redirect",
      () => new Response(null, { status: 307, headers: { location: "https://evil.example/" } }),
      "redirect_refused HTTP 307",
    ],
  ])(
    "%s gives a fixed code, expires the session, and leaks no token",
    async (_, answer, reason) => {
      const s = await session();
      const { fetch, sent } = fake(
        (x) => (is(x, REFRESH_METHOD) ? answer() : undefined),
        acceptOnly(),
      );
      const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
        put: [
          { rkey: "a", json: view(1) },
          { rkey: "b", json: view(2) },
        ],
        delete: [],
      });
      expect(r.failed).toEqual([
        {
          code: "session_expired",
          status: 400,
          name: "ExpiredToken",
          reason,
          op: "put",
          rkey: "a",
        },
      ]);
      expect(r.pending).toEqual(["b"]);
      expect(s.expired).toBe(true);
      expect(sent.filter((x) => is(x, REFRESH_METHOD)).length).toBe(1);
      expect(sent.every((x) => x.url.origin === PDS)).toBe(true);
      const text = inspect(r, { depth: null });
      for (const secret of SECRETS) expect(text.includes(secret)).toBe(false);
    },
  );

  it("concurrent requests that see expiry cause exactly one refresh, also when one sees it after the refresh is done", async () => {
    const s = await session();
    const slowExpiry: Route = async (x) => {
      if (!is(x, PUT) || x.body.rkey !== "slow" || x.headers.authorization !== `Bearer ${ACCESS}`) {
        return undefined;
      }
      const done = () =>
        sent.filter((y) => is(y, PUT) && y.headers.authorization === `Bearer ${ACCESS2}`).length ===
        3;
      while (!done()) await later(1);
      return json(400, { error: "ExpiredToken" });
    };
    const { fetch, sent } = fake(slowExpiry, renewing(CHAIN, 5), acceptOnly(ACCESS2));
    const results = await Promise.all(
      ["a", "b", "c", "slow"].map((rkey) => call(s, fetch, PUT, putBody(rkey))),
    );
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true]);
    expect(sent.filter((x) => is(x, REFRESH_METHOD)).length).toBe(1);
    const retried = sent.filter(
      (x) => is(x, PUT) && x.headers.authorization === `Bearer ${ACCESS2}`,
    );
    expect(retried.map((x) => x.body.rkey).sort()).toEqual(["a", "b", "c", "slow"]);
  });

  it("a request that sees expiry after two later refreshes retries with the newest token and starts no third refresh", async () => {
    const s = await session();
    const slowExpiry: Route = async (x) => {
      if (!is(x, PUT) || x.headers.authorization !== `Bearer ${ACCESS}`) return undefined;
      await gate;
      return json(400, { error: "ExpiredToken" });
    };
    let open = () => {};
    const gate = new Promise<void>((ok) => (open = ok));
    const { fetch, sent } = fake(slowExpiry, renewing(CHAIN), acceptOnly(ACCESS3));
    const slow = call(s, fetch, PUT, putBody("slow"));
    expect(await refreshSession(s, fetch)).toBeUndefined();
    expect(await refreshSession(s, fetch)).toBeUndefined();
    open();
    expect((await slow).ok).toBe(true);
    expect(sent.filter((x) => is(x, REFRESH_METHOD)).length).toBe(2);
    expect(sent.at(-1)?.headers.authorization === `Bearer ${ACCESS3}`).toBe(true);
  });

  it("a 429 stops the batch; the rest is pending and the status is reported", async () => {
    const s = await session();
    const { fetch, sent } = fake((x) =>
      is(x, PUT) ? json(429, { error: "RateLimitExceeded" }, { "retry-after": "30" }) : undefined,
    );
    const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
      put: [
        { rkey: "a", json: view(1) },
        { rkey: "b", json: view(2) },
      ],
      delete: [],
    });
    expect(r.failed).toEqual([
      { code: "write_rejected", status: 429, name: "RateLimitExceeded", op: "put", rkey: "a" },
    ]);
    expect(r.pending).toEqual(["b"]);
    expect(sent.length).toBe(1);
    expect(s.expired).toBe(false);
  });
});

describe("session refresh, keyed on a generation", () => {
  it("a refresh that returns the same access string still rotates: the next refresh sends the new refresh token", async () => {
    const s = await session();
    const { fetch, sent } = fake(
      renewing([
        [ACCESS, REFRESH],
        [ACCESS, REFRESH2],
        [ACCESS3, REFRESH3],
      ]),
    );
    expect(await refreshSession(s, fetch)).toBeUndefined();
    expect(await refreshSession(s, fetch)).toBeUndefined();
    const auths = sent.map((x) => x.headers.authorization === `Bearer ${REFRESH2}`);
    expect(auths).toEqual([false, true]);
    expect(s.authorization() === `Bearer ${ACCESS3}`).toBe(true);
  });

  it("a late 401 for an older generation does not expire the newer pair", async () => {
    const s = await session();
    let open = () => {};
    const gate = new Promise<void>((ok) => (open = ok));
    const lateRetry: Route = async (x) => {
      if (!is(x, PUT) || x.headers.authorization !== `Bearer ${ACCESS2}`) return undefined;
      await gate;
      return json(401, { error: "AuthRequired" });
    };
    const { fetch, sent } = fake(lateRetry, renewing(CHAIN), acceptOnly(ACCESS3));
    const late = call(s, fetch, PUT, putBody("late"));
    while (!sent.some((x) => is(x, PUT) && x.headers.authorization === `Bearer ${ACCESS2}`)) {
      await later(1);
    }
    expect(await refreshSession(s, fetch)).toBeUndefined();
    open();
    expect((await late).ok).toBe(false);
    expect(s.expired).toBe(false);
    expect((await call(s, fetch, PUT, putBody("next"))).ok).toBe(true);
    expect(sent.filter((x) => is(x, REFRESH_METHOD)).length).toBe(2);
  });

  it("a fetch that re-enters refreshSession before answering shares the refresh already registered", async () => {
    const s = await session();
    const inner = fake(renewing(CHAIN));
    let reentered: Promise<unknown> | undefined;
    const fetch: HttpLike = (url, init) => {
      if (url.endsWith(REFRESH_METHOD) && reentered === undefined) {
        reentered = refreshSession(s, fetch);
      }
      return inner.fetch(url, init);
    };
    expect(await refreshSession(s, fetch)).toBeUndefined();
    expect(await reentered).toBeUndefined();
    expect(inner.sent.filter((x) => is(x, REFRESH_METHOD)).length).toBe(1);
    expect(s.authorization() === `Bearer ${ACCESS2}`).toBe(true);
  });

  it.each([
    ["no handle", { did: DID, accessJwt: ACCESS2, refreshJwt: REFRESH2 }, "refresh_bad_response"],
    [
      "a token with a newline",
      { did: DID, handle: HANDLE, accessJwt: "a\nb", refreshJwt: REFRESH2 },
      "refresh_bad_response",
    ],
    [
      "a token inside the session's public handle",
      { did: DID, handle: "other.test", accessJwt: "example", refreshJwt: REFRESH2 },
      "refresh_echo",
    ],
  ])("a refresh response with %s is refused like a login response", async (_, body, code) => {
    const s = await session();
    const { fetch } = fake((x) => (is(x, REFRESH_METHOD) ? json(200, body) : undefined));
    expect(await refreshSession(s, fetch)).toEqual({ code });
    expect(s.expired).toBe(true);
  });

  it("a login response with a token that is not header-safe is refused", async () => {
    const { fetch } = fake(() =>
      json(200, { did: DID, handle: HANDLE, accessJwt: "a b", refreshJwt: REFRESH }),
    );
    const r = await createSession({ fetch, pdsUrl: PDS, identifier: HANDLE, password: PASSWORD });
    expect(!r.ok && r.failure.code).toBe("login_bad_response");
  });

  it("a 429 named ExpiredToken is a rate limit: no refresh, no retry, the rest pending", async () => {
    const s = await session();
    const { fetch, sent } = fake((x) =>
      is(x, PUT) ? json(429, { error: "ExpiredToken" }) : undefined,
    );
    const r = await new Publisher(s, VIEW_NSID).publish(fetch, {
      put: [
        { rkey: "a", json: view(1) },
        { rkey: "b", json: view(2) },
      ],
      delete: [],
    });
    expect(r.failed).toEqual([
      { code: "write_rejected", status: 429, name: "ExpiredToken", op: "put", rkey: "a" },
    ]);
    expect(r.pending).toEqual(["b"]);
    expect(sent.map((x) => x.url.pathname)).toEqual([`/xrpc/${PUT}`]);
    expect(s.expired).toBe(false);
  });

  it("a redirect whose body cannot be cancelled is still the fixed failure redirect_refused", async () => {
    const body = new ReadableStream({
      cancel() {
        throw new Error(`cancel failed ${PASSWORD}`);
      },
    });
    const r = await createSession({
      fetch: async () => new Response(body, { status: 307, headers: { location: "/x" } }),
      pdsUrl: PDS,
      identifier: HANDLE,
      password: PASSWORD,
    });
    expect(!r.ok && r.failure).toEqual({ code: "redirect_refused", status: 307 });
  });
});

describe("session refresh, stale callers and refresh outcomes", () => {
  it.each([
    ["InvalidToken", () => json(400, { error: "InvalidToken" })],
    ["a bare HTTP 401", () => new Response(null, { status: 401 })],
  ])("%s causes one refresh and a successful retry", async (_, expired) => {
    const s = await session();
    const { fetch, sent } = fake(
      (x) => (is(x, PUT) && x.headers.authorization === `Bearer ${ACCESS}` ? expired() : undefined),
      renewing(CHAIN),
      acceptOnly(ACCESS2),
    );
    expect((await call(s, fetch, PUT, putBody("a"))).ok).toBe(true);
    expect(sent.filter((x) => is(x, REFRESH_METHOD)).length).toBe(1);
  });

  it("a refresh error name that holds a secret is dropped", async () => {
    const s = await session();
    const { fetch } = fake((x) =>
      is(x, REFRESH_METHOD) ? json(400, { error: PASSWORD }) : undefined,
    );
    expect(await refreshSession(s, fetch)).toEqual({ code: "refresh_rejected", status: 400 });
  });

  it("a stale caller that sees expiry while a newer refresh is in flight waits for it and retries with its result", async () => {
    const s = await session();
    let open = () => {};
    const gate = new Promise<void>((ok) => (open = ok));
    const gatedRefresh: Route = async (x) => {
      if (!is(x, REFRESH_METHOD) || x.headers.authorization !== `Bearer ${REFRESH2}`) {
        return undefined;
      }
      await gate;
      return json(200, { did: DID, handle: HANDLE, accessJwt: ACCESS3, refreshJwt: REFRESH3 });
    };
    let release = () => {};
    const held = new Promise<void>((ok) => (release = ok));
    const slowFirst: Route = async (x) => {
      if (!is(x, PUT) || x.headers.authorization !== `Bearer ${ACCESS}`) return undefined;
      await held;
      return json(400, { error: "ExpiredToken" });
    };
    const { fetch, sent } = fake(slowFirst, gatedRefresh, renewing(CHAIN), acceptOnly(ACCESS3));
    const stale = call(s, fetch, PUT, putBody("stale"));
    expect(await refreshSession(s, fetch)).toBeUndefined();
    const second = refreshSession(s, fetch);
    release();
    await later(5);
    open();
    expect(await second).toBeUndefined();
    expect((await stale).ok).toBe(true);
    expect(s.expired).toBe(false);
    expect(sent.at(-1)?.headers.authorization === `Bearer ${ACCESS3}`).toBe(true);
  });

  it("a refresh that completes after the session was marked expired does not report success", async () => {
    const s = await session();
    let open = () => {};
    const gate = new Promise<void>((ok) => (open = ok));
    let release = () => {};
    const held = new Promise<void>((ok) => (release = ok));
    const gatedRefresh: Route = async (x) => {
      if (!is(x, REFRESH_METHOD) || x.headers.authorization !== `Bearer ${REFRESH2}`) {
        return undefined;
      }
      await gate;
      return json(200, { did: DID, handle: HANDLE, accessJwt: ACCESS3, refreshJwt: REFRESH3 });
    };
    const lateRetry: Route = async (x) => {
      if (!is(x, PUT) || x.headers.authorization !== `Bearer ${ACCESS2}`) return undefined;
      await held;
      return json(401, {});
    };
    const { fetch, sent } = fake(lateRetry, gatedRefresh, renewing(CHAIN), acceptOnly());
    const y = call(s, fetch, PUT, putBody("y"));
    while (!sent.some((x) => is(x, PUT) && x.headers.authorization === `Bearer ${ACCESS2}`)) {
      await later(1);
    }
    const refresh = refreshSession(s, fetch);
    await later(5);
    release();
    expect((await y).ok).toBe(false);
    expect(s.expired).toBe(true);
    open();
    expect(await refresh).toEqual({ code: "session_expired" });
    expect(s.expired).toBe(true);
  });
});

describe("session refresh, round 2", () => {
  it("a stale retry waits for a refresh of the current generation that starts while it yields", async () => {
    const s = await session();
    const gates = [0, 1, 2].map(() => {
      let open = () => {};
      const p = new Promise<void>((ok) => (open = ok));
      return { p, open };
    });
    const [gateA, gateB, gateR] = gates as [
      (typeof gates)[0],
      (typeof gates)[0],
      (typeof gates)[0],
    ];
    const routes: Route = async (x) => {
      const auth = x.headers.authorization;
      if (is(x, PUT) && auth === `Bearer ${ACCESS}`) {
        await gateA.p;
        return json(401, {});
      }
      if (is(x, PUT) && auth === `Bearer ${ACCESS2}`) {
        if (x.body.rkey === "b") await gateB.p;
        return json(401, {});
      }
      if (is(x, REFRESH_METHOD) && auth === `Bearer ${REFRESH2}`) {
        await gateR.p;
        return json(200, { did: DID, handle: HANDLE, accessJwt: ACCESS3, refreshJwt: REFRESH3 });
      }
      return undefined;
    };
    const { fetch, sent } = fake(routes, renewing(CHAIN), acceptOnly(ACCESS3));
    const a = call(s, fetch, PUT, putBody("a"));
    await later(1);
    expect(await refreshSession(s, fetch)).toBeUndefined();
    const b = call(s, fetch, PUT, putBody("b"));
    await later(1);
    gateA.open();
    gateB.open();
    await later(5);
    gateR.open();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.ok, rb.ok, s.expired]).toEqual([true, true, false]);
    const retriedA = sent
      .filter((x) => is(x, PUT) && x.body.rkey === "a")
      .map((x) => x.headers.authorization);
    expect(retriedA.map((h) => h === `Bearer ${ACCESS3}`)).toEqual([false, true]);
  });

  it("keeps at most the last four retired pairs in the echo filter", async () => {
    const s = await session();
    const pairs: [string, string][] = Array.from({ length: 7 }, (_, i) => [
      `access.ROUND${i}.sig`,
      `refresh.ROUND${i}.sig`,
    ]);
    const { fetch } = fake(renewing([[ACCESS, REFRESH], ...pairs]));
    for (let i = 0; i < 6; i++) expect(await refreshSession(s, fetch)).toBeUndefined();
    expect([ACCESS, REFRESH].map((x) => s.echoes(x))).toEqual([false, false]);
    expect(
      pairs
        .slice(0, 2)
        .flat()
        .map((x) => s.echoes(x)),
    ).toEqual([false, false, true, true]);
    expect(
      pairs
        .slice(2, 6)
        .flat()
        .every((x) => s.echoes(x)),
    ).toBe(true);
  });
});

describe("session refresh, round 3", () => {
  it("a new call waits for a refresh in flight, and keeps waiting while the next one starts at once", async () => {
    const s = await session();
    let open1 = () => {};
    const gate1 = new Promise<void>((ok) => (open1 = ok));
    let open2 = () => {};
    const gate2 = new Promise<void>((ok) => (open2 = ok));
    const gated: Route = async (x) => {
      if (!is(x, REFRESH_METHOD)) return undefined;
      const second = x.headers.authorization === `Bearer ${REFRESH2}`;
      await (second ? gate2 : gate1);
      const [access, refresh] = second ? [ACCESS3, REFRESH3] : [ACCESS2, REFRESH2];
      return json(200, { did: DID, handle: HANDLE, accessJwt: access, refreshJwt: refresh });
    };
    const { fetch, sent } = fake(gated, acceptOnly(ACCESS3));
    const first = refreshSession(s, fetch);
    const chained = first.then(() => refreshSession(s, fetch));
    const c = call(s, fetch, PUT, putBody("c"));
    await later(5);
    expect(sent.filter((x) => is(x, PUT))).toEqual([]);
    open1();
    await later(5);
    expect(sent.filter((x) => is(x, PUT))).toEqual([]);
    open2();
    expect((await c).ok).toBe(true);
    await chained;
    const puts = sent.filter((x) => is(x, PUT));
    expect(puts.map((x) => x.headers.authorization === `Bearer ${ACCESS3}`)).toEqual([true]);
  });

  it("a refresh that never answers fails as refresh_timeout after the deadline and releases its waiters", async () => {
    vi.useFakeTimers();
    try {
      const logged = await createSession({
        fetch: fake(login).fetch,
        pdsUrl: PDS,
        identifier: HANDLE,
        password: PASSWORD,
        deadlineMs: 30_000,
      });
      if (!logged.ok) throw new Error(logged.message);
      const s = logged.session;
      const { fetch } = fake(
        (x) => (is(x, REFRESH_METHOD) ? new Promise<Response>(() => {}) : undefined),
        acceptOnly(),
      );
      const waiting = call(s, fetch, PUT, putBody("a"));
      await vi.advanceTimersByTimeAsync(30_001);
      const r = await waiting;
      expect(!r.ok && r.failure).toMatchObject({
        code: "session_expired",
        reason: "refresh_timeout",
      });
      expect(s.expired).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
