// Proof of reserves worked out in the browser from public data alone, for when the bridge's own
// snapshot (GET reserves) is unavailable. It follows the same steps as src/functions/src/lib/reserves.ts:
//
//   1. every wLBC recipient, from the Bridge's Wrapped events            (public Ethereum node)
//   2. wLBC totalSupply at the block that scan stopped at                (public Ethereum node)
//   3. each recipient's deposit addresses, derived from the deposits xpub (no network)
//   4. which of those have history, and their balances                   (chainquery, a public LBRY index)
//
// Public Ethereum nodes rarely serve logs from months back, so the event scan does not start at the
// Bridge's deployment: it starts from the recipient list checked in at config/recipients.json
// (refresh it with `npm run recipients`) and reads only the blocks since. The scan is then remembered
// in localStorage, so a later visit reads only newer blocks still, and the last result is kept to
// show while a fresh one is worked out.
//
// Differences from the bridge's snapshot: balances are chainquery's current figures rather than the
// hubs' confirmed balances at one height, so the Merkle root here is this browser's own and is not
// expected to equal the bridge's.
import { ethers } from "ethers";
import {
  BRIDGE_ADDRESS,
  BRIDGE_DEPLOY_BLOCK,
  CHAINQUERY_URL,
  DEPOSITS_XPUB,
  ETH_LOG_RPC_URLS,
  WLBC_ADDRESS,
} from "../config/constants";
import BASELINE from "../config/recipients.json";
import { TOKEN_ABI, getReadProvider } from "./contracts";
import { computeRoot } from "./merkle";

// Mirrors src/functions/src/lib/custody.ts; the two must derive the same addresses.
const DEPOSIT_CHAIN = 2;
const CHUNK_BITS = 31n;
const CHUNK_MASK = (1n << CHUNK_BITS) - 1n;
const DEPOSIT_CHUNKS = 6;
const LEGACY = null;
/** Base58 version byte of an LBC mainnet pay-to-pubkey-hash address ("b…"). */
const LBC_P2PKH = "0x55";

// Mirrors src/functions/src/lib/eth.ts.
const LOG_SPAN = 9_000;
const HEAD_LAG = 3;
const REORG_OVERLAP = 64;
const LOG_CONCURRENCY = 4;
const WRAPPED_TOPIC = ethers.id("Wrapped(address,uint256,bytes32)");

// Mirrors src/functions/src/lib/deposits.ts.
const FIRST_WINDOW = 3;
const MAX_WINDOW = 64;

/** Addresses per chainquery request; keeps the query string well inside URL limits. */
const ADDRESS_BATCH = 40;
const CACHE_VERSION = 1;

/** The six 31-bit child indexes an Ethereum address derives to, least significant first. */
export function ethAddressChunks(ethAddress) {
  const value = BigInt(ethers.getAddress(ethAddress.trim()));
  const chunks = [];
  for (let i = 0; i < DEPOSIT_CHUNKS; i++) chunks.push(Number((value >> (CHUNK_BITS * BigInt(i))) & CHUNK_MASK));
  return chunks;
}

/** The LBC address paying to a compressed public key (0x-hex). */
export function lbcAddressFromPublicKey(publicKey) {
  const payload = ethers.concat([LBC_P2PKH, ethers.ripemd160(ethers.sha256(publicKey))]);
  const checksum = ethers.dataSlice(ethers.sha256(ethers.sha256(payload)), 0, 4);
  return ethers.encodeBase58(ethers.concat([payload, checksum]));
}

/**
 * Deposit addresses from the deposits xpub (m/44'/140'/0'): for an Ethereum address, a function from
 * index (n, or null for the legacy address) to LBC address. Public derivation only.
 */
export function depositDeriver(xpub = DEPOSITS_XPUB) {
  const chain = ethers.HDNodeWallet.fromExtendedKey(xpub).deriveChild(DEPOSIT_CHAIN);
  return (ethAddress) => {
    const user = ethAddressChunks(ethAddress).reduce((key, i) => key.deriveChild(i), chain);
    return (index) => lbcAddressFromPublicKey((index === LEGACY ? user : user.deriveChild(index)).publicKey);
  };
}

