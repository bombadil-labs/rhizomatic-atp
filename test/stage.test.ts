import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { Server as NetServer, connect, createServer, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CLAIM_NSID, VIEW_NSID } from "../src/index.js";
import { rkeyFor } from "../apps/almanac/almanac.js";
import { LocalNet, onLoopback } from "../apps/almanac/rehearsal.js";
import {
  classifyMember,
  cutsOf,
  formatReport,
  jsonReport,
  keyReport,
  portFree,
  seenInViews,
  stageReport,
  startStage,
  type Stage,
  type StageReport,
} from "../apps/almanac/staging.js";

const LISTEN = NetServer.prototype.listen;

const BASE = 20_000 + 4 * Math.floor(Math.random() * 2_000);
const PORTS = [BASE, BASE + 1, BASE + 2, BASE + 3];
const temp = () => mkdtempSync(join(tmpdir(), "rhizomatic-atp-stage-test-"));
const quiet = () => undefined;
const started: Stage[] = [];

const env = (dir: string, handle: string) =>
  Object.fromEntries(
    readFileSync(join(dir, "accounts", `${handle}.env`), "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  ) as Record<string, string>;

async function xrpc(base: string, nsid: string, body: unknown, token?: string) {
  const res = await fetch(`${base}/xrpc/${nsid}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const outside = Object.values(networkInterfaces())
  .flat()
  .find((a) => a?.family === "IPv4" && !a.internal)?.address;

const connects = (host: string, port: number) =>
  new Promise<boolean>((ok) => {
    const socket = connect(port, host);
    socket.once("connect", () => {
      socket.destroy();
      ok(true);
    });
    socket.once("error", () => ok(false));
  });

const allFree = async () => (await Promise.all(PORTS.map(portFree))).every(Boolean);

afterAll(async () => {
  for (const s of started) await s.stop();
});

describe("the stage", () => {
  it("refuses a --dir nested inside a git working tree and creates nothing", async () => {
    const tree = temp();
    mkdirSync(join(tree, ".git"));
    const dir = join(tree, "deep", "stage");
    const start = startStage({ dir, portBase: BASE, intervalMs: 1000, log: quiet });
    void start.then((s) => started.push(s)).catch(() => undefined);
    await expect(start).rejects.toThrow("stage_dir_inside_git_tree");
    expect(existsSync(join(tree, "deep"))).toBe(false);
  });

  it("refuses a taken port with its number, and creates no staging dir", async () => {
    const blocker = createServer();
    await new Promise<void>((ok) => blocker.listen(BASE + 2, "127.0.0.1", ok));
    const dir = join(temp(), "stage");
    try {
      await expect(
        startStage({ dir, portBase: BASE, intervalMs: 1000, log: quiet }),
      ).rejects.toThrow(`stage_port_taken ${BASE + 2}`);
      expect(existsSync(dir)).toBe(false);
    } finally {
      await new Promise((ok) => blocker.close(ok));
    }
    expect(await allFree()).toBe(true);
  });

  it("a member's valid claim reaches a view; the report names the valid claim, the invalid claim and the claim in the wrong collection; stop frees the ports and a second start works", async () => {
    const dir = join(temp(), "stage");
    const lines: string[] = [];
    const stage = await startStage({
      dir,
      portBase: BASE,
      members: 2,
      intervalMs: 500,
      maxRps: 50,
      log: (l) => lines.push(l),
    });
    started.push(stage);
    const info = stage.info;
    expect(lines[0]).toBe(
      `stage ready dir=${dir} pds_one=${info.pdsOne} pds_two=${info.pdsTwo} bot=${info.bot.did}`,
    );
    for (const port of PORTS) {
      expect(await connects("127.0.0.1", port)).toBe(true);
      if (outside !== undefined) expect(await connects(outside, port)).toBe(false);
    }
    expect(info.members.map((m) => m.handle)).toEqual(["m01.test", "m02.test"]);
    expect(info.bot.handle).toBe("almanac.test");
    expect(info.bot.pds).toBe(info.pdsOne);
    expect(info.claimCollection).toBe(CLAIM_NSID);
    expect(info.viewCollection).toBe(VIEW_NSID);

    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const stageJson = readFileSync(join(dir, "stage.json"), "utf8");
    expect(JSON.parse(stageJson)).toEqual(info);
    const handles = ["m01.test", "m02.test", "almanac.test"];
    expect(readdirSync(join(dir, "accounts")).sort()).toEqual(
      handles.map((h) => `${h}.env`).sort(),
    );
    for (const h of handles) {
      expect(statSync(join(dir, "accounts", `${h}.env`)).mode & 0o777).toBe(0o600);
      const e = env(dir, h);
      expect(Object.keys(e).sort()).toEqual(
        [
          "AT_MCP_APP_PASSWORD",
          "AT_MCP_HANDLE",
          "AT_MCP_NETWORK",
          "AT_MCP_SERVICE",
          "ATP_APP_PASSWORD",
          "ATP_IDENTIFIER",
          "ATP_PDS_URL",
        ].sort(),
      );
      expect(e.AT_MCP_NETWORK).toBe("bluesky");
      expect(e.AT_MCP_HANDLE).toBe(h);
      expect(e.AT_MCP_APP_PASSWORD).toBe(e.ATP_APP_PASSWORD);
      expect((e.ATP_APP_PASSWORD ?? "").length).toBeGreaterThan(8);
      expect(stageJson.includes(e.ATP_APP_PASSWORD as string)).toBe(false);
      expect(lines.join("\n").includes(e.ATP_APP_PASSWORD as string)).toBe(false);
    }

    const m1 = env(dir, "m01.test");
    const login = await xrpc(m1.AT_MCP_SERVICE as string, "com.atproto.server.createSession", {
      identifier: m1.AT_MCP_HANDLE,
      password: m1.AT_MCP_APP_PASSWORD,
    });
    expect(login.status).toBe(200);
    const did = login.body.did as string;
    const token = login.body.accessJwt as string;
    const put = (collection: string, rkey: string, record: Record<string, unknown>) =>
      xrpc(
        m1.AT_MCP_SERVICE as string,
        "com.atproto.repo.putRecord",
        { repo: did, collection, rkey, record: { $type: collection, ...record } },
        token,
      );
    const claim = { subject: "topic:stage-river", key: "length", value: "42 km" };
    const before = Date.now();
    const created = await xrpc(
      m1.AT_MCP_SERVICE as string,
      "com.atproto.repo.createRecord",
      { repo: did, collection: CLAIM_NSID, record: { $type: CLAIM_NSID, ...claim, key: "width" } },
      token,
    );
    const after = Date.now();
    expect(created.status).toBe(200);
    const tidKey = String(created.body.uri).split("/").pop() as string;
    expect(tidKey).toMatch(/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
    expect((await put(CLAIM_NSID, "nodate", claim)).status).toBe(200);
    expect(
      (await put(CLAIM_NSID, "good", { ...claim, createdAt: "2026-11-23T10:00:00Z" })).status,
    ).toBe(200);
    expect((await put(CLAIM_NSID, "bad", { ...claim, createdAt: "yesterday" })).status).toBe(200);
    expect(
      (await put("pub.rhizomatic.claims", "lost", { ...claim, createdAt: "2026-11-23T10:00:00Z" }))
        .status,
    ).toBe(200);
    expect((await put("app.example.post", "shaped", { subject: "x", key: "y" })).status).toBe(200);
    expect((await put("pub.rhizomatic.note", "note", { text: "hello" })).status).toBe(200);
    expect((await put("app.example.other", "plain", { text: "hello" })).status).toBe(200);
    expect((await put("pub.rhizomatician.note", "near", { text: "hello" })).status).toBe(200);

    const viewUrl =
      `${info.bot.pds}/xrpc/com.atproto.repo.getRecord?` +
      new URLSearchParams({
        repo: info.bot.did,
        collection: VIEW_NSID,
        rkey: rkeyFor(claim.subject),
      });
    let view: {
      value?: {
        keys?: {
          latest?: { value?: string; uri?: string };
          claims?: { createdAt?: string; timeFrom?: string }[];
        }[];
      };
    } = {};
    for (let i = 0; i < 100 && view.value?.keys?.length !== 2; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      const res = await fetch(viewUrl);
      if (res.status === 200) view = (await res.json()) as typeof view;
      else await res.body?.cancel();
    }
    expect(view.value?.keys?.[0]?.latest).toEqual({
      value: "42 km",
      uri: `at://${did}/${CLAIM_NSID}/good`,
    });
    expect(view.value?.keys?.[1]?.latest).toEqual({
      value: "42 km",
      uri: `at://${did}/${CLAIM_NSID}/${tidKey}`,
    });
    const line = view.value?.keys?.[1]?.claims?.[0];
    expect(line?.timeFrom).toBe("key");
    const shownAt = Date.parse(line?.createdAt ?? "");
    expect(shownAt).toBeGreaterThanOrEqual(before - 5_000);
    expect(shownAt).toBeLessThanOrEqual(after + 5_000);

    const report = await stageReport(dir);
    const r1 = report.members.find((m) => m.handle === "m01.test");
    expect(r1?.did).toBe(did);
    expect(r1?.collections).toEqual([
      "app.example.other",
      "app.example.post",
      "pub.rhizomatic.claim",
      "pub.rhizomatic.claims",
      "pub.rhizomatic.note",
      "pub.rhizomatician.note",
    ]);
    expect(r1?.claims).toEqual([
      { rkey: tidKey, valid: true, inView: "yes" },
      {
        rkey: "bad",
        valid: false,
        error: "createdAt must be an AT Protocol datetime string, such as 2026-11-22T10:00:00Z",
      },
      { rkey: "good", valid: true, inView: "yes" },
      { rkey: "nodate", valid: false, error: "no createdAt, and the record key is not a TID" },
    ]);
    expect(r1?.wrongCollection).toEqual([
      { collection: "app.example.post", rkey: "shaped" },
      { collection: "pub.rhizomatic.claims", rkey: "lost" },
    ]);
    expect(r1?.otherNamespace).toEqual([{ collection: "pub.rhizomatic.note", rkey: "note" }]);
    expect(report.bot.errors).toEqual([]);
    expect(r1?.summary).toEqual({
      scan: "complete",
      valid: 2,
      invalid: 2,
      wrongCollection: 2,
      otherNamespace: 1,
      inView: "yes",
    });
    const r2 = report.members.find((m) => m.handle === "m02.test");
    expect(r2?.summary).toEqual({
      scan: "complete",
      valid: 0,
      invalid: 0,
      wrongCollection: 0,
      otherNamespace: 0,
      inView: "no",
    });
    const bounded = await stageReport(dir, { maxCollections: 1 });
    const b1 = bounded.members.find((m) => m.handle === "m01.test");
    expect(b1?.claims).toEqual(r1?.claims);
    expect(b1?.summary.scan).toBe("incomplete (more than 1 other collections)");
    expect(b1?.summary.inView).toBe("yes");
    const b2 = bounded.members.find((m) => m.handle === "m02.test");
    expect(b2?.summary.scan).toBe("complete");
    expect(report.bot.index).toEqual({
      subjects: 1,
      staleRepos: [],
      withheld: 0,
      claimedTwice: [],
    });
    expect(report.bot.views).toEqual([
      {
        rkey: rkeyFor(claim.subject),
        subject: claim.subject,
        keys: [
          {
            key: "length",
            latest: "42 km",
            selfFirst: "42 km",
            keepAll: ["42 km"],
            disputed: [],
            claims: 1,
            disputedClaims: 0,
            retractedClaims: 0,
            conflict: false,
          },
          {
            key: "width",
            latest: "42 km",
            selfFirst: "42 km",
            keepAll: ["42 km"],
            disputed: [],
            claims: 1,
            disputedClaims: 0,
            retractedClaims: 0,
            conflict: false,
          },
        ],
      },
    ]);
    const text = formatReport(report);
    expect(text).toContain("claim attempt in the wrong collection: pub.rhizomatic.claims lost");
    expect(text).toContain(
      "m01.test summary: scan=complete valid=2 invalid=2 wrong_collection=2 other_namespace_records=1 in_view=yes",
    );

    expect(await stage.stop()).toBeUndefined();
    started.pop();
    expect(await allFree()).toBe(true);
    expect(existsSync(join(dir, "stage.json"))).toBe(true);

    const again = join(temp(), "stage");
    const second = await startStage({
      dir: again,
      portBase: BASE,
      members: 1,
      botPds: "two",
      intervalMs: 500,
      clean: true,
      log: quiet,
    });
    started.push(second);
    expect(second.info.pdsOne).toBe(info.pdsOne);
    expect(second.info.bot.pds).toBe(second.info.pdsTwo);
    const m = env(again, "m01.test");
    const big = await xrpc(m.ATP_PDS_URL as string, "com.atproto.server.createSession", {
      identifier: m.ATP_IDENTIFIER,
      password: m.ATP_APP_PASSWORD,
    });
    const bigDid = big.body.did as string;
    for (let i = 0; i < 45; i++) {
      const r = await xrpc(
        m.ATP_PDS_URL as string,
        "com.atproto.repo.putRecord",
        {
          repo: bigDid,
          collection: "pub.rhizomatic.note",
          rkey: `n${i}`,
          record: { $type: "pub.rhizomatic.note", text: "x".repeat(95_000) },
        },
        big.body.accessJwt as string,
      );
      expect(r.status).toBe(200);
    }
    const large = (await stageReport(again)).members[0];
    expect(large?.otherNamespace.length).toBe(45);
    expect(large?.summary.scan).toBe("complete");
    expect(await second.stop()).toBeUndefined();
    started.pop();
    expect(existsSync(again)).toBe(false);
    expect(await allFree()).toBe(true);
  }, 60_000);

  it("a stop during startup closes what started, removes the staging dir and frees the ports", async () => {
    const dir = join(temp(), "stage");
    const controller = new AbortController();
    const real = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      if (String(url).includes("createAppPassword")) controller.abort();
      return real(url, init);
    };
    try {
      const start = startStage({
        dir,
        portBase: BASE,
        members: 1,
        intervalMs: 500,
        signal: controller.signal,
        log: quiet,
      });
      void start.then((s) => started.push(s)).catch(() => undefined);
      await expect(start).rejects.toThrow("stage_stopped");
    } finally {
      globalThis.fetch = real;
    }
    expect(existsSync(dir)).toBe(false);
    expect(await allFree()).toBe(true);
  }, 30_000);
});

