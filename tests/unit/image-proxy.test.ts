import { describe, expect, it } from "vitest";

import { fetchRemoteImage, ImageProxyError } from "@/server/services/image-proxy.service";

const publicLookup = () => Promise.resolve([{ address: "1.1.1.1", family: 4 }]);
const privateLookup = () => Promise.resolve([{ address: "10.0.0.5", family: 4 }]);

function imageResponse(contentType = "image/png", bytes = [1, 2, 3]): Response {
  return new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } });
}

describe("image proxy fetcher", () => {
  it("fetches an allowed raster image", async () => {
    const result = await fetchRemoteImage("https://images.example/pixel.png", {
      lookup: publicLookup,
      fetchImpl: () => Promise.resolve(imageResponse()),
    });
    expect([...result.bytes]).toEqual([1, 2, 3]);
    expect(result.contentType).toBe("image/png");
  });

  it("blocks a host that resolves to a private address", async () => {
    await expect(
      fetchRemoteImage("https://images.example/pixel.png", {
        lookup: privateLookup,
        fetchImpl: () => Promise.resolve(imageResponse()),
      }),
    ).rejects.toBeInstanceOf(ImageProxyError);
  });

  it("blocks a redirect to a private address", async () => {
    await expect(
      fetchRemoteImage("https://images.example/pixel.png", {
        lookup: publicLookup,
        fetchImpl: () =>
          Promise.resolve(
            new Response(null, {
              status: 302,
              headers: { location: "http://127.0.0.1/secret" },
            }),
          ),
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("rejects non-image content, including SVG", async () => {
    await expect(
      fetchRemoteImage("https://images.example/pixel.svg", {
        lookup: publicLookup,
        fetchImpl: () => Promise.resolve(imageResponse("image/svg+xml")),
      }),
    ).rejects.toMatchObject({ status: 415 });
  });

  it("maps a timeout and an upstream failure to a gateway error", async () => {
    const timeout = new Error("timeout");
    timeout.name = "TimeoutError";
    await expect(
      fetchRemoteImage("https://images.example/pixel.png", {
        lookup: publicLookup,
        fetchImpl: () => Promise.reject(timeout),
      }),
    ).rejects.toMatchObject({ status: 504 });

    await expect(
      fetchRemoteImage("https://images.example/pixel.png", {
        lookup: publicLookup,
        fetchImpl: () => Promise.resolve(new Response(null, { status: 404 })),
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("rejects a redirect without a location", async () => {
    await expect(
      fetchRemoteImage("https://images.example/pixel.png", {
        lookup: publicLookup,
        fetchImpl: () => Promise.resolve(new Response(null, { status: 302 })),
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("rejects a declared body above the size cap", async () => {
    await expect(
      fetchRemoteImage("https://images.example/huge.png", {
        lookup: publicLookup,
        fetchImpl: () =>
          Promise.resolve(
            new Response(new Uint8Array(1), {
              headers: {
                "content-type": "image/png",
                "content-length": String(50 * 1024 * 1024),
              },
            }),
          ),
      }),
    ).rejects.toMatchObject({ status: 413 });
  });
});
