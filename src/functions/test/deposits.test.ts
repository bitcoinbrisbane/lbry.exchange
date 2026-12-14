import { describe, expect, it } from "vitest";
import type { LbcChain } from "../src/lib/chain.js";
import { Custody, LEGACY_DEPOSIT } from "../src/lib/custody.js";
import { scanDepositAddresses, scanManyDepositAddresses, spendableDeposits } from "../src/lib/deposits.js";
import { addressToScript } from "../src/lib/lbc/address.js";
import { MAINNET } from "../src/lib/lbc/networks.js";
import type { Utxo } from "../src/lib/lbc/tx/builder.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ALICE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const BOB = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const CAROL = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

describe("deposit address scan", () => {
  const custody = new Custody(MNEMONIC, MAINNET);
  /** A chain where exactly `used` have history; `rounds` records each batched request. */
  const chainWith = (...used: string[]) => {
    const rounds: string[][] = [];
    const chain = {
      usedAddresses: async (addresses: string[]) => (rounds.push(addresses), addresses.map((a) => used.includes(a))),
    } as unknown as LbcChain;
    return { chain, rounds };
  };
  const at = (index: number | null, who = ALICE) => custody.depositAddress(who, index);
  const upTo = (count: number, who = ALICE) => Array.from({ length: count }, (_, n) => at(n, who));

  it("hands out n = 0 to a new user", async () => {
    const { used, next } = await scanDepositAddresses(chainWith().chain, custody, ALICE);
    expect(used).toEqual([]);
    expect(next).toEqual({ index: 0, address: at(0), path: custody.depositPath(ALICE, 0) });
  });

  it("moves to a fresh address once the current one has a deposit", async () => {
    const { used, next } = await scanDepositAddresses(chainWith(at(0), at(1)).chain, custody, ALICE);
    expect(used.map((u) => u.index)).toEqual([0, 1]);
    expect(used.map((u) => u.address)).toEqual([at(0), at(1)]);
    expect(used[1]!.path).toBe(custody.depositPath(ALICE, 1));
    expect(next.address).toBe(at(2));
  });

  it("still finds deposits made to the legacy address, but never hands it out", async () => {
    const { used, next } = await scanDepositAddresses(chainWith(at(LEGACY_DEPOSIT)).chain, custody, ALICE);
    expect(used.map((u) => u.index)).toEqual([LEGACY_DEPOSIT]);
    expect(next.address).toBe(at(0));
  });

  it("stops at the first unused n, whatever lies beyond it", async () => {
    const { used, next } = await scanDepositAddresses(chainWith(at(0), at(2)).chain, custody, ALICE);
    expect(used.map((u) => u.index)).toEqual([0]);
    expect(next.index).toBe(1);
  });

  it.each([3, 4, 9, 10, 40])("walks past the first window for a user with %i deposits", async (count) => {
    const { chain } = chainWith(at(LEGACY_DEPOSIT), ...upTo(count));
    const { used, next } = await scanDepositAddresses(chain, custody, ALICE);
    expect(used.map((u) => u.index)).toEqual([LEGACY_DEPOSIT, ...upTo(count).map((_, n) => n)]);
    expect(next).toEqual({ index: count, address: at(count), path: custody.depositPath(ALICE, count) });
  });

  it("scans every user together: one request per round, and only for users still being walked", async () => {
    const { chain, rounds } = chainWith(...upTo(5), at(LEGACY_DEPOSIT, BOB), at(0, BOB));
    const scans = await scanManyDepositAddresses(chain, custody, [ALICE, BOB, CAROL]);

    expect(scans.map((s) => s.used.map((u) => u.index))).toEqual([[0, 1, 2, 3, 4], [LEGACY_DEPOSIT, 0], []]);
    expect(scans.map((s) => s.next.address)).toEqual([at(5), at(1, BOB), at(0, CAROL)]);
    // Round one asks about the legacy address and n = 0..2 for all three; round two only about Alice.
    expect(rounds.map((r) => r.length)).toEqual([12, 6]);
    expect(rounds[1]).toEqual([3, 4, 5, 6, 7, 8].map((n) => at(n)));
    expect(await scanManyDepositAddresses(chain, custody, [])).toEqual([]);
  });

  it("collects the confirmed coins of every used address with one coin lookup", async () => {
    const coin = (address: string, value: bigint, height: number): Utxo => ({
      txid: "11".repeat(32),
      vout: Number(value),
      value,
      script: addressToScript(address, MAINNET),
      address,
      height,
    });
    const coins = new Map([
      [at(0), [coin(at(0), 1n, 990), coin(at(0), 2n, 996)]],
      [at(1), [coin(at(1), 3n, 0)]],
      [at(LEGACY_DEPOSIT, BOB), [coin(at(LEGACY_DEPOSIT, BOB), 4n, 995)]],
    ]);
    const lookups: string[][] = [];
    const chain = {
      ...chainWith(...coins.keys()).chain,
      tipHeight: async () => 1000,
      getUtxosOf: async (addresses: string[]) => (
        lookups.push(addresses),
        new Map(addresses.map((a) => [a, coins.get(a)!]))
      ),
    } as unknown as LbcChain;

    const { utxos, owners } = await spendableDeposits(chain, custody, [ALICE, BOB, CAROL], 6);
    // 6 confirmations at tip 1000 means height 995 or lower; the mempool coin and the 5-deep one wait.
    expect(utxos.map((u) => u.value).sort()).toEqual([1n, 4n]);
    expect(lookups).toEqual([[at(0), at(1), at(LEGACY_DEPOSIT, BOB)]]);
    expect(owners.get(at(1))).toEqual({ ethAddress: ALICE, index: 1 });
    expect(owners.get(at(LEGACY_DEPOSIT, BOB))).toEqual({ ethAddress: BOB, index: LEGACY_DEPOSIT });
  });
});
