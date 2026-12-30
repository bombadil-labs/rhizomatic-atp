# Signed claims over AT Protocol

A small command that publishes one signed Rhizomatic claim to a PDS, and pulls one signer's claims
back as the same files. It follows chapter 17 of the Rhizomatic generation 2 specification,
[AT Protocol records](https://github.com/bombadil-labs/rhizomatic/blob/main/spec/alg2/17-at-records.md).
It is separate from the bridge in the rest of this repository and shares no code with it.

The collection is `pub.rhizomatic.object2p1`, a preview. Preview records may not carry forward.
[The Lexicon](lexicon/pub.rhizomatic.object2p1.json) is an exact copy of the specification's file.
Tests use synthetic data on loopback. A separate local trial with an unmodified
`@atproto/pds@0.7.1`, a local PLC stand-in and a TLS proxy recovered five claims
from three authors on one DID byte for byte. Retrying the large claim produced
two HTTP 500 responses to create requests. Exact readback of both records and
the blob confirmed delivery without duplicates. No public service was used.

## Use

Use the latest Node 24.x. Run `npm ci --ignore-scripts` in `gen2/` first.
Check control of rhizomatic.pub before any live use.

A claim file is a `.cbor` file with exactly one assertion and its author's proof. Use the bytes from
`exportClaim(assertion, [authorProof]).bytes` in `rhizomatic/file`.

```sh
node gen2/cli.mjs publish --pds https://pds.example --did "$DID" --signer "$SIGNER" \
  --file claim.cbor --cleared < access-jwt.txt

node gen2/cli.mjs pull --pds https://pds.example --did "$DID" --signer "$SIGNER" --out claims
```

- `--pds` is the exact HTTPS origin, with no path or final slash. Redirects are refused.
- `--did` is the repository to write or read. The command does not resolve handles or DIDs.
- `--signer` pins the author's public key as 64 lowercase hex digits.
- `--cleared` confirms that the claim may be public. Deletion cannot recall copies.
- `publish` reads the access JWT from standard input only.
- `pull` writes `<assertion-ref>.cbor` for each claim into a new directory.

The exit code is 0 for success, 1 for a refusal and 2 for wrong arguments.

## What publish does

It checks the whole file before any request. Then it uploads a large assertion as a blob, and
creates each record at its fixed key. It never replaces a record. It reports a record as delivered
only after it reads back the exact record and any blob.

If a write fails or its answer is lost, that same read decides. `recovered` means the exact bytes
are there. `unresolved` means the command could not show that. One record of the two may then
exist. Retry only with continuing clearance for these exact bytes. A deliberate
removal ends that permission and requires fresh approval before republication.

## What pull does

This is a one-shot subscription. The command checks every listed claim, including
claims by other authors on the same DID. It writes only the selected author's files.
Repeat with a fresh output path to observe another revision. Use a trusted parent
directory with a single writer. The whole pull fails without producing output if

- a listed record, blob or proof is invalid, missing or altered,
- any group lacks exactly one assertion and one matching author proof,
- the collection includes other member types or no claim matches `--signer`,
- the reported commit changes during the read, or
- the pull exceeds 64 pages, 2,000 records, 128 MiB of members or the 15-minute network deadline.

A killed process can leave a `<out>.partial-*` directory. It never leaves a partial `--out`.

## What a pull does not show

The signatures show who wrote each claim. All else is what this PDS reported. The command does not
check the repository's signed commit or tree, so a PDS can leave records out. A pull is not proof
that the signer made no other claims or corrections. It does not import the claims into a store.

## Test

`npm test` in `gen2/` runs the suite against a simulated PDS on loopback.
