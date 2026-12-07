import { describe, expect, it } from "vitest";
import { fetchImageUrl } from "../src/imageurl";
import { InputError } from "../src/goals";

const ok = (type = "image/jpeg", body = new Uint8Array([1, 2, 3])) => async () =>
  new Response(body, { status: 200, headers: { "content-type": type } });

describe("fetchImageUrl", () => {
  it("downloads a Discord attachment without following redirects", async () => {
    let seen: RequestInit | undefined;
    const img = await fetchImageUrl("https://media.discordapp.net/attachments/1/2/a.jpg?ex=1&width=800&format=jpeg", async (_u, init) => {
      seen = init;
      return ok()();
    });
    expect(img.mediaType).toBe("image/jpeg");
    expect(img.bytes.byteLength).toBe(3);
    expect(seen?.redirect).toBe("manual");
  });

  it.each([
    "http://cdn.discordapp.com/a.jpg",
    "https://evil.example/a.jpg",
    "https://cdn.discordapp.com.evil.example/a.jpg",
    "https://cdn.discordapp.com:8443/a.jpg",
    "https://user@cdn.discordapp.com/a.jpg",
    "not a url",
  ])("refuses %s without fetching", async (url) => {
    let fetched = false;
    await expect(fetchImageUrl(url, async () => { fetched = true; return ok()(); })).rejects.toBeInstanceOf(InputError);
    expect(fetched).toBe(false);
  });

  it("falls back from the media proxy to the CDN, keeping only the signature", async () => {
    const urls: string[] = [];
    const img = await fetchImageUrl("https://media.discordapp.net/attachments/1/2/a.jpg?ex=e&is=i&hm=h&width=800&height=600&format=jpeg", async (u) => {
      urls.push(String(u));
      return urls.length === 1 ? new Response("no", { status: 403 }) : ok()();
    });
    expect(img.mediaType).toBe("image/jpeg");
    expect(urls[1]).toBe("https://cdn.discordapp.com/attachments/1/2/a.jpg?ex=e&is=i&hm=h");
  });

  it("refuses redirects, errors, non-images and big photos", async () => {
    const u = "https://cdn.discordapp.com/attachments/1/2/a.jpg";
    await expect(fetchImageUrl(u, async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }))).rejects.toThrow(/302/);
    await expect(fetchImageUrl(u, async () => new Response("x", { status: 404 }))).rejects.toThrow(/expired/);
    await expect(fetchImageUrl(u, ok("text/html"))).rejects.toThrow(/Unsupported/);
    await expect(fetchImageUrl(u, ok("image/png", new Uint8Array(5 * 1024 * 1024 + 1)))).rejects.toThrow(/5 MB/);
  });
});
