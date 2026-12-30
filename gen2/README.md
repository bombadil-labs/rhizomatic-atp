# Signed claims over AT Protocol

A small command that publishes one signed Rhizomatic claim to a PDS, and pulls one signer's claims
back as the same files. It follows chapter 17 of the Rhizomatic generation 2 specification,
[AT Protocol records](https://github.com/bombadil-labs/rhizomatic/blob/main/spec/alg2/17-at-records.md).
It is separate from the bridge in the rest of this repository and shares no code with it.

The collection is `pub.rhizomatic.object2p1`, a preview. Preview records may not carry forward.
[The Lexicon](lexicon/pub.rhizomatic.object2p1.json) is an exact copy of the specification's file.
The command has been tested only with synthetic data on a fake PDS.

## Use

You need Node 24 or later. Run `npm ci` in `gen2/` first.

A claim file is a `.cbor` file with exactly one assertion and its author's proof: the bytes from
`exportClaim(assertion, [authorProof])` in `rhizomatic/file`.

```sh
node gen2/cli.mjs publish --pds https://pds.example --did did:plc:... --signer <hex> \
  --file claim.cbor --cleared < access-jwt.txt

node gen2/cli.mjs pull --pds https://pds.example --did did:plc:... --signer <hex> --out claims
```

- `--pds` is the exact HTTPS origin, with no path or final slash. Redirects are refused.
- `--did` is the repository to write or read. The command does not resolve handles or DIDs.
- `--signer` is the claim author's public key: 64 lowercase hex digits.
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
exist. Run the same command again if the claim is still cleared.

## What pull does

It reads the collection once and stops. It refuses the whole pull, and writes nothing, when:

- a record, a blob or a proof is invalid, missing or altered;
- an assertion does not have exactly one author proof by `--signer`, or the collection holds any
  other record;
- the reported commit changes during the read;
- the collection is empty, or is larger than 2,000 records or 128 MiB of members.

A killed process can leave a `<out>.partial-*` directory. It never leaves a partial `--out`.

## What a pull does not show

The signatures show who wrote each claim. All else is what this PDS reported. The command does not
check the repository's signed commit or tree, so a PDS can leave records out. A pull is not proof
that the signer made no other claims or corrections. It does not import the claims into a store.

## Test

`npm test` in `gen2/`. The tests use loopback only.
