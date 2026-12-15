import { HubBackend } from "./lbc/net/hub.js";

/** One entry of `blockchain.address.listunspent`: an outpoint the hub says is unspent. */
export interface UnspentRef {
  txid: string;
  vout: number;
  /** Dewies, as the hub reports them. Checked against the transaction itself before use. */
  value: bigint;
  /** Block height, 0 while in the mempool. */
  height: number;
}

/** A backend that can list an address's unspent outputs without its whole history. */
export interface UnspentSource {
  listUnspent(address: string): Promise<UnspentRef[]>;
}

type Rpc = <T>(method: string, params: unknown[], timeoutMs?: number) => Promise<T>;

/**
 * The vendored hub client plus `blockchain.address.listunspent`, which the
 * wallet engine never needed. It lives here because lib/lbc is kept verbatim;
 * if the method is added upstream this class can go.
 */
export class BridgeHub extends HubBackend implements UnspentSource {
  async listUnspent(address: string): Promise<UnspentRef[]> {
    // HubBackend.rpc (reconnect and retry) is private upstream; reaching it this way keeps lib/lbc untouched.
    const rpc = (this as unknown as { rpc?: Rpc }).rpc;
    if (typeof rpc !== "function") throw new Error("HubBackend.rpc is gone: update BridgeHub for the new hub client");
    return parseUnspent(await rpc.call(this, "blockchain.address.listunspent", [address], 60_000));
  }
}

/** Validates a listunspent reply. Anything unexpected throws, so callers fall back to history. */
export function parseUnspent(raw: unknown): UnspentRef[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("listunspent did not return a list");
  return raw.map((entry: unknown) => {
    const e = (entry ?? {}) as { tx_hash?: unknown; tx_pos?: unknown; value?: unknown; height?: unknown };
    const height = e.height ?? 0;
    if (
      typeof e.tx_hash !== "string" ||
      !/^[0-9a-f]{64}$/i.test(e.tx_hash) ||
      !Number.isSafeInteger(e.tx_pos) ||
      (e.tx_pos as number) < 0 ||
      !Number.isSafeInteger(e.value) ||
      (e.value as number) < 0 ||
      !Number.isSafeInteger(height)
    )
      throw new Error("listunspent returned a malformed entry");
    return {
      txid: e.tx_hash.toLowerCase(),
      vout: e.tx_pos as number,
      value: BigInt(e.value as number),
      height: Math.max(0, height as number),
    };
  });
}
