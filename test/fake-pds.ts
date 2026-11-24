import {
  CLAIM_NSID,
  createSession,
  type HttpLike,
  type PollState,
  type Session,
  type SourcesState,
} from "../src/index.js";

export const PDS = "https://pds.example";
export const ME = "did:plc:almanacself";
export const PASSWORD = "PlainFixturePassword";
export const ACCESS = "access.FIXTUREACCESS.sig";
export const REFRESH = "refresh.FIXTUREREFRESH.sig";
export const SECRETS = [PASSWORD, ACCESS, REFRESH];

export interface Held {
  cid: string;
  value: Record<string, unknown>;
}

export const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export class FakePds {
  readonly repos = new Map<string, Map<string, Held>>();
  readonly revs = new Map<string, number>();
  did = ME;
  cidPrefix = "bafyfake";
  readonly inactive = new Set<string>();
  readonly revNames = new Map<string, string>();
  escape = false;
  pageCap = Infinity;
  readonly sent: {
    method: string;
    repo?: string;
    collection?: string;
    body?: Record<string, unknown>;
    redirect?: string;
  }[] = [];
  fault: ((method: string, url: URL) => Response | undefined) | undefined;
  private n = 0;

  put(did: string, collection: string, rkey: string, value: Record<string, unknown>): Held {
    const repo = this.repos.get(did) ?? new Map<string, Held>();
    this.repos.set(did, repo);
    const held = {
      cid: `${this.cidPrefix}${String(++this.n).replace(/\d/g, (d) => "abcdefghij"[Number(d)] as string)}`,
      value,
    };
    repo.set(`${collection}/${rkey}`, held);
    this.revs.set(did, this.n);
    return held;
  }

  claim(did: string, rkey: string, subject: string, value: string, extra: object = {}) {
    return this.put(did, CLAIM_NSID, rkey, {
      $type: CLAIM_NSID,
      subject,
      key: "k",
      value,
      createdAt: "2026-01-01T00:00:00Z",
      ...extra,
    });
  }

  records(did: string, collection: string) {
    return [...(this.repos.get(did) ?? new Map<string, Held>())]
      .filter(([k]) => k.startsWith(`${collection}/`))
      .map(([k, h]) => ({ uri: `at://${did}/${k}`, cid: h.cid, value: h.value }));
  }

  readonly fetch: HttpLike = async (url, init) => {
    const u = new URL(url);
    const method = u.pathname.replace("/xrpc/", "");
    const body =
      init?.body === undefined
        ? undefined
        : (JSON.parse(String(init.body)) as Record<string, unknown>);
    const repo = (body?.repo as string | undefined) ?? u.searchParams.get("repo") ?? undefined;
    const collection =
      (body?.collection as string | undefined) ?? u.searchParams.get("collection") ?? undefined;
    this.sent.push({
      method,
      ...(repo === undefined ? {} : { repo }),
      ...(collection === undefined ? {} : { collection }),
      ...(body === undefined ? {} : { body }),
      ...(init?.redirect === undefined ? {} : { redirect: init.redirect }),
    });
    const faulted = this.fault?.(method, u);
    if (faulted !== undefined) return faulted;
    if (method === "com.atproto.server.createSession") {
      return reply(200, {
        did: this.did,
        handle: "almanac.example",
        accessJwt: ACCESS,
        refreshJwt: REFRESH,
      });
    }
    if (method === "com.atproto.sync.listRepos") {
      return reply(200, {
        repos: [...this.revs].map(([did, rev]) => ({
          did,
          rev: this.revNames.get(did) ?? `rev${rev}`,
          active: !this.inactive.has(did),
        })),
      });
    }
    if (method === "com.atproto.sync.getLatestCommit") {
      const did = u.searchParams.get("did") ?? "";
      const rev = this.revs.get(did);
      if (rev === undefined) return reply(400, { error: "RepoNotFound" });
      return reply(200, { cid: "bafyfakecommit", rev: this.revNames.get(did) ?? `rev${rev}` });
    }
    if (
      method === "com.atproto.repo.listRecords" &&
      repo !== ME &&
      (!this.revs.has(repo as string) || this.inactive.has(repo as string))
    ) {
      return reply(400, { error: "RepoNotFound" });
    }
    if (method === "com.atproto.repo.listRecords") {
      const all = this.records(repo as string, collection as string);
      const start = Number(u.searchParams.get("cursor") ?? 0);
      const end = start + Math.min(this.pageCap, Number(u.searchParams.get("limit") ?? 50));
      const text = JSON.stringify({
        records: all.slice(start, end),
        ...(end < all.length ? { cursor: String(end) } : {}),
      });
      return new Response(
        this.escape
          ? text.replace(
              /[\u0080-\uffff]/g,
              (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
            )
          : text,
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const write = ["putRecord", "createRecord", "deleteRecord"].find((m) => method.endsWith(m));
    if (write === undefined) return reply(400, { error: "Unknown" });
    if (init?.headers === undefined || !JSON.stringify(init.headers).includes(ACCESS)) {
      return reply(401, { error: "AuthRequired" });
    }
    const rkey = body?.rkey as string;
    const key = `${collection}/${rkey}`;
    const current = this.repos.get(repo as string)?.get(key);
    if (
      body !== undefined &&
      "swapRecord" in body &&
      (body.swapRecord ?? undefined) !== current?.cid
    ) {
      return reply(400, { error: "InvalidSwap" });
    }
    if (write === "deleteRecord") {
      this.repos.get(repo as string)?.delete(key);
      this.revs.set(repo as string, ++this.n);
      return reply(200, {});
    }
    if (write === "createRecord" && current !== undefined)
      return reply(400, { error: "RecordExists" });
    const held = this.put(
      repo as string,
      collection as string,
      rkey,
      body?.record as Record<string, unknown>,
    );
    return reply(200, { uri: `at://${repo}/${key}`, cid: held.cid });
  };

  count(method: string, collection?: string) {
    return this.sent.filter(
      (s) => s.method.endsWith(method) && (collection === undefined || s.collection === collection),
    ).length;
  }
}

export async function login(pds: FakePds, pdsUrl = PDS): Promise<Session> {
  const s = await createSession({
    fetch: pds.fetch,
    pdsUrl,
    identifier: ME,
    password: PASSWORD,
  });
  if (!s.ok) throw new Error(s.message);
  return s.session;
}

export function wrap(poll: PollState, pinned = true): SourcesState {
  const dids = pinned ? [...Object.keys(poll.repos), ...Object.keys(poll.failures)] : [];
  return {
    collection: poll.collection,
    sources: { [poll.pdsUrl]: poll },
    pins: Object.fromEntries([...new Set(dids)].sort().map((did) => [did, poll.pdsUrl])),
  };
}

export const inner = (s: SourcesState | undefined): PollState | undefined => s?.sources[PDS];