describe("the local network's listeners", () => {
  const address = (listen: (s: NetServer, ready: () => void) => void) =>
    onLoopback(
      () =>
        new Promise<string>((ok) => {
          const s = createServer();
          listen(s, () => {
            const a = (s.address() as AddressInfo).address;
            s.close(() => ok(a));
          });
        }),
    );

  it("bind 127.0.0.1 for a port number, an options object, a wildcard host and no port", async () => {
    expect(await address((s, r) => s.listen(0, r))).toBe("127.0.0.1");
    expect(await address((s, r) => s.listen(0, "0.0.0.0", r))).toBe("127.0.0.1");
    expect(await address((s, r) => s.listen({ port: 0 }, r))).toBe("127.0.0.1");
    expect(await address((s, r) => s.listen({ port: 0, host: "::" }, r))).toBe("127.0.0.1");
    expect(await address((s, r) => s.listen(r))).toBe("127.0.0.1");
    expect(NetServer.prototype.listen).toBe(LISTEN);
  });

  it("refuse a second start while one is under way, and restore listen after it", async () => {
    const first = LocalNet.start();
    const second = LocalNet.start();
    await expect(second).rejects.toThrow("local_net_start_in_progress");
    await (await first).stop();
    expect(NetServer.prototype.listen).toBe(LISTEN);
  }, 30_000);

  it("restore listen and free every port when a start throws", async () => {
    const blocker = createServer();
    await new Promise<void>((ok) => blocker.listen(BASE + 1, "127.0.0.1", ok));
    try {
      const ports = { plc: BASE, one: BASE + 1, two: BASE + 2, appview: BASE + 3 };
      await expect(LocalNet.start(ports)).rejects.toThrow();
    } finally {
      await new Promise((ok) => blocker.close(ok));
    }
    expect(NetServer.prototype.listen).toBe(LISTEN);
    expect(await allFree()).toBe(true);
  }, 30_000);

  it("stop closes every server when one close rejects, then reports the failure", async () => {
    const net = await LocalNet.start({
      plc: BASE,
      one: BASE + 1,
      two: BASE + 2,
      appview: BASE + 3,
    });
    const second = (net as unknown as { second: { close: () => Promise<void> } }).second;
    const close = second.close.bind(second);
    second.close = () => Promise.reject(new Error("close refused"));
    await expect(net.stop()).rejects.toThrow("local_net_stop_failed");
    expect(await portFree(BASE)).toBe(true);
    expect(await portFree(BASE + 1)).toBe(true);
    expect(await portFree(BASE + 3)).toBe(true);
    await close();
    expect(await allFree()).toBe(true);
  }, 30_000);
});

