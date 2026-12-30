// A restartable observation of one PDS listing. As with pull, the service can omit records.
// Spec 20 §4 motivates the checkpoint discipline. This is not a signed tree traversal.
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { COLLECTION, prepareRecord } from "rhizomatic/at";
import {
  claimFile,
  latestCommit,
  listPage,
  readMember,
  MAX_FILE,
  MAX_PAGES,
  MAX_RECORDS,
  MAX_MEMBER_OCTETS,
} from "./carrier.mjs";
import { Refusal } from "./pds.mjs";

// One private, trusted local directory per subscription. Never open an arbitrary caller's DB.
function checkpoint(db, scope) {
  db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    BEGIN EXCLUSIVE;
    CREATE TABLE IF NOT EXISTS progress(id INTEGER PRIMARY KEY, scope TEXT, value TEXT);
    CREATE TABLE IF NOT EXISTS cursors(cursor TEXT PRIMARY KEY, epoch INTEGER);
    CREATE INDEX IF NOT EXISTS old_cursors ON cursors(epoch);
    CREATE TABLE IF NOT EXISTS members(key TEXT PRIMARY KEY, cid TEXT, epoch INTEGER,
      ref TEXT, kind TEXT, UNIQUE(epoch,ref,kind));
    CREATE TABLE IF NOT EXISTS payloads(key TEXT PRIMARY KEY, bytes BLOB);
    COMMIT`);
  const row = db.prepare("SELECT scope,value FROM progress WHERE id=1").get();
  if (row && row.scope !== scope)
    throw new Refusal("checkpoint belongs to a different subscription");
  const state = row ? JSON.parse(row.value) : { epoch: 0, partial: "partial-" + randomUUID() };
  const save = db.prepare("INSERT OR REPLACE INTO progress VALUES(1,?,?)");
  function commit(change) {
    db.exec("BEGIN");
    try {
      change();
      save.run(scope, JSON.stringify(state));
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      if (error.errcode === 2067)
        throw new Refusal("a claim needs exactly one assertion and one author proof");
      throw error;
    }
  }

  // A newer observation supersedes the cursor, never the cached bytes at identical keys and CIDs.
  function observe(head) {
    if (state.head) {
      if (head.rev < state.head.rev) throw new Refusal("older reported revision");
      if (head.rev === state.head.rev) {
        if (state.disputed || head.cid !== state.head.cid) {
          commit(() => {
            state.disputed = true;
          });
          throw new Refusal("conflicting commits at the same revision");
        }
        return false;
      }
    }
    commit(() =>
      Object.assign(state, {
        head,
        epoch: state.epoch + 1,
        disputed: false,
        listed: false,
        cursor: null,
        stage: null,
      }),
    );
    return true;
  }

  const cursorSeen = db.prepare("SELECT epoch FROM cursors WHERE cursor=?");
  const cursorPut = db.prepare("INSERT OR REPLACE INTO cursors VALUES(?,?)");
  const seen = db.prepare("SELECT epoch FROM members WHERE key=?");
  const add = db.prepare(`INSERT INTO members(key,cid,epoch) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET epoch=excluded.epoch, cid=excluded.cid,
    ref=CASE WHEN cid=excluded.cid THEN ref END, kind=CASE WHEN cid=excluded.cid THEN kind END`);
  function page({ records, next }) {
    commit(() => {
      for (const { key, cid } of records) {
        if (seen.get(key)?.epoch === state.epoch)
          throw new Refusal("the record list repeats a key");
        add.run(key, cid, state.epoch);
      }
      if (next === undefined) state.listed = true;
      else {
        if (cursorSeen.get(next)?.epoch === state.epoch)
          throw new Refusal("the record list repeats a cursor");
        cursorPut.run(next, state.epoch);
        state.cursor = next;
      }
    });
  }
  return { state, commit, observe, page };
}

function checked({ key, cid, bytes, ref, kind }) {
  const record = prepareRecord(bytes);
  if (
    !record.ok ||
    record.key !== key ||
    record.cid !== cid ||
    record.outcome.kind !== kind ||
    Buffer.from(record.outcome.ref).toString("hex") !== ref
  )
    throw new Refusal("invalid cached member");
  return { bytes, outcome: record.outcome };
}

// File contents and their directory entry precede the marker. A crash before the marker
// can leave just the next file, which the same group rewrites. Only the final rename is public.
function stageFile(stage, ref, bytes) {
  fs.writeFileSync(join(stage, ref + ".cbor"), bytes, { flush: true, mode: 0o600 });
  const fd = fs.openSync(stage, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// The checkpoint owns one random staging name across epochs. Reclaim a superseded
// or interrupted rename in bounded steps before starting another export.
function clearStage(stage) {
  const stat = fs.lstatSync(stage, { throwIfNoEntry: false });
  if (!stat) return true;
  if (!stat.isDirectory()) throw new Refusal("invalid staging directory");
  const dir = fs.opendirSync(stage);
  try {
    for (let n = 0; n < 100; n++) {
      const file = dir.readSync();
      if (!file) {
        fs.rmdirSync(stage);
        return true;
      }
      if (!file.isFile() || !/^[0-9a-f]{64}\.cbor$/.test(file.name))
        throw new Refusal("unexpected staging entry");
      fs.unlinkSync(join(stage, file.name));
    }
  } finally {
    dir.closeSync();
  }
  return false;
}

async function advance(db, pds, args, scope, out, requireNew) {
  const { did, signer } = args;
  let steps = args.steps ?? MAX_RECORDS;
  const { state, commit, observe, page } = checkpoint(db, scope);
  const head = await latestCommit(pds, did);
  observe(head);
  const { epoch } = state;
  if (!/^partial-[0-9a-f-]{36}$/.test(state.partial)) throw new Refusal("invalid staging name");
  const stage = join(args.state, state.partial);
  const paused = { done: false, rev: head.rev };
  // The unique index puts unfilled records (NULL ref) first, then consecutive pairs.
  const pending = db.prepare("SELECT key,cid FROM members WHERE epoch=? AND ref IS NULL LIMIT 1");
  const fill = db.prepare("UPDATE members SET ref=?,kind=? WHERE key=?");
  const cache = db.prepare("INSERT OR REPLACE INTO payloads VALUES(?,?)");
  const expired = db.prepare(
    "SELECT key,length(bytes) AS size FROM members LEFT JOIN payloads USING(key) WHERE epoch<? LIMIT 1",
  );
  const prune = db.prepare(
    "DELETE FROM cursors WHERE rowid IN (SELECT rowid FROM cursors WHERE epoch<? LIMIT 100)",
  );
  const nextRef = db.prepare(
    "SELECT ref FROM members WHERE epoch=? AND ref>? ORDER BY ref LIMIT 1",
  );
  const group = db.prepare(
    "SELECT key,cid,bytes,ref,kind FROM members LEFT JOIN payloads USING(key) WHERE epoch=? AND ref=?",
  );
  let pages = 0,
    octets = 0;
  while (steps-- > 0) {
    if (!state.listed) {
      if (pages++ === MAX_PAGES) return paused;
      page(await listPage(pds, did, state.cursor));
      continue;
    }
    // Prune in small transactions. Bytes absent from this listing cannot contribute.
    if (prune.run(epoch).changes) continue;
    if (octets + MAX_FILE > MAX_MEMBER_OCTETS) return paused;
    const old = expired.get(epoch);
    if (old) {
      commit(() => {
        db.prepare("DELETE FROM members WHERE key=?").run(old.key);
        db.prepare("DELETE FROM payloads WHERE key=?").run(old.key);
      });
      octets += old.size ?? 0;
      continue;
    }
    const todo = pending.get(epoch);
    if (todo) {
      const { bytes, outcome } = await readMember(pds, did, todo.key, todo.cid);
      if (outcome.kind !== "body" && outcome.kind !== "proof")
        throw new Refusal("expected an assertion or proof");
      octets += bytes.length;
      commit(() => {
        cache.run(todo.key, bytes);
        fill.run(Buffer.from(outcome.ref).toString("hex"), outcome.kind, todo.key);
      });
      continue;
    }
    if (!state.stage) {
      if (!clearStage(stage)) continue;
      fs.mkdirSync(stage, { mode: 0o700 });
      commit(() => Object.assign(state, { stage: true, after: "", count: 0 }));
    }
    const row = nextRef.get(epoch, state.after);
    if (!row) {
      if (!state.count) throw new Refusal("no claim from the expected signer");
      if (observe(await latestCommit(pds, did)))
        throw new Refusal("the repository changed during the pull");
      await requireNew(out);
      const { count } = state;
      // Clear before rename. After a crash we may redo local output, never republish a partial directory.
      commit(() => {
        state.stage = null;
      });
      fs.renameSync(stage, out);
      return { done: true, count, rev: head.rev };
    }
    const pair = group.all(epoch, row.ref);
    const claim = claimFile(pair.map(checked));
    octets += claim.bytes.length;
    if (claim.author === signer) {
      stageFile(stage, row.ref, claim.bytes);
      state.count++;
    }
    commit(() => {
      state.after = row.ref;
    });
  }
  return paused;
}

export async function resume(pds, args, out, requireNew) {
  const { state: dir, signer, did } = args;
  if (dir === out) throw new Refusal("keep --out outside --state");
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid())
    throw new Refusal("--state needs a private directory");
  if (fs.statSync(dirname(out)).dev !== stat.dev)
    throw new Refusal("--state and --out need the same filesystem");
  const root = fs.realpathSync(dir);
  if ((fs.realpathSync(dirname(out)) + "/").startsWith(root + "/"))
    throw new Refusal("keep --out outside --state");
  const scope = JSON.stringify({
    version: 2,
    dir,
    pds: args.pds,
    did,
    signer,
    collection: COLLECTION,
  });
  const db = new DatabaseSync(join(root, "pull.sqlite"));
  try {
    return await advance(db, pds, args, scope, out, requireNew);
  } finally {
    db.close();
  }
}
