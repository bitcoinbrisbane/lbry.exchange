/**
 * Proof of reserves: wLBC supply (the liability) against the confirmed LBC held
 * by every deposit address (the assets), plus a Merkle root over those balances.
 *
 * Payouts spend deposit coins, so the two move together 1:1; the treasury only
 * pays network fees and is not part of the reserves. Deposit addresses are found
 * from the Bridge's Wrapped events and derived from the published deposits xpub
 * (for each recipient, the legacy address and n = 0, 1, … up to the first
 * unused), so anyone can redo this from public data: the Verify page recomputes
 * the root in the browser.
 *
 * Building this reads both chains end to end, so it runs on a schedule (the
 * `snapshot` function) and `reserves` serves the stored result.
 */
import { LbcChain } from "./chain.js";
import type { BridgeEnv } from "./config.js";
import type { Custody } from "./custody.js";
import { scanManyDepositAddresses } from "./deposits.js";
import { tokenSupply, wrappedRecipients, type RecipientScan } from "./eth.js";
import { serialize } from "./http.js";
import { buildReservesTree } from "./merkle.js";
import type { SnapshotStore } from "./store.js";

/** What is stored between runs: the public reply and where the event scan got to. */
export interface ReservesSnapshot {
  version: 1;
  scan: RecipientScan;
  /** The body `GET reserves` returns, with amounts already as decimal strings. */
  reply: Record<string, unknown>;
}

/**
 * Reads both chains and builds the reserves reply. Given the previous scan, only
 * Ethereum blocks after it are read for new recipients.
 */
export async function buildReserves(
  env: BridgeEnv,
  custody: Custody,
  since?: RecipientScan,
): Promise<{ scan: RecipientScan; reply: Record<string, unknown> }> {
  // Supply is read at the same block the Wrapped scan stops at, so both describe one moment.
  const scan = await wrappedRecipients(env, undefined, since);
  const ethBlock = scan.toBlock;
  const supply = await tokenSupply(env, undefined, ethBlock);

  const { lbcHeight, balances } = await LbcChain.with(env, async (chain) => {
    const height = await chain.tipHeight();
    const scans = await scanManyDepositAddresses(chain, custody, scan.recipients);
    const addresses = [...new Set(scans.flatMap((s) => s.used.map((u) => u.address)))];
    const values = await chain.confirmedBalances(addresses);
    return { lbcHeight: height, balances: addresses.map((lbcAddress, i) => ({ lbcAddress, balance: values[i]! })) };
  });

  const reserves = balances.reduce((sum, b) => sum + b.balance, 0n);
  const tree = buildReservesTree(balances, lbcHeight);

  const reply = {
    asOf: { lbcHeight, ethBlock, timestamp: new Date().toISOString() },
    supply,
    reserves,
    /** Reserves per wLBC in basis points (10000 = fully backed); null with no supply. */
    backingBps: supply > 0n ? Number((reserves * 10_000n) / supply) : null,
    fullyBacked: reserves >= supply,
    merkle: {
      root: tree.root,
      leafFormat: "keccak256(abi.encodePacked(string lbcAddress, uint64 balanceDewies, uint32 lbcHeight))",
      pairing: "leaves sorted by address; parent = keccak256(left ‖ right); odd node paired with itself",
      leaves: tree.leaves,
    },
    xpubs: {
      deposits: custody.depositXpub(),
      depositsPath:
        "m/44'/140'/0'  →  /2/c0/c1/c2/c3/c4/c5/n (Ethereum address in 31-bit chunks; n = 0, 1, … up to the first unused, plus the legacy address without /n)",
    },
    contracts: { token: env.tokenAddress, bridge: env.bridgeAddress, chainId: env.chainId },
  };
  // Through the same serialiser as HTTP replies, so a stored reply and a live one are identical.
  return { scan, reply: JSON.parse(serialize(reply)) as Record<string, unknown> };
}

function isScan(value: unknown): value is RecipientScan {
  const scan = value as RecipientScan | null;
  return (
    typeof scan === "object" &&
    scan !== null &&
    Number.isInteger(scan.chainId) &&
    typeof scan.bridge === "string" &&
    Number.isInteger(scan.toBlock) &&
    Array.isArray(scan.recipients) &&
    scan.recipients.every((r) => typeof r === "string")
  );
}

/**
 * The stored snapshot, or null when there is none, it is unreadable, or it was
 * taken for a different Bridge (a redeploy or a change of network).
 */
export async function readSnapshot(store: SnapshotStore, env: BridgeEnv): Promise<ReservesSnapshot | null> {
  const text = await store.get();
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const snapshot = parsed as ReservesSnapshot | null;
  if (typeof snapshot !== "object" || snapshot === null || snapshot.version !== 1) return null;
  if (!isScan(snapshot.scan) || typeof snapshot.reply !== "object" || snapshot.reply === null) return null;
  if (snapshot.scan.chainId !== env.chainId) return null;
  if (snapshot.scan.bridge.toLowerCase() !== env.bridgeAddress.toLowerCase()) return null;
  return snapshot;
}

/** Builds the next snapshot on top of the stored one and stores it. */
export async function refreshSnapshot(store: SnapshotStore, env: BridgeEnv, custody: Custody): Promise<ReservesSnapshot> {
  const previous = await readSnapshot(store, env);
  const { scan, reply } = await buildReserves(env, custody, previous?.scan);
  const snapshot: ReservesSnapshot = { version: 1, scan, reply };
  await store.put(JSON.stringify(snapshot));
  return snapshot;
}
