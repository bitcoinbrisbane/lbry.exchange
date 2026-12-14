import type { LbcChain } from "./chain.js";
import { LEGACY_DEPOSIT, type Custody, type DepositIndex } from "./custody.js";
import type { Utxo } from "./lbc/tx/builder.js";

export interface DepositSlot {
  index: DepositIndex;
  address: string;
  path: string;
}

export interface DepositAddresses {
  /** Every address of the user's that has history: the legacy one if used, then n = 0, 1, … */
  used: DepositSlot[];
  /** The first unused n: the address to hand out for the next deposit. */
  next: DepositSlot;
}

/** How many n are probed alongside the legacy address on the first round. */
const FIRST_WINDOW = 3;
/** Later rounds double the window up to this, for the few users with many deposits. */
const MAX_WINDOW = 64;

/**
 * A user's deposit addresses as the chain sees them. Addresses are handed out
 * in order and a new one only once the previous one has history, so walking n
 * up to the first unused address finds every deposit without a database.
 */
export async function scanDepositAddresses(
  chain: LbcChain,
  custody: Custody,
  ethAddress: string,
): Promise<DepositAddresses> {
  return (await scanManyDepositAddresses(chain, custody, [ethAddress]))[0]!;
}

/**
 * scanDepositAddresses for many users at once, in the order given.
 *
 * Rather than asking the hub about one address at a time, each round asks about
 * a window of n for every user still being walked, in one batched request (see
 * LbcChain.usedAddresses). A user is finished at the first unused n in their
 * window; one whose whole window is used gets a wider window in the next round.
 * Most users are finished in the first round, so a scan of every recipient is
 * a handful of round trips instead of several per user.
 */
export async function scanManyDepositAddresses(
  chain: LbcChain,
  custody: Custody,
  ethAddresses: readonly string[],
): Promise<DepositAddresses[]> {
  const results = new Array<DepositAddresses>(ethAddresses.length);
  let walking = ethAddresses.map((ethAddress, position) => ({
    ethAddress,
    position,
    used: [] as DepositSlot[],
    from: 0,
  }));
  for (
    let window = FIRST_WINDOW, first = true;
    walking.length > 0;
    window = Math.min(window * 2, MAX_WINDOW), first = false
  ) {
    const probes = walking.map((user) => {
      const indexes: DepositIndex[] = first ? [LEGACY_DEPOSIT] : [];
      for (let n = user.from; n < user.from + window; n++) indexes.push(n);
      const addresses = custody.depositAddresses(user.ethAddress, indexes);
      return indexes.map((index, i): DepositSlot => ({
        index,
        address: addresses[i]!,
        path: custody.depositPath(user.ethAddress, index),
      }));
    });
    const used = await chain.usedAddresses(probes.flatMap((slots) => slots.map((slot) => slot.address)));
    let offset = 0;
    const unfinished: typeof walking = [];
    walking.forEach((user, u) => {
      const slots = probes[u]!;
      let next: DepositSlot | undefined;
      slots.forEach((slot, i) => {
        if (next) return;
        if (used[offset + i]) user.used.push(slot);
        // The legacy address has no place in the sequence: unused, it is simply not a deposit.
        else if (slot.index !== LEGACY_DEPOSIT) next = slot;
      });
      offset += slots.length;
      if (next) results[user.position] = { used: user.used, next };
      else unfinished.push({ ...user, from: user.from + window });
    });
    walking = unfinished;
  }
  return results;
}

export interface DepositCoins {
  /** Confirmed coins on every used deposit address, at least `minConfirmations` deep. */
  utxos: Utxo[];
  /** Which user and index each address belongs to, for signing. */
  owners: Map<string, { ethAddress: string; index: DepositIndex }>;
}

/** The deposit coins a payout may spend, across every recipient the Bridge has minted to. */
export async function spendableDeposits(
  chain: LbcChain,
  custody: Custody,
  recipients: string[],
  minConfirmations: number,
): Promise<DepositCoins> {
  const tip = await chain.tipHeight();
  const owners: DepositCoins["owners"] = new Map();
  const scans = await scanManyDepositAddresses(chain, custody, recipients);
  scans.forEach((scan, i) => {
    for (const slot of scan.used) owners.set(slot.address, { ethAddress: recipients[i]!, index: slot.index });
  });
  const perAddress = await chain.getUtxosOf([...owners.keys()]);
  const utxos = [...perAddress.values()].flat().filter((u) => u.height > 0 && tip - u.height + 1 >= minConfirmations);
  return { utxos, owners };
}
