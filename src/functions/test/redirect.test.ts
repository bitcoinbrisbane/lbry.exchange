import { describe, expect, it } from "vitest";
import { Wallet } from "ethers";
import { MAINNET, TESTNET } from "../src/lib/lbc/networks.js";
import {
  MAX_LBC_ADDRESS_LENGTH,
  isPayoutRedirectSignedBy,
  payoutRedirectMessage,
  payoutScript,
} from "../src/lib/redirect.js";

const GOOD = "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx";
// GOOD with its last character changed: same shape, broken checksum.
const TYPO = "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGy";

const INPUT = {
  chainId: 1,
  bridgeAddress: "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512",
  burnTxid: "0x" + "ab".repeat(32),
  unwrapId: 7n,
  lbcAddress: GOOD,
};

describe("payoutScript", () => {
  it("builds a script for a valid address", () => {
    expect(payoutScript(GOOD, MAINNET)).toHaveLength(25);
  });

  it("rejects a checksum typo, another network's address and an over-long string", () => {
    expect(() => payoutScript(TYPO, MAINNET)).toThrow(/checksum/);
    expect(() => payoutScript(GOOD, TESTNET)).toThrow(/network/);
    expect(() => payoutScript("b".repeat(MAX_LBC_ADDRESS_LENGTH + 1), MAINNET)).toThrow(/too long/);
  });
});

describe("payout redirect", () => {
  it("states the burn, the id, the new address, the bridge and the chain", () => {
    expect(payoutRedirectMessage(INPUT)).toBe(
      [
        "lbry.exchange unwrap payout address",
        `Burn: ${INPUT.burnTxid}`,
        "Unwrap id: 7",
        `Pay LBC to: ${GOOD}`,
        "Bridge: 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
        "Chain: 1",
      ].join("\n"),
    );
  });

  it("accepts the burner's signature and nobody else's", async () => {
    const burner = Wallet.createRandom();
    const other = Wallet.createRandom();
    const signature = await burner.signMessage(payoutRedirectMessage(INPUT));
    expect(isPayoutRedirectSignedBy(burner.address, INPUT, signature)).toBe(true);
    expect(isPayoutRedirectSignedBy(burner.address.toLowerCase(), INPUT, signature)).toBe(true);
    expect(isPayoutRedirectSignedBy(other.address, INPUT, signature)).toBe(false);
  });

  it("does not carry over to another address, unwrap id, burn or chain", async () => {
    const burner = Wallet.createRandom();
    const signature = await burner.signMessage(payoutRedirectMessage(INPUT));
    for (const changed of [
      { lbcAddress: "bU3qvW4ecNWnnjpZffgGZKBYWaUfGwYP3n" },
      { unwrapId: 8n },
      { burnTxid: "0x" + "cd".repeat(32) },
      { chainId: 11155111 },
    ]) {
      expect(isPayoutRedirectSignedBy(burner.address, { ...INPUT, ...changed }, signature)).toBe(false);
    }
  });

  it("treats a malformed signature as wrong", () => {
    expect(isPayoutRedirectSignedBy(Wallet.createRandom().address, INPUT, "0x1234")).toBe(false);
  });
});
