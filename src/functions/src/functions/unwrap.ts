/**
 * POST .../bridge/unwrap { burnTxid } — wLBC → LBC.
 *
 * Reads the Unwrap event(s) the burn emitted, waits for enough Ethereum
 * confirmations, and pays native LBC to the address named in each event. The
 * LBC comes from deposit addresses and the treasury pays the fee (see
 * payout.ts), so deposits and supply stay 1:1. The payout carries an OP_RETURN
 * marker naming the burn, and the treasury's history is checked for that
 * marker first, so calling this twice for the same burn never pays twice.
 *
 * POST .../bridge/unwrap { burnTxid, unwrapId, lbcAddress, signature } — recovery
 * for a burn whose on-chain address cannot be paid (bad checksum, wrong network,
 * not an address at all). Bridge.unwrap accepts any non-empty string, so such a
 * burn destroys the wLBC and names nowhere to send the LBC. The account that
 * burned signs redirect.ts's message naming a corrected address, and the payout
 * goes there instead. Only an unpayable address can be replaced: a burn that
 * names a valid address always pays that address.
 */
import { LbcChain } from "../lib/chain.js";
import { loadEnv, requireMnemonic, type BridgeEnv } from "../lib/config.js";
import { Custody } from "../lib/custody.js";
import { spendableDeposits } from "../lib/deposits.js";
import { lookupBurn, wrappedRecipients, type UnwrapEvent } from "../lib/eth.js";
import { handle, HttpError, optionalString, Reply, requireString } from "../lib/http.js";
import { parseBurnTxid } from "../lib/parse.js";
import { DUST_THRESHOLD } from "../lib/lbc/networks.js";
import { signTransaction } from "../lib/lbc/tx/builder.js";
import { unwrapMarkerScript } from "../lib/marker.js";
import { PayoutFundsError, planPayout } from "../lib/payout.js";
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

  // Deposit addresses are found from the Wrapped events, the same set reserves counts.
  let recipients: Promise<string[]> | undefined;
  const payer: Payer = {
    custody,
    treasuryAddress,
    chainId: env.chainId,
    bridgeAddress: env.bridgeAddress,
    network: env.lbcNetwork,
    feePerByte: env.feePerByte,
    minConfirmations: env.lbcMinConfirmations,
    recipients: () => (recipients ??= wrappedRecipients(env).then((r) => r.recipients)),
  };
  const payouts = await LbcChain.with(env, async (chain) => {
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

interface Payer {
  custody: Custody;
  treasuryAddress: string;
  chainId: number;
  bridgeAddress: string;
  network: BridgeEnv["lbcNetwork"];
  feePerByte: number;
  minConfirmations: number;
  recipients: () => Promise<string[]>;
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
  const existing = await chain.findPayout(treasuryAddress, marker);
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

  // Fetched per event: an earlier payout in this burn has already spent some coins.
  const [deposits, treasuryUtxos] = await Promise.all([
    payer.recipients().then((r) => spendableDeposits(chain, custody, r, payer.minConfirmations)),
    chain.getUtxos(treasuryAddress),
  ]);
  let plan;
  try {
    plan = planPayout({
      depositUtxos: deposits.utxos,
      treasuryUtxos,
      payee: { script: payeeScript, value: event.amount },
      markerScript: unwrapMarkerScript(marker),
      treasuryScript: chain.outputScript(treasuryAddress),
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
