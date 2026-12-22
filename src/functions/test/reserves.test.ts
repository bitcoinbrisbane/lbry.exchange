import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Interface, type JsonRpcProvider } from "ethers";
import { LbcChain } from "../src/lib/chain.js";
import { loadEnv } from "../src/lib/config.js";
import { Custody } from "../src/lib/custody.js";
import * as eth from "../src/lib/eth.js";
import { MAINNET } from "../src/lib/lbc/networks.js";
import { computeRootFromReply } from "./reserves-root.js";
import { buildReserves, readSnapshot, refreshSnapshot } from "../src/lib/reserves.js";
import type { SnapshotStore } from "../src/lib/store.js";
import { UnspentHub, pay } from "./fake-hub.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ALICE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const BOB = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const BRIDGE = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";
const LBC = 100_000_000n;

const env = loadEnv({
  ETH_RPC_URL: "http://localhost:8545",
  CHAIN_ID: "31337",
  BRIDGE_ADDRESS: BRIDGE,
  TOKEN_ADDRESS: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  BRIDGE_DEPLOY_BLOCK: "100",
});

function memoryStore(initial: string | null = null): SnapshotStore & { body: string | null } {
  return {
    body: initial,
    async get() {
      return this.body;
    },
    async put(body) {
      this.body = body;
    },
  };
}

describe("Wrapped event scan", () => {
  const iface = new Interface(eth.BRIDGE_ABI);
  const wrapped = (to: string, blockNumber: number) => ({
    blockNumber,
    ...iface.encodeEventLog(iface.getEvent("Wrapped")!, [to, 1n, "0x" + "ab".repeat(32)]),
  });

  function fakeRpc(head: number, logs: ReturnType<typeof wrapped>[]) {
    const ranges: [number, number][] = [];
    const rpc = {
      getBlockNumber: async () => head,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => {
        ranges.push([fromBlock, toBlock]);
        return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
      },
    };
    return { rpc: rpc as unknown as JsonRpcProvider, ranges };
  }

  it("scans from the deploy block in spans, stopping short of the head", async () => {
    const { rpc, ranges } = fakeRpc(20_003, [wrapped(ALICE, 150), wrapped(BOB, 15_000), wrapped(ALICE, 15_001)]);
    const scan = await eth.wrappedRecipients(env, rpc);
    expect(scan).toEqual({ chainId: 31337, bridge: BRIDGE, toBlock: 20_000, recipients: [ALICE, BOB] });
    expect(ranges).toEqual([
      [100, 9_099],
      [9_100, 18_099],
      [18_100, 20_000],
    ]);
  });

  it("continues from an earlier scan, re-reading only a reorg overlap", async () => {
    const { rpc, ranges } = fakeRpc(20_103, [wrapped(BOB, 20_050)]);
    const since = { chainId: 31337, bridge: BRIDGE, toBlock: 20_000, recipients: [ALICE] };
    const scan = await eth.wrappedRecipients(env, rpc, since);
    expect(scan.recipients).toEqual([ALICE, BOB]);
    expect(scan.toBlock).toBe(20_100);
    expect(ranges).toEqual([[19_937, 20_100]]);
  });

  it("starts over when the earlier scan was of another Bridge or chain", async () => {
    const { rpc, ranges } = fakeRpc(203, []);
    const other = { chainId: 31337, bridge: ALICE, toBlock: 150, recipients: [BOB] };
    expect((await eth.wrappedRecipients(env, rpc, other)).recipients).toEqual([]);
    expect(ranges[0]![0]).toBe(100);
    const otherChain = { chainId: 1, bridge: BRIDGE, toBlock: 150, recipients: [BOB] };
    expect((await eth.wrappedRecipients(env, rpc, otherChain)).recipients).toEqual([]);
  });
});

