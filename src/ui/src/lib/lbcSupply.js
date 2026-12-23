// LBC issued up to a block height, from the LBRY emission schedule (GetBlockSubsidy in lbrycrd's
// validation.cpp), so the figure needs no explorer or API: the height alone decides it.

const DEWIES_PER_LBC = 100_000_000n;
const LEVEL_BLOCKS = 32; // nSubsidyLevelInterval
const STARTING_SUBSIDY = 500;

/** Total LBC ever issued by blocks 0..height, in dewies (bigint). Tops out at 1,083,202,000 LBC. */
export function lbcSupplyAt(height) {
  // Block 0 carries the 400M premine.
  let lbc = 400_000_000;
  // Blocks 1..5100 pay 1 LBC each.
  lbc += Math.max(0, Math.min(height, 5100));
  // Blocks 5101..55000 ramp up by 1 LBC every 100 blocks, from 2 to 500.
  for (let h = 5101; h <= Math.min(height, 55_000); h++) lbc += Math.ceil((h - 5000) / 100);
  // From 55001 the subsidy is 500 - r, where reduction r lasts r + 1 levels of 32 blocks.
  let start = 55_001;
  for (let r = 0; r < STARTING_SUBSIDY && start <= height; r++) {
    const blocks = LEVEL_BLOCKS * (r + 1);
    lbc += Math.min(blocks, height - start + 1) * (STARTING_SUBSIDY - r);
    start += blocks;
  }
  return BigInt(lbc) * DEWIES_PER_LBC;
}
