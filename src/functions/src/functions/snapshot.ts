/**
 * Scheduled, not web-accessible: rebuilds the reserves snapshot that
 * `GET reserves` serves (see lib/reserves.ts) and stores it.
 *
 * A run that fails throws, so it shows as a failed activation and the last good
 * snapshot stays in place; its `asOf.timestamp` then ages, which the Verify page
 * reports once it is too old.
 */
import { ConfigError, loadEnv, requireMnemonic } from "../lib/config.js";
import { Custody } from "../lib/custody.js";
import { refreshSnapshot } from "../lib/reserves.js";
import { loadSpaces, spacesStore } from "../lib/store.js";

export async function main(): Promise<{ ok: true; asOf: unknown; recipients: number }> {
  const env = loadEnv();
  const spaces = loadSpaces();
  if (!spaces) throw new ConfigError("SPACES_ENDPOINT, SPACES_BUCKET, SPACES_KEY and SPACES_SECRET are not set");
  const custody = new Custody(requireMnemonic(), env.lbcNetwork);

  const started = Date.now();
  const snapshot = await refreshSnapshot(spacesStore(spaces), env, custody);
  const result = { ok: true as const, asOf: snapshot.reply.asOf, recipients: snapshot.scan.recipients.length };
  console.log(`Reserves snapshot stored in ${Date.now() - started}ms`, JSON.stringify(result));
  return result;
}