describe("reserves snapshot", () => {
  const custody = new Custody(MNEMONIC, MAINNET);

  beforeEach(() => {
    const hub = new UnspentHub(1000);
    hub.add(pay([{ address: custody.depositAddress(ALICE, 0), value: 3n * LBC }]), 900);
    hub.add(pay([{ address: custody.depositAddress(BOB, 0), value: 5n * LBC }]), 920);
    vi.spyOn(LbcChain, "with").mockImplementation(async (_env, fn) =>
      fn(new LbcChain({ lbcNetwork: MAINNET, lbcListUnspent: false }, hub)),
    );
    vi.spyOn(eth, "tokenSupply").mockResolvedValue(8n * LBC);
  });
  afterEach(() => vi.restoreAllMocks());

  const scanOf = (recipients: string[], toBlock: number) => ({ chainId: 31337, bridge: BRIDGE, toBlock, recipients });

  it("builds a reply whose amounts are strings and whose root can be recomputed", async () => {
    vi.spyOn(eth, "wrappedRecipients").mockResolvedValue(scanOf([ALICE, BOB], 500));
    const { reply, scan } = await buildReserves(env, custody);
    expect(scan.toBlock).toBe(500);
    expect(reply.supply).toBe("800000000");
    expect(reply.reserves).toBe("800000000");
    expect(reply.fullyBacked).toBe(true);
    expect(reply.backingBps).toBe(10_000);
    expect(reply.asOf).toMatchObject({ lbcHeight: 1000, ethBlock: 500 });
    expect(computeRootFromReply(reply)).toBe((reply.merkle as { root: string }).root);
  });

  it("stores a snapshot and passes the previous scan to the next run", async () => {
    const scanner = vi.spyOn(eth, "wrappedRecipients").mockResolvedValue(scanOf([ALICE], 500));
    const store = memoryStore();

    const first = await refreshSnapshot(store, env, custody);
    expect(scanner.mock.calls[0]![2]).toBeUndefined();
    expect(first.reply.reserves).toBe("300000000");
    expect(await readSnapshot(store, env)).toEqual(first);

    scanner.mockResolvedValue(scanOf([ALICE, BOB], 600));
    const second = await refreshSnapshot(store, env, custody);
    expect(scanner.mock.calls[1]![2]).toEqual(scanOf([ALICE], 500));
    expect(second.reply.reserves).toBe("800000000");
    expect((await readSnapshot(store, env))!.scan.toBlock).toBe(600);
  });

  it("keeps the last good snapshot when a run fails", async () => {
    vi.spyOn(eth, "wrappedRecipients").mockResolvedValue(scanOf([ALICE], 500));
    const store = memoryStore();
    const good = await refreshSnapshot(store, env, custody);
    vi.spyOn(eth, "wrappedRecipients").mockRejectedValue(new Error("rpc down"));
    await expect(refreshSnapshot(store, env, custody)).rejects.toThrow("rpc down");
    expect(await readSnapshot(store, env)).toEqual(good);
  });

  it("ignores a snapshot that is missing, corrupt, of another version or of another Bridge", async () => {
    const valid = { version: 1, scan: scanOf([ALICE], 5), reply: { supply: "1" } };
    expect(await readSnapshot(memoryStore(), env)).toBeNull();
    expect(await readSnapshot(memoryStore("not json"), env)).toBeNull();
    expect(await readSnapshot(memoryStore("null"), env)).toBeNull();
    expect(await readSnapshot(memoryStore(JSON.stringify({ ...valid, version: 2 })), env)).toBeNull();
    expect(await readSnapshot(memoryStore(JSON.stringify({ ...valid, reply: undefined })), env)).toBeNull();
    expect(await readSnapshot(memoryStore(JSON.stringify({ ...valid, scan: { toBlock: 5 } })), env)).toBeNull();
    expect(
      await readSnapshot(memoryStore(JSON.stringify({ ...valid, scan: { ...valid.scan, bridge: ALICE } })), env),
    ).toBeNull();
    expect(await readSnapshot(memoryStore(JSON.stringify(valid)), env)).toEqual(valid);
  });
});
