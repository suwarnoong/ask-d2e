export interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private?: string;
  thumb_1024?: string;
}

export interface ImageInput {
  media_type: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  data: string;
}

export interface LoadedImages {
  images: ImageInput[];
  failed: number;
}

const SUPPORTED = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const MAX_IMAGES = 6;
// The Messages API rejects images over 5 MB; base64 adds a third, so cap the raw bytes.
export const MAX_IMAGE_BYTES = 3_750_000;

export function imageFiles(files: SlackFile[] | undefined): SlackFile[] {
  return (files ?? []).filter((f) => (f.mimetype ?? "").startsWith("image/"));
}

type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<Response>;

// Slack serves file URLs only to a token with files:read; without it the response is an HTML
// login page, so the content type is checked rather than trusted.
async function loadOne(file: SlackFile, botToken: string, fetchImpl: Fetch): Promise<ImageInput | null> {
  const url = file.thumb_1024 ?? file.url_private;
  if (!url) return null;
  const res = await fetchImpl(url, { headers: { authorization: `Bearer ${botToken}` } });
  if (!res.ok) return null;
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  if (!SUPPORTED.has(type)) return null;
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
  return { media_type: type as ImageInput["media_type"], data: bytes.toString("base64") };
}

export async function loadSlackImages(
  files: SlackFile[] | undefined,
  botToken: string,
  fetchImpl: Fetch = fetch,
): Promise<LoadedImages> {
  const candidates = imageFiles(files);
  const images: ImageInput[] = [];
  let failed = Math.max(0, candidates.length - MAX_IMAGES);
  for (const file of candidates.slice(0, MAX_IMAGES)) {
    const image = await loadOne(file, botToken, fetchImpl).catch(() => null);
    if (image) images.push(image);
    else failed++;
  }
  if (failed > 0) console.log(`slack-images: loaded ${images.length}, could not load ${failed}`);
  return { images, failed };
}
