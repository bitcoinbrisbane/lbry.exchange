// Bundles and runs src/tools/probe-unspent.ts: compares each hub's listunspent
// with the coins derived from history. See that file for usage.
import { build } from "esbuild";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = await mkdtemp(join(tmpdir(), "probe-unspent-"));
const outfile = join(dir, "probe.mjs");
// The probe ends with process.exit, so the bundle is removed on the way out.
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
await build({
  entryPoints: ["src/tools/probe-unspent.ts"],
  outfile,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  logLevel: "warning",
});
await import(pathToFileURL(outfile).href);
