import { addressToScript } from "../src/lib/lbc/address.js";
import { Emitter } from "../src/lib/lbc/util/emitter.js";
import type {
  BackendEvents,
  ChainBackend,
  ChainTip,
  FetchedTransaction,
  HistoryItem,
} from "../src/lib/lbc/net/backend.js";
import { MAINNET } from "../src/lib/lbc/networks.js";
import { SEQUENCE_FINAL, Transaction } from "../src/lib/lbc/tx/transaction.js";
import type { UnspentRef } from "../src/lib/hub.js";

/** An in-memory hub: a tip height plus transactions indexed by txid and by paying address. */
export class FakeHub extends Emitter<BackendEvents> implements ChainBackend {
  readonly kind = "hub" as const;
  readonly untrusted = true;
  protected txs = new Map<string, { tx: Transaction; height: number }>();
  broadcasts: string[] = [];
  /** How many of each request the chain code made. */
  calls = { history: 0, transactions: 0, subscribe: 0 };

  constructor(private tipHeight: number) {
    super();
  }

  add(tx: Transaction, height: number): Transaction {
    this.txs.set(tx.txid, { tx, height });
    return tx;
  }

  async start() {}
  async stop() {}
  getStatus() {
    return { connected: true, kind: this.kind };
  }
  async getTip(): Promise<ChainTip> {
    return { height: this.tipHeight, header: "" };
  }
  async getHeaders() {
    return [];
  }
  /** Like a real hub: a status for an address with history, null for one without. */
  async subscribeAddresses(addresses: string[]) {
    this.calls.subscribe++;
    return addresses.map((address) => (this.historyOf(address).length > 0 ? "status" : null));
  }
  /** Like a real hub: every transaction that pays the address or spends one of its outputs. */
  async getHistory(address: string): Promise<HistoryItem[]> {
    this.calls.history++;
    return this.historyOf(address);
  }
  historyOf(address: string): HistoryItem[] {
    const paysTo = (tx: Transaction) =>
      tx.outputs.some((o) => Buffer.from(o.script).equals(Buffer.from(addressToScript(address, MAINNET))));
    const spendsFrom = (tx: Transaction) =>
      tx.inputs.some((i) => {
        const prev = this.txs.get(i.txid);
        return (
          prev &&
          paysTo(prev.tx) &&
          Buffer.from(prev.tx.outputs[i.vout]!.script).equals(Buffer.from(addressToScript(address, MAINNET)))
        );
      });
    return [...this.txs.values()]
      .filter(({ tx }) => paysTo(tx) || spendsFrom(tx))
      .map(({ tx, height }) => ({ txid: tx.txid, height }));
  }
  async getTransactions(txids: string[]): Promise<Map<string, FetchedTransaction>> {
    this.calls.transactions++;
    const out = new Map<string, FetchedTransaction>();
    for (const txid of txids) {
      const entry = this.txs.get(txid);
      if (entry) out.set(txid, { hex: entry.tx.toHex(), height: entry.height });
    }
    return out;
  }
  /** Like a real hub: the transaction is in the mempool, and in histories, from here on. */
  async broadcast(rawHex: string) {
    this.broadcasts.push(rawHex);
    return this.add(Transaction.fromHex(rawHex), 0).txid;
  }
}

/** A hub that also answers listunspent, from the same transactions. */
export class UnspentHub extends FakeHub {
  unspentCalls = 0;
  /** Lets a test make the hub lie or fail. */
  tamper: (refs: UnspentRef[]) => UnspentRef[] = (refs) => refs;

  async listUnspent(address: string): Promise<UnspentRef[]> {
    this.unspentCalls++;
    const script = Buffer.from(addressToScript(address, MAINNET));
    const parsed = this.historyOf(address).map(({ txid }) => ({ txid, ...this.txs.get(txid)! }));
    const spent = new Set(parsed.flatMap(({ tx }) => tx.inputs.map((i) => `${i.txid}:${i.vout}`)));
    const refs: UnspentRef[] = [];
    for (const { txid, tx, height } of parsed)
      tx.outputs.forEach((o, vout) => {
        if (Buffer.from(o.script).equals(script) && !spent.has(`${txid}:${vout}`))
          refs.push({ txid, vout, value: o.value, height });
      });
    return this.tamper(refs);
  }
}

export function pay(
  outputs: { address: string; value: bigint }[],
  inputs: { txid: string; vout: number }[] = [],
  extra: Uint8Array[] = [],
): Transaction {
  const tx = new Transaction();
  for (const i of inputs)
    tx.inputs.push({
      txid: i.txid,
      vout: i.vout,
      scriptSig: new Uint8Array([1, 2, 3]),
      sequence: SEQUENCE_FINAL,
      witness: [],
    });
  if (inputs.length === 0)
    tx.inputs.push({
      txid: "ff".repeat(32),
      vout: 0,
      scriptSig: new Uint8Array(0),
      sequence: SEQUENCE_FINAL,
      witness: [],
    });
  for (const o of outputs) tx.outputs.push({ value: o.value, script: addressToScript(o.address, MAINNET) });
  for (const script of extra) tx.outputs.push({ value: 0n, script });
  return tx;
}
