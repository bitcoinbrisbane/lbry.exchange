import { addressToScript, scriptToAddress } from "./lbc/address.js";
import type { ChainBackend } from "./lbc/net/backend.js";
import type { NetworkParams } from "./lbc/networks.js";
import { nodeLineTransport } from "./lbc/node/index.js";
import type { Utxo } from "./lbc/tx/builder.js";
import { Transaction } from "./lbc/tx/transaction.js";
import type { BridgeEnv } from "./config.js";
import { BridgeHub, type UnspentSource } from "./hub.js";
import { markerFromTransaction, sameMarker, type UnwrapMarker } from "./marker.js";
import { mapLimit } from "./parallel.js";

/** A transaction's payments to one address. */
export interface DepositInfo {
  txid: string;
  /** Dewies paid to the address by this transaction. */
  amount: bigint;
  /** Block height, 0 while in the mempool. */
  height: number;
  confirmations: number;
  tipHeight: number;
}

export interface PayoutInfo {
  txid: string;
  height: number;
  confirmations: number;
  marker: UnwrapMarker;
}

/** A transaction from an address's history with the height the hub reports for it. */
export interface ChainTransaction {
  tx: Transaction;
  /** Block height, 0 while in the mempool. */
  height: number;
}

const CLIENT_NAME = "lbry.exchange bridge";
/** Address requests in flight at once on the one hub connection. */
const ADDRESS_CONCURRENCY = 8;

/**
 * Short-lived LBRY hub session for one function invocation. Wraps the wallet's
 * hub client (which already copes with both hub implementations) in a
 * connect-work-disconnect lifecycle bounded by the function timeout.
 */
export class LbcChain {
  /** Cleared for the rest of the session the first time the hub's listunspent lets us down. */
  private listUnspent: boolean;

  /** `hub` is injectable so the coin logic can be tested against a fake backend. */
  constructor(
    private readonly env: Pick<BridgeEnv, "lbcNetwork"> & Partial<Pick<BridgeEnv, "lbcListUnspent">>,
    private readonly hub: ChainBackend & Partial<UnspentSource>,
  ) {
    this.listUnspent = Boolean(env.lbcListUnspent) && typeof hub.listUnspent === "function";
  }

  static hubBackend(env: BridgeEnv): BridgeHub {
    return new BridgeHub({
      servers: env.hubs,
      network: env.lbcNetwork,
      clientName: CLIENT_NAME,
      transportFactory: (endpoint) => nodeLineTransport(endpoint, { connectTimeoutMs: 5_000 }),
      connectTimeoutMs: 5_000,
      requestTimeoutMs: 20_000,
      log: (level, message) =>
        (level === "info" ? console.log : level === "warn" ? console.warn : console.error)(`[hub] ${message}`),
    });
  }

  /** Runs `fn` against a connected hub and always disconnects afterwards. */
  static async with<T>(env: BridgeEnv, fn: (chain: LbcChain) => Promise<T>, connectTimeoutMs = 10_000): Promise<T> {
    const hub = LbcChain.hubBackend(env);
    const chain = new LbcChain(env, hub);
    try {
      await withTimeout(hub.start(), connectTimeoutMs, "No LBRY hub answered in time");
      return await fn(chain);
    } finally {
      await hub.stop();
    }
  }

  async tipHeight(): Promise<number> {
    return (await this.hub.getTip()).height;
  }

  async getTransaction(txid: string): Promise<ChainTransaction | null> {
    const fetched = (await this.hub.getTransactions([txid])).get(txid);
    if (!fetched) return null;
    const tx = Transaction.fromHex(fetched.hex);
    if (tx.txid !== txid) throw new Error(`hub returned a transaction that does not hash to ${txid}`);
    return { tx, height: fetched.height };
  }

  /**
   * What `txid` pays to `address` (or, given several, to all of them together),
   * or null when the hub does not know the transaction.
   */
  async getDeposit(address: string | readonly string[], txid: string): Promise<DepositInfo | null> {
    const found = await this.getTransaction(txid);
    if (!found) return null;
    const tipHeight = await this.tipHeight();
    const addresses = new Set(typeof address === "string" ? [address] : address);
    let amount = 0n;
    for (const output of found.tx.outputs) {
      const paid = scriptToAddress(output.script, this.env.lbcNetwork);
      if (paid !== null && addresses.has(paid)) amount += output.value;
    }
    return { txid, amount, height: found.height, confirmations: confirmationsAt(found.height, tipHeight), tipHeight };
  }