async function chainquery(sql, fetcher) {
  const res = await fetcher(`${CHAINQUERY_URL}?query=${encodeURIComponent(sql)}`);
  if (!res.ok) throw new Error(`The LBRY index answered ${res.status}`);
  const body = await res.json();
  if (!body.success) throw new Error(`The LBRY index refused the query: ${body.error || "unknown error"}`);
  return body.data;
}

/** address → balance in dewies, for the addresses chainquery has seen. An address it has not seen is unused. */
export async function seenAddresses(addresses, fetcher = fetch) {
  const seen = new Map();
  for (let i = 0; i < addresses.length; i += ADDRESS_BATCH) {
    const batch = addresses.slice(i, i + ADDRESS_BATCH);
    // Addresses are derived here, never typed, but only base58 ever goes into the query.
    for (const a of batch) if (!/^[1-9A-HJ-NP-Za-km-z]{26,40}$/.test(a)) throw new Error("Malformed LBC address");
    const rows = await chainquery(
      `select address, balance from address where address in (${batch.map((a) => `'${a}'`).join(",")})`,
      fetcher,
    );
    for (const row of rows) seen.set(row.address, ethers.parseUnits(String(row.balance), 8));
  }
  return seen;
}

/**
 * Every recipient's used deposit addresses with their balances: the legacy address if it has
 * history, then n = 0, 1, … up to the first unused. Windows of n are asked about together and
 * widen for the few users who fill one, as in scanManyDepositAddresses.
 */
export async function scanDeposits(recipients, { xpub = DEPOSITS_XPUB, fetcher = fetch } = {}) {
  const derive = depositDeriver(xpub);
  const balances = [];
  let walking = recipients.map((ethAddress) => ({ addressAt: derive(ethAddress), from: 0 }));
  for (let window = FIRST_WINDOW, first = true; walking.length > 0; window = Math.min(window * 2, MAX_WINDOW), first = false) {
    const probes = walking.map((user) => {
      const indexes = first ? [LEGACY] : [];
      for (let n = user.from; n < user.from + window; n++) indexes.push(n);
      return indexes.map((index) => ({ index, address: user.addressAt(index) }));
    });
    const seen = await seenAddresses(probes.flatMap((slots) => slots.map((s) => s.address)), fetcher);
    const unfinished = [];
    walking.forEach((user, u) => {
      let done = false;
      for (const slot of probes[u]) {
        if (done) break;
        if (seen.has(slot.address)) balances.push({ lbcAddress: slot.address, balance: seen.get(slot.address) });
        // The legacy address has no place in the sequence: unused, it is simply not a deposit.
        else if (slot.index !== LEGACY) done = true;
      }
      if (!done) unfinished.push({ ...user, from: user.from + window });
    });
    walking = unfinished;
  }
  return balances;
}

/** Whether a remembered scan is of this Bridge on this chain, and so can be continued. */
const sameBridge = (scan, chainId) =>
  Boolean(scan) && scan.chainId === chainId && scan.bridge?.toLowerCase() === BRIDGE_ADDRESS.toLowerCase();

/**
 * Every address the Bridge has minted to, from its Wrapped events. Given an earlier scan of the same
 * Bridge, only blocks after it (less a reorg overlap) are read.
 *
 * `logProviders` are tried in order for each range: the first is the page's usual node, which only
 * serves recent blocks; the rest are public nodes that still answer for older ones.
 */
export async function wrappedRecipients(provider, { chainId, since, deployBlock = BRIDGE_DEPLOY_BLOCK, logProviders = [provider] } = {}) {
  const toBlock = (await provider.getBlockNumber()) - HEAD_LAG;
  const resume = sameBridge(since, chainId);
  const recipients = new Set(resume ? since.recipients : []);
  const start = resume ? Math.max(deployBlock, since.toBlock + 1 - REORG_OVERLAP) : deployBlock;
  const ranges = [];
  for (let from = start; from <= toBlock; from += LOG_SPAN) ranges.push([from, Math.min(from + LOG_SPAN - 1, toBlock)]);
  const getLogs = async (filter) => {
    let failure;
    for (const source of logProviders) {
      try {
        return await source.getLogs(filter);
      } catch (err) {
        failure = err;
      }
    }
    throw new Error(`No Ethereum node would serve the Bridge's events: ${failure?.error?.message || failure?.shortMessage || failure}`);
  };
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const [fromBlock, to] = ranges[next++];
      const logs = await getLogs({ address: BRIDGE_ADDRESS, topics: [WRAPPED_TOPIC], fromBlock, toBlock: to });
      for (const log of logs) recipients.add(ethers.getAddress(ethers.dataSlice(log.topics[1], 12)));
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOG_CONCURRENCY, ranges.length) }, worker));
  return { chainId, bridge: BRIDGE_ADDRESS, toBlock, recipients: [...recipients] };
}

