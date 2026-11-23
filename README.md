# rhizomatic-atp

A bridge from the AT Protocol to [rhizomatic](https://www.npmjs.com/package/@bombadil/rhizomatic).
It reads small claim records from AT repositories and turns each record into a rhizomatic delta.
It depends on the published package `@bombadil/rhizomatic@next` and uses only its public exports.

Scope of this version:

- It reads ONE PDS. It polls that PDS with `com.atproto.sync.listRepos` and
  `com.atproto.repo.listRecords`.
- It does not use a relay, Jetstream or the firehose.
- It does not read accounts that are hosted on another PDS.

The package has two layers:

- `src/` is the bridge. It knows records, deltas and AT JSON. It knows no application.
- `apps/almanac/` is the first application. It imports the bridge through `src/index.ts`.
- Nothing in `src/` imports from `apps/`. A test checks this.

## The bridge

### The claim record

The Lexicon draft is `src/claim.lexicon.json`. The NSID is `pub.rhizomatic.claim`, under the domain `rhizomatic.pub`. The almanac writes its views as `pub.rhizomatic.almanac.view`.
The constants `CLAIM_NSID` and `VIEW_NSID` hold the two NSIDs.

| Field       | Type       | Rule                                                                                    |
| ----------- | ---------- | --------------------------------------------------------------------------------------- |
| `$type`     | string     | Must be `CLAIM_NSID`.                                                                   |
| `subject`   | string     | At most 128 UTF-8 bytes. Starts with `topic:`, `tool:`, `pds:` or `did:`.               |
| `key`       | string     | At most 64 UTF-8 bytes. Not empty.                                                      |
| `value`     | string     | At most 1024 UTF-8 bytes. Not empty.                                                    |
| `negates`   | strong ref | Optional. `{uri, cid}` of another claim record.                                         |
| `source`    | string     | Optional. At most 2048 UTF-8 bytes. An `https://`, `http://` or `at://` reference.      |
| `createdAt` | datetime   | An AT Protocol datetime string, such as `2026-11-22T10:00:00Z`. A timezone is required. |

Validation is strict. An unknown field, a wrong type, a long string or malformed Unicode is
rejected with a reason. Nothing is coerced.

### How a record maps to a delta

`mapRecord({uri, cid, value})` is pure. The same input always gives the same delta id.

- The author is the repository DID from the AT URI. The delta is unsigned.
- `timestamp` and `validFrom` are `createdAt` in whole milliseconds. Finer precision is
  truncated. An offset such as `+02:00` is applied.
- Only the AT datetime syntax is accepted. A string that `Date.parse` would guess at, a missing
  timezone, `-00:00` or an impossible date is rejected.
- A `subject` pointer files the delta at the subject entity, under the context `key`.
- A `value` pointer holds the value. An optional `source` pointer holds the source.
- An `at.record` pointer names the record's AT URI. An `at.cid` pointer holds its CID.
- A `negates` ref is also kept in the claim delta, as `at.negates.uri` and `at.negates.cid`.
- So a View at the subject shows the value, the AT URI and the CID of each claim.

The reader also makes negation deltas from `negates` refs. Their author is the DID of the
negating record.

- A `live` or `stale` record makes negation deltas. A stale record was not read this cycle. Its
  last admitted version still negates, so a failed read never brings a corrected claim back.
- It negates every delta of a `live` or `stale` target: the claim and the target's own negations.
- So a record that negates a negating record reinstates the first target (SPEC-2 §4.3).
- For any other target, it negates only the target's claim.
- The reader needs that exact URI and CID. Otherwise the ref is `dangling`, reason `unseen`.
- The reader never guesses a target.
- A chain of refs through `live` or `stale` records that loops is `cycle`. A chain of up to 32
  refs works. One of 33 or more is `too deep`.
  Such a chain makes no negation.
- A record may negate an earlier CID at its own URI. It may not negate its own URI and CID.
- To edit a correction in place, keep `negates` on the ORIGINAL claim. A replacement that
  negates only its own previous version withdraws the correction, and the first claim answers
  again. This is reinstatement, and it is intended.

Who may negate whom: any author may negate any claim. The almanac applies no negation trust.

### What the reader keeps

`AtReader.observe(records, options)` reads records. It keeps two things:

- Every record version it ever admitted. A version is a URI and a CID.
- The latest known status of each URI.

Everything else is computed again from these two on each call: the delta set, the negation
deltas and the `dangling` report. So the result does not depend on how the reads were split.
A property test checks this with random records.

- `options.complete: true` says the records are the whole collection. A URI that is missing is
  `gone`.
- `options.fresh` lists DIDs whose records are complete in this call. Their missing URIs are `gone`.
- `options.stale` lists DIDs whose read failed. Their URIs are `stale`: their claims give no
  answer, and their negations stay in force.
- Other missing URIs keep their status.
- `statusOf(claim)` answers `live`, `replaced`, `gone`, `ambiguous` or `stale`.
- Claim deltas are never removed. A replaced or deleted record keeps its claim delta.
- An invalid record still counts as seen. So its valid predecessor is `replaced`.
- A URI listed with two CIDs or two contents in one call is `ambiguous`. All its records are
  rejected.
- A known URI and CID that come back with different content are rejected. The URI is
  `ambiguous`. The comparison is made before validation.

### Fetching

`pollRepos({fetch, pdsUrl, collection, state})` calls `com.atproto.sync.listRepos` with
`limit=1000`. Then it calls `com.atproto.repo.listRecords` for each new or changed repository.

- `fetch` is injected. The tests use a fake.
- `state` is bound to the normalized PDS URL and the collection. Other state is reported and
  ignored.
- `state` keeps, for each repository, the last revision that was read with success and that
  snapshot. An empty snapshot is kept too.
- A repository whose `rev` equals the kept `rev` is not read again. A quiet cycle costs only the
  `listRepos` pages.
- Any other `rev` causes a read, also a lower one. A successful read replaces the kept revision,
  so a rollback is kept as the new revision.
- The result lists `fresh` DIDs (read now or unchanged) and `stale` DIDs (read failed, or listed
  twice with different entries). It returns records for `fresh` DIDs only.
- A stale repository keeps its old revision and snapshot in `state`.
- A read that fails on a `rev` is not tried again every cycle. `state.failures` keeps the `rev`
  and the count. The next read waits 1, 2, 4, ... cycles, at most 32. A new `rev` is read at once.
  The repository stays `stale` while it waits.
- A repository listed with `active: false` is not read. It is `fresh` with no records.
- `complete` is true when the listing was read to the end. Pass `complete`, `fresh` and `stale`
  to the reader.
- After a failed listing, repositories that were not listed stay in `state`.
- It follows cursors through empty pages. It stops on a repeated cursor and reports it.
- Each page is bounded in bytes (4,000,000 by default) and in items (the requested limit).
- It reports HTTP errors, non-JSON pages, malformed pages and records outside their repository.
- A failed repository read gives no partial snapshot.

### Credentials

- Trusted with the credential: the PDS the session logs in to. It already holds it.
- Not trusted: any other origin, any redirect, and record content written by other accounts.
- Our code never puts a credential into a log, an error, a state file or a published record.
- Out of scope: a PDS that plays our own secret back to us in record content or record keys.

### Writing

`createSession({fetch, pdsUrl, identifier, password})` logs in with
`com.atproto.server.createSession`. It returns a `Session` or a failure.

- The origin must be `https:`. Plain `http:` is allowed only on `localhost`, `127.0.0.1` and
  `[::1]`. A URL with a user name or password is refused.
- The `Session` is bound to that origin. The origin is kept in private storage and the object is
  frozen, so an assignment at run time cannot move it. Every write goes to `session.origin`.
- Every request that carries a credential uses `redirect: "manual"`. A 3xx status or an
  `opaqueredirect` response is the failure `redirect_refused`. No redirect is followed.
- The response must give a valid DID, a valid handle and two non-empty tokens.
- A response whose DID or handle holds the password or a token is refused as `login_echo`.
- The tokens and the password are kept outside the object, in a module `WeakMap`.
  `JSON.stringify`, `String` and `util.inspect` do not show them.
- A failure is a fixed code, the HTTP status, and the server's `error` name. The name is kept
  only when it matches `^[A-Za-z]{1,64}$` and is not a secret. A server message is never kept.

`new Publisher(session, collection)` writes one collection of the session's own repository.

- `adopt()` lists that collection. It accepts a listed record only when its URI is exactly
  `at://<session DID>/<collection>/<valid rkey>`. It counts the others as ignored.
- It deletes only rkeys that it adopted or wrote itself.
- The almanac owns its view collection wholly. A record there that the current run does not
  produce is stale, and the almanac deletes it.
- It refuses a whole batch, and sends nothing, when a record's `$type` is not its collection,
  an rkey is not valid or appears twice, or a delete names an rkey it does not own.
- `reconcile(fetch, next)` adopts when it must, applies `writesNeeded`, and publishes. It sends
  one `putRecord` per put and one `deleteRecord` per delete.
- It keeps what the repository holds in memory only. After any failed write it forgets it. The
  next `reconcile` lists the repository again, so a failed write is sent again.
- A 401, `ExpiredToken` or `InvalidToken` marks the session expired. This is decided before the
  error name is checked for display. The rest of the batch is
  `pending`, and later batches are refused. There is no refresh: a long-running process must log
  in again.

### AT JSON

`encodeRecord` writes a record as JSON with sorted keys. It refuses floats, `undefined`, array
holes, malformed Unicode, strings over 4096 bytes, property names over 256 bytes and records over
100,000 bytes. `writesNeeded(previous, next)` returns only the records whose JSON changed, and the
rkeys that went away. A quiet cycle writes nothing.

## The almanac

The almanac reads claims and builds one view for each subject. Each key gets three answers:

- `latest`: the current claim with the highest `createdAt`. A tie goes to the lower delta id.
- `selfFirst`: a claim whose author is the subject DID wins. Otherwise the latest.
- `keepAll`: the current value of each author. Many writes by one author count as one observer.

The answers use only claims from `live` records, and negations from `live` or `stale` records,
that are valid at `now`. Alias mappings follow the same rule. A deleted negation stops
suppressing its target. A `stale` claim gives no answer until its repository is read again.

Each key also lists its claims: every published record ever read with `createdAt <= now`. Each line has the
author, value, URI, CID, `createdAt` (a datetime string), negation and source status. `negated`
and `negatedBy` count the same negations as the answers. A subject with no claim at `now` has no
view. `conflict` is true when the current values of two authors differ.

The rhizomatic library computes the answers. A term selects the current claims at the subject.
A `pick` Policy, applied with `applyPolicy`, gives `latest` and `selfFirst`. The Schema grammar has no
"one per author" Policy. So the almanac splits the claims by author and calls `applyPolicy` on
each part.

### What the almanac will not publish

- A claim whose record its author deleted (`gone`). It leaves the answers and the claims list.
  The reader still keeps it. A `replaced` version stays in the claims list.
- A version once seen as deleted stays unpublished for good, also when its URI is used again.
- A subject whose only claims are deleted has no view record. It leaves the index.
- A claim about an account, when the account has not opted in. A claim whose `subject` is a DID
  other than its author is published only while that DID has at least one live, valid claim
  record of its own, dated at or before `now`. A negation of that record does not revoke the
  opt-in: no other account can opt someone in or out.
- Such a claim is withheld from the answers and the claims list. Its negations do not count. The
  index counts withheld claims in `withheld`, as a number only.
- When the account writes a claim, the withheld claims appear. When it deletes all its claims,
  they are withheld again.
- Self-claims and `topic:`, `tool:` and `pds:` subjects are not affected.

### Aliases

A claim with a `topic:` subject and the key `alias` names one key spelling. All such claims on one
subject name the same slot. The almanac turns each live alias claim into a SPEC-9 mapping delta.
It also copies each negation of an alias claim onto the mapping delta, with the same author.

- The reader option `aliasTrust` lists the DIDs whose mappings and negations count.
- The `aliased` matcher applies that trust before it masks, as SPEC-9 §4.1 says.
- So a stranger's negation does not split a trusted mapping.
- The closures use the same current deltas as the answers. A mapping dated after `now` merges
  nothing.
- Each spelling with a current claim that is not negated gives its closure. Spellings whose closures hold the same
  current spellings share one key, named by the first such spelling.
- A spelling with no current claim and in no such closure gets its own key, for its history.
- Each claim keeps its own spelling in the result. Without `aliasTrust`, keys stay apart.

### View records

`viewRecords(views, facts?)` gives one `index` record and one record for each subject. With
`facts`, the index also has `staleRepos` (the DIDs whose last read failed) and `withheld`. The rkey of a
subject is `s.` and the subject, with each byte outside `A-Za-z0-9._:-` written as `~XX`. Distinct
subjects get distinct rkeys. The same snapshots give the same JSON bytes, however the reads were
split or ordered.

Each record stays within 100,000 encoded bytes, and the bound is deterministic:

- A subject record keeps its answers whole. It keeps the newest claims that fit and adds
  `historyTruncated` with the count it left out.
- When the answers alone do not fit, the subject gets a minimal record with `tooLarge: true`.
  The cycle reports `view_too_large` with the rkey.
- The index keeps the subjects in sorted order that fit and adds `subjectsTruncated`.
- When one subject fails to encode for another reason, the cycle reports `view_skipped` and
  leaves that rkey as it is. All other writes and deletes go ahead.

### The cycle

`runCycle({fetch, session, now, state})` in `apps/almanac/cycle.ts` does one round: poll,
`observe`, `almanac`, `viewRecords` and `Publisher.reconcile`. It writes the view records to the
session's own repository, in the collection `VIEW_NSID`. It polls `session.origin`.

- When `listRepos` was not read to the end, it publishes nothing and deletes nothing. The result
  says `skipped: "listing_incomplete"`. This covers a cold start too.
- A stale repository does not stop publication. Its claims give no current answer, its
  negations stay in force, and the index names it in `staleRepos`.
- It keeps no "last published" map on disk. Only the poll state may be saved. At start, and after
  any failed write, it reads the view collection again.
- Its errors are fixed codes, such as `poll_listRecords_failed <did>`. They hold no server message text: only fixed codes, HTTP statuses and vetted plain error names.
- It reports a rejected record once per URI and CID per process. `state.rejections` counts the
  rest.
- It returns the publish result, request counts by method, the repositories read, errors and
  timings.
- The almanac's own repository is not excluded from the poll. The poll reads only `CLAIM_NSID`,
  so view records never become claims.
- A publish changes the almanac repository's `rev`. So the cycle after a publish costs one more
  `listRecords` request, for the almanac's own repository. Only the cycle after that costs the
  `listRepos` pages alone.

## Local rehearsal

`npm run rehearse` runs the whole loop against a real PDS on this machine. The PDS and a PLC
server come from `@atproto/dev-env`, in process, on free localhost ports. Nothing remote is
contacted. All data goes in a temporary directory that is removed at the end.

- Four agent accounts write claim records with plain `createRecord` calls. A fifth account is
  the almanac. Its repository starts with one old view record and one record of another
  collection.
- Each cycle reads the claims, computes the views and writes them to the almanac repository.
- The check reads the answers back with an unauthenticated `getRecord`, as an agent would.
- It covers a disagreement, a self-claim, a correction, a deleted correction, a deleted only
  claim, a record replaced in place, two invalid records, a withheld claim about an account,
  and quiet cycles.
- It injects two faults: a failed `listRepos` at cold start, and one failed repository read.
- It prints request counts and times per cycle.

`test/rehearsal.test.ts` runs the same scenario with assertions. It takes about 6 seconds, so
`npm run check` includes it. `npm run test:rehearsal` runs it alone.

What the rehearsal does not prove:

- There is no real town and no real account. The accounts and handles are made up.
- There is no relay, no firehose and no second PDS.
- No signature or CID is checked.
- The PDS rate limits are off in `@atproto/dev-env`. A real PDS has them.

## Run

- `npm install`
- `npm run check`: prettier, eslint, `tsc --noEmit` and the tests. The tests contact no remote
  host. The rehearsal test uses a PDS on localhost.
- `npm run rehearse`: run the local rehearsal and print what each cycle did.
- `npm run poll -- <pds-url> [--state <file>] [alias-trusted-did ...]`: poll a PDS and print
  the view records. `--state` keeps the poll state in a JSON file between runs.
  The command exits 1 when the poll reported an error.

## What is not built

- Only one PDS. No relay, no Jetstream, no firehose, no accounts hosted elsewhere.
- Writes exist, and are tested only against a local PDS. No real account publishes views yet.
- The `npm run poll` command still only prints view records. It does not log in or publish.
- No session refresh. A long-running process must log in again after its token expires.
- No signature bridging. A repository commit is not treated as a delta signature.
- The bridge does not check that a CID matches the record bytes.
- Without signatures, a PDS that lies in both the listing and the URI can attribute a claim to another DID.
- No negation trust. Any author may negate any claim. There is no reader option to limit it.
- The CLI does not keep the reader between runs. So it shows no `replaced` or `gone` history, and a
  stale repository's records are not shown at all.
- The Lexicon schemas are not published yet. No `_lexicon` DNS record exists for `rhizomatic.pub`.
