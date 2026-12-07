// Photos by URL for MCP's log_meal, so an agent (oog on Discord) can pass an attachment link instead of base64.
// Only Discord's attachment hosts are fetched: this Worker must not become a fetcher of arbitrary URLs.
import { type ImageType, isImageType, MAX_IMAGE_BYTES } from "./estimate";
import { InputError } from "./goals";

export const IMAGE_HOSTS = ["cdn.discordapp.com", "media.discordapp.net"];

export async function fetchImageUrl(raw: string, fetcher: typeof fetch = fetch): Promise<{ bytes: ArrayBuffer; mediaType: ImageType }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InputError("image_url is not a URL");
  }
  if (url.protocol !== "https:" || !IMAGE_HOSTS.includes(url.hostname) || url.port || url.username || url.password) {
    throw new InputError(`image_url must be an https link on ${IMAGE_HOSTS.join(" or ")}`);
  }
  // No redirects: a redirect could leave the allowed hosts.
  let res = await fetcher(url.toString(), { redirect: "manual" });
  if (res.status !== 200 && url.hostname === "media.discordapp.net") {
    // The media proxy refuses some requests from Workers (403); the original file on the CDN takes the
    // same signed path and ex/is/hm parameters, without the resize parameters.
    const cdn = new URL(url.pathname, "https://cdn.discordapp.com");
    for (const k of ["ex", "is", "hm"]) {
      const v = url.searchParams.get(k);
      if (v !== null) cdn.searchParams.set(k, v);
    }
    console.log(`imageurl: media proxy HTTP ${res.status}, trying the CDN`);
    res = await fetcher(cdn.toString(), { redirect: "manual" });
  }
  if (res.status !== 200) throw new InputError(`Could not download the photo (HTTP ${res.status}); the link may have expired`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) throw new InputError("Photo is larger than 5 MB");
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  if (!isImageType(type)) throw new InputError(`Unsupported photo type ${type || "(unknown)"}; use JPEG, PNG, WebP or GIF`);
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new InputError("Photo is larger than 5 MB");
  return { bytes, mediaType: type };
}
