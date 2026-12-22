/**
 * GET .../bridge/reserves — proof of reserves (see lib/reserves.ts).
 *
 * Serves the snapshot the scheduled `snapshot` function stores, so the reply
 * does not wait on either chain; `asOf` says what moment it describes. With no
 * store configured, or before the first snapshot exists, it is computed here.
 */
import { loadEnv, requireMnemonic } from "../lib/config.js";
import { Custody } from "../lib/custody.js";
import { handle } from "../lib/http.js";
import { buildReserves, readSnapshot } from "../lib/reserves.js";
import { loadSpaces, spacesStore } from "../lib/store.js";

export const main = handle(["GET"], async () => {
  const env = loadEnv();
  const spaces = loadSpaces();

  if (spaces) {
    try {
      const snapshot = await readSnapshot(spacesStore(spaces), env);
      if (snapshot) return snapshot.reply;
      console.warn("No usable reserves snapshot stored yet; computing live");
    } catch (err) {
      console.error(`Reading the reserves snapshot failed; computing live: ${err instanceof Error ? err.message : err}`);
    }
  }

  const custody = new Custody(requireMnemonic(), env.lbcNetwork);
  return (await buildReserves(env, custody)).reply;
});
