// Outbound calls to Discord: editing the deferred reply and downloading photos.
import { isImageType, MAX_IMAGE_BYTES, type ImageType } from "../estimate";

const API = "https://discord.com/api/v10";
const MAX_LEN = 2000;

export async function editOriginal(appId: string, token: string, content: string): Promise<void> {
  const res = await fetch(`${API}/webhooks/${appId}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: truncate(content), allowed_mentions: { parse: [] } }),
  });
  if (!res.ok) console.error("discord edit failed", res.status, await res.text());
}

export function truncate(s: string): string {
  return s.length <= MAX_LEN ? s : s.slice(0, MAX_LEN - 1) + "…";
}

// Claude scales photos to about 1.15 megapixels, so 1200 px on the long edge loses nothing, and the copy is small
// enough to keep for display (src/photos.ts). Same size the web app sends.
const TARGET_EDGE = 1200;

export interface DownloadedImage { bytes: ArrayBuffer; mediaType: ImageType }

/**
 * Download a photo attachment. Phone photos are often over 5 MB, so first ask
 * Discord's media proxy for a resized copy.
 * GUESS: relies on media.discordapp.net honouring ?width=&height= (it does today for images).
 */
export async function downloadImage(a: { url: string; proxy_url: string; width?: number; height?: number; content_type?: string }): Promise<DownloadedImage> {
  const candidates: string[] = [];
  if (a.width && a.height) {
    const scale = Math.min(1, TARGET_EDGE / Math.max(a.width, a.height));
    const u = new URL(a.proxy_url);
    u.searchParams.set("width", String(Math.round(a.width * scale)));
    u.searchParams.set("height", String(Math.round(a.height * scale)));
    u.searchParams.set("format", "jpeg");
    candidates.push(u.toString());
  }
  candidates.push(a.url);
  for (const url of candidates) {
    const res = await fetch(url);
    if (!res.ok) continue;
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength > MAX_IMAGE_BYTES) continue;
    const type = (res.headers.get("content-type") || a.content_type || "").split(";")[0];
    if (!isImageType(type)) throw new Error(`Unsupported photo type ${type || "(unknown)"}. Use JPEG, PNG, WebP or GIF.`);
    return { bytes, mediaType: type };
  }
  throw new Error("Could not download that photo, or it is larger than 5 MB.");
}

export function isImage(a: { content_type?: string; filename: string }): boolean {
  return (a.content_type ?? "").startsWith("image/") || /\.(jpe?g|png|webp|gif|heic)$/i.test(a.filename);
}
