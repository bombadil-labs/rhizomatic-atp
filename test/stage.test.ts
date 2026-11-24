import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { connect, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CLAIM_NSID, VIEW_NSID } from "../src/index.js";
import { rkeyFor } from "../apps/almanac/almanac.js";
import {
  formatReport,
  portFree,
  stageReport,
  startStage,
  type Stage,
} from "../apps/almanac/staging.js";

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

    const viewUrl =
      `${info.bot.pds}/xrpc/com.atproto.repo.getRecord?` +
      new URLSearchParams({
        repo: info.bot.did,
        collection: VIEW_NSID,
        rkey: rkeyFor(claim.subject),
      });
    let view: { value?: { keys?: { latest?: { value?: string; uri?: string } }[] } } = {};
    for (let i = 0; i < 100 && view.value === undefined; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      const res = await fetch(viewUrl);
      if (res.status === 200) view = (await res.json()) as typeof view;
      else await res.body?.cancel();
    }
    expect(view.value?.keys?.[0]?.latest).toEqual({
      value: "42 km",
      uri: `at://${did}/${CLAIM_NSID}/good`,
    });

    const report = await stageReport(dir);
    const r1 = report.members.find((m) => m.handle === "m01.test");
    expect(r1?.did).toBe(did);
    expect(r1?.collections).toEqual([
      "app.example.other",
      "app.example.post",
      "pub.rhizomatic.claim",
      "pub.rhizomatic.claims",
      "pub.rhizomatic.note",
    ]);
    expect(r1?.claims).toEqual([
      {
        rkey: "bad",
        valid: false,
        error: "createdAt must be an AT Protocol datetime string, such as 2026-11-22T10:00:00Z",
      },
      { rkey: "good", valid: true, inView: true },
    ]);
    expect(r1?.wrongCollection).toEqual([
      { collection: "app.example.post", rkey: "shaped" },
      { collection: "pub.rhizomatic.claims", rkey: "lost" },
      { collection: "pub.rhizomatic.note", rkey: "note" },
    ]);
    expect(r1?.errors).toEqual([]);
    expect(report.bot.errors).toEqual([]);
    expect(r1?.summary).toEqual({ valid: 1, invalid: 1, wrongCollection: 3, inView: true });
    const r2 = report.members.find((m) => m.handle === "m02.test");
    expect(r2?.summary).toEqual({ valid: 0, invalid: 0, wrongCollection: 0, inView: false });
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
            claims: 1,
            conflict: false,
          },
        ],
      },
    ]);
    const text = formatReport(report);
    expect(text).toContain("claim attempt in the wrong collection: pub.rhizomatic.claims lost");
    expect(text).toContain("m01.test summary: valid=1 invalid=1 wrong_collection=3 in_view=yes");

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
    expect(await second.stop()).toBeUndefined();
    started.pop();
    expect(existsSync(again)).toBe(false);
    expect(await allFree()).toBe(true);
  }, 60_000);
});
