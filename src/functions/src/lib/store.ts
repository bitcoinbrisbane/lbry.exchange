/**
 * Where the reserves snapshot is kept between runs: one private JSON object in
 * a DigitalOcean Spaces bucket, read and written over the S3 API.
 *
 * Only GET and PUT of that one object are needed, so requests are signed here
 * (AWS Signature Version 4) rather than through an SDK.
 */
import { createHash, createHmac } from "node:crypto";
import { ConfigError } from "./config.js";

/** A single stored document. `get` resolves to null when nothing has been stored yet. */
export interface SnapshotStore {
  get(): Promise<string | null>;
  put(body: string): Promise<void>;
}

export interface SpacesConfig {
  /** Regional endpoint, e.g. https://syd1.digitaloceanspaces.com */
  endpoint: string;
  bucket: string;
  accessKey: string;
  secret: string;
  /** Region in the signature's credential scope. Spaces accepts us-east-1 for every datacentre. */
  region: string;
  /** Object key the snapshot is stored under. */
  object: string;
}

type Env = Record<string, string | undefined>;

const SPACES_KEYS = ["SPACES_ENDPOINT", "SPACES_BUCKET", "SPACES_KEY", "SPACES_SECRET"] as const;

/**
 * Spaces settings from the environment, or undefined when none are set (local
 * development, where reserves are computed on request). Setting only some of
 * them is a mistake worth reporting rather than silently running uncached.
 */
export function loadSpaces(env: Env = process.env): SpacesConfig | undefined {
  const values = SPACES_KEYS.map((key) => env[key]?.trim() ?? "");
  if (values.every((v) => !v)) return undefined;
  const missing = SPACES_KEYS.filter((_, i) => !values[i]);
  if (missing.length) throw new ConfigError(`${missing.join(", ")} must be set along with the other SPACES_ variables`);
  const [endpoint, bucket, accessKey, secret] = values as [string, string, string, string];
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ConfigError("SPACES_ENDPOINT is not a URL");
  }
  if (url.protocol !== "https:") throw new ConfigError("SPACES_ENDPOINT must be https");
  return {
    endpoint: url.origin,
    bucket,
    accessKey,
    secret,
    region: env.SPACES_REGION?.trim() || "us-east-1",
    object: env.SPACES_OBJECT?.trim() || "reserves.json",
  };
}

const sha256Hex = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986 encoding of a path, segment by segment, as S3 expects it (encoded once). */
function canonicalPath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) =>
      encodeURIComponent(decodeURIComponent(segment)).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
}

export interface SignInput {
  method: string;
  url: string;
  body?: string;
  accessKey: string;
  secret: string;
  region: string;
  now?: Date;
  /** Extra headers to send and sign. */
  headers?: Record<string, string>;
}

/** Headers for an S3 request signed with AWS Signature Version 4, including Authorization. */
export function signS3(input: SignInput): Record<string, string> {
  const url = new URL(input.url);
  const amzDate = (input.now ?? new Date()).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(input.body ?? "");

  const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  for (const [name, value] of Object.entries(input.headers ?? {})) headers[name.toLowerCase()] = value.trim();

  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const query = [...url.searchParams]
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .sort()
    .join("&");
  const canonicalRequest = [
    input.method,
    canonicalPath(url.pathname),
    query,
    ...names.map((name) => `${name}:${headers[name]}`),
    "",
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${date}/${input.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.secret}`, date), input.region), "s3"), "aws4_request");
  const signature = hmac(signingKey, stringToSign).toString("hex");

  // fetch sets Host itself; everything else is sent as signed.
  const { host: _host, ...sent } = headers;
  return {
    ...sent,
    Authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** A store request that takes longer than this has failed; callers fall back or retry on the next run. */
const REQUEST_TIMEOUT_MS = 10_000;

export function spacesStore(config: SpacesConfig, fetcher: typeof fetch = fetch): SnapshotStore {
  // Virtual-hosted style: https://<bucket>.<region>.digitaloceanspaces.com/<object>
  const endpoint = new URL(config.endpoint);
  const url = `${endpoint.protocol}//${config.bucket}.${endpoint.host}/${config.object}`;
  const sign = (method: string, body?: string, headers?: Record<string, string>) =>
    signS3({ method, url, body, headers, accessKey: config.accessKey, secret: config.secret, region: config.region });

  return {
    async get() {
      const res = await fetcher(url, { headers: sign("GET"), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Snapshot store GET failed with ${res.status}`);
      return res.text();
    },
    async put(body) {
      const res = await fetcher(url, {
        method: "PUT",
        headers: sign("PUT", body, { "content-type": "application/json" }),
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Snapshot store PUT failed with ${res.status}`);
    },
  };
}
