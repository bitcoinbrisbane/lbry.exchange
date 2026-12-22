import { describe, expect, it, vi } from "vitest";
import { loadSpaces, signS3, spacesStore } from "../src/lib/store.js";

const SPACES = {
  SPACES_ENDPOINT: "https://syd1.digitaloceanspaces.com",
  SPACES_BUCKET: "lbc-reserves",
  SPACES_KEY: "key",
  SPACES_SECRET: "secret",
};

describe("S3 request signing", () => {
  // "GET Object" example from the AWS Signature Version 4 documentation for S3.
  it("reproduces the AWS documentation's GET Object signature", () => {
    const headers = signS3({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      accessKey: "AKIAIOSFODNN7EXAMPLE",
      secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      now: new Date("2013-05-24T00:00:00Z"),
      headers: { Range: "bytes=0-9" },
    });
    expect(headers.Authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(headers).not.toHaveProperty("host");
  });

  // "PUT Object" example from the same page: a body, and a key that needs encoding.
  it("reproduces the AWS documentation's PUT Object signature", () => {
    const headers = signS3({
      method: "PUT",
      url: "https://examplebucket.s3.amazonaws.com/test$file.text",
      body: "Welcome to Amazon S3.",
      accessKey: "AKIAIOSFODNN7EXAMPLE",
      secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      now: new Date("2013-05-24T00:00:00Z"),
      headers: { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
    });
    expect(headers.Authorization).toContain(
      "Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    );
  });
});

describe("Spaces configuration", () => {
  it("is absent when nothing is set, so reserves are computed on request", () => {
    expect(loadSpaces({})).toBeUndefined();
    expect(loadSpaces({ SPACES_ENDPOINT: " " })).toBeUndefined();
  });

  it("applies defaults", () => {
    expect(loadSpaces(SPACES)).toEqual({
      endpoint: "https://syd1.digitaloceanspaces.com",
      bucket: "lbc-reserves",
      accessKey: "key",
      secret: "secret",
      region: "us-east-1",
      object: "reserves.json",
    });
  });

  it("rejects a partial or insecure configuration", () => {
    expect(() => loadSpaces({ ...SPACES, SPACES_SECRET: "" })).toThrow(/SPACES_SECRET/);
    expect(() => loadSpaces({ ...SPACES, SPACES_ENDPOINT: "http://syd1.digitaloceanspaces.com" })).toThrow(/https/);
    expect(() => loadSpaces({ ...SPACES, SPACES_ENDPOINT: "syd1" })).toThrow(/URL/);
  });
});

describe("Spaces store", () => {
  const config = loadSpaces(SPACES)!;

  it("reads the object from the bucket's own host, signed", async () => {
    const fetcher = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await spacesStore(config, fetcher as unknown as typeof fetch).get()).toBe("{}");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://lbc-reserves.syd1.digitaloceanspaces.com/reserves.json");
    expect((init.headers as Record<string, string>).Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=key\//);
  });

  it("treats a missing object as nothing stored, and other failures as errors", async () => {
    const missing = vi.fn(async () => new Response("", { status: 404 }));
    expect(await spacesStore(config, missing as unknown as typeof fetch).get()).toBeNull();
    const denied = vi.fn(async () => new Response("", { status: 403 }));
    await expect(spacesStore(config, denied as unknown as typeof fetch).get()).rejects.toThrow(/403/);
    await expect(spacesStore(config, denied as unknown as typeof fetch).put("{}")).rejects.toThrow(/403/);
  });

  it("writes the body as JSON", async () => {
    const fetcher = vi.fn(async () => new Response("", { status: 200 }));
    await spacesStore(config, fetcher as unknown as typeof fetch).put('{"a":1}');
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("PUT");
    expect(init.body).toBe('{"a":1}');
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });
});
