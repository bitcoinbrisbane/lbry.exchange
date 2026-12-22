import { buildReservesTree } from "../src/lib/merkle.js";

/** Rebuilds the Merkle root from a reserves reply the way a reader of the endpoint would. */
export function computeRootFromReply(reply: Record<string, unknown>): string {
  const { leaves } = reply.merkle as { leaves: { lbcAddress: string; balance: string }[] };
  const { lbcHeight } = reply.asOf as { lbcHeight: number };
  return buildReservesTree(
    leaves.map((l) => ({ lbcAddress: l.lbcAddress, balance: BigInt(l.balance) })),
    lbcHeight,
  ).root;
}
