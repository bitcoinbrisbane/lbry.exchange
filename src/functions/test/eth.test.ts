import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/lib/config.js";
import { Interface, Wallet, getBytes, verifyMessage } from "ethers";
import {
  BRIDGE_ABI,
  RpcTimeoutError,
  depositAddressMessage,
  lbcTxidToBytes32,
  onChainSigner,
  provider,
  signDepositAddress,
  signWrapApproval,
  unwrapEvents,
  wrapMessageHash,
} from "../src/lib/eth.js";

// Produced by deploying contracts/Bridge.sol on Hardhat (chain 31337) and calling
// wrapMessageHash(to, amount, lbcTxid); see the hardhat test suite for the contract.
const VECTOR = {
  chainId: 31337,
  bridgeAddress: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
  to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  amount: 123456789n,
  lbcTxid: "0xabababababababababababababababababababababababababababababababab",
  hash: "0x3e153325f10834ca9b3246551a4bab7ff34edc1fe3f73386e5f63867172abf83",
};

const BASE_ENV = {
  ETH_RPC_URL: "http://localhost:8545",
  CHAIN_ID: "31337",
  BRIDGE_ADDRESS: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
  TOKEN_ADDRESS: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
};

describe("wrap approvals", () => {
  it("reproduces Bridge.wrapMessageHash exactly", () => {
    expect(wrapMessageHash(VECTOR)).toBe(VECTOR.hash);
  });

  it("signs with EIP-191 so the contract recovers the signer", async () => {
    const wallet = Wallet.createRandom();
    const { signature, signer } = await signWrapApproval(wallet.privateKey, VECTOR);
    expect(signer).toBe(wallet.address);
    expect(verifyMessage(getBytes(VECTOR.hash), signature)).toBe(wallet.address);
  });

  it("turns an LBC txid into the bytes32 the contract keys on", () => {
    expect(lbcTxidToBytes32("AB".repeat(32))).toBe(VECTOR.lbcTxid);
    expect(() => lbcTxidToBytes32("abcd")).toThrow();
  });
});

describe("unwrap events", () => {
  const iface = new Interface(BRIDGE_ABI);
  const bridge = VECTOR.bridgeAddress;

  it("parses Unwrap logs from the bridge and ignores other contracts and events", () => {
    const unwrap = iface.encodeEventLog("Unwrap", [5n, VECTOR.to, 250000000n, "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx"]);
    const wrapped = iface.encodeEventLog("Wrapped", [VECTOR.to, 1n, VECTOR.lbcTxid]);
    const logs = [
      { address: bridge, topics: wrapped.topics, data: wrapped.data, index: 0 },
      { address: "0x0000000000000000000000000000000000000001", topics: unwrap.topics, data: unwrap.data, index: 1 },
      { address: bridge.toLowerCase(), topics: unwrap.topics, data: unwrap.data, index: 2 },
    ];
    const events = unwrapEvents({ logs } as never, bridge);
    expect(events).toEqual([
      { id: 5n, from: VECTOR.to, amount: 250000000n, lbcAddress: "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx", logIndex: 2 },
    ]);
  });
});

describe("deposit address receipts", () => {
  const input = {
    chainId: 1,
    bridgeAddress: VECTOR.bridgeAddress.toLowerCase(),
    ethAddress: VECTOR.to.toLowerCase(),
    depositAddress: "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx",
  };

  it("states the address, recipient, bridge and chain in plain text", () => {
    expect(depositAddressMessage(input)).toBe(
      [
        "lbry.exchange deposit address",
        "LBC address: bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx",
        `Mints wLBC to: ${VECTOR.to}`,
        `Bridge: ${VECTOR.bridgeAddress}`,
        "Chain: 1",
      ].join("\n"),
    );
  });

  it("signs with EIP-191 so a browser can recover the signer", async () => {
    const wallet = Wallet.createRandom();
    const { message, signature, signer } = await signDepositAddress(wallet.privateKey, input);
    expect(signer).toBe(wallet.address);
    expect(verifyMessage(message, signature)).toBe(wallet.address);
    const swapped = depositAddressMessage({ ...input, depositAddress: "bCxrJ2PonHnfDTPK4mpM46YWmgXubh831T" });
    expect(verifyMessage(swapped, signature)).not.toBe(wallet.address);
  });
});

describe("Ethereum RPC deadline", () => {
  const env = (url: string, ms: number) =>
    loadEnv({
      ETH_RPC_URL: url,
      ETH_RPC_TIMEOUT_MS: String(ms),
      CHAIN_ID: "31337",
      BRIDGE_ADDRESS: VECTOR.bridgeAddress,
      TOKEN_ADDRESS: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    });

  async function withServer<T>(
    onRequest: (res: ServerResponse, body: string) => void,
    fn: (url: string) => Promise<T>,
  ): Promise<T> {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => onRequest(res, body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    try {
      return await fn(`http://127.0.0.1:${port}`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it("gives up on a node that accepts the request and never answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await withServer(
      () => undefined,
      async (url) => {
        const started = Date.now();
        const call = onChainSigner(env(url, 300));
        await expect(call).rejects.toBeInstanceOf(RpcTimeoutError);
        await expect(call).rejects.toMatchObject({ status: 503 });
        expect(Date.now() - started).toBeLessThan(2000);
      },
    );
    vi.restoreAllMocks();
  });

  it("still answers from a node that responds", async () => {
    await withServer(
      (res, body) => {
        const { id } = JSON.parse(body) as { id: number };
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x2a" }));
      },
      async (url) => expect(await provider(env(url, 2000)).getBlockNumber()).toBe(42),
    );
  });

  it("defaults to six seconds and rejects a nonsense timeout", () => {
    expect(env("http://localhost:8545", 6000).ethRpcTimeoutMs).toBe(6000);
    expect(loadEnv({ ...BASE_ENV }).ethRpcTimeoutMs).toBe(6000);
    expect(() => loadEnv({ ...BASE_ENV, ETH_RPC_TIMEOUT_MS: "0" })).toThrow(/ETH_RPC_TIMEOUT_MS/);
  });
});
