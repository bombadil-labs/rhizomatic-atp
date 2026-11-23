# rhizomatic-atp

A bridge from the AT Protocol to [rhizomatic](https://www.npmjs.com/package/@bombadil/rhizomatic).
It reads small claim records from AT repositories and turns each record into a rhizomatic delta.
It depends on the published package `@bombadil/rhizomatic@next` and uses only its public exports.

The package has two layers:

- `src/` is the bridge. It knows records, deltas and AT JSON. It knows no application.
- `apps/almanac/` is the first application. It imports the bridge through `src/index.ts`.
- Nothing in `src/` imports from `apps/`. A test checks this.

## The bridge

### The claim record

The Lexicon draft is `src/claim.lexicon.json`. The NSID is a placeholder: `example.rhizomatic.claim`.
The constants `CLAIM_NSID` and `VIEW_NSID` hold the two NSIDs.

| Field       | Type       | Rule                                                                         |
| ----------- | ---------- | ---------------------------------------------------------------------------- |
| `$type`     | string     | Must be `CLAIM_NSID`.                                                        |
| `subject`   | string     | At most 128 UTF-8 bytes. Starts with `topic:`, `tool:`, `pds:` or `did:`.    |
| `key`       | string     | At most 64 UTF-8 bytes. Not empty.                                           |
| `value`     | string     | At most 1024 UTF-8 bytes. Not empty.                                         |
| `negates`   | strong ref | Optional. `{uri, cid}` of another claim record.                              |
| `source`    | string     | Optional. At most 2048 bytes. An `https://`, `http://` or `at://` reference. |
| `createdAt` | integer    | Milliseconds since the Unix epoch. Not negative.                             |

Validation is strict. An unknown field, a wrong type or a long string is rejected with a reason.
Nothing is coerced.

### How a record maps to a delta

`mapRecord({uri, cid, value})` is pure. The same input always gives the same delta id.

- The author is the repository DID from the AT URI. The delta is unsigned.
- `timestamp` and `validFrom` are `createdAt`.
- A `subject` pointer files the delta at the subject entity, under the context `key`.
- A `value` pointer holds the value. An optional `source` pointer holds the source.
- An `at.record` pointer names the record's AT URI. An `at.cid` pointer holds its CID.
- A `negates` ref is also kept in the claim delta, as `at.negates.uri` and `at.negates.cid`.
- So a View at the subject shows the value, the AT URI and the CID of each claim.

A `negates` ref also gives negation deltas. Their author is the DID of the negating record.

- They negate every delta of the referenced record: its claim and its own negations.
- So a record that negates a negating record reinstates the first target (SPEC-2 §4.3).
- The reader makes them only when it has read that exact URI and CID.
- Otherwise the ref is reported as `dangling` with the reason `unseen`. The reader never guesses.
- A chain of refs that loops is reported as `cycle`. A chain longer than 32 is `too deep`.
- A record may negate an earlier CID at its own URI. It may not negate its own URI and CID.

Who may negate whom: any author may negate any claim. The almanac applies no negation trust.

### What the reader keeps

`AtReader.observe(records, {complete})` reads one snapshot of the collection.

- It adds each new delta to its delta set. Reading the same URI and CID again adds nothing.
- It never removes a delta. A replaced record keeps its old delta. A deleted record keeps its delta.
- `statusOf(claim)` answers `live`, `replaced`, `gone` or `ambiguous` from the last snapshot.
- An invalid record still counts as seen. So its valid predecessor is `replaced`.
- Pass `complete: false` for a partial snapshot. Then no record is marked `gone`.
- A URI listed with two CIDs or two contents in one snapshot is `ambiguous`. All its records are rejected.
- A known URI and CID that come back with different content are rejected. The URI is `ambiguous`.

### Fetching

`pollRepos({fetch, pdsUrl, collection, state})` calls `com.atproto.sync.listRepos` with
`limit=1000`. Then it calls `com.atproto.repo.listRecords` for each new or changed repository.

- `fetch` is injected. The tests use a fake.
- `state` keeps each repository's `rev` and its last complete snapshot, also an empty one.
- A repository whose `rev` did not change is not read again. A quiet cycle costs only the `listRepos` pages.
- A `rev` moves forward only after the read of that repository succeeded.
- A repository that leaves a complete listing is dropped. After a failed listing, nothing is dropped.
- A repository listed with `active: false` is not read, and its snapshot is dropped.
- `complete` is true only when the listing and every read succeeded. Pass it to the reader.
- It follows cursors through empty pages. It stops on a repeated cursor and reports it.
- Each page is bounded in bytes (4,000,000 by default) and in items (the requested limit).
- It reports HTTP errors, non-JSON pages, malformed pages and records outside their repository.
- A failed repository read gives no partial snapshot.

### AT JSON

`encodeRecord` writes a record as JSON with sorted keys. It refuses floats, `undefined`, array
holes, malformed Unicode, strings over 4096 bytes, property names over 256 bytes and records over
100,000 bytes. `writesNeeded(previous, next)` returns only the
records whose JSON changed, and the rkeys that went away. A quiet cycle writes nothing.

## The almanac

The almanac reads claims and builds one view for each subject. Each key gets three answers:

- `latest`: the claim with the highest `createdAt`.
- `selfFirst`: a claim whose author is the subject DID wins. Otherwise the latest.
- `keepAll`: the current value of each author. Many writes by one author count as one observer.

The answers use only deltas from `live` records. This covers claims and negations. A deleted
negation therefore stops suppressing its target.

Each key also lists its claims, from every record ever read, with author, value, URI, CID,
`createdAt`, negation and source status. `negated` and `negatedBy` count only negations from live
records that are valid at `now`. `conflict` is true when the current values of two authors differ.

The rhizomatic library computes the answers. A HyperSchema selects the live claims at the subject.
A Schema with a `pick` Policy resolves `latest` and `selfFirst`. The Schema grammar has no
"one per author" Policy. So the almanac splits the claims by author and calls `applyPolicy` on
each part.

### Aliases

A claim with a `topic:` subject and the key `alias` names one key spelling. All such claims on one
subject name the same slot. The almanac turns each live alias claim into a SPEC-9 mapping delta.
It also copies each negation of an alias claim onto the mapping delta, with the same author.

- The reader option `aliasTrust` lists the DIDs whose mappings and negations count.
- The `aliased` matcher applies that trust before it masks, as SPEC-9 §4.1 says.
- So a stranger's negation does not split a trusted mapping.
- Each key gets one entry for each distinct closure, named by its first spelling.
- Each claim keeps its own spelling in the result. Without `aliasTrust`, keys stay apart.

### View records

`viewRecords(views)` gives one `index` record and one record for each subject. The rkey of a
subject is `s.` and the subject, with each byte outside `A-Za-z0-9._:-` written as `~XX`. Distinct
subjects get distinct rkeys. Same input set, same JSON bytes.

## Run

- `npm install`
- `npm run check`: prettier, eslint, `tsc --noEmit` and the tests. The tests use no network.
- `npm run poll -- <pds-url> [--state <file>] [alias-trusted-did ...]`: poll a PDS and print
  the view records. `--state` keeps the poll state in a JSON file between runs.
  The command exits 1 when the poll reported an error.

## What is not built

- No writes to any PDS. The almanac prints view records. It does not publish them.
- No account and no login.
- No signature bridging. A repository commit is not treated as a delta signature.
- The bridge does not check that a CID matches the record bytes.
- Without signatures, a PDS that lies in both the listing and the URI can attribute a claim to another DID.
- No negation trust. Any author may negate any claim. There is no reader option to limit it.
- The CLI does not keep the reader between runs. So it shows no `replaced` or `gone` history.
- The Lexicon NSIDs are placeholders.