  /**
   * Every payment made to `address`, newest first. The address's own spends
   * (sweeps, and the change they return) are not deposits and are left out.
   */
  async listDeposits(address: string): Promise<DepositInfo[]> {
    const txs = await this.getAddressTransactions(address);
    const tipHeight = await this.tipHeight();
    const network = this.env.lbcNetwork;
    const owned = new Set<string>();
    for (const { tx } of txs)
      tx.outputs.forEach(
        (o, vout) => scriptToAddress(o.script, network) === address && owned.add(`${tx.txid}:${vout}`),
      );
    const deposits: DepositInfo[] = [];
    for (const { tx, height } of txs) {
      if (tx.inputs.some((i) => owned.has(`${i.txid}:${i.vout}`))) continue;
      let amount = 0n;
      for (const o of tx.outputs) if (scriptToAddress(o.script, network) === address) amount += o.value;
      if (amount > 0n)
        deposits.push({ txid: tx.txid, amount, height, confirmations: confirmationsAt(height, tipHeight), tipHeight });
    }
    // Mempool (height 0) first, then by descending height.
    return deposits.sort((a, b) => (a.height === 0 ? -1 : b.height === 0 ? 1 : b.height - a.height));
  }

  /** Whether the address has ever appeared in a transaction, confirmed or mempool. */
  async isUsed(address: string): Promise<boolean> {
    return (await this.hub.getHistory(address)).length > 0;
  }

  /**
   * isUsed for many addresses in one round trip per hundred: the hub's address
   * status is empty exactly when an address has no history, confirmed or mempool.
   */
  async usedAddresses(addresses: readonly string[]): Promise<boolean[]> {
    if (addresses.length === 0) return [];
    const statuses = await this.hub.subscribeAddresses([...addresses]);
    if (statuses.length !== addresses.length) throw new Error("hub returned a mismatched subscription result");
    return statuses.map((status) => Boolean(status));
  }

  /** Fetches and hash-checks transactions; throws when the hub omits one it was asked for. */
  private async fetchTransactions(txids: readonly string[]): Promise<Map<string, ChainTransaction>> {
    const unique = [...new Set(txids)];
    const fetched = unique.length > 0 ? await this.hub.getTransactions(unique) : new Map();
    const out = new Map<string, ChainTransaction>();
    for (const txid of unique) {
      const entry = fetched.get(txid);
      if (!entry) throw new Error(`hub listed ${txid} but did not return it`);
      const tx = Transaction.fromHex(entry.hex);
      if (tx.txid !== txid) throw new Error(`hub returned a transaction that does not hash to ${txid}`);
      out.set(txid, { tx, height: entry.height });
    }
    return out;
  }

  /**
   * Every transaction in each address's history, confirmed and mempool. The
   * transactions are fetched together, so many addresses cost one batch per
   * hundred transactions rather than at least one per address.
   */
  private async historiesOf(addresses: readonly string[]): Promise<Map<string, ChainTransaction[]>> {
    const unique = [...new Set(addresses)];
    const histories = await mapLimit(unique, ADDRESS_CONCURRENCY, async (address) => [
      ...new Set((await this.hub.getHistory(address)).map((h) => h.txid)),
    ]);
    const txs = await this.fetchTransactions(histories.flat());
    return new Map(unique.map((address, i) => [address, histories[i]!.map((txid) => txs.get(txid)!)]));
  }

  /** Every transaction in an address's history, confirmed and mempool. */
  async getAddressTransactions(address: string): Promise<ChainTransaction[]> {
    return (await this.historiesOf([address])).get(address)!;
  }

  /**
   * Unspent outputs of an address. Mempool outputs are included (height 0) and
   * the coin selector prefers confirmed ones.
   */
  async getUtxos(address: string): Promise<Utxo[]> {
    return (await this.getUtxosOf([address])).get(address)!;
  }

  /**
   * Unspent outputs of many addresses, keyed by address (every address asked
   * for has an entry).
   *
   * By default they are derived from history the way the wallet engine does
   * (see utxosFromTransactions), which reads every transaction an address has
   * ever been in. With LBC_LISTUNSPENT set, the hub is asked for the unspent
   * outpoints instead and only those transactions are fetched, so the cost
   * follows the coins rather than the history. Each outpoint is still checked
   * against its transaction, and any failure falls back to history.
   */
  async getUtxosOf(addresses: readonly string[]): Promise<Map<string, Utxo[]>> {
    const unique = [...new Set(addresses)];
    if (this.listUnspent) {
      try {
        return await this.utxosFromListUnspent(unique);
      } catch (err) {
        console.warn(`[hub] listunspent unusable (${err instanceof Error ? err.message : String(err)}); using history`);
        this.listUnspent = false;
      }
    }
    const histories = await this.historiesOf(unique);
    return new Map(
      unique.map((address) => [address, utxosFromTransactions(histories.get(address)!, address, this.env.lbcNetwork)]),
    );
  }

