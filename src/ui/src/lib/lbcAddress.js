import { decodeBase58, getAddress, getBytes, sha256, toBeHex } from "ethers";

/** Base58 version bytes per LBC network: [pay-to-pubkey-hash, pay-to-script-hash]. */
const VERSIONS = { mainnet: [0x55, 0x7a], testnet: [111, 196], regtest: [111, 196] };

/** Same bound as the functions (src/functions/src/lib/redirect.ts). */
export const MAX_LBC_ADDRESS_LENGTH = 90;

/**
 * Why `value` cannot be paid on `network`, or null when it can. Checks the
 * base58check checksum and the version byte, the same as the functions do before
 * a payout, so a typo is caught before the burn and not after it.
 */
export function lbcAddressError(value, network = "mainnet") {
  const text = String(value ?? "").trim();
  if (!text) return "Enter an LBC address";
  if (text.length > MAX_LBC_ADDRESS_LENGTH || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(text))
    return "This is not an LBC address";
  let bytes;
  try {
    // 1 version byte + 20 hash bytes + 4 checksum bytes.
    bytes = getBytes(toBeHex(decodeBase58(text), 25));
  } catch {
    return "This is not an LBC address: wrong length";
  }
  const checksum = getBytes(sha256(sha256(bytes.slice(0, 21)))).slice(0, 4);
  if (!checksum.every((byte, i) => byte === bytes[21 + i]))
    return "This address has a typo: its checksum does not match";
  const versions = VERSIONS[network] ?? VERSIONS.mainnet;
  if (!versions.includes(bytes[0])) return "This address is for another network or coin";
  return null;
}

/** Mirrors payoutRedirectMessage in src/functions/src/lib/redirect.ts; the two must match exactly. */
export function payoutRedirectMessage({ chainId, bridgeAddress, burnTxid, unwrapId, lbcAddress }) {
  return [
    "lbry.exchange unwrap payout address",
    `Burn: ${burnTxid.toLowerCase()}`,
    `Unwrap id: ${unwrapId}`,
    `Pay LBC to: ${lbcAddress}`,
    `Bridge: ${getAddress(bridgeAddress)}`,
    `Chain: ${chainId}`,
  ].join("\n");
}
