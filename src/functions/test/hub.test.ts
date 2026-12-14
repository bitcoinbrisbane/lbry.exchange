import { describe, expect, it, vi } from "vitest";
import { BridgeHub } from "../src/lib/hub.js";
import { HubBackend } from "../src/lib/lbc/net/hub.js";
import { MAINNET } from "../src/lib/lbc/networks.js";

const ADDRESS = "bCqJrLHdoiRqEZ1whFZ3WHNb33bP34SuGx";
const options = {
  servers: [{ host: "hub.example", port: 50001 }],
  network: MAINNET,
  clientName: "test",
  transportFactory: () => {
    throw new Error("no network in tests");
  },
};

describe("BridgeHub", () => {
  it("still finds the vendored client's request method", () => {
    // BridgeHub reaches HubBackend's private `rpc`; a refresh of lib/lbc that renames it must fail here.
    expect(typeof (HubBackend.prototype as unknown as { rpc: unknown }).rpc).toBe("function");
  });

  it("asks the hub for an address's unspent outputs and parses the reply", async () => {
    const hub = new BridgeHub(options);
    const rpc = vi.fn().mockResolvedValue([{ tx_hash: "ab".repeat(32), tx_pos: 2, height: 900, value: 150000000 }]);
    (hub as unknown as { rpc: unknown }).rpc = rpc;

    expect(await hub.listUnspent(ADDRESS)).toEqual([
      { txid: "ab".repeat(32), vout: 2, value: 150000000n, height: 900 },
    ]);
    expect(rpc).toHaveBeenCalledWith("blockchain.address.listunspent", [ADDRESS], 60_000);
    expect(rpc.mock.contexts[0]).toBe(hub);
  });

  it("passes on a hub that does not know the method, so the caller can fall back", async () => {
    const hub = new BridgeHub(options);
    (hub as unknown as { rpc: unknown }).rpc = vi.fn().mockRejectedValue(new Error("unknown method"));
    await expect(hub.listUnspent(ADDRESS)).rejects.toThrow(/unknown method/);
  });
});