const MEMBER = {
  handle: "m01.test",
  did: "did:plc:member",
  pds: "http://localhost:1",
  env: "accounts/m01.test.env",
};
const BOT = "did:plc:bot";
const CID_A = "bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CID_B = "bafyreibbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const body = (value = "42 km") => ({
  $type: CLAIM_NSID,
  subject: "topic:x",
  key: "k",
  value,
  createdAt: "2026-11-23T10:00:00Z",
});
const item = (collection: string, rkey: string, value: unknown, cid = CID_A) => ({
  uri: `at://${MEMBER.did}/${collection}/${rkey}`,
  cid,
  value,
});
const claimUri = (rkey: string) => `at://${MEMBER.did}/${CLAIM_NSID}/${rkey}`;
const viewOf = (keys: unknown[]) => ({
  uri: `at://${BOT}/${VIEW_NSID}/s.topic:x`,
  cid: CID_A,
  value: { $type: VIEW_NSID, kind: "subject", subject: "topic:x", keys },
});
const only = (claims: unknown[]) => new Map([[CLAIM_NSID, { records: claims }]]);

describe("the report's classification", () => {
  const none = seenInViews([]);

  it("uses the reader's admission: a 512-character rkey is invalid and keeps its rkey, a bad CID fails the poll envelope", () => {
    const long = "a".repeat(512);
    const r = classifyMember(
      MEMBER,
      only([item(CLAIM_NSID, long, body()), item(CLAIM_NSID, "cid", body(), "xyz")]),
      [],
      none,
    );
    expect(r.claims).toEqual([
      { rkey: long, valid: false, error: "uri is longer than 512 bytes" },
      {
        rkey: "cid",
        valid: false,
        error: "poll_envelope: the poll refuses this entry, so the read of this repository fails",
      },
    ]);
  });

  it("a claim is in a view only as the same version: another CID at its URI is old_version", () => {
    const seen = seenInViews([
      viewOf([{ key: "k", keepAll: [], claims: [{ uri: claimUri("good"), cid: CID_A }] }]),
    ]);
    const same = classifyMember(MEMBER, only([item(CLAIM_NSID, "good", body())]), [], seen);
    expect(same.claims[0]?.inView).toBe("yes");
    const edited = classifyMember(
      MEMBER,
      only([item(CLAIM_NSID, "good", body("43 km"), CID_B)]),
      [],
      seen,
    );
    expect(edited.claims[0]?.inView).toBe("old_version");
    expect(edited.summary.inView).toBe("old_version");
  });

  it("an answer reference counts when no claim line names the URI; another value there is old_version", () => {
    const answer = { value: "42 km", uri: claimUri("good") };
    const seen = seenInViews([
      viewOf([{ key: "k", keepAll: [{ author: MEMBER.did, ...answer }], claims: [] }]),
    ]);
    const kept = classifyMember(MEMBER, only([item(CLAIM_NSID, "good", body())]), [], seen);
    expect(kept.claims[0]?.inView).toBe("yes");
    const latest = seenInViews([viewOf([{ key: "k", latest: answer, keepAll: [], claims: [] }])]);
    expect(
      classifyMember(MEMBER, only([item(CLAIM_NSID, "good", body())]), [], latest).claims[0]
        ?.inView,
    ).toBe("yes");
    const changed = classifyMember(
      MEMBER,
      only([item(CLAIM_NSID, "good", body("43 km"), CID_B)]),
      [],
      seen,
    );
    expect(changed.claims[0]?.inView).toBe("old_version");
  });

  it("an unread view makes in_view unknown, and a failed claim listing makes the scan incomplete with no definite count", () => {
    const partial = seenInViews([], "too_many_items");
    const r = classifyMember(MEMBER, only([item(CLAIM_NSID, "good", body())]), [], partial);
    expect(r.claims[0]?.inView).toBe("unknown");
    expect(r.summary.inView).toBe("unknown");
    const tooLarge = seenInViews([
      { ...viewOf([]), value: { $type: VIEW_NSID, subject: "topic:x", tooLarge: true } },
    ]);
    expect(
      classifyMember(MEMBER, only([item(CLAIM_NSID, "good", body())]), [], tooLarge).summary.inView,
    ).toBe("unknown");
    const failed = classifyMember(
      MEMBER,
      new Map([[CLAIM_NSID, { records: [], error: "http_500" }]]),
      ["describeRepo network"],
      none,
    );
    expect(failed.summary).toEqual({
      scan: "incomplete (describeRepo network, listRecords pub.rhizomatic.claim http_500)",
      valid: 0,
      invalid: 0,
      wrongCollection: 0,
      otherNamespace: 0,
      inView: "unknown",
    });
    const text = formatReport({
      pdsOne: "http://localhost:1",
      pdsTwo: "http://localhost:2",
      members: [failed],
      bot: { handle: "almanac.test", did: BOT, pds: "http://localhost:1", views: [], errors: [] },
    });
    expect(text).toContain(
      "m01.test summary: scan=incomplete (describeRepo network, listRecords pub.rhizomatic.claim http_500) valid>=0 invalid>=0 wrong_collection>=0 other_namespace_records>=0 in_view=unknown",
    );
  });

  it("counts claim-shaped records outside the claim collection apart from other pub.rhizomatic. records", () => {
    const shaped = { subject: "topic:x", key: "k" };
    const r = classifyMember(
      MEMBER,
      new Map([
        [CLAIM_NSID, { records: [] }],
        ["app.example.post", { records: [item("app.example.post", "a", shaped)] }],
        ["pub.rhizomatic.claims", { records: [item("pub.rhizomatic.claims", "b", shaped)] }],
        ["pub.rhizomatic.note", { records: [item("pub.rhizomatic.note", "c", { text: "x" })] }],
        [VIEW_NSID, { records: [item(VIEW_NSID, "d", { text: "x" })] }],
        ["pub.rhizomatician.note", { records: [item("pub.rhizomatician.note", "e", { a: 1 })] }],
        ["app.example.other", { records: [item("app.example.other", "f", { text: "x" })] }],
      ]),
      [],
      none,
    );
    expect(r.wrongCollection).toEqual([
      { collection: "app.example.post", rkey: "a" },
      { collection: "pub.rhizomatic.claims", rkey: "b" },
    ]);
    expect(r.otherNamespace).toEqual([
      { collection: VIEW_NSID, rkey: "d" },
      { collection: "pub.rhizomatic.note", rkey: "c" },
    ]);
  });

  it("a key report names the disputed answers and counts the disputed and retracted claims", () => {
    const yes = { value: "yes", uri: "at://a", disputed: true };
    const no = { value: "no", uri: "at://b" };
    const k = keyReport({
      key: "fetches_urls",
      latest: no,
      selfFirst: yes,
      keepAll: [no, yes],
      conflict: true,
      claims: [
        { retracted: false, disputedBy: [{ uri: "at://b", author: "did:plc:b" }] },
        { retracted: false, disputedBy: [] },
        { retracted: true, disputedBy: [] },
      ],
    });
    expect(k).toEqual({
      key: "fetches_urls",
      latest: "no",
      selfFirst: "yes",
      keepAll: ["no", "yes"],
      disputed: ["selfFirst", "keepAll[1]"],
      claims: 3,
      disputedClaims: 1,
      retractedClaims: 1,
      conflict: true,
    });
    const text = formatReport({
      pdsOne: "http://localhost:1",
      pdsTwo: "http://localhost:2",
      members: [],
      bot: {
        handle: "almanac.test",
        did: BOT,
        pds: "http://localhost:1",
        views: [{ rkey: "s.tool:x", subject: "tool:x", keys: [k] }],
        errors: [],
      },
    });
    expect(text).toContain(
      'key "fetches_urls": latest="no" selfFirst="yes" keepAll=["no", "yes"] disputed=[selfFirst keepAll[1]] claims=3 disputed_claims=1 retracted_claims=1 conflict=yes',
    );
  });

  it("a cut view makes in_view unknown, and the report prints each cut: history, omitted answers and subjects, and a truncated key", () => {
    for (const cut of [{ historyTruncated: 2 }, { omitted: [{ author: BOT, answers: 1 }] }]) {
      const seen = seenInViews([{ ...viewOf([]), value: { ...viewOf([]).value, ...cut } }]);
      const r = classifyMember(MEMBER, only([item(CLAIM_NSID, "good", body())]), [], seen);
      expect(r.claims[0]?.inView).toBe("unknown");
    }
    expect(
      cutsOf({
        historyTruncated: 4,
        omitted: [{ author: "did:plc:b", answers: 2 }, { author: 7 }],
        omittedTruncated: 1,
        tooLarge: false,
      }),
    ).toEqual({ historyTruncated: 4, omitted: ["did:plc:b:2"], omittedTruncated: 1 });
    expect(cutsOf({ tooLarge: true, subjectsTruncated: 3 })).toEqual({
      tooLarge: true,
      subjectsTruncated: 3,
    });
    const k = keyReport({ key: "k", keepAll: [], conflict: true, answersTruncated: true });
    expect(k.answersTruncated).toBe(true);
    const text = formatReport({
      pdsOne: "http://localhost:1",
      pdsTwo: "http://localhost:2",
      members: [],
      bot: {
        handle: "almanac.test",
        did: BOT,
        pds: "http://localhost:1",
        index: {
          subjects: 1,
          staleRepos: [],
          withheld: 0,
          claimedTwice: [],
          cuts: { subjectsTruncated: 3, omitted: ["did:plc:b:3"] },
        },
        views: [
          {
            rkey: "s.tool:x",
            subject: "tool:x",
            keys: [k],
            cuts: { historyTruncated: 4, omitted: ["did:plc:b:2"], omittedTruncated: 1 },
          },
        ],
        errors: [],
      },
    });
    expect(text).toContain("  index cut: subjectsTruncated=3 omitted=[did:plc:b:3]");
    expect(text).toContain("    cut: historyTruncated=4 omitted=[did:plc:b:2] omittedTruncated=1");
    expect(text).toContain("conflict=yes answers_truncated");
  });

  it("the JSON report escapes C0 and C1 control characters", () => {
    const report: StageReport = {
      pdsOne: "http://localhost:1",
      pdsTwo: "http://localhost:2",
      members: [],
      bot: {
        handle: "almanac.test",
        did: BOT,
        pds: "http://localhost:1",
        views: [{ rkey: "s.x", subject: "topic:\u0007\u009b\u007f2J", keys: [] }],
        errors: [],
      },
    };
    const json = jsonReport(report);
    expect(/[\u0000-\u001f\u007f-\u009f]/.test(json.replace(/\n/g, ""))).toBe(false);
    expect(json).toContain("topic:\\u0007\\u009b\\u007f2J");
    expect(JSON.parse(json)).toEqual(report);
  });
});
