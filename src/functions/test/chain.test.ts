import { describe, expect, it } from "vitest";
import { LbcChain } from "../src/lib/chain.js";
import { parseUnspent, type UnspentRef } from "../src/lib/hub.js";
import { MAINNET } from "../src/lib/lbc/networks.js";
import { unwrapMarkerScript } from "../src/lib/marker.js";
import { FakeHub, UnspentHub, pay } from "./fake-hub.js";

const TREASURY = "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx";
const OTHER = "bCxrJ2PonHnfDTPK4mpM46YWmgXubh831T";
const BURN = "0x" + "cd".repeat(32);

describe("LbcChain", () => {
  it("reports what a transaction pays to an address and its confirmations", async () => {
    const hub = new FakeHub(1000);
    const deposit = hub.add(
      pay([
        { address: TREASURY, value: 5n },
        { address: OTHER, value: 7n },
        { address: TREASURY, value: 10n },
      ]),
      991,
    );
    const mempool = hub.add(pay([{ address: TREASURY, value: 1n }]), 0);
    const chain = new LbcChain({ lbcNetwork: MAINNET }, hub);

    expect(await chain.getDeposit(TREASURY, deposit.txid)).toEqual({
      txid: deposit.txid,
      amount: 15n,
      height: 991,
      confirmations: 10,
      tipHeight: 1000,
    });
    expect((await chain.getDeposit(OTHER, deposit.txid))!.amount).toBe(7n);
    expect((await chain.getDeposit(TREASURY, mempool.txid))!.confirmations).toBe(0);
    expect(await chain.getDeposit(TREASURY, "00".repeat(32))).toBeNull();
  });

  it("derives unspent outputs from history, dropping what later transactions spend", async () => {
    const hub = new FakeHub(1000);
    const a = hub.add(
      pay([
        { address: TREASURY, value: 100n },
        { address: TREASURY, value: 200n },
        { address: OTHER, value: 300n },
      ]),
      900,
    );
    // Spends a:0 and pays change back; the mempool output counts with height 0.
    const b = hub.add(
      pay(
        [
          { address: OTHER, value: 60n },
          { address: TREASURY, value: 30n },
        ],
        [{ txid: a.txid, vout: 0 }],
      ),
      0,
    );
    const chain = new LbcChain({ lbcNetwork: MAINNET }, hub);

    const utxos = (await chain.getUtxos(TREASURY)).sort((x, y) => Number(x.value - y.value));
    expect(utxos.map((u) => [u.txid, u.vout, u.value, u.height])).toEqual([
      [b.txid, 1, 30n, 0],
      [a.txid, 1, 200n, 900],
    ]);
    expect(utxos.every((u) => u.address === TREASURY)).toBe(true);
    expect(await chain.getUtxos(OTHER)).toHaveLength(2);
  });

  it("finds an earlier payout by its OP_RETURN marker and distinguishes unwrap ids", async () => {
    const hub = new FakeHub(1000);
    const marker = { burnTxid: BURN, unwrapId: 3n };
    const funding = hub.add(
      pay([
        { address: TREASURY, value: 100n },
        { address: TREASURY, value: 100n },
      ]),
      990,
    );
    // Real payouts: each spends a treasury coin for the fee and returns the change.
    const payout = hub.add(
      pay(
        [
          { address: OTHER, value: 50n },
          { address: TREASURY, value: 5n },
        ],
        [{ txid: funding.txid, vout: 0 }],
        [unwrapMarkerScript(marker)],
      ),
      998,
    );
    hub.add(
      pay(
        [
          { address: OTHER, value: 50n },
          { address: TREASURY, value: 5n },
        ],
        [{ txid: funding.txid, vout: 1 }],
        [unwrapMarkerScript({ burnTxid: BURN, unwrapId: 4n })],
      ),
      999,
    );
    const chain = new LbcChain({ lbcNetwork: MAINNET }, hub);

    const found = await chain.findPayout(TREASURY, marker);
    expect(found?.txid).toBe(payout.txid);
    expect(found?.confirmations).toBe(3);
    expect(await chain.findPayout(TREASURY, { burnTxid: BURN, unwrapId: 5n })).toBeNull();
    expect(await chain.findPayout(TREASURY, { burnTxid: "0x" + "00".repeat(32), unwrapId: 3n })).toBeNull();
  });

  it("ignores a marker in a transaction the treasury did not spend a coin in", async () => {
    const hub = new FakeHub(1000);
    const marker = { burnTxid: BURN, unwrapId: 3n };
    const funding = hub.add(pay([{ address: TREASURY, value: 100n }]), 990);
    const theirs = hub.add(pay([{ address: OTHER, value: 100n }]), 991);
    // Anyone can pay the public treasury address and attach the marker of someone else's burn.
    hub.add(pay([{ address: TREASURY, value: 1n }], [], [unwrapMarkerScript(marker)]), 995);
    // Spending their own coin, even one from a transaction in the treasury's history, changes nothing.
    hub.add(
      pay([{ address: TREASURY, value: 1n }], [{ txid: theirs.txid, vout: 0 }], [unwrapMarkerScript(marker)]),
      996,
    );
    const chain = new LbcChain({ lbcNetwork: MAINNET }, hub);
    expect(await chain.findPayout(TREASURY, marker)).toBeNull();

    // The real payout, made later, is the one that is found.
    const payout = hub.add(
      pay([{ address: OTHER, value: 50n }], [{ txid: funding.txid, vout: 0 }], [unwrapMarkerScript(marker)]),
      997,
    );
    expect((await chain.findPayout(TREASURY, marker))?.txid).toBe(payout.txid);
  });

  it("lists deposits newest first and ignores the address spending its own coins", async () => {
    const hub = new FakeHub(1000);
    const first = hub.add(pay([{ address: TREASURY, value: 100n }]), 900);
    const second = hub.add(
      pay([
        { address: TREASURY, value: 40n },
        { address: OTHER, value: 1n },
        { address: TREASURY, value: 2n },
      ]),
      950,
    );
    // A sweep: spends the first deposit, returns change. Not a deposit.
    hub.add(
      pay(
        [
          { address: OTHER, value: 90n },
          { address: TREASURY, value: 9n },
        ],
        [{ txid: first.txid, vout: 0 }],
      ),
      960,
    );
    const mempool = hub.add(pay([{ address: TREASURY, value: 7n }]), 0);
    const chain = new LbcChain({ lbcNetwork: MAINNET }, hub);

    const deposits = await chain.listDeposits(TREASURY);
    expect(deposits.map((d) => [d.txid, d.amount, d.confirmations])).toEqual([
      [mempool.txid, 7n, 0],
      [second.txid, 42n, 51],
      [first.txid, 100n, 101],
    ]);
  });

  it("refuses a hub that returns a transaction with the wrong hash", async () => {
    const hub = new FakeHub(1000);
    const tx = pay([{ address: TREASURY, value: 1n }]);
    hub.getTransactions = async (txids) => new Map(txids.map((t) => [t, { hex: tx.toHex(), height: 1 }]));
    const chain = new LbcChain({ lbcNetwork: MAINNET }, hub);
    await expect(chain.getTransaction("00".repeat(32))).rejects.toThrow(/does not hash/);
  });

  it("answers whether many addresses are used with one hub request", async () => {
    const hub = new FakeHub(1000);
    hub.add(pay([{ address: TREASURY, value: 1n }]), 0);
    const chain = new LbcChain({ lbcNetwork: MAINNET }, hub);

    expect(await chain.usedAddresses([OTHER, TREASURY, OTHER])).toEqual([false, true, false]);
    expect(await chain.usedAddresses([])).toEqual([]);
    expect(hub.calls).toEqual({ history: 0, transactions: 0, subscribe: 1 });
  });

  it("fetches the transactions of many addresses in one batch", async () => {
    const hub = new FakeHub(1000);
    const a = hub.add(pay([{ address: TREASURY, value: 100n }]), 900);
    const b = hub.add(pay([{ address: OTHER, value: 7n }]), 950);
    const chain = new LbcChain({ lbcNetwork: MAINNET }, hub);

    const utxos = await chain.getUtxosOf([TREASURY, OTHER, TREASURY]);
    expect([...utxos.keys()]).toEqual([TREASURY, OTHER]);
    expect(utxos.get(TREASURY)!.map((u) => u.txid)).toEqual([a.txid]);
    expect(utxos.get(OTHER)!.map((u) => u.txid)).toEqual([b.txid]);
    expect(hub.calls).toEqual({ history: 2, transactions: 1, subscribe: 0 });
    expect(await chain.confirmedBalances([OTHER, TREASURY])).toEqual([7n, 100n]);
  });

  describe("with listunspent", () => {
    /** A long history that leaves two coins: one confirmed, one in the mempool. */
    function busyHub() {
      const hub = new UnspentHub(1000);
      let coin = hub.add(pay([{ address: TREASURY, value: 1000n }]), 800);
      for (let i = 0; i < 20; i++)
        coin = hub.add(pay([{ address: TREASURY, value: 1000n - BigInt(i) }], [{ txid: coin.txid, vout: 0 }]), 801 + i);
      const mempool = hub.add(pay([{ address: TREASURY, value: 5n }]), 0);
      return { hub, coin, mempool };
    }

    it("reads only the unspent coins' transactions, and agrees with the history", async () => {
      const { hub, coin, mempool } = busyHub();
      const fromHistory = await new LbcChain({ lbcNetwork: MAINNET }, hub).getUtxos(TREASURY);
      hub.calls = { history: 0, transactions: 0, subscribe: 0 };
      const seen: string[][] = [];
      const getTransactions = hub.getTransactions.bind(hub);
      hub.getTransactions = async (txids) => (seen.push(txids), getTransactions(txids));

      const chain = new LbcChain({ lbcNetwork: MAINNET, lbcListUnspent: true }, hub);
      const utxos = await chain.getUtxos(TREASURY);

      const key = (u: { txid: string; vout: number }) => `${u.txid}:${u.vout}`;
      expect(utxos.map(key).sort()).toEqual(fromHistory.map(key).sort());
      expect(utxos.map((u) => [u.value, u.height]).sort()).toEqual(fromHistory.map((u) => [u.value, u.height]).sort());
      expect(hub.calls.history).toBe(0);
      expect(seen).toEqual([[coin.txid, mempool.txid]]);
    });

    it("stays on history unless the flag is set", async () => {
      const { hub } = busyHub();
      await new LbcChain({ lbcNetwork: MAINNET }, hub).getUtxos(TREASURY);
      expect(hub.unspentCalls).toBe(0);
    });

    it.each([
      ["fails", () => Promise.reject(new Error("unknown method"))],
      ["misreports a value", (refs: UnspentRef[]) => refs.map((r) => ({ ...r, value: r.value + 1n }))],
      ["names an output that does not pay the address", (refs: UnspentRef[]) => [{ ...refs[0]!, vout: 7 }]],
      ["names a transaction it cannot produce", (refs: UnspentRef[]) => [{ ...refs[0]!, txid: "ab".repeat(32) }]],
    ])("falls back to history for the session when the hub %s", async (_what, tamper) => {
      const { hub } = busyHub();
      const expected = await new LbcChain({ lbcNetwork: MAINNET }, hub).getUtxos(TREASURY);
      hub.tamper = tamper as UnspentHub["tamper"];
      const chain = new LbcChain({ lbcNetwork: MAINNET, lbcListUnspent: true }, hub);

      expect(await chain.getUtxos(TREASURY)).toEqual(expected);
      expect(await chain.getUtxos(TREASURY)).toEqual(expected);
      expect(hub.unspentCalls).toBe(1);
    });

    it("parses a hub reply and rejects anything malformed", () => {
      const txid = "AB".repeat(32);
      expect(parseUnspent([{ tx_hash: txid, tx_pos: 1, height: 12, value: 5000 }])).toEqual([
        { txid: txid.toLowerCase(), vout: 1, value: 5000n, height: 12 },
      ]);
      expect(parseUnspent([{ tx_hash: txid, tx_pos: 0, height: -1, value: 1 }])[0]!.height).toBe(0);
      expect(parseUnspent(null)).toEqual([]);
      expect(() => parseUnspent({})).toThrow(/list/);
      expect(() => parseUnspent([{ tx_hash: "nope", tx_pos: 0, value: 1 }])).toThrow(/malformed/);
      expect(() => parseUnspent([{ tx_hash: txid, tx_pos: 0, value: "1" }])).toThrow(/malformed/);
      expect(() => parseUnspent([{ tx_hash: txid, tx_pos: 0, value: 2 ** 60 }])).toThrow(/malformed/);
    });
  });
});
