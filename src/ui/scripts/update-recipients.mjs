// Rewrites src/config/recipients.json: every address the Bridge has minted wLBC to, from its Wrapped
// events, and the block the scan reached. The Verify page starts its own scan from this list, because
// public Ethereum nodes rarely serve logs from months back. Run it now and then (npm run recipients);
// a stale list only means the page has more recent blocks to read.
//
//   ETH_LOGS_RPC_URL=<node that serves old logs>[,<another>] npm run recipients
//
// Free public nodes drop requests now and then, so each range is retried across the nodes given.
import { writeFile } from "node:fs/promises";
import { ethers } from "ethers";

const BRIDGE = process.env.VITE_BRIDGE_ADDRESS || "0xa3A3E8304C88b017153bA5dFCCDACCB7116a185f";
const DEPLOY_BLOCK = Number(process.env.VITE_BRIDGE_DEPLOY_BLOCK || 26238305);
const RPCS = (process.env.ETH_LOGS_RPC_URL || "https://public-eth.nownodes.io,https://rpc.mevblocker.io").split(",");
const SPAN = 9_000;
const HEAD_LAG = 12;
const TOPIC = ethers.id("Wrapped(address,uint256,bytes32)");

const providers = RPCS.map((url) => new ethers.JsonRpcProvider(url.trim()));

/** Runs `fn` against each node in turn, three rounds, before giving up. */
async function anyNode(fn) {
  let failure;
  for (let round = 0; round < 3; round++) {
    for (const provider of providers) {
      try {
        return await fn(provider);
      } catch (err) {
        failure = err;
      }
    }
    await new Promise((r) => setTimeout(r, 1500 * (round + 1)));
  }
  throw new Error(`Every node failed: ${failure?.shortMessage || failure?.message || failure}`);
}

const chainId = Number((await anyNode((p) => p.getNetwork())).chainId);
const toBlock = (await anyNode((p) => p.getBlockNumber())) - HEAD_LAG;
const recipients = new Set();
let events = 0;
for (let from = DEPLOY_BLOCK; from <= toBlock; from += SPAN) {
  const filter = { address: BRIDGE, topics: [TOPIC], fromBlock: from, toBlock: Math.min(from + SPAN - 1, toBlock) };
  const logs = await anyNode((p) => p.getLogs(filter));
  events += logs.length;
  for (const log of logs) recipients.add(ethers.getAddress(ethers.dataSlice(log.topics[1], 12)));
}
for (const provider of providers) provider.destroy();

const out = { chainId, bridge: BRIDGE, toBlock, recipients: [...recipients].sort() };
await writeFile(new URL("../src/config/recipients.json", import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
console.log(`${recipients.size} recipients from ${events} Wrapped events, blocks ${DEPLOY_BLOCK}–${toBlock} on chain ${chainId}`);