/** The later of the checked-in recipient list and this browser's remembered scan. */
function startingScan(cached, chainId) {
  const candidates = [BASELINE, cached].filter((scan) => sameBridge(scan, chainId));
  return candidates.sort((a, b) => b.toBlock - a.toBlock)[0];
}

const cacheKey = (chainId) => `lbc.reserves.v${CACHE_VERSION}:${chainId}:${BRIDGE_ADDRESS.toLowerCase()}`;
const defaultStorage = () => (typeof localStorage === "undefined" ? null : localStorage);

function readCache(key, storage) {
  try {
    const cached = JSON.parse(storage?.getItem(key) ?? "null");
    return cached && Array.isArray(cached.scan?.recipients) && Number.isInteger(cached.scan.toBlock) ? cached : null;
  } catch {
    return null;
  }
}

/** The last result this browser worked out for mainnet, to show while a fresh one loads. */
export function cachedBrowserReserves(storage = defaultStorage()) {
  return readCache(cacheKey(1), storage)?.reply ?? null;
}

/** The reserves reply, in the shape GET reserves returns, plus `source: "browser"`. */
export async function browserReserves({
  provider = getReadProvider(),
  logProviders,
  fetcher = fetch,
  storage = defaultStorage(),
} = {}) {
  if (!provider) throw new Error("No Ethereum connection to read the Bridge's events from");
  if (!DEPOSITS_XPUB) throw new Error("The deposits xpub is not configured");
  const chainId = Number((await provider.getNetwork()).chainId);
  const key = cacheKey(chainId);
  const sources = logProviders ?? [
    provider,
    ...ETH_LOG_RPC_URLS.map((url) => new ethers.JsonRpcProvider(url, chainId, { staticNetwork: true })),
  ];
  const scan = await wrappedRecipients(provider, {
    chainId,
    since: startingScan(readCache(key, storage)?.scan, chainId),
    logProviders: sources,
  });

  const token = new ethers.Contract(WLBC_ADDRESS, TOKEN_ABI, provider);
  const [supply, balances, tip] = await Promise.all([
    token.totalSupply({ blockTag: scan.toBlock }),
    scanDeposits(scan.recipients, { fetcher }),
    chainquery("select max(height) as height from block", fetcher),
  ]);
  const lbcHeight = Number(tip[0].height);
  const reserves = balances.reduce((sum, b) => sum + b.balance, 0n);
  const leaves = balances
    .map((b) => ({ lbcAddress: b.lbcAddress, balance: b.balance.toString() }))
    .sort((a, b) => (a.lbcAddress < b.lbcAddress ? -1 : a.lbcAddress > b.lbcAddress ? 1 : 0));

  const reply = {
    source: "browser",
    asOf: { lbcHeight, ethBlock: scan.toBlock, timestamp: new Date().toISOString() },
    supply: supply.toString(),
    reserves: reserves.toString(),
    backingBps: supply > 0n ? Number((reserves * 10_000n) / supply) : null,
    fullyBacked: reserves >= supply,
    merkle: {
      root: computeRoot(leaves, lbcHeight),
      leafFormat: "keccak256(abi.encodePacked(string lbcAddress, uint64 balanceDewies, uint32 lbcHeight))",
      pairing: "leaves sorted by address; parent = keccak256(left ‖ right); odd node paired with itself",
      leaves,
    },
    xpubs: {
      deposits: DEPOSITS_XPUB,
      depositsPath:
        "m/44'/140'/0'  →  /2/c0/c1/c2/c3/c4/c5/n (Ethereum address in 31-bit chunks; n = 0, 1, … up to the first unused, plus the legacy address without /n)",
    },
    contracts: { token: WLBC_ADDRESS, bridge: BRIDGE_ADDRESS, chainId },
  };
  try {
    storage?.setItem(key, JSON.stringify({ scan, reply }));
  } catch {
    // A full or disabled localStorage only costs the next visit a full scan.
  }
  return reply;
}
