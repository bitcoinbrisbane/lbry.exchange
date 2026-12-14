/**
 * npm run probe:unspent -- [lbc address ...]
 *
 * Checks, hub by hub, that `blockchain.address.listunspent` names exactly the
 * coins the bridge derives from an address's history. Run it before setting
 * LBC_LISTUNSPENT=1, and against any hub added to LBC_HUBS. An address with
 * spends as well as deposits is the useful test; with none given, the
 * production treasury is used on mainnet.
 *
 * Reads LBC_NETWORK and LBC_HUBS like the functions do. Exits 1 if any hub
 * disagrees or cannot answer.
 */
import { LbcChain } from "../lib/chain.js";
import { parseHubs } from "../lib/config.js";
import { BridgeHub } from "../lib/hub.js";
import { NETWORKS, type NetworkName } from "../lib/lbc/networks.js";
import { nodeLineTransport } from "../lib/lbc/node/index.js";

const MAINNET_TREASURY = "bU3qvW4ecNWnnjpZffgGZKBYWaUfGwYP3n";

const network = NETWORKS[(process.env.LBC_NETWORK?.trim() || "mainnet") as NetworkName];
if (!network) throw new Error(`LBC_NETWORK must be one of ${Object.keys(NETWORKS).join(", ")}`);
const addresses = process.argv.slice(2);
if (addresses.length === 0 && network.name === "mainnet") addresses.push(MAINNET_TREASURY);
if (addresses.length === 0) throw new Error("Give at least one LBC address to check");

const timeout = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms))]);

let failed = false;
for (const server of parseHubs(process.env.LBC_HUBS, network)) {
  const name = `${server.host}:${server.port}`;
  const hub = new BridgeHub({
    servers: [server],
    network,
    clientName: "lbry.exchange probe",
    transportFactory: (endpoint) => nodeLineTransport(endpoint, { connectTimeoutMs: 5_000 }),
    connectTimeoutMs: 5_000,
    requestTimeoutMs: 30_000,
  });
  try {
    await timeout(hub.start(), 10_000, "no answer in 10s");
    const version = hub.getStatus().serverVersion ?? "unknown version";
    const chain = new LbcChain({ lbcNetwork: network }, hub);
    for (const address of addresses) {
      const key = (u: { txid: string; vout: number; value: bigint }) => `${u.txid}:${u.vout} ${u.value}`;
      const history = (await chain.getUtxos(address)).map(key).sort();
      const listed = (await hub.listUnspent(address)).map(key).sort();
      const missing = history.filter((k) => !listed.includes(k));
      const extra = listed.filter((k) => !history.includes(k));
      if (missing.length === 0 && extra.length === 0) {
        console.log(`ok        ${name} (${version})  ${address}  ${listed.length} coins`);
        continue;
      }
      failed = true;
      console.log(`MISMATCH  ${name} (${version})  ${address}`);
      for (const k of missing) console.log(`            in history, not listed: ${k}`);
      for (const k of extra) console.log(`            listed, not in history: ${k}`);
    }
  } catch (err) {
    failed = true;
    console.log(`FAILED    ${name}  ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await hub.stop();
  }
}
process.exit(failed ? 1 : 0);
