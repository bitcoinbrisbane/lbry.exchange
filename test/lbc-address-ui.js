// The Unwrap page checks the destination before the burn (src/ui/src/lib/lbcAddress.js), because Bridge.unwrap
// accepts any non-empty string and a burn cannot be undone. Node loads the ES module through require().
const { expect } = require("chai");
const { MAX_LBC_ADDRESS_LENGTH, lbcAddressError, payoutRedirectMessage } = require("../src/ui/src/lib/lbcAddress.js");

const P2PKH = "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx";

describe("LBC address check (UI)", function () {
  it("accepts valid mainnet addresses, with surrounding whitespace", function () {
    for (const address of [P2PKH, "bU3qvW4ecNWnnjpZffgGZKBYWaUfGwYP3n", "bUkrXpJQZFamrc8e2CBVPLhEdXA6QUNWQv"]) {
      expect(lbcAddressError(address)).to.equal(null);
      expect(lbcAddressError(`  ${address}\n`)).to.equal(null);
    }
  });

  it("rejects every single-character typo of a valid address", function () {
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    for (let i = 0; i < P2PKH.length; i++) {
      for (const c of alphabet) {
        if (c === P2PKH[i]) continue;
        const typo = P2PKH.slice(0, i) + c + P2PKH.slice(i + 1);
        expect(lbcAddressError(typo), typo).to.be.a("string");
      }
    }
  });

  it("rejects other coins, other networks and things that are not addresses", function () {
    // Bitcoin's genesis address: good checksum, wrong version byte.
    expect(lbcAddressError("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa")).to.match(/another network/);
    expect(lbcAddressError(P2PKH, "testnet")).to.match(/another network/);
    expect(lbcAddressError("")).to.be.a("string");
    expect(lbcAddressError("b")).to.be.a("string");
    expect(lbcAddressError("0xB0F2C4f8b7c0f088f7844947EcBf1220bFCa08C1")).to.be.a("string");
    expect(lbcAddressError("b".repeat(MAX_LBC_ADDRESS_LENGTH + 1))).to.be.a("string");
    expect(lbcAddressError(P2PKH + P2PKH)).to.be.a("string");
  });

  it("builds the redirect message the functions verify", function () {
    // The same literal is pinned in src/functions/test/redirect.test.ts.
    expect(
      payoutRedirectMessage({
        chainId: 1,
        bridgeAddress: "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512",
        burnTxid: "0x" + "AB".repeat(32),
        unwrapId: 7n,
        lbcAddress: P2PKH,
      }),
    ).to.equal(
      [
        "lbry.exchange unwrap payout address",
        "Burn: 0x" + "ab".repeat(32),
        "Unwrap id: 7",
        `Pay LBC to: ${P2PKH}`,
        "Bridge: 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
        "Chain: 1",
      ].join("\n"),
    );
  });
});
