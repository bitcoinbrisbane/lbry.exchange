import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LbcChain } from "../src/lib/chain.js";
import { Custody, LEGACY_DEPOSIT } from "../src/lib/custody.js";
import * as eth from "../src/lib/eth.js";
import { scriptToAddress } from "../src/lib/lbc/address.js";
import { MAINNET } from "../src/lib/lbc/networks.js";
import { Transaction } from "../src/lib/lbc/tx/transaction.js";
import { main } from "../src/functions/unwrap.js";
import { UnspentHub, pay } from "./fake-hub.js";

vi.mock("../src/lib/eth.js", async (original) => ({
  ...(await original<typeof eth>()),
  lookupBurn: vi.fn(),
  wrappedRecipients: vi.fn(),
}));

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ALICE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const BOB = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const PAYEE = "bCxrJ2PonHnfDTPK4mpM46YWmgXubh831T";
const BURN = "0x" + "cd".repeat(32);
const LBC = 100_000_000n;

describe.each([
  ["history", false],
  ["listunspent", true],
])("unwrap, reading coins from %s", (_source, lbcListUnspent) => {
  const custody = new Custody(MNEMONIC, MAINNET);
  const treasury = custody.treasuryAddress();
  let hub: UnspentHub;

  beforeEach(() => {
    vi.stubEnv("ETH_RPC_URL", "http://localhost:8545");
    vi.stubEnv("CHAIN_ID", "31337");
    vi.stubEnv("BRIDGE_ADDRESS", "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512");
    vi.stubEnv("TOKEN_ADDRESS", "0x5FbDB2315678afecb367f032d93F642f64180aa3");
    vi.stubEnv("CUSTODY_MNEMONIC", MNEMONIC);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    hub = new UnspentHub(1000);
    hub.add(pay([{ address: custody.depositAddress(ALICE, 0), value: 3n * LBC }]), 900);
    hub.add(pay([{ address: custody.depositAddress(ALICE, 1), value: 2n * LBC }]), 910);
    hub.add(pay([{ address: custody.depositAddress(BOB, LEGACY_DEPOSIT), value: 5n * LBC }]), 920);
    hub.add(pay([{ address: treasury, value: LBC }]), 930);
    vi.spyOn(LbcChain, "with").mockImplementation(async (_env, fn) =>
      fn(new LbcChain({ lbcNetwork: MAINNET, lbcListUnspent }, hub)),
    );
    vi.mocked(eth.wrappedRecipients).mockResolvedValue({ recipients: [ALICE, BOB], toBlock: 1 });
    vi.mocked(eth.lookupBurn).mockResolvedValue({
      found: true,
      reverted: false,
      blockNumber: 1,
      confirmations: 50,
      events: [
        { id: 7n, from: ALICE, amount: 2n * LBC, lbcAddress: PAYEE, logIndex: 0 },
        { id: 8n, from: ALICE, amount: 4n * LBC, lbcAddress: PAYEE, logIndex: 1 },
        { id: 9n, from: ALICE, amount: LBC, lbcAddress: "not an address", logIndex: 2 },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const call = async () => {
    const response = await main({ __ow_method: "post", burnTxid: BURN });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };
  const paidTo = (tx: Transaction, address: string) =>
    tx.outputs.filter((o) => scriptToAddress(o.script, MAINNET) === address).reduce((sum, o) => sum + o.value, 0n);

  it("pays every event of a burn from one read of the chain, never spending a coin twice", async () => {
    const { status, body } = await call();

    expect(status).toBe(200);
    expect(body.payouts.map((p: { status: string }) => p.status)).toEqual(["paid", "paid", "invalid_address"]);
    const [first, second] = hub.broadcasts.map((hex) => Transaction.fromHex(hex)) as [Transaction, Transaction];
    expect(hub.broadcasts).toHaveLength(2);
    expect(body.payouts[0].lbcTxid).toBe(first.txid);
    expect(body.payouts[1].lbcTxid).toBe(second.txid);
    expect(paidTo(first, PAYEE)).toBe(2n * LBC);
    expect(paidTo(second, PAYEE)).toBe(4n * LBC);

    const outpoints = [first, second].flatMap((tx) => tx.inputs.map((i) => `${i.txid}:${i.vout}`));
    expect(new Set(outpoints).size).toBe(outpoints.length);
    // One treasury coin existed, so the second fee is paid from the first payout's change.
    expect(second.inputs.some((i) => i.txid === first.txid)).toBe(true);
    expect(paidTo(first, treasury) > 0n && paidTo(second, treasury) > 0n).toBe(true);

    // The treasury's history once; the deposit tree once, in a single round; Wrapped events once.
    expect(hub.calls.subscribe).toBe(1);
    expect(hub.calls.history).toBe(lbcListUnspent ? 1 : 4);
    expect(hub.unspentCalls).toBe(lbcListUnspent ? 3 : 0);
    expect(eth.wrappedRecipients).toHaveBeenCalledTimes(1);
  });

  it("finds its own payouts on a repeat request and sends nothing more", async () => {
    const first = await call();
    hub.calls = { history: 0, transactions: 0, subscribe: 0 };
    const again = await call();

    expect(hub.broadcasts).toHaveLength(2);
    expect(again.body.payouts.map((p: { lbcTxid?: string }) => p.lbcTxid)).toEqual(
      first.body.payouts.map((p: { lbcTxid?: string }) => p.lbcTxid),
    );
    // Nothing to pay, so the deposit tree is not scanned at all.
    expect(hub.calls).toEqual({ history: 1, transactions: 1, subscribe: 0 });
    expect(eth.wrappedRecipients).toHaveBeenCalledTimes(1);
  });

  it("reports which side is short without sending anything", async () => {
    vi.mocked(eth.wrappedRecipients).mockResolvedValue({ recipients: [ALICE], toBlock: 1 });
    const { status, body } = await call();
    // Alice holds 5 LBC: the first payout (2) goes out, the second (4) cannot.
    expect(status).toBe(503);
    expect(body.error).toMatch(/Deposit addresses hold too little/);
    expect(body.available).toBe(String(3n * LBC));
    expect(hub.broadcasts).toHaveLength(1);
  });
});
