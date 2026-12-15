/**
 * POST .../bridge/unwrap { burnTxid } — wLBC → LBC.
 *
 * Reads the Unwrap event(s) the burn emitted, waits for enough Ethereum
 * confirmations, and pays native LBC to the address named in each event. The
 * LBC comes from deposit addresses and the treasury pays the fee (see
 * payout.ts), so deposits and supply stay 1:1. The payout carries an OP_RETURN
 * marker naming the burn, and the treasury's history is checked for that
 * marker first, so calling this twice for the same burn never pays twice. Only
 * a marker in a transaction the treasury itself spent a coin in counts, so
 * nobody else can mark a burn as paid.
 *
 * The chain is read once per request, however many Unwrap events the burn
 * emitted: the treasury's history answers "already paid?" for all of them and
 * gives the fee coins, and the deposit coins are scanned only if something
 * needs paying. Between payouts the coins are updated locally.
 *
 * POST .../bridge/unwrap { burnTxid, unwrapId, lbcAddress, signature } — recovery
 * for a burn whose on-chain address cannot be paid (bad checksum, wrong network,
 * not an address at all). Bridge.unwrap accepts any non-empty string, so such a
 * burn destroys the wLBC and names nowhere to send the LBC. The account that
 * burned signs redirect.ts's message naming a corrected address, and the payout
 * goes there instead. Only an unpayable address can be replaced: a burn that
 * names a valid address always pays that address.
 */
import { LbcChain, payoutInTransactions, utxosFromTransactions, type ChainTransaction } from "../lib/chain.js";
import { loadEnv, requireMnemonic, type BridgeEnv } from "../lib/config.js";
import { Custody } from "../lib/custody.js";
import { spendableDeposits, type DepositCoins } from "../lib/deposits.js";
import { lookupBurn, wrappedRecipients, type UnwrapEvent } from "../lib/eth.js";
import { handle, HttpError, optionalString, Reply, requireString } from "../lib/http.js";
import { parseBurnTxid } from "../lib/parse.js";
import { DUST_THRESHOLD } from "../lib/lbc/networks.js";
import { signTransaction, type Utxo } from "../lib/lbc/tx/builder.js";
import { unwrapMarkerScript } from "../lib/marker.js";
import { lazy } from "../lib/parallel.js";
import { coinsAfterPayout, PayoutFundsError, planPayout } from "../lib/payout.js";
import { MAX_LBC_ADDRESS_LENGTH, isPayoutRedirectSignedBy, payoutScript } from "../lib/redirect.js";

type PayoutResult =
  | {
      id: bigint;
      lbcAddress: string;
      amount: bigint;
      status: "paid";
      lbcTxid: string;
      confirmations: number;
      fee?: bigint;
      /** Set when the payout went to a corrected address instead of the one in the burn. */
      paidTo?: string;
    }
  | { id: bigint; lbcAddress: string; amount: bigint; status: "invalid_address" | "below_dust"; error: string };

export const main = handle(["POST"], async (request) => {
  const env = loadEnv();
  const burnTxid = parseBurnTxid(requireString(request.params, "burnTxid"));

  const burn = await lookupBurn(env, burnTxid);
  if (!burn.found) throw new HttpError(404, "Burn transaction not found on Ethereum", { burnTxid });
  if (burn.reverted) throw new HttpError(400, "Burn transaction reverted", { burnTxid });
  if (burn.events.length === 0)
    throw new HttpError(400, "Transaction emitted no Unwrap event from the bridge", { burnTxid });
  if (burn.confirmations < env.ethMinConfirmations) {
    return new Reply(202, {
      burnTxid,
      status: "pending",
      confirmations: burn.confirmations,
      required: env.ethMinConfirmations,
    });
  }

  const redirect = parseRedirect(request.params);
  if (redirect && !burn.events.some((e) => e.id === redirect.unwrapId))
    throw new HttpError(400, "This burn has no unwrap with that id", { burnTxid, unwrapId: redirect.unwrapId });

  const custody = new Custody(requireMnemonic(), env.lbcNetwork);
  const treasuryAddress = custody.treasuryAddress();

  const payouts = await LbcChain.with(env, async (chain) => {
    const treasuryHistory = lazy(() => chain.getAddressTransactions(treasuryAddress));
    const payer: Payer = {
      custody,
      treasuryAddress,
      chainId: env.chainId,
      bridgeAddress: env.bridgeAddress,
      network: env.lbcNetwork,
      feePerByte: env.feePerByte,
      treasuryHistory,
      // Deposit addresses are found from the Wrapped events, the same set reserves counts.
      coins: lazy(async () => {
        const [deposits, history] = await Promise.all([
          wrappedRecipients(env).then((r) => spendableDeposits(chain, custody, r.recipients, env.lbcMinConfirmations)),
          treasuryHistory(),
        ]);
        return { deposits, treasuryUtxos: utxosFromTransactions(history, treasuryAddress, env.lbcNetwork) };
      }),
    };
    const results: PayoutResult[] = [];
    for (const event of burn.events) {
      const forEvent = redirect?.unwrapId === event.id ? redirect : undefined;
      results.push(await settle(chain, payer, burnTxid, event, forEvent));
    }
    return results;
  });

  return { burnTxid, confirmations: burn.confirmations, treasuryAddress, payouts };
});

interface Redirect {
  unwrapId: bigint;
  lbcAddress: string;
  signature: string;
}

