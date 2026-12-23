# LBRY Bridge functions

DigitalOcean Functions (TypeScript) that run the custodial side of the
LBC ↔ wLBC bridge defined in `contracts/Bridge.sol`.

```
wrap    LBC  → wLBC   give the user a deposit address; approve the mint once LBC arrives
unwrap  wLBC → LBC    read the burn on Ethereum; pay native LBC from deposit coins
status                progress of either flow
config                public parameters for the UI
```

## How it works

**No database.** Both chains are the ledger.

- Every deposit gets its own LBC deposit address, derived from one BIP39 seed:
  `m/44'/140'/0'/2/c0/…/c5/n`, where `c0..c5` are the 160 bits of the Ethereum
  address split into 31-bit child indexes (`src/lib/custody.ts`). The address
  handed out is the first `n` with no history, and a user's deposits are found
  by walking `n` up to the first unused one (`src/lib/deposits.ts`). LBC sent to
  any of them can only ever be minted to that Ethereum address. The old
  one-per-user address (`…/c5`, no `n`) is still scanned but never handed out.
- A mint approval is an EIP-191 signature over `Bridge.wrapMessageHash`. The
  user relays it to `Bridge.wrap`; the contract's `processed[lbcTxid]` map makes
  each deposit mintable once.
- Unwrap payouts spend deposit-address coins (found from the bridge's `Wrapped`
  events) for the amount, and a treasury coin at `m/44'/140'/1'/0/0` for the
  network fee (`src/lib/payout.ts`), so deposits and supply stay 1:1. Each
  payout carries an `OP_RETURN "wLBC" || burnTxHash || unwrapId` output and
  always spends a treasury coin; before paying, the treasury's history is
  scanned for that marker, so repeating a request never pays twice
  (`src/lib/marker.ts`).

**Reading the chain.** A request reads each thing once, however many deposits
or payouts it covers:

- Which deposit addresses are used is asked in batches: every user's next few
  `n` in one hub request (`scanManyDepositAddresses`), not one address at a
  time.
- Coins are derived from address histories, with the transactions of all the
  addresses fetched together. With `LBC_LISTUNSPENT=1` the hub is asked for
  the unspent outpoints instead (`blockchain.address.listunspent`) and only
  those transactions are fetched, so the cost follows the coins rather than
  the history. Each coin is still checked against its transaction, and any
  failure falls back to history for that request. It is off by default: run
  `npm run probe:unspent` to check that every hub in use agrees with history
  before turning it on.
- An unwrap reads the treasury's history and scans the deposit addresses once
  for the whole burn, and keeps track of the coins it spends between payouts.

LBRY chain access goes through the public hubs with the wallet code vendored in
`src/lib/lbc` from
[bitcoinbrisbane/lBC-wallet-with-mining-ability](https://github.com/bitcoinbrisbane/lBC-wallet-with-mining-ability)
(MIT, `packages/core/src` at commit `93e19c1`). Those files are kept verbatim
so they can be refreshed; bridge code lives outside that directory.

## Endpoints

With DO's default prefix `/api/v1/web/bridge/`:

| Call | Purpose | Reply |
| --- | --- | --- |
| `GET wrap?ethAddress=0x…` | Deposit address for an Ethereum address | `{ depositAddress, path, minConfirmations, … }` |
| `POST wrap { ethAddress, lbcTxid }` | Approve a confirmed deposit | `200 { status: "approved", wrapArgs: { to, amount, lbcTxid, signature } }`, `202` pending, `409` already minted |
| `POST unwrap { burnTxid }` | Pay out a `Bridge.unwrap` burn | `200 { payouts: [{ id, lbcAddress, amount, status, lbcTxid }] }`, a payout with an unusable address has `status: invalid_address`, `202` pending, `503` deposits short or treasury can't pay the fee |
| `POST unwrap { burnTxid, unwrapId, lbcAddress, signature }` | Pay a burn whose address is unusable to a corrected one, signed by the burner (see `lib/redirect.ts`) | as above; `400` the burn's address is valid or the new one is not, `403` not signed by the burner |
| `GET status?ethAddress=` | All deposits for a user (what the Wrap page polls) | `deposits: [{ lbcTxid, amount, confirmations, status: pending / ready / minted }]` |
| `GET status?ethAddress=&lbcTxid=` | One deposit in detail | `status: not_found / no_payment / pending / confirmed / minted` |
| `GET status?burnTxid=` | Unwrap progress | `status: not_found / reverted / pending / ready / invalid_address / paid` |
| `GET config` | Chain ids, addresses, thresholds, treasury | |
| `GET reserves` | Proof of reserves, from the stored snapshot | `{ asOf: { lbcHeight, ethBlock, timestamp }, supply, reserves, backingBps, fullyBacked, merkle: { root, leaves }, xpubs }` |

Amounts are decimal strings in dewies (1e-8 LBC), which is also the wLBC unit.

## Configuration

See `.env.example`. `CUSTODY_MNEMONIC` controls all customer deposits and the
treasury; `SIGNER_PRIVATE_KEY` must match `Bridge.signer()`. The wrap function
refuses to sign when it does not.

## Reserves snapshot

Working out the reserves reads both chains end to end: every `Wrapped` event on
Ethereum, then every recipient's deposit addresses on LBRY. That is too slow to
do while a page waits, so it runs on a schedule:

- `snapshot` is not web-accessible. A scheduler trigger runs it on the
  hour; it builds the reply and stores it as one private JSON object in a
  Spaces bucket (`lib/store.ts`).
- The stored object also records the recipients found so far and the last
  Ethereum block scanned, so each run reads only new blocks (plus a 64-block
  overlap in case of a reorg).
- `GET reserves` returns the stored reply. `asOf.timestamp` is when it was
  built; the Verify page warns when that is more than 90 minutes ago, which means a run was missed.
- A failed run leaves the last good snapshot in place and shows as a failed
  activation (`doctl serverless activations list`).

Setup: create a private Spaces bucket and an access key limited to it, then set
`SPACES_ENDPOINT`, `SPACES_BUCKET`, `SPACES_KEY` and `SPACES_SECRET` before
deploying. To fill it without waiting for the trigger:
`doctl serverless functions invoke bridge/snapshot`.

Without those variables (local development), and until the first snapshot
exists, `reserves` computes the reply on request as before.

## Develop

```sh
nvm use                 # Node 24, matching the nodejs:24 runtime
npm install
npm test                # vitest unit tests
npm run typecheck
npm run build           # esbuild → packages/bridge/<fn>/index.js (gitignored)
npm run dev             # build, then serve them at http://localhost:8787/api/v1/web/bridge/<fn>
npm run probe:unspent   # compare each hub's listunspent with history (optionally: -- <lbc address> …)
```

For the UI, point `VITE_BRIDGE_API_URL` at `http://localhost:8787/api/v1/web/bridge`.

Deploy with the doctl serverless plugin once the environment is exported:

```sh
set -a; source .env; set +a
npm run deploy          # = npm run build && doctl serverless deploy .
```

## Known limits

- Two simultaneous `unwrap` calls for the same burn both pass the marker check.
  They select the same deposit and treasury coins, so the second broadcast is rejected as a
  double spend, but this relies on the hub's mempool view.
- Payout fees come from the treasury; the user receives the full burned amount.
  The treasury needs a small float of LBC for fees.
- Deposit change below the dust limit (1000 dewies) goes to the fee, leaving
  deposits that much short of supply.
