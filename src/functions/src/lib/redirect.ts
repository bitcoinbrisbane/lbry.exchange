import { getAddress, verifyMessage } from "ethers";
import { addressToScript, type AddressParams } from "./lbc/address.js";

/**
 * Bridge.unwrap takes any non-empty string as the destination, so the address in
 * an Unwrap event is untrusted input of any length. The longest real address (a
 * bech32 P2WSH or P2TR) is well under this; anything longer is refused before it
 * reaches the base58 decoder.
 */
export const MAX_LBC_ADDRESS_LENGTH = 90;

/** The output script paying `address`, or throws a user-readable error. */
export function payoutScript(address: string, network: AddressParams): Uint8Array {
  if (address.length > MAX_LBC_ADDRESS_LENGTH) throw new Error("Address is too long");
  return addressToScript(address, network);
}

export interface PayoutRedirectInput {
  chainId: number;
  bridgeAddress: string;
  /** 0x-prefixed, lower-case hash of the burn transaction. */
  burnTxid: string;
  unwrapId: bigint;
  /** The corrected LBC address to pay. */
  lbcAddress: string;
}

/**
 * What the burner signs to name a new destination for a burn whose on-chain
 * address cannot be paid. Plain text, so the wallet shows exactly what is being
 * agreed to, and tied to one burn, one unwrap id, one bridge and one chain so it
 * cannot be replayed anywhere else.
 */
export function payoutRedirectMessage(input: PayoutRedirectInput): string {
  return [
    "lbry.exchange unwrap payout address",
    `Burn: ${input.burnTxid.toLowerCase()}`,
    `Unwrap id: ${input.unwrapId}`,
    `Pay LBC to: ${input.lbcAddress}`,
    `Bridge: ${getAddress(input.bridgeAddress)}`,
    `Chain: ${input.chainId}`,
  ].join("\n");
}

/** Whether `signature` is an EIP-191 personal-sign of the redirect message by `burner`. */
export function isPayoutRedirectSignedBy(burner: string, input: PayoutRedirectInput, signature: string): boolean {
  try {
    return verifyMessage(payoutRedirectMessage(input), signature) === getAddress(burner);
  } catch {
    // Malformed signature: same outcome as a wrong one.
    return false;
  }
}