/** The redirect fields of a request: all three or none. */
function parseRedirect(params: Record<string, unknown>): Redirect | undefined {
  const lbcAddress = optionalString(params, "lbcAddress");
  const signature = optionalString(params, "signature");
  const rawId = params.unwrapId;
  const idText = typeof rawId === "number" ? String(rawId) : optionalString(params, "unwrapId");
  if (lbcAddress === undefined && signature === undefined && idText === undefined) return undefined;
  if (lbcAddress === undefined || signature === undefined || idText === undefined)
    throw new HttpError(400, "A corrected payout address needs unwrapId, lbcAddress and signature");
  if (!/^\d{1,20}$/.test(idText)) throw new HttpError(400, "unwrapId is malformed");
  return { unwrapId: BigInt(idText), lbcAddress, signature };
}

/** Event addresses are echoed in responses and logs; an absurdly long one is cut short. */
const shown = (address: string) =>
  address.length > MAX_LBC_ADDRESS_LENGTH ? `${address.slice(0, MAX_LBC_ADDRESS_LENGTH)}…` : address;

/** What the payouts of one request share. `coins` is mutated as each payout spends from it. */
interface Payer {
  custody: Custody;
  treasuryAddress: string;
  chainId: number;
  bridgeAddress: string;
  network: BridgeEnv["lbcNetwork"];
  feePerByte: number;
  /** The treasury's transactions as they stood when the request began. */
  treasuryHistory: () => Promise<ChainTransaction[]>;
  coins: () => Promise<{ deposits: DepositCoins; treasuryUtxos: Utxo[] }>;
}

async function settle(
  chain: LbcChain,
  payer: Payer,
  burnTxid: string,
  event: UnwrapEvent,
  redirect?: Redirect,
): Promise<PayoutResult> {
  const { custody, treasuryAddress } = payer;
  const common = { id: event.id, lbcAddress: shown(event.lbcAddress), amount: event.amount };
  const marker = { burnTxid, unwrapId: event.id };

  if (event.amount < DUST_THRESHOLD)
    return { ...common, status: "below_dust", error: `Payouts below ${DUST_THRESHOLD} dewies cannot be sent` };

  // Before anything about the address: a burn already paid through a redirect stays paid.
  const existing = payoutInTransactions(
    await payer.treasuryHistory(),
    marker,
    await chain.tipHeight(),
    treasuryAddress,
    payer.network,
  );
  if (existing) return { ...common, status: "paid", lbcTxid: existing.txid, confirmations: existing.confirmations };

  let payTo = event.lbcAddress;
  let payeeScript: Uint8Array;
  try {
    payeeScript = payoutScript(event.lbcAddress, payer.network);
    if (redirect)
      throw new HttpError(400, "The address in this burn is valid, so the payout cannot be sent elsewhere", {
        burnTxid,
        id: event.id,
      });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    // The wLBC is burned but the destination is unusable. Without a redirect signed
    // by the burner there is nowhere to pay.
    if (!redirect)
      return { ...common, status: "invalid_address", error: err instanceof Error ? err.message : String(err) };
    const signed = isPayoutRedirectSignedBy(
      event.from,
      {
        chainId: payer.chainId,
        bridgeAddress: payer.bridgeAddress,
        burnTxid,
        unwrapId: event.id,
        lbcAddress: redirect.lbcAddress,
      },
      redirect.signature,
    );
    if (!signed)
      throw new HttpError(403, "The corrected address must be signed by the account that burned the wLBC", {
        burnTxid,
        id: event.id,
        from: event.from,
      });
    try {
      payeeScript = payoutScript(redirect.lbcAddress, payer.network);
    } catch (bad) {
      throw new HttpError(400, `Corrected address is not usable: ${bad instanceof Error ? bad.message : String(bad)}`);
    }
    payTo = redirect.lbcAddress;
  }

  const coins = await payer.coins();
  const { deposits, treasuryUtxos } = coins;
  const treasuryScript = chain.outputScript(treasuryAddress);
  let plan;
  try {
    plan = planPayout({
      depositUtxos: deposits.utxos,
      treasuryUtxos,
      payee: { script: payeeScript, value: event.amount },
      markerScript: unwrapMarkerScript(marker),
      treasuryScript,
      feePerByte: payer.feePerByte,
    });
  } catch (err) {
    if (err instanceof PayoutFundsError) {
      const message =
        err.source === "deposits"
          ? "Deposit addresses hold too little confirmed LBC for this payout"
          : "Treasury has too little LBC to pay the network fee";
      throw new HttpError(503, message, { burnTxid, id: event.id, needed: err.needed, available: err.available });
    }
    throw err;
  }

  // signTransaction wipes each key once used; both derivations return fresh copies.
  const signed = signTransaction(plan.unsigned, (utxo) => {
    if (utxo.address === treasuryAddress) return custody.treasuryPrivateKey();
    const owner = deposits.owners.get(utxo.address);
    if (!owner) throw new Error(`no key for ${utxo.address}`);
    return custody.depositPrivateKey(owner.ethAddress, owner.index);
  });
  const lbcTxid = await chain.broadcast(signed);
  // An earlier payout in this burn has spent some coins: the next one must not pick them again.
  const left = coinsAfterPayout({ depositUtxos: deposits.utxos, treasuryUtxos }, plan, lbcTxid, {
    address: treasuryAddress,
    script: treasuryScript,
  });
  deposits.utxos = left.depositUtxos;
  coins.treasuryUtxos = left.treasuryUtxos;
  console.log(
    `unwrap ${event.id} (${burnTxid}): paid ${event.amount} dewies to ${payTo} in ${lbcTxid}, fee ${plan.unsigned.fee}`,
  );
  return {
    ...common,
    status: "paid",
    lbcTxid,
    confirmations: 0,
    fee: plan.unsigned.fee,
    ...(payTo === event.lbcAddress ? {} : { paidTo: payTo }),
  };
}
