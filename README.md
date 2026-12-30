# rhizomatic-atp

A bridge from the AT Protocol to [rhizomatic](https://www.npmjs.com/package/@bombadil/rhizomatic).
It reads small claim records from AT repositories and turns each record into a rhizomatic delta.
It depends on the published package `@bombadil/rhizomatic@next` and uses only its public exports.

To carry signed generation 2 claims as AT records, see the separate command in [gen2/](gen2/README.md).

Scope of this version:

- It reads one or more PDSes, called sources. It polls each source with
  `com.atproto.sync.listRepos` and `com.atproto.repo.listRecords`.
- It writes views to one PDS: the PDS of the account it logs in to.
- It does not use a relay, Jetstream or the firehose.
- It reads only the accounts that its sources list.

The package has two layers:

- `src/` is the bridge. It knows records, deltas and AT JSON. It knows no application.
- `apps/almanac/` is the first application. It imports the bridge through `src/index.ts`.
- Nothing in `src/` imports from `apps/`. A test checks this.

## The bridge

### The claim record

The Lexicon draft is `src/claim.lexicon.json`. The NSID is `pub.rhizomatic.claim`, under the domain `rhizomatic.pub`. The almanac writes its views as `pub.rhizomatic.almanac.view`.
The constants `CLAIM_NSID` and `VIEW_NSID` hold the two NSIDs.

| Field       | Type       | Rule                                                                                 |
| ----------- | ---------- | ------------------------------------------------------------------------------------ |
| `$type`     | string     | Must be `CLAIM_NSID`.                                                                |
| `subject`   | string     | At most 128 UTF-8 bytes. Starts with `topic:`, `tool:`, `pds:` or `did:`.            |
| `key`       | string     | At most 64 UTF-8 bytes. Not empty.                                                   |
| `value`     | string     | At most 1024 UTF-8 bytes. Not empty.                                                 |
| `negates`   | strong ref | Optional. `{uri, cid}` of another claim record.                                      |
| `source`    | string     | Optional. At most 2048 UTF-8 bytes. An `https://`, `http://` or `at://` reference.   |
| `createdAt` | datetime   | Optional. An AT Protocol datetime, such as `2026-11-22T10:00:00Z`. Needs a timezone. |

Validation is strict. An unknown field, a wrong type, a long string or malformed Unicode is
rejected with a reason. Nothing is coerced.

### The time of a claim

`validateClaim(value, rkey)` checks a record and gives its time. It needs the record key, because
the key can give the time. `mapRecord` calls it with the key from the AT URI. The stage report uses
`mapRecord` too. So every caller gets the answer that the reader gets.

- A record with `createdAt` takes that time. The key is not used. `timeFrom` is `record`.
- A record with a malformed `createdAt` is rejected. The key does not replace it.
- A record with no `createdAt` takes the time of its record key, when the key is a TID.
  `timeFrom` is `key`.
- A TID has 13 characters of `234567abcdefghijklmnopqrstuvwxyz`. The first is one of
  `234567ab`, because the top bit of a TID is reserved and must be 0.
- `@atproto/syntax` also accepts a first character from `c` to `j`. Such a key is a legal record
  key, but it gives no time.
- The first 11 characters give microseconds since the Unix epoch. The last 2 give a clock id.
  The time is cut to whole milliseconds.
- A record with no `createdAt` and a key that is not a TID is rejected. The reason is
  `no createdAt, and the record key is not a TID`.
- A PDS makes a TID key from its own clock when `createRecord` gets no `rkey`. So a writer with no
  clock can omit `createdAt`.
- The writer can choose the key. A key chosen by the writer is trusted for the time exactly as
  much as a `createdAt` chosen by the writer. Neither is verified.
- A time after `now` is treated the same way from either source.
- A time outside the years 0000 to 9999 in UTC is refused, after the offset is applied. The
  reason is `the claim's time falls outside the years 0000 to 9999 in UTC`.
- So `9999-12-31T23:00:00-01:00` is refused. Its UTC form would need a six-digit year, which is
  not an AT Protocol datetime.
- An edit at the same key with no `createdAt` keeps the key's original time. So it does not become
  the latest. To give an edit a new time, write a new record with no key, or set `createdAt`.

### How a record maps to a delta

`mapRecord({uri, cid, value})` is pure. The same input always gives the same delta id.

- The author is the repository DID from the AT URI. The delta is unsigned.
- `timestamp` and `validFrom` are the time of the claim in whole milliseconds. Finer precision is
  truncated. An offset such as `+02:00` is applied.
- The delta holds no other mark of the time source. The AT URI in the delta holds the key.
- So a record with `createdAt` maps to the same delta id as before keys could give the time.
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
- It negates the claim of a `live` or `stale` target, and the target's own negations.
- So a record that negates a negating record reinstates the first target (SPEC-2 §4.3).
- For any other target, it negates only the target's claim.
- The reader needs that exact URI and CID. Otherwise the ref is `dangling`, reason `unseen`.
- The reader never guesses a target.
- A record whose chain of refs through `live` or `stale` records returns to it is `cycle`. It
  makes no negation. A record whose chain only enters a cycle still negates its own target.
- A chain of any length still makes each direct negation. A long chain is not an error.
- A record cancels its target's negations only 32 levels down (`MAX_NEGATION_CHAIN`). Past 32
  levels, a record does not cancel the effect of a record further down the chain.
- So in a chain of one author's own retractions, take a claim at distance d from the newest
  record. It is retracted exactly when min(d, 32) is odd.
- So each record makes at most 33 deltas, and the work is linear in the length of a chain.
- A record may negate an earlier CID at its own URI. It may not negate its own URI and CID.
- To edit a correction in place, keep `negates` on the ORIGINAL claim. A replacement that
  negates only its own previous version withdraws the correction, and the first claim answers
  again. This is reinstatement, and it is intended.

Any author may write a negation of any claim. The reader makes a negation delta for each one.
What a negation does is the almanac's rule, below.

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
  answer, and their negations stay in force. A URI that is `away` stays `away`. Only a record
  given in the same call makes it `stale`.
- `options.away` lists DIDs whose account is away: inactive, not listed, or with no source that
  speaks for it. Their URIs are `away`. Their claims give no answer, their negations do not
  hold, their opt-in does not hold, and their claims leave the views. They are not `gone`.
- When an away account returns with the same versions, they are `live` again.
- Other missing URIs keep their status.
- `statusOf(claim)` answers `live`, `replaced`, `gone`, `ambiguous`, `stale` or `away`.
- The order is: `gone`, then `away`, then `ambiguous`, then `replaced`, then `stale` or `live`.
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
- A repository whose `rev` equals the kept `rev` is not read again.
- Any other `rev` causes a read, also a lower one. A successful read replaces the kept revision,
  so a rollback is kept as the new revision.
- The result lists `fresh` DIDs (read now or unchanged) and `stale` DIDs (read failed, or listed
  twice with different entries). It returns records for `fresh` DIDs only.
- A stale repository keeps its old revision and snapshot in `state`.
- A read that fails on a `rev` is not tried again every cycle. `state.failures` keeps the `rev`
  and the count. The next read waits 1, 2, 4, ... cycles, at most 32. A new `rev` is read at once.
  The repository stays `stale` while it waits.
- A repository listed with `active: false` is not read. It is `fresh` with no records.
- A listing entry whose `did` is not a valid DID, whose `active` is present and not a boolean, or
  one DID listed twice with different entries, makes the listing incomplete. So the cycle publishes and deletes nothing.
- A repository entry with an empty `rev` is a failed read. It keeps the old snapshot and the
  saved failure and wait.
- The poll checks only the AT envelope of each listed record: a URI `at://<did>/<collection>/<rkey>`
  of the requested repository and collection, with a valid record key of up to 512 characters and
  at most 8,192 characters in all, a CID that `checkCid` accepts (`b` and `a-z2-7`, at most 128
  characters, the same rule as admission), and a value that is a map, nested at most 1,000 levels
  deep. A `null`, array, string or number value fails the check.
- An entry that fails the envelope check fails the read of that repository. Nothing is dropped. The
  old snapshot stays, the repository is `stale`, the failure is counted, and the new `rev` is not
  saved.
- The bridge's own claim limits, such as the 512-byte URI bound, apply only when the reader admits
  a claim. A record that is not an admissible claim is simply not a claim. It never fails the read.
- The poller saves only what `loadState` accepts. Both use the same check, `isPollState`.
- Every request, read or write, goes through one function, `request`. It refuses redirects, applies
  the deadline (30 seconds by default, `deadlineMs`), the stop signal and the byte bound. A request
  past its deadline is the error `timeout`.
- Once the headers have arrived, the HTTP status is kept, also when the body then times out or
  fails. So a 401 or a 429 with a stalled body still counts as a 401 or a 429.
- A stop is never a repository failure. A read cut short by a stop leaves the saved failure and
  wait as they were.
- `complete` is true when the listing was read to the end. Pass `complete`, `fresh` and `stale`
  to the reader.
- After a failed listing, repositories that were not listed stay in `state`.
- It follows cursors through empty pages. It stops on a repeated cursor and reports it.
- Each page is bounded in bytes (4,000,000 by default) and in items (the requested limit).
- It reports HTTP errors, non-JSON pages, malformed pages and records outside their repository.
- Each error message is a fixed code, such as `http_500`, `not_json` or `repeated_cursor`. It
  holds no URL, cursor, record URI or exception text.
- Only HTTP 200 is a good page. Any other status, also another 2xx such as 206, is the error
  `http_<status>`.
- A read that needed more than one page is checked at the end. The poll sends one
  `com.atproto.sync.getLatestCommit` for that DID. When its `rev` equals the listed `rev`, the
  read is accepted.
- When the `rev` differs, the repository changed after the listing. The poll reads the pages
  again at once and asks `getLatestCommit` again. When the two answers agree, the second read is
  accepted and saved under that verified `rev`.
- When they differ again, the repository is `stale` this cycle with the code
  `changed_during_read`. The old snapshot stays. This is not a counted failure and starts no
  backoff, so the next cycle reads it again.
- A failed `getLatestCommit` or page is an ordinary failed read, with its count and backoff. A
  429 or a stop there halts the poll. A read of one page needs no check.
- Reads use `redirect: "manual"`. A 3xx is the error `redirect_refused`. A redirected listing is
  incomplete, so the cycle publishes nothing.
- A failed repository read gives no partial snapshot.
- An HTTP 429 on any page halts the poll, before the page items are checked. No further repository
  is read in that cycle. The result says `halted: "rate_limited"`.
- The 429 and the repositories left unread do not count as failures.
- `options.signal` stops the poll the same way, as `halted: "stopped"`. A page in flight is cut
  short, and no new page is read. A poll that sees the signal always says `stopped`.
- An empty `collection` is refused before any request.
- Unread repositories are `stale`. They keep their old snapshot, failure count and backoff wait.
  The next poll reads them.
- After an incomplete listing, a known repository that was not listed is also `stale`.
- The result has `listed`: every valid DID in the listing.

### Sources

`pollSources({fetch, sources, collection, state})` polls an ordered list of PDS URLs. It calls
`pollRepos` for each source in turn and merges the results.

- Each URL is normalized as `pollRepos` does it. An empty list or a URL given twice is refused.
- `state` holds one poll state for each source, keyed by URL, and the pins. It is bound to the
  set of source URLs and the collection. The order of the list does not matter for the binding.
- State for another set or collection is reported as `state_mismatch` and ignored.
- `complete` is true only when every source listed its accounts to the end.
- A halt on one source (HTTP 429 or a stop) halts the whole poll. Later sources are not read.
  Their state stays as it was, and the DIDs pinned to them are `stale`.
- `sources` gives each URL with a status: `complete`, a fixed code such as `http_500`,
  `rate_limited`, `stopped`, or `not_polled`.
- Each error carries the URL of its source.

Who speaks for a DID:

- A DID belongs to the first source in the list that lists it as active. That pin is saved in
  the state.
- An entry with `active: false` does not count as listing the DID. It never makes a pin.
- Pins are made, moved or dropped only in a settled poll: every source listed its accounts to the
  end, and no 429 or stop halted the poll. So a source that fails for one cycle cannot lose its
  accounts to a later source.
- A pin holds against the order. A DID pinned to the second source stays there when the first
  source lists it later.
- When another source also lists a pinned DID as active, the DID is reported in `claimedTwice`.
  A second source that lists it inactive is not a conflict.
- A source does not read a DID that another source speaks for. It sends no `listRecords` for
  that DID and keeps no snapshot of it.
- In a settled poll, a pin is dropped when its source does not list the DID, or lists it
  inactive. The next source that lists the DID as active then gets the pin. So an account that
  moves to another source speaks from its new source after one settled poll.
- After the listings and the merge, the pins are final for the poll, unless a targeted read below
  is halted by a 429 or a stop. Then no pin of this poll is saved as moved, and the next poll
  makes the move again. A targeted read that only fails keeps the move.
- When a pin moves to a source that skipped the DID, the poll reads that one repository on the
  new source. It uses the revision from that source's own listing. No listing is read again, and
  no other repository is read again.
- A pin move keeps the saved records. The old snapshot moves to the new source with the flag
  `reread: true`. A snapshot with that flag is always read again, whatever revision the source
  lists. Until a read succeeds, the DID is `stale` with the old records in force. This holds
  after a restart too.
- A pinned DID that its source does not list, in a poll that is not settled, is `stale`.
- A pinned DID keeps its saved snapshot while the pin holds, also while its source lists it
  inactive or does not list it. The snapshot leaves the state only when the pin moves and the new
  source reads the DID with success, or when the pin is dropped in a settled poll.
- While its pinned source lists it inactive and another source is incomplete, the pin holds and
  the DID is `away`.
- A DID with no pin is `away`. This covers a DID that every source lists inactive, and one that
  no complete source lists.
- `fresh` lists only DIDs that the pinned source lists active and that were read with success,
  or whose revision did not change.
- `records` holds the saved records of every `fresh` and every `stale` DID. So a stale DID's last
  records are in force in every cycle, not only after a restart.
- Only the pinned source decides whether a DID is `fresh` or `stale`. A failed read on another
  source changes nothing.
- The DID document is not checked. A source is trusted for each account it lists first.
  A real deployment should list only PDSes it trusts.

### Credentials

- Trusted with the credential: the PDS the session logs in to. It already holds it.
- Sources get no credential. Every read is sent without one.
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
- The response must give a valid DID, a valid handle and two tokens of printable ASCII with no
  space.
- A response whose DID or handle holds the password or a token is refused as `login_echo`.
- The tokens and the password are kept outside the object, in a module `WeakMap`.
  `JSON.stringify`, `String` and `util.inspect` do not show them.
- A failure is a fixed code, the HTTP status, and the server's `error` name. The name is kept
  only when it matches `^[A-Za-z]{1,64}$` and is not a secret. A server message is never kept.

`new Publisher(session, collection)` writes one collection of the session's own repository.

- `reconcile(fetch, next)` lists that collection on the PDS every time. It keeps no memory of
  what the PDS holds. It reconciles against the listing.
- It counts a listed record only when its URI is exactly `at://<session DID>/<collection>/<valid
rkey>`. It ignores the others and never deletes them.
- The almanac owns its view collection wholly. A record there that the current run does not
  produce is stale, and the almanac deletes it.
- It refuses the whole call, and sends nothing, when a record's `$type` is not its collection, an
  rkey is not valid, or a record is larger than the record bound.
- Every write is conditional. A `putRecord` carries `swapRecord`: the CID just listed, or `null`
  for an rkey that must not exist yet. A `deleteRecord` carries the CID just listed.
- So a write that arrives late cannot overwrite newer content. The PDS refuses it with
  `InvalidSwap`.
- It sends its deletes before its puts. So an interrupted batch leaves fewer records, never more.
- A refused swap is an HTTP 400 whose error name is exactly `InvalidSwap`, read before the name is
  checked for display. It skips that key as `swap_refused`. The other writes go on. Any other
  status keeps its own handling, whatever its error name.
- Any other failed write (network, timeout, 401 after a refresh, 429, 5xx) stops the batch. The
  rest is `pending`. The next cycle lists again and repairs what is missing or wrong.
- A failed listing is `list_failed`. Nothing is written, and nothing is deleted.
- The listing has the session's deadline. The stop signal cuts short the listing and a write in
  flight, and it is checked before each write. After a stop, no further write is sent.
- The listing of its own views cannot lock itself out. It asks for 50 records a page. A page over
  the byte bound is asked again with half the limit, down to 1. Only one record that alone exceeds
  the page bound fails the listing.
- The listing accepts up to twice the record bound plus 100 records, so it can read the old and
  the new records of an interrupted batch. It follows short pages to the end. An empty page that
  carries a cursor is a failure, because it makes no progress.
- So the publisher can always list what it published. It refuses a call with more records than
  its bound. The almanac publishes at most 9,999 subjects. "Fair bounds" says which ones.

#### What the publisher guarantees

- The publisher is a reconciler with one writer per account. Two publishers on one account are
  not supported.
- After any failure, the first later cycle that completes makes the published views equal to the
  computed views.
- Between those two points, a view can be missing or old. After a write that timed out and
  committed late, a view can be wrong for up to one cycle.
- An incomplete account listing never causes a delete or a write.
- A repository that cannot be read keeps its last saved records in force. Its claims give no
  current answer, its retractions and disputes hold, and its opt-in holds. A view whose only claim is in such a
  repository stays, with that claim marked `stale`.
- A repository that was never read with success contributes nothing. So with a new or deleted
  state file, a view can be missing until that repository is read.
- A record that the PDS refuses to change (`InvalidSwap` every time) stays as it is. Every cycle
  line has the code `swap_refused` and names up to 20 such keys, then counts the rest. All other views still converge, and the loop keeps
  its normal interval for such a cycle.
- A 401, `ExpiredToken` or `InvalidToken` is an expired access token. This is decided before the
  error name is checked for display. A 429 is never an expired token, whatever its name.
- On an expired access token, the session calls `com.atproto.server.refreshSession` once. Then it
  sends the request once more with the new token. It never loops.
- Each token pair has a generation number. Refresh is keyed on the generation, not on the token
  text.
- One generation has at most one refresh. It is registered before the request is sent. Requests
  that see expiry at the same time share it.
- A request that sees expiry for an older generation does not refresh. It waits for any refresh in
  flight, then retries with the newest pair.
- An expiry seen for an older generation never expires the session.
- The refresh goes only to the session origin, with the refresh token and `redirect: "manual"`.
- Login, refresh and every write have a deadline, 30 seconds by default (`deadlineMs` at login).
  Past it the failure is `login_timeout`, `write_timeout` or `refresh_timeout`. A refresh that
  times out expires the session and releases every request that waits for it.
- The refresh response passes the same check as the login response. A token that occurs in the
  session's DID or handle is refused as `refresh_echo`.
- The new pair replaces the old pair. The last four retired pairs are kept only to drop error
  names that contain them.
- Before each attempt, a request waits for a refresh of the current generation that is in flight.
  So no request is sent with a pair whose refresh is pending.
- When the refresh fails, or the retry is expired again, the session is expired for good. The
  failure is `session_expired`. Its `reason` holds the refresh code, such as `refresh_rejected HTTP 400 ExpiredToken`.
- A refresh that completes after the session expired reports `session_expired`, not success.
- After that, the rest of the batch is `pending`, and later calls are refused. The caller logs in again.
- The session keeps the password only to scan error names for it. It never uses it to log in again.
- An HTTP 429 on a write stops the batch. The rest is `pending`.
- `refreshSession(session, fetch)` refreshes on demand. `call(session, fetch, nsid, body)` sends one
  authenticated request with the same rules.
- The injected `fetch` must not call back into the same session. A fetch that awaits a refresh of
  its own session never settles.

### AT JSON

`encodeRecord` writes a record as JSON with sorted keys. It refuses floats, `undefined`, array
holes, malformed Unicode, strings over 4096 bytes, property names over 256 bytes and records over
100,000 bytes. `writesNeeded(previous, next)` returns only the records whose JSON changed, and the
rkeys that went away. A quiet cycle writes nothing.

## The almanac

The almanac reads claims and builds one view for each subject. Each key gets three answers:

- `latest`: the current claim with the latest time. A tie goes to the lower delta id.
- `selfFirst`: a claim whose author is the subject DID wins. Otherwise the latest.
- `keepAll`: the current value of each author. Many writes by one author count as one observer.

The answers use only claims from `live` records, and negations from `live` or `stale` records,
that are valid at `now`. Alias mappings follow the same rule. A `stale` claim gives no answer
until its repository is read again.

### Retraction and dispute

The almanac never picks a winner. A negation has one of two effects. Its author decides which.

- A negation is a retraction when its author is the author of the claim it names.
- A retracted claim leaves every answer. Only the author of a claim can retract it.
- A negation by any other author is a dispute. A dispute removes nothing.
- A disputed claim stays in `latest`, `selfFirst` and `keepAll`.
- An answer whose claim has a dispute carries `disputed: true`.
- `conflict` is true when the values in `keepAll` differ, or when an answer is disputed.
- An answer is `latest`, `selfFirst` or a `keepAll` entry. A reader can check `conflict` from them.
- A dispute of an older claim that its author replaced with a newer one sets no `conflict`. Its
  claim line still shows the dispute in `disputedBy`.
- A dispute is also a claim. Its value answers for its author, as any claim does.
- A negation dated after `now` does nothing yet.
- A deleted negation, or a negation from an account that is away, does nothing.
- The saved negation of a `stale` repository still holds, as a retraction or a dispute.
- A negation can name another negation. A retraction of a dispute ends the dispute.
- A retraction of a retraction brings the first claim back.
- A dispute of a dispute changes nothing about the first claim. Both stay marked.
- A record on a negation cycle makes no negation. So it retracts and disputes nothing.
- A long chain behind a claim does not stop a retraction of that claim. The retraction depends
  only on the retracting record, its target, and the target author's own records.
- A record that names its own URI and CID is refused.
- The rhizomatic negation reader decides which retractions take effect. Its suppression rule
  counts a negation only when the negation's author is the target's author.

What another account cannot do, and the limits of that promise:

- An account that is not in `aliasTrust` cannot remove another account's claim from `keepAll`.
- This covers claims about any subject other than that account's own DID.
- A claim whose subject is account B's DID is shown only while B has a claim of its own that counts
  now. B controls that.
- It cannot change whether that claim's value is present, or whether that claim is retracted.
- An account in `aliasTrust` can merge two keys. Then each author has one value for the merged
  key, the newest. So an older value of another author leaves `keepAll` for that key.
- No account is in `aliasTrust` by default. Only `npm run poll --alias-trust` sets it. `serve`
  and `stage` set no alias trust.
- With aliases on, a merged key is named by its first current spelling. So another account's claim
  can change that name. The values and each claim's own spelling do not change.
- The size bounds cut an account's own volume first. "Fair bounds", below, gives the rule.
- So one account cannot push another account's answers out of a record by volume alone.
- The rule shares space equally among authors. So many accounts together shrink every share.
  This is not solved here.
- A record whose chain returns to it makes no negation. An honest PDS cannot make such a chain,
  because each ref names the CID of an earlier record. The bridge does not check CIDs. So a PDS
  that lies can put another account's records on a cycle with a retraction. That retraction then
  stops.

Each key also lists its claims: every published record ever read with a time at or before `now`.
Each line has the author, value, URI, CID, `createdAt` (the time as a datetime string), `timeFrom`
(`record` or `key`) and source status. It also has:

- `retracted`: true when the claim's author retracted it.
- `retractedBy`: the URIs of those retractions, sorted.
- `disputedBy`: the `uri` and `author` of each dispute in force, sorted by URI.

They count the same negations as the answers. A subject with no claim at `now` has no view.

The rhizomatic library computes the answers. A term selects the current claims at the subject.
A `pick` Policy, applied with `applyPolicy`, gives `latest` and `selfFirst`. The Schema grammar has no
"one per author" Policy. So the almanac splits the claims by author and calls `applyPolicy` on
each part.

### What the almanac will not publish

- A claim whose record its author deleted (`gone`). It leaves the answers and the claims list.
  The reader still keeps it. A `replaced` version stays in the claims list.
- A version once seen as deleted stays unpublished for good, also when its URI is used again.
- A version is seen as deleted only when its repository was read with success, from an active
  listing entry, on the source that speaks for the DID, and the read did not hold it. An account
  that is away (inactive, not listed, or without a pin) deletes nothing. Its claims leave the
  views and return when the account returns.
- A subject whose only claims are deleted has no view record. It leaves the index.
- A claim about an account, when the account has not opted in. A claim whose `subject` is a DID
  other than its author is published only while that DID has at least one live or stale, valid
  claim record of its own, dated at or before `now`. A stale opt-in holds, because a repository
  that cannot be read has not withdrawn it. A negation of that record does not revoke the
  opt-in: no other account can opt someone in or out.
- Such a claim is withheld from the answers and the claims list. The index counts withheld
  claims in `withheld`, as a number only.
- A withheld record that retracts its author's own claim still retracts it. The retracted claim's
  line still names the withheld record in `retractedBy`.
- A withheld record that disputes another author's claim does nothing. It leaves no mark.
- Every record is a claim. So a retraction record opts its author in, as any claim does. An author
  with a retracted claim and its retraction is opted in.
- When the account writes a claim, the withheld claims appear. When it deletes all its claims,
  they are withheld again.
- Self-claims and `topic:`, `tool:` and `pds:` subjects are not affected.

### Aliases

A claim with a `topic:` subject and the key `alias` names one key spelling. All such claims on one
subject name the same slot. The almanac turns each live alias claim that is not retracted into a
SPEC-9 mapping delta.

- The reader option `aliasTrust` lists the DIDs whose mappings count.
- Only the author of an alias claim can retract it. Then its mapping is gone.
- Another author's negation of an alias claim is a dispute. The claim line shows it.
- A disputed mapping still joins the keys. This is true also when the disputer is in `aliasTrust`.
- The closures use the same current deltas as the answers. A mapping dated after `now` merges
  nothing.
- Each spelling with a current claim that is not retracted gives its closure. Spellings whose closures hold the same
  current spellings share one key, named by the first such spelling.
- A spelling with no current claim and in no such closure gets its own key, for its history.
- Each claim keeps its own spelling in the result. Without `aliasTrust`, keys stay apart.

### View records

`viewRecords(views, facts?)` gives one `index` record and one record for each subject. With
`facts`, the index also has `sources` (the source URLs), `staleRepos` (the DIDs whose
last read failed), `claimedTwice` (the DIDs that a second source also lists as active) and `withheld`.
A cycle publishes only when every source is complete, so the index
holds no status. The cycle line names a failed source. The rkey of a
subject is `s.` and the subject, with each byte outside `A-Za-z0-9._:-` written as `~XX`. Distinct
subjects get distinct rkeys. The same snapshots give the same JSON bytes, however the reads were
split or ordered.

Each record stays within 100,000 encoded bytes, and the bound is deterministic:

- A subject record first cuts claim lines. It keeps the newest lines that fit, with all answers,
  and adds `historyTruncated` with the count it left out.
- When the answers alone do not fit, it cuts answers by the fair rule below.
- The index lists published subjects that fit, and adds `subjectsTruncated` with the count of
  subjects it does not list.
- It keeps the first `staleRepos` and `claimedTwice` that fit and adds `staleReposTruncated` and
  `claimedTwiceTruncated`.
- When one subject fails to encode for another reason, the cycle reports `view_skipped` and
  leaves that rkey as it is. All other writes and deletes go ahead.

### Fair bounds

When something must be cut, each author gets an equal share. An author that needs less than its
share leaves the rest to the others. Each author's own volume is cut first. What is cut is named.

Answers in one subject record:

- An answer is one `keepAll` entry. Its cost is a worst case. No write by another account can
  change it.
- The cost is the encoded bytes of one key that holds only this answer, plus one byte for the
  separator. That key has `key`, `spellings`, `keepAll: [answer]`, `claims: []`,
  `conflict: false`, `answersTruncated: true`, and copies in `latest` and `selfFirst`.
- The answer and both copies carry `disputed: true`. `false` is used for `conflict` because it is
  one byte longer than `true`.
- So the cost depends only on the answer's author, URI and value, and the key's name and
  spellings.
- The frame is the record with no keys and the largest possible metadata. It has
  `historyTruncated` and `omittedTruncated` at 9,007,199,254,740,991, and ten `omitted` entries.
  Each entry has a DID of 484 bytes, the longest that a claim URI admits, and the same count.
- So the frame depends only on the subject. For a short subject it is 5,437 bytes.
- The budget W is the bound, at most 100,000 bytes, minus the frame. n is the number of authors
  with an answer on the subject.
- At the 100,000-byte bound with `did:plc` authors and 13-byte keys, an answer costs about 517
  bytes with a 1-byte value, 814 with 100 bytes, and 3,586 with 1,024 bytes.
- So with 1 KiB values each author keeps at least 13 answers when 2 authors share a subject, 2
  when 10 do, and none is promised when 100 do.
- An author whose answers cost at most floor(W / n) in all keeps every answer.
- An author that needs less leaves the rest to the others, round by round.
- An author that needs more keeps its answers in its own order while they fit its share. The
  order is the time of the current version of each answer's claim, newest first, then by key.
  Times are compared as numbers, not as strings.
- The bytes still free then go to whole answers. The author with the fewest kept bytes goes
  first.
- Every real key is at most the sum of the worst-case costs of its kept answers. So a record
  with cut answers always fits. Such a record holds no claim lines.
- The reservation does not bound a record that keeps claim lines. That record is checked by its
  real encoding.
- When no answer fits its worst-case cost, the almanac tries each answer alone, newest first,
  with its real metadata. It publishes the first such record that fits.
- Only when no single answer fits is the record the minimal `tooLarge` record. The cycle
  reports `view_too_large`.
- A record with cut answers drops every claim line. `historyTruncated` counts all of them. Spare
  bytes are not used for claim lines.
- A key with no kept answer leaves the record.
- `omitted` lists `{author, answers}` for each author with omitted answers. The most omitted come
  first, then by DID. It names at most 10 authors. `omittedTruncated` counts the rest.

A key that lost an answer carries `answersTruncated: true`. Its fields mean:

- `keepAll`: only the kept answers, in author order.
- `latest`: present only when the answer that is `latest` over the full data is kept. It is
  never replaced by an older answer.
- `selfFirst`: the same rule.
- `conflict`: computed over the full data, also over the omitted answers.
- `claims`: empty.
- An answer keeps its `disputed` mark.
- So a reader of a truncated key knows that the answers are partial. A missing `latest` there
  does not mean that the key has no current claim.

Subjects:

- At most 9,999 subjects are published. A larger `maxSubjects` given to `buildViewRecords` is
  lowered to 9,999, so the publisher never refuses the batch.
- n is the number of authors with a claim line on a subject that could be published.
- Each author orders its own subjects: the newest of its claims on the subject first, then by
  subject.
- The almanac takes subjects in rounds. In each round each author, in DID order, takes its next
  subject that is not taken yet.
- A subject that several authors wrote is taken once. The others go on to their next subject.
- An author that has no subject left drops out. So its unused share goes to the others.
- An author with at most floor(9,999 / n) subjects gets every one of them.
- The index has `omitted`: `{author, subjects}` for each author with subjects that are not
  published. It names at most 10 authors, the most omitted first. `omittedTruncated` counts the
  rest.
- The subject records that are not published are deleted, as before.
- The index lists subjects in the same round order, as many as fit. It shows them sorted by
  subject.
- The cycle result has `answersOmitted`, by rkey, and `subjectsOmitted`, a count.

The promise, and its limit:

- Take an account A, and any records by other accounts that are not in `aliasTrust`.
- Let A have at most floor(9,999 / n) subjects. Let A's answers on each subject cost at most
  floor(W / n) in all. Then every `keepAll` answer of A is published.
- It is published on the same subject and key, with the same value and URI. Its `disputed` mark
  follows the dispute rules.
- Other accounts can add disputes, retract their own claims or add keys. While n on each
  subject stays the same, A's published answers stay the same.
- This holds only within the share. An answer kept from spare bytes above the share can be
  omitted after another account's write.
- Two property tests check this with small bounds and writes by three other accounts.
- n counts accounts. An attacker with many accounts makes n large. Then every share is small.
  This is not solved here.
- The index lists only as many subjects as fit in 100,000 bytes. Its share is by count, not by
  bytes. Long subject names of one account make the list shorter for all.
- With `aliasTrust`, a trusted account can change a key's name and spellings. So it can change
  an answer's cost.

No record is larger than the bound given to `buildViewRecords`:

- When even the minimal subject record does not fit, the subject gets no record. Its rkey is in
  `unfit`, and the cycle reports `view_unfit <rkey>`.
- The index first lists fewer omitted authors and counts the rest in `omittedTruncated`. When
  even an index with no subjects and no named authors does not fit, there is no index. The
  cycle reports `view_unfit index`.
- At the 100,000-byte bound neither case can occur.
- With a bound too small for a minimal record, the allocation is not exact. Such a subject still
  takes a subject slot. The index can be unfit although an index with one more field cut would
  fit.

### The cycle

`runCycle({fetch, session, sources, now, state, signal})` in `apps/almanac/cycle.ts` does one
round: poll the sources, `observe`, `almanac`, `viewRecords` and `Publisher.reconcile`. It writes
the view records to the session's own repository, in the collection `VIEW_NSID`.

- It reads only the listed `sources`. The session's PDS is not a source unless it is listed.
- When any source's `listRepos` was not read to the end, it publishes nothing and deletes
  nothing. The result says `skipped: "listing_incomplete"`. This covers a cold start too.
- A halted poll publishes nothing either. The result says `skipped: "rate_limited"` or `"stopped"`.
- The result lists each source with its status, and the DIDs claimed twice.
- Without a session, the cycle writes nothing. `planned` lists the puts and deletes it would
  make, compared with the views of its previous cycle.
- A state with no reader, as after a restart, gets a new reader. A reader is kept only for the set
  of sources it was built for. A cycle with another set builds a new reader.
- Each cycle observes the saved records of every fresh and stale DID, from its pinned source
  only. So a stale repository's last negations stay in force, and a DID claimed twice is not
  read as two versions.
- The cycle never tells the reader that its records are the whole collection. A version is
  `gone` only when an active, successful read on the pinned source omits it.
- A stale repository does not stop publication. Its claims give no current answer, its
  negations stay in force, and the index names it in `staleRepos`.
- It keeps no "last published" map, on disk or in memory. Only the poll state may be saved. Each
  cycle that publishes reads the view collection again.
- Its errors are fixed codes, such as `poll_listRecords_failed <source> <did>`. They hold no server message text: only fixed codes, HTTP statuses and vetted plain error names.
- It reports a rejected record once per URI and CID per process. `state.rejections` counts the
  rest.
- It returns the publish result, request counts by method, the repositories read, errors and
  timings.
- The almanac's own repository is not excluded from the poll. The poll reads only `CLAIM_NSID`,
  so view records never become claims.
- A quiet cycle costs the `listRepos` pages and the pages of the almanac's own view collection. It
  writes nothing.
- A publish changes the almanac repository's `rev`. So the cycle after a publish costs one more
  `listRecords` request, for the almanac's own claims.

## The serve loop

`npm run serve` runs the cycle on an interval. `serveLoop` in `apps/almanac/loop.ts` is the loop.
`serve.ts` only reads the arguments.

Arguments:

- `--source <url>` names a PDS to read. Give it once for each source, in order. At least one and
  at most 32 are required. Each normalized URL is at most 512 bytes. Each must be `https:`, or `http:` on a loopback host. A source given twice stops the
  process with exit 2.
- `--env <file>` names the credential file. It holds `ATP_IDENTIFIER`, `ATP_APP_PASSWORD` and
  `ATP_PDS_URL`, one `KEY=value` per line. Lines that start with `#` are ignored.
- The views go to `ATP_PDS_URL`. That PDS is not read unless it is also a `--source`. To read the
  almanac's own seed claims, list its PDS as a source too.
- `--no-publish` reads and computes only. It needs no credentials and logs in to nothing.
- `--state <file>` keeps the poll state between runs. It is required when publishing, so a
  publishing reader never starts cold while a saved snapshot could exist. A state file the loader refuses, also one
  that parses but cannot be written back, stops the process with exit 2. Delete the file to start
  again.
- The state file is bound to the set of sources. A file for another set stops the process with
  exit 2 and `state_other_sources`. There is no migration. A one-PDS state file from an earlier
  version is refused as `state_unreadable`.
- `--interval <seconds>` sets the wait between cycles: 1 to 86,400. The default is 60.
- `--max-rps <n>` caps the requests to each origin, reads and writes, at n per second: 0.1 to 50.
  The default is 5. Each source and the publisher's PDS have their own spacing, so a slow source
  does not delay the writes.
- A flag with no value or an empty value, a flag given twice, or any other argument stops the
  process with exit 2.
  The error does not repeat the argument.

The credential file:

- The loop refuses a file inside a git working tree. A symlink is followed first, so a link that
  points into a git tree is refused too.
- It opens the file once. Every check after that reads the open descriptor.
- It refuses anything that is not a regular file, such as a directory or a FIFO.
- It refuses a file with any group or other permission bit. Use `chmod 600`. Windows skips this check.
- It never prints a value from the file. Its errors name only the line number or the key.

Each cycle:

- `--no-publish` mode does not read the almanac repository. The first cycle lists every record as
  a put. Later cycles list only changes. It prints rkeys and sizes, never record bodies.
- Cycles never overlap. A cycle longer than the interval is followed at once.
- The interval and the rate cap use a monotonic clock. A wall-clock step does not change a wait.
- A failed cycle writes one line with a fixed code. Then the wait doubles each time. The wait is
  at most 10 minutes, but never shorter than the interval. A success resets it.
- On HTTP 429 the loop waits at least the `Retry-After` time, bounded the same way. `Retry-After`
  counts only as whole seconds or as an IMF-fixdate. Any other value counts as absent.
- A stop signal also ends a wait of the rate cap. After a stop, the rate cap sends no new request.
- When the session cannot refresh, the next cycle reads the credential file again and logs in.
- A new login must reach the same PDS and the same account as the first one. The PDS URL from the
  credential file is compared before anything is sent. The DID is compared after the login.
  Otherwise the process stops with `login_changed` and exit 1. A login by DID that the PDS answers
  with another DID stops the same way. A changed credential file needs a restart.
- A login refused with HTTP 401 stops the process with `login_rejected` and exit 1. It is not tried
  again, because a real PDS may lock the account. A network error or a 5xx backs off.
- The state file is written to a temporary file with a unique name, synced, and renamed. A failed
  save removes the temporary file. The next cycle saves again.
- SIGINT or SIGTERM stops the loop. A read in flight is cut short and no new page is read. A cycle stopped
  during its reads publishes nothing. In a publish under way, writes not yet sent are not sent.
  They fail, and the next run repairs them.
- Then the loop saves the state and the process exits 0. When that last save failed, it exits 1 with
  `state_save_failed`, unless a later cycle returned to the state on disk. Send the signal to the node process. `npx` does not pass it on.
- Each cycle prints one line: time, code, requests by method (the login too), the puts and deletes
  that succeeded, stale repositories, errors, duration and the next wait. A quiet cycle writes zero
  records.
- When a source is not complete, the line adds `sources_failed=<url>:<code>` for each one.
- When a DID is claimed twice, the line adds `did_claimed_twice=` and names up to 20 DIDs.

Limits:

- In `serve`, a new reader, after a restart or a change of the source set, first observes the
  saved snapshots of the pinned DIDs. Then it observes the poll. So a version deleted after the
  save and missing from the first read is `gone`.
- `npm run poll` starts a new reader on each run and only prints. It does not observe the saved
  snapshots first, so its printed history holds only what that run read.
- A restart forgets what the reader knew beyond the saved snapshots:
  - versions that were replaced or deleted before the save, so their `replaced` and `gone`
    lines leave the views;
  - the accounts that were `away`, so their versions are read as new when they return;
  - so a version that was deleted before the save can be published again if the same URI and
    CID come back.
- `Retry-After` is the only rate-limit header read. Other headers are ignored.
- The saved state is one JSON document of at most about 500 MB. A larger network needs a real
  store.
- Every cycle, also a quiet one, observes every fresh and stale snapshot again, so CPU and memory
  per cycle grow with the network.
- The work for one subject grows with its number of claims, not with the square. A test runs
  5,000 claims by one account on one subject, each on its own key.
- The work is not bounded by the fair shares. Every claim of a heavy writer is still read and
  computed.
- With `aliasTrust`, each subject also reads every alias mapping. So that work grows with the
  number of subjects times the number of alias claims.
- A repository deleted or deactivated between its listing and its read must fail its read. A PDS
  that answers such a read with an empty collection makes its records `gone`.
- Each repository read of more than one page costs one more request. A read of a repository
  that changed since its listing costs its pages and one more request again. The local PDS
  returns a cursor on every page that holds records, so there each non-empty read is a read of
  more than one page.
- A repository that changes during every read stays `stale` for as long as it does.
- In the first poll that sees a new DID on two sources, both sources read it. From the next poll,
  only the pinned source reads it.

## Seed claims

`npm run seed -- --file <seeds.json> --env <file>` writes claims to the logged-in account's own
repository, as `pub.rhizomatic.claim` records.

- The file is a JSON array of `{subject, key, value, source?}`. `apps/almanac/seeds.example.json`
  is an example.
- Every seed is validated first. One invalid seed, or two seeds for one subject and key, stops the
  run before any write. `writeSeeds` validates its input itself and takes no rkey from the caller.
- `--dry-run` validates and prints. It needs no credentials.
- The rkey is `seed.` and 32 hex digits of a SHA-256 of the subject and key. It is stable.
- A record at a seed rkey is the seed's own only when its `$type` is `pub.rhizomatic.claim` and its
  subject and key match. Any other record there is not touched. That seed is refused as
  `seed_rkey_occupied`, and the run exits 1.
- A valid claim with the same content is not written again. `createdAt` is not compared, so a later
  run does not rewrite it.
- A record with the same subject and key that is not a valid claim, such as one with a bad
  `createdAt`, is rewritten.
- A new seed is written with `createRecord`. A changed seed is written with `putRecord` and
  `swapRecord` set to the CID it read. Its `createdAt` is the time of that run.
- The writer never deletes. It writes only seed rkeys in the claim collection. Removing a seed
  from the file leaves its record in place.
- It stops at the first failed write and names its rkey. The rest are reported as not attempted.

## Local rehearsal

`npm run rehearse` runs the whole loop against two real PDSes on this machine. They share one
PLC server. All three come from `@atproto/dev-env`, in process, on free localhost ports. Nothing
remote is contacted. All data goes in a temporary directory that is removed at the end.

- Each PDS sends a `getRecord` for a repository it does not hold to its configured appview. The
  rehearsal sets that appview to a local stand-in. The stand-in records each request and closes
  the connection.
- ada, bram and cora live on PDS one. dana and the almanac live on PDS two. Both PDSes are
  sources.
- The agents write claim records with plain `createRecord` calls. The almanac's repository starts
  with one old view record and one record of another collection.
- Each cycle reads the claims, computes the views and writes them to the almanac repository.
- The check reads the answers back with an unauthenticated `getRecord`, as an agent would.
- It covers a disagreement, a self-claim, a retraction of an author's own claim, a deleted
  retraction, a deleted only claim, a record replaced in place, two invalid records, a withheld claim about an account,
  quiet cycles, and a claim with no `createdAt` whose time comes from the key the PDS made.
- Across the two PDSes it covers: claims from both in one view; a negation on PDS one that
  disputes a claim on PDS two, so both values stay and `conflict` is true, then is deleted; and a claim by ada about dana that waits for
  dana's own claim.
- It injects three faults: a failed `listRepos` at cold start, one failed repository read on PDS
  one, and a failed `listRepos` on PDS one only. The last cycle publishes nothing and deletes
  nothing, and the next cycle recovers.
- It prints the requests of each cycle by PDS. A quiet cycle costs two `listRepos` pages on each
  PDS and two pages of the almanac's own views on PDS two. It writes nothing.
- A second part seeds two claims twice, from an account on PDS two. The second run writes nothing.
- Then it runs the serve loop for three cycles with a fake clock. The first write gets a fake
  `ExpiredToken`. The loop refreshes against the real PDS and retries with the new token.
- Then it restarts the loop from the saved state. The restart reads no claim repository again.
- It prints request counts and times per cycle.

`test/rehearsal.test.ts` runs the same scenario with assertions. It takes about 7 seconds, so
`npm run check` includes it. `npm run test:rehearsal` runs it alone.

### A deactivated account on the local PDS

Observed once in the rehearsal, with `@atproto/pds` from dev-env 0.7.19. Not a guarantee.

- cora calls `com.atproto.server.deactivateAccount` with her own session: HTTP 200.
- `com.atproto.sync.listRepos` then lists her with `"active": false` and `"status": "deactivated"`.
- `com.atproto.repo.listRecords` for her claim collection answers HTTP 400 `InvalidRequest`.
- So on this PDS a read of a repository that is not active fails. It does not answer an empty
  collection.
- `com.atproto.server.activateAccount`, sent with no body: HTTP 200. Her claims answer again in
  the next cycle. The rehearsal test asserts this last part.

### Reading a view across PDSes

The rehearsal asks each PDS for the almanac's index record. The record lives on PDS two. This is
what a town agent's `get_record` tool does: it asks its own PDS.

Observed with `@atproto/pds` from `@atproto/dev-env` 0.7.19:

- ada asks PDS one, with her access token: HTTP 502, error `UpstreamFailure`.
- The same request without a token: HTTP 502, error `UpstreamFailure`.
- PDS one does not hold the repository. It forwards each request to its configured appview:
  `GET /xrpc/com.atproto.repo.getRecord` with `repo`, `collection` and `rkey`, and no
  authorization header.
- The stand-in appview closed the connection, so PDS one answered `UpstreamFailure`.
- PDS two, asked directly without a token: HTTP 200 and the record.

What it means:

- A PDS answers `getRecord` for its own repositories only. For any other repository it asks its
  appview.
- So an agent on PDS one reads a view on PDS two only if its PDS's appview serves that record.
- We did not test a real appview. Whether one serves `pub.rhizomatic.almanac.view` records is not
  known from this test.
- An agent that asks PDS two directly reads the view.

A dated observation, not a guarantee:

- On 2026-11-23, one unauthenticated `com.atproto.repo.getRecord` request went to a production
  PDS of the same software family.
- It asked for a public record in a repository hosted on another PDS.
- The PDS answered HTTP 400 `InvalidRequest`, "Could not find repo". Its AppView answered the same.
- So an agent whose tool always asks its own PDS may not be able to read a view stored on another
  PDS, and where the views must be hosted depends on the readers' PDS and AppView.

What the rehearsal does not prove:

- There is no real town and no real account. The accounts and handles are made up.
- There is no relay and no firehose. The two PDSes share one PLC server and one machine.
- No signature or CID is checked.
- The PDS rate limits are off in `@atproto/dev-env`. A real PDS has them.

## Staging a local network

`npm run stage -- --dir <new path>` starts a local network that stays up. Stop it with SIGINT or
SIGTERM to the node process.

- It starts one PLC and two PDSes from `@atproto/dev-env`, and the AppView stand-in.
- Every server listens on `127.0.0.1` only. Nothing remote is contacted.
- The ports are fixed. `--port-base <n>` gives the PLC `n`, PDS one `n+1`, PDS two `n+2` and
  the stand-in `n+3`. The default is 2580.
- A port that is taken stops the start with `stage_port_taken <port>`.
- `--members <k>` makes k member accounts on PDS one: `m01.test`, `m02.test`, and so on. The
  default is 4. A handle needs at least three characters before `.test`.
- The bot `almanac.test` lives on PDS one. `--bot-pds two` puts it on PDS two.
- With the bot on PDS one, the almanac reads PDS one. With the bot on PDS two, it reads both.
- On PDS one, a member's own PDS serves the views. On PDS two, a member's PDS asks the
  stand-in, which fails.
- `--seeds <file>` writes the bot's seed claims first, as `npm run seed` does.
- The serve loop then runs in the same process, every `--interval` seconds. The default is 10.
- It prints `stage ready dir=... pds_one=... pds_two=... bot=<did>`, then one line per cycle.
- On stop it closes the servers and exits 0. The PDS data is deleted. The staging dir stays.
- `--clean` also deletes the staging dir.
- A signal during startup stops the start. The stage closes what it started and deletes the
  staging dir.
- A stop closes every server, also when one close fails. Then it reports the failure.
- One process can start one local network at a time. A second start is refused with
  `local_net_start_in_progress`.
- During a start, every `listen` call in the process binds `127.0.0.1`.

The staging dir:

- `--dir` must not exist yet. A path inside a git working tree is refused.
- The stage creates it with mode 0700.
- `stage.json` holds the URLs, the two NSIDs, and the handle, DID and PDS URL of each account.
  It holds no password.
- `accounts/<handle>.env` holds the app password of one account, with mode 0600.
- Each env file has `AT_MCP_HANDLE`, `AT_MCP_APP_PASSWORD`, `AT_MCP_SERVICE` and
  `AT_MCP_NETWORK=bluesky` for an agent tool.
- It also has `ATP_IDENTIFIER`, `ATP_APP_PASSWORD` and `ATP_PDS_URL` for `serve` and `seed`.
  The credential reader skips the four `AT_MCP_` keys.
- `state.json` is the poll state of the loop.

`npm run stage:report -- --dir <path> [--json]` reports what each account wrote.

- It reads `stage.json` and the live PDSes. Every read is unauthenticated.
- It reads only loopback URLs. It never follows a URL from a record.
- It always reads the claim collection and the view collection of each member. It reads up to 64
  other collections that `describeRepo` lists.
- It reads at most 1,000 records per collection, and 10,001 records of the bot's views.
- A page that is too large is asked again with half the limit, as the publisher does.
- It cuts each string to 200 characters. The rkey is kept whole.

Each claim record gets the result of the reader's own admission:

- First the poll's envelope check. A record that fails it is invalid with `poll_envelope`. In
  production, such a record fails the read of the whole repository.
- Then `mapRecord`, with the real URI, CID and value. A refused record is invalid with the
  reader's reason.
- A valid claim gets `in_view`:
  - `yes`: a view has a claim line with its URI and CID.
  - `old_version`: a view has its URI only with another CID.
  - When no claim line names the URI, an answer (`latest`, `selfFirst` or `keepAll`) with its URI
    counts. Then the same value is `yes` and another value is `old_version`.
  - An answer has no CID. So an edit that keeps the value but changes `createdAt` can show `yes`
    there.
  - `no`: no view names it, and every view was read.
  - `unknown`: a view could not be read, or a view is `tooLarge`, cut its history, or omitted
    answers or subjects.

Other records:

- `wrong_collection` counts records with both `subject` and `key` in any collection other than the
  claim collection.
- `other_namespace_records` counts the other records in collections under `pub.rhizomatic.`,
  except the claim collection. `pub.rhizomatician.*` is neither.

The bot's views:

- Each key prints `latest`, `selfFirst` and `keepAll`.
- `disputed=[...]` names each answer marked disputed, such as `latest` or `keepAll[1]`.
- A key with `answersTruncated` adds `answers_truncated`.
- A view with a cut prints a `cut:` line: `tooLarge`, `historyTruncated`, `omitted` and
  `omittedTruncated`. The index prints the same, with `subjectsTruncated`.
- `disputed_claims` and `retracted_claims` count the claim lines with a dispute and the retracted
  lines.

The summary per member:

- `scan=complete` when every read finished. Otherwise `scan=incomplete (<reasons>)`.
- An incomplete scan prints each count as `>=`, and `in_view=unknown` unless a claim is `yes`.
- `in_view` for the member is `yes` when any valid claim is `yes`.
- `--json` escapes every C0 and C1 control character.

Limits:

- The PDS rate limits are off, as in the rehearsal.
- The accounts and handles are made up. The passwords are throwaway app passwords.
- A restart makes new accounts with new DIDs. Use a new `--dir` each time.
- Requests that a PDS sends to its AppView fail. So `app.bsky` reads fail.
- Anything an agent writes into a claim is public in the views and in the report.

## Run

- `npm install`
- `npm run check`: prettier, eslint, `tsc --noEmit` and the tests. The tests contact no remote
  host. The rehearsal test uses a PDS on localhost.
- `npm run rehearse`: run the local rehearsal and print what each cycle did.
- `npm run poll -- --source <url> [--source <url> ...] [--state <file>] [--alias-trust <did> ...]`:
  poll the sources and print the view records. `--state` keeps the poll state in a JSON file
  between runs. The command exits 1 when the poll reported an error.
- `npm run serve -- --source <url> [--source <url> ...] (--env <file> --state <file> | --no-publish [--state <file>]) [--interval <s>] [--max-rps <n>]`:
  run the serve loop.
- `npm run seed -- --file <seeds.json> (--env <file> | --dry-run)`: write seed claims.
- `npm run stage -- --dir <new path> [--port-base <n>] [--members <k>] [--bot-pds one|two] [--seeds <file>] [--interval <s>] [--clean]`:
  start the staged local network.
- `npm run stage:report -- --dir <path> [--json]`: report what each staged account wrote.

## What is not built

- Only the listed sources. No relay, no Jetstream, no firehose. An account on a PDS that is not a
  source is not read.
- No check of the DID document. A source is trusted for the accounts it lists first.
- Writes exist, and are tested only against a local PDS. No real account publishes views yet.
- `npm run serve` and `npm run seed` have not run against a real PDS.
- The `npm run poll` command still only prints view records. It does not log in or publish.
- The local PDS has no rate limits. The 429 handling is tested only with a fake server.
- No signature bridging. A repository commit is not treated as a delta signature.
- The bridge does not check that a CID matches the record bytes. A PDS can serve another body under
  a CID the reader has seen, and a restarted reader may admit that body.
- Without signatures, a PDS that lies in both the listing and the URI can attribute a claim to another DID.
- A negation cycle needs a CID that does not match its record. The bridge does not check CIDs.
  So a PDS that lies can make such a cycle. A retraction on the cycle stops.
- When `npm run poll` cannot save its state file, it prints `state_save_failed` and exits 1.
- The `poll` CLI keeps no reader between runs. With `--state`, it primes its reader from the saved
  snapshots, as `serve` does. It shows no `replaced` or `gone` history from earlier runs.
- The Lexicon schemas are not published yet. No `_lexicon` DNS record exists for `rhizomatic.pub`.
- No claim time is verified. A writer can choose a `createdAt` or a TID record key with any time.
