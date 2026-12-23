import {
  Contract,
  FetchRequest,
  Interface,
  JsonRpcProvider,
  Wallet,
  getAddress,
  getBytes,
  solidityPackedKeccak256,
  type JsonRpcPayload,
  type JsonRpcResult,
  type Log,
  type TransactionReceipt,
} from "ethers";
import type { BridgeEnv } from "./config.js";
import { HttpError } from "./http.js";
import { normalizeEthTxid } from "./marker.js";

/** The slice of contracts/Bridge.sol the functions use. */
export const BRIDGE_ABI = [
  "function signer() view returns (address)",
  "function token() view returns (address)",
  "function processed(bytes32 lbcTxid) view returns (bool)",
  "function unwrapCount() view returns (uint256)",
  "function wrapMessageHash(address to, uint256 amount, bytes32 lbcTxid) view returns (bytes32)",
  "function wrap(address to, uint256 amount, bytes32 lbcTxid, bytes signature)",
  "function unwrap(uint256 amount, string lbcAddress)",
  "event Wrapped(address indexed to, uint256 amount, bytes32 indexed lbcTxid)",
  "event Unwrap(uint256 indexed id, address indexed from, uint256 amount, string lbcAddress)",
];

const bridgeInterface = new Interface(BRIDGE_ABI);

/** An Ethereum node that did not answer in time. Nothing was changed, so the caller can simply retry. */
export class RpcTimeoutError extends HttpError {
  constructor(timeoutMs: number) {
    super(503, "The Ethereum node did not respond in time. Nothing was lost; try again in a minute.");
    this.name = "RpcTimeoutError";
    console.error(`Ethereum RPC gave no answer within ${timeoutMs}ms`);
  }
}

/** eth_getLogs over thousands of blocks is slower than a single call, so the event scan waits longer. */
const LOGS_TIMEOUT_MS = 15_000;

/**
 * A JSON-RPC provider whose every request has a deadline. ethers waits five
 * minutes by default, far past any function's limit, so a node that stops
 * answering would otherwise end the function at the platform timeout with no
 * log line and no useful reply.
 */
class DeadlineProvider extends JsonRpcProvider {
  readonly #timeoutMs: number;

