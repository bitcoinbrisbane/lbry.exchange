import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Wallet } from "ethers";
import { LbcChain } from "../src/lib/chain.js";
import { Custody, LEGACY_DEPOSIT } from "../src/lib/custody.js";
import * as eth from "../src/lib/eth.js";
import { scriptToAddress } from "../src/lib/lbc/address.js";
import { MAINNET } from "../src/lib/lbc/networks.js";
import { unwrapMarkerScript } from "../src/lib/marker.js";
import { Transaction } from "../src/lib/lbc/tx/transaction.js";
import { payoutRedirectMessage } from "../src/lib/redirect.js";
import { main } from "../src/functions/unwrap.js";
import { main as status } from "../src/functions/status.js";
import { UnspentHub, pay } from "./fake-hub.js";

vi.mock("../src/lib/eth.js", async (original) => ({
  ...(await original<typeof eth>()),
  lookupBurn: vi.fn(),
  wrappedRecipients: vi.fn(),
}));

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ALICE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
// Hardhat's well-known test key for ALICE.
const ALICE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const BOB = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const BRIDGE = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512";
const CORRECTED = "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx";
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
    vi.stubEnv("BRIDGE_ADDRESS", BRIDGE);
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
    vi.mocked(eth.wrappedRecipients).mockResolvedValue({ chainId: 31337, bridge: BRIDGE, recipients: [ALICE, BOB], toBlock: 1 });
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

  const call = async (extra: Record<string, unknown> = {}) => {
    const response = await main({ __ow_method: "post", burnTxid: BURN, ...extra });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };
  /** A corrected address for one unwrap of BURN, signed by `signer`. */
  const redirect = async (signer: Wallet, unwrapId: bigint, lbcAddress = CORRECTED) => ({
    unwrapId: unwrapId.toString(),
    lbcAddress,
    signature: await signer.signMessage(
      payoutRedirectMessage({ chainId: 31337, bridgeAddress: BRIDGE, burnTxid: BURN, unwrapId, lbcAddress }),
    ),
  });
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
    vi.mocked(eth.wrappedRecipients).mockResolvedValue({ chainId: 31337, bridge: BRIDGE, recipients: [ALICE], toBlock: 1 });
    const { status, body } = await call();
    // Alice holds 5 LBC: the first payout (2) goes out, the second (4) cannot.
    expect(status).toBe(503);
    expect(body.error).toMatch(/Deposit addresses hold too little/);
    expect(body.available).toBe(String(3n * LBC));
    expect(hub.broadcasts).toHaveLength(1);
  });

  it("pays a burn with an unusable address to a corrected one signed by the burner", async () => {
    const { status, body } = await call(await redirect(new Wallet(ALICE_KEY), 9n));

    expect(status).toBe(200);
    expect(body.payouts.map((p: { status: string }) => p.status)).toEqual(["paid", "paid", "paid"]);
    expect(body.payouts[2].paidTo).toBe(CORRECTED);
    expect(hub.broadcasts).toHaveLength(3);
    expect(paidTo(Transaction.fromHex(hub.broadcasts[2]!), CORRECTED)).toBe(LBC);

    // Paid once: a repeat, with or without the redirect, sends nothing more.
    expect((await call()).body.payouts[2].status).toBe("paid");
    await call(await redirect(new Wallet(ALICE_KEY), 9n, PAYEE));
    expect(hub.broadcasts).toHaveLength(3);
  });

  it("refuses a corrected address signed by anyone but the burner", async () => {
    const { status, body } = await call(await redirect(Wallet.createRandom() as unknown as Wallet, 9n));
    expect(status).toBe(403);
    expect(body.error).toMatch(/signed by the account that burned/);
    // The two valid events before it were paid; the bad one was not.
    expect(hub.broadcasts).toHaveLength(2);
  });

  it("never redirects a burn whose own address is valid", async () => {
    const { status, body } = await call(await redirect(new Wallet(ALICE_KEY), 7n));
    expect(status).toBe(400);
    expect(body.error).toMatch(/address in this burn is valid/);
    expect(hub.broadcasts).toHaveLength(0);
  });

  it("rejects a corrected address that is itself unusable, an unknown id and a partial request", async () => {
    const typo = CORRECTED.slice(0, -1) + "y";
    expect((await call(await redirect(new Wallet(ALICE_KEY), 9n, typo))).status).toBe(400);
    expect((await call(await redirect(new Wallet(ALICE_KEY), 99n))).status).toBe(400);
    expect((await call({ unwrapId: "9", lbcAddress: CORRECTED })).status).toBe(400);
    expect(hub.broadcasts.every((hex) => paidTo(Transaction.fromHex(hex), typo) === 0n)).toBe(true);
  });

  it("still pays a burn someone else tried to mark as paid", async () => {
    // Dust to the public treasury address, carrying the markers of the two payable events.
    for (const unwrapId of [7n, 8n])
      hub.add(pay([{ address: treasury, value: 1000n }], [], [unwrapMarkerScript({ burnTxid: BURN, unwrapId })]), 940);

    const before = await status({ __ow_method: "get", burnTxid: BURN });
    expect(JSON.parse(before.body).payouts.map((p: { status: string }) => p.status)).toEqual([
      "ready",
      "ready",
      "invalid_address",
    ]);

    const { status: code, body } = await call();
    expect(code).toBe(200);
    expect(hub.broadcasts).toHaveLength(2);
    const [first, second] = hub.broadcasts.map((hex) => Transaction.fromHex(hex)) as [Transaction, Transaction];
    expect(body.payouts[0].lbcTxid).toBe(first.txid);
    expect(body.payouts[1].lbcTxid).toBe(second.txid);
    expect(paidTo(first, PAYEE)).toBe(2n * LBC);
    expect(paidTo(second, PAYEE)).toBe(4n * LBC);

    const after = JSON.parse((await status({ __ow_method: "get", burnTxid: BURN })).body);
    expect(after.payouts.slice(0, 2).map((p: { lbcTxid: string }) => p.lbcTxid)).toEqual([first.txid, second.txid]);
  });

  it("does not let a forged marker block a corrected address", async () => {
    hub.add(
      pay([{ address: treasury, value: 1000n }], [], [unwrapMarkerScript({ burnTxid: BURN, unwrapId: 9n })]),
      940,
    );
    const { status: code, body } = await call(await redirect(new Wallet(ALICE_KEY), 9n));
    expect(code).toBe(200);
    expect(body.payouts[2].paidTo).toBe(CORRECTED);
    expect(paidTo(Transaction.fromHex(hub.broadcasts[2]!), CORRECTED)).toBe(LBC);
  });
});
