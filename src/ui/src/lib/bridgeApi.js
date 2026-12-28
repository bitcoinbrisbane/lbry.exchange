import { BRIDGE_API_URL } from "../config/constants";

const TIMED_OUT = "The bridge took too long to respond. Nothing was lost; try again in a minute.";

/**
 * Whether a reply came from DigitalOcean's gateway rather than a bridge function. When a function
 * runs out of time the gateway answers for it with `{ code: <activation id>, error }`: a 202
 * "Response not yet ready." or a 400 "There was an error processing your request." Neither is a
 * result, and the 202 would otherwise pass for success. The functions never send a `code` field.
 */
export function isGatewayReply(data) {
  return typeof data?.code === "string" && /^[0-9a-f]{32}$/.test(data.code) && typeof data.error === "string";
}

/**
 * Thin client for the bridge functions. Every call resolves to { ok, status, data }. A gateway
 * timeout comes back as a failed 504 with a message fit to show.
 */
async function call(path, { method = "GET", params, body, timeoutMs } = {}) {
  if (!BRIDGE_API_URL) throw new Error("VITE_BRIDGE_API_URL is not configured");
  const url = new URL(`${BRIDGE_API_URL}/${path}`);
  if (params) for (const [key, value] of Object.entries(params)) if (value != null) url.searchParams.set(key, value);
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (isGatewayReply(data)) return { ok: false, status: 504, data: { error: TIMED_OUT } };
  return { ok: res.ok, status: res.status, data };
}

export const bridgeApi = {
  config: () => call("config"),
  // The stored snapshot answers at once; past this the Verify page works the reserves out itself.
  reserves: () => call("reserves", { timeoutMs: 8000 }),
  depositAddress: (ethAddress) => call("wrap", { params: { ethAddress } }),
  deposits: (ethAddress) => call("status", { params: { ethAddress } }),
  approve: (ethAddress, lbcTxid) => call("wrap", { method: "POST", body: { ethAddress, lbcTxid } }),
  unwrap: (burnTxid) => call("unwrap", { method: "POST", body: { burnTxid } }),
  /** Pays a burn whose on-chain address is unusable to a corrected one, signed by the burner. */
  redirectUnwrap: (burnTxid, unwrapId, lbcAddress, signature) =>
    call("unwrap", { method: "POST", body: { burnTxid, unwrapId: String(unwrapId), lbcAddress, signature } }),
  unwrapStatus: (burnTxid) => call("status", { params: { burnTxid } }),
};

/** The error message a failed call carries, or a fallback. */
export function errorOf(result, fallback = "Request failed") {
  return result?.data?.error || fallback;
}