  constructor(url: string, chainId: number, timeoutMs: number) {
    const request = new FetchRequest(url);
    request.timeout = timeoutMs;
    // ethers retries a throttled (429) request up to 12 times with growing waits; the deadline below
    // bounds the total, this just stops it hammering a node that is already refusing.
    request.setThrottleParams({ maxAttempts: 3 });
    // A static network skips the eth_chainId round trip and pins the expected chain.
    super(request, chainId, { staticNetwork: true });
    this.#timeoutMs = timeoutMs;
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new RpcTimeoutError(this.#timeoutMs)), this.#timeoutMs);
    });
    try {
      return await Promise.race([super._send(payload), deadline]);
    } catch (err) {
      // ethers' own socket timeout can fire first; report both the same way.
      if (!(err instanceof RpcTimeoutError) && (err as { code?: string }).code === "TIMEOUT")
        throw new RpcTimeoutError(this.#timeoutMs);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function provider(env: BridgeEnv, url = env.ethRpcUrl, timeoutMs = env.ethRpcTimeoutMs): JsonRpcProvider {
  return new DeadlineProvider(url, env.chainId, timeoutMs);
}

export function bridgeContract(env: BridgeEnv, rpc = provider(env)): Contract {
  return new Contract(env.bridgeAddress, BRIDGE_ABI, rpc);
}

/** Bridge.processed(lbcTxid): whether a deposit has already been minted. */
export async function isProcessed(
  env: BridgeEnv,
  lbcTxidBytes32: string,
  contract = bridgeContract(env),
): Promise<boolean> {
  return Boolean(await contract.getFunction("processed").staticCall(lbcTxidBytes32));
}

/** Bridge.signer(): the key whose approvals the contract accepts. */
export async function onChainSigner(env: BridgeEnv, contract = bridgeContract(env)): Promise<string> {
  return String(await contract.getFunction("signer").staticCall());
}

/** An LBC transaction id (display hex) as the bytes32 the contract keys on. */
export function lbcTxidToBytes32(txid: string): string {
  const hex = txid.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("LBC txid must be 64 hex characters");
  return `0x${hex}`;
}

export interface WrapApprovalInput {
  chainId: number;
  bridgeAddress: string;
  to: string;
  amount: bigint;
  /** bytes32, 0x-prefixed. */
  lbcTxid: string;
}

/** Reproduces Bridge.wrapMessageHash: keccak256(abi.encodePacked(chainid, bridge, to, amount, lbcTxid)). */
export function wrapMessageHash(input: WrapApprovalInput): string {
  return solidityPackedKeccak256(
    ["uint256", "address", "address", "uint256", "bytes32"],
    [input.chainId, input.bridgeAddress, input.to, input.amount, input.lbcTxid],
  );
}

/** EIP-191 personal-sign of the wrap hash, as Bridge.wrap verifies with toEthSignedMessageHash. */
export async function signWrapApproval(
  signerKey: string,
  input: WrapApprovalInput,
): Promise<{ signature: string; signer: string }> {
  const wallet = new Wallet(signerKey);
  const signature = await wallet.signMessage(getBytes(wrapMessageHash(input)));
  return { signature, signer: wallet.address };
}

export interface DepositAddressInput {
  chainId: number;
  bridgeAddress: string;
  ethAddress: string;
  depositAddress: string;
}

/**
 * The statement the signer makes when handing out a deposit address. Plain
 * text, so any wallet or Etherscan's "verify signature" can check it; the Wrap
 * page rebuilds it from what it already knows and only shows the address when
 * the signature recovers to Bridge.signer(). A tampered API response or a
 * look-alike site cannot produce one for an address of its own.
 */
export function depositAddressMessage(input: DepositAddressInput): string {
  return [
    "lbry.exchange deposit address",
    `LBC address: ${input.depositAddress}`,
    `Mints wLBC to: ${getAddress(input.ethAddress)}`,
    `Bridge: ${getAddress(input.bridgeAddress)}`,
    `Chain: ${input.chainId}`,
  ].join("\n");
}

/** EIP-191 personal-sign of depositAddressMessage. */
export async function signDepositAddress(
  signerKey: string,
  input: DepositAddressInput,
): Promise<{ message: string; signature: string; signer: string }> {
  const wallet = new Wallet(signerKey);
  const message = depositAddressMessage(input);
  return { message, signature: await wallet.signMessage(message), signer: wallet.address };
}

export interface UnwrapEvent {
  id: bigint;
  from: string;
  /** wLBC burned, 8 decimals, so also the dewies to pay out. */
  amount: bigint;
  lbcAddress: string;
  logIndex: number;
}

export type BurnLookup =
  | { found: false }
  | { found: true; reverted: true; blockNumber: number }
  | { found: true; reverted: false; blockNumber: number; confirmations: number; events: UnwrapEvent[] };

/** The Unwrap events a burn transaction emitted from the bridge, with its confirmation depth. */
export async function lookupBurn(env: BridgeEnv, burnTxid: string, rpc = provider(env)): Promise<BurnLookup> {
  const hash = normalizeEthTxid(burnTxid);
  const [receipt, head] = await Promise.all([rpc.getTransactionReceipt(hash), rpc.getBlockNumber()]);
  if (!receipt) return { found: false };
  if (receipt.status !== 1) return { found: true, reverted: true, blockNumber: receipt.blockNumber };
  return {
    found: true,
    reverted: false,
    blockNumber: receipt.blockNumber,
    confirmations: head - receipt.blockNumber + 1,
    events: unwrapEvents(receipt, env.bridgeAddress),
  };
}

export function unwrapEvents(receipt: Pick<TransactionReceipt, "logs">, bridgeAddress: string): UnwrapEvent[] {
  const bridge = bridgeAddress.toLowerCase();
  const events: UnwrapEvent[] = [];
  for (const log of receipt.logs as readonly Log[]) {
    if (log.address.toLowerCase() !== bridge) continue;
    let parsed;
    try {
      parsed = bridgeInterface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      continue;
    }
    if (!parsed || parsed.name !== "Unwrap") continue;
    events.push({
      id: BigInt(parsed.args.id),
      from: String(parsed.args.from),
      amount: BigInt(parsed.args.amount),
      lbcAddress: String(parsed.args.lbcAddress),
      logIndex: log.index,
    });
  }
  return events;
}

const TOKEN_ABI = ["function totalSupply() view returns (uint256)"];

/** wLBC in circulation (8 decimals, so also dewies of LBC owed). */
export async function tokenSupply(env: BridgeEnv, rpc = provider(env), blockTag?: number): Promise<bigint> {
  const token = new Contract(env.tokenAddress, TOKEN_ABI, rpc);
  return BigInt(await token.getFunction("totalSupply").staticCall({ blockTag }));
}

/** Public RPCs cap eth_getLogs ranges; 9,000 blocks stays under the common 10,000 limit. */
const LOG_SPAN = 9_000;
/**
 * Load-balanced public RPCs can answer eth_blockNumber from one node and
 * eth_getLogs from another a block or two behind, which rejects the range.
 * Scanning a few blocks short of the head keeps every node in range.
 */
const HEAD_LAG = 3;

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (i >= attempts || !/beyond current head|header not found|unknown block/i.test(text)) throw err;
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

/**
 * A later scan re-reads this many blocks before where the last one stopped, so
 * a Wrapped event that a reorg moved into an already-scanned block is still seen.
 */
const REORG_OVERLAP = 64;

/** Where a Wrapped event scan got to, so the next one can continue from there. */
export interface RecipientScan {
  chainId: number;
  bridge: string;
  /** Last block scanned. */
  toBlock: number;
  recipients: string[];
}

/**
 * Every Ethereum address that has ever been minted wLBC, from the Bridge's
 * Wrapped events. Each one owns a deposit address, so this enumerates the
 * deposit side of the reserves.
 *
 * Given an earlier scan of the same Bridge, only blocks after it (less a reorg
 * overlap) are read and its recipients are kept. A recipient is never dropped:
 * one whose event was reorged away only costs a scan of an unused address.
 */
export async function wrappedRecipients(
  env: BridgeEnv,
  rpc = provider(env, env.ethLogsRpcUrl, Math.max(env.ethRpcTimeoutMs, LOGS_TIMEOUT_MS)),
  since?: RecipientScan,
): Promise<RecipientScan> {
  const topic = bridgeInterface.getEvent("Wrapped")!.topicHash;
  const toBlock = (await rpc.getBlockNumber()) - HEAD_LAG;
  const resume =
    since && since.chainId === env.chainId && since.bridge.toLowerCase() === env.bridgeAddress.toLowerCase();
  const recipients = new Set<string>(resume ? since.recipients : []);
  const start = resume ? Math.max(env.bridgeDeployBlock, since.toBlock + 1 - REORG_OVERLAP) : env.bridgeDeployBlock;
  for (let from = start; from <= toBlock; from += LOG_SPAN) {
    const logs = await withRetry(() =>
      rpc.getLogs({
        address: env.bridgeAddress,
        topics: [topic],
        fromBlock: from,
        toBlock: Math.min(from + LOG_SPAN - 1, toBlock),
      }),
    );
    for (const log of logs) {
      const parsed = bridgeInterface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed) recipients.add(String(parsed.args.to));
    }
  }
  return { chainId: env.chainId, bridge: env.bridgeAddress, toBlock, recipients: [...recipients] };
}