  /**
   * The hub is trusted for which outpoints are unspent, exactly as it is
   * trusted for a complete history; the value, script and txid of each coin
   * come from the transaction itself.
   */
  private async utxosFromListUnspent(addresses: readonly string[]): Promise<Map<string, Utxo[]>> {
    const hub = this.hub as ChainBackend & UnspentSource;
    const refs = await mapLimit(addresses, ADDRESS_CONCURRENCY, (address) => hub.listUnspent(address));
    const txs = await this.fetchTransactions(refs.flat().map((r) => r.txid));
    const network = this.env.lbcNetwork;
    return new Map(
      addresses.map((address, i) => {
        const utxos = new Map<string, Utxo>();
        for (const ref of refs[i]!) {
          const { tx, height } = txs.get(ref.txid)!;
          const output = tx.outputs[ref.vout];
          if (!output) throw new Error(`${ref.txid} has no output ${ref.vout}`);
          if (scriptToAddress(output.script, network) !== address)
            throw new Error(`${ref.txid}:${ref.vout} does not pay ${address}`);
          if (output.value !== ref.value) throw new Error(`${ref.txid}:${ref.vout} is not worth what the hub reported`);
          utxos.set(`${ref.txid}:${ref.vout}`, {
            txid: ref.txid,
            vout: ref.vout,
            value: output.value,
            script: output.script,
            address,
            height,
          });
        }
        return [address, [...utxos.values()]];
      }),
    );
  }

  /** Confirmed balance of an address at the current tip (mempool coins excluded). */
  async confirmedBalance(address: string): Promise<bigint> {
    return (await this.confirmedBalances([address]))[0]!;
  }

  /** Confirmed balances of many addresses, in the order given. */
  async confirmedBalances(addresses: readonly string[]): Promise<bigint[]> {
    const utxos = await this.getUtxosOf(addresses);
    return addresses.map((address) =>
      utxos
        .get(address)!
        .filter((u) => u.height > 0)
        .reduce((sum, u) => sum + u.value, 0n),
    );
  }

  /** The treasury transaction that already settled `marker`, if any (mempool counts). */
  async findPayout(treasuryAddress: string, marker: UnwrapMarker): Promise<PayoutInfo | null> {
    return payoutInTransactions(
      await this.getAddressTransactions(treasuryAddress),
      marker,
      await this.tipHeight(),
      treasuryAddress,
      this.env.lbcNetwork,
    );
  }

  /** Broadcasts and returns the txid (computed locally when the hub reports it already had it). */
  async broadcast(tx: Transaction): Promise<string> {
    const reported = await this.hub.broadcast(tx.toHex());
    if (reported && reported !== tx.txid)
      throw new Error(`hub reported txid ${reported} for a transaction hashing to ${tx.txid}`);
    return tx.txid;
  }

  outputScript(address: string): Uint8Array {
    return addressToScript(address, this.env.lbcNetwork);
  }
}

/**
 * Unspent outputs of `address` given its whole history: every output paying
 * the address, minus those an input in the same history spends.
 */
export function utxosFromTransactions(
  txs: readonly ChainTransaction[],
  address: string,
  network: NetworkParams,
): Utxo[] {
  const utxos = new Map<string, Utxo>();
  for (const { tx, height } of txs) {
    tx.outputs.forEach((output, vout) => {
      if (scriptToAddress(output.script, network) === address) {
        utxos.set(`${tx.txid}:${vout}`, {
          txid: tx.txid,
          vout,
          value: output.value,
          script: output.script,
          address,
          height,
        });
      }
    });
  }
  for (const { tx } of txs) for (const input of tx.inputs) utxos.delete(`${input.txid}:${input.vout}`);
  return [...utxos.values()];
}

/**
 * The transaction among `txs` (the treasury's whole history) that settled
 * `marker`, if any.
 *
 * The marker alone proves nothing: the treasury address is public and its
 * history also holds every transaction that merely pays it, so anyone can send
 * it dust with a marker attached. Only a transaction that spends a coin the
 * treasury owned counts. Every real payout does (the treasury pays the fee, see
 * payout.ts), spending needs the treasury's key, and its signature covers the
 * outputs, marker included. The coins the treasury owned are the outputs paying
 * it in this same history, so no further read is needed.
 */
export function payoutInTransactions(
  txs: readonly ChainTransaction[],
  marker: UnwrapMarker,
  tipHeight: number,
  treasuryAddress: string,
  network: NetworkParams,
): PayoutInfo | null {
  let owned: Set<string> | undefined;
  for (const { tx, height } of txs) {
    const found = markerFromTransaction(tx);
    if (!found || !sameMarker(found, marker)) continue;
    owned ??= outpointsPaying(txs, treasuryAddress, network);
    if (!tx.inputs.some((input) => owned!.has(`${input.txid}:${input.vout}`))) continue;
    return { txid: tx.txid, height, confirmations: confirmationsAt(height, tipHeight), marker: found };
  }
  return null;
}

/** Every `txid:vout` among `txs` whose output pays `address`. */
function outpointsPaying(txs: readonly ChainTransaction[], address: string, network: NetworkParams): Set<string> {
  const outpoints = new Set<string>();
  for (const { tx } of txs)
    tx.outputs.forEach((output, vout) => {
      if (scriptToAddress(output.script, network) === address) outpoints.add(`${tx.txid}:${vout}`);
    });
  return outpoints;
}

function confirmationsAt(height: number, tipHeight: number): number {
  return height > 0 ? Math.max(0, tipHeight - height + 1) : 0;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
