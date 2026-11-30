import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSlackImages, MAX_IMAGES, MAX_IMAGE_BYTES } from "./slackImages.js";

function fakeFetch(responses: Record<string, { type: string; bytes: number; status?: number }>) {
  const seen: Array<{ url: string; auth?: string }> = [];
  const impl = async (url: string, init: { headers: Record<string, string> }) => {
    seen.push({ url, auth: init.headers.authorization });
    const r = responses[url];
    if (!r) return new Response("missing", { status: 404 });
    return new Response(new Uint8Array(r.bytes), { status: r.status ?? 200, headers: { "content-type": r.type } });
  };
  return { impl, seen };
}

test("loads image files with the bot token, preferring the 1024px thumbnail", async () => {
  const { impl, seen } = fakeFetch({ "https://t/1": { type: "image/png", bytes: 10 } });
  const result = await loadSlackImages(
    [{ mimetype: "image/png", url_private: "https://f/1", thumb_1024: "https://t/1" }],
    "xoxb-1",
    impl,
  );
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].media_type, "image/png");
  assert.equal(result.images[0].data, Buffer.alloc(10).toString("base64"));
  assert.equal(result.failed, 0);
  assert.deepEqual(seen, [{ url: "https://t/1", auth: "Bearer xoxb-1" }]);
});

test("ignores non-image files entirely", async () => {
  const { impl, seen } = fakeFetch({});
  const result = await loadSlackImages([{ mimetype: "application/pdf", url_private: "https://f/doc" }], "t", impl);
  assert.deepEqual(result, { images: [], failed: 0 });
  assert.equal(seen.length, 0);
});

test("counts an HTML login page (missing files:read) as a failed image", async () => {
  const { impl } = fakeFetch({ "https://f/1": { type: "text/html; charset=utf-8", bytes: 10 } });
  const result = await loadSlackImages([{ mimetype: "image/png", url_private: "https://f/1" }], "t", impl);
  assert.deepEqual(result, { images: [], failed: 1 });
});

test("counts oversized, errored and surplus images as failed", async () => {
  const files = [
    { mimetype: "image/png", url_private: "https://f/big" },
    { mimetype: "image/png", url_private: "https://f/err" },
    ...Array.from({ length: MAX_IMAGES }, (_, i) => ({ mimetype: "image/jpeg", url_private: `https://f/${i}` })),
  ];
  const ok = Object.fromEntries(Array.from({ length: MAX_IMAGES }, (_, i) => [`https://f/${i}`, { type: "image/jpeg", bytes: 5 }]));
  const { impl } = fakeFetch({
    "https://f/big": { type: "image/png", bytes: MAX_IMAGE_BYTES + 1 },
    "https://f/err": { type: "image/png", bytes: 5, status: 403 },
    ...ok,
  });
  const result = await loadSlackImages(files, "t", impl);
  assert.equal(result.images.length, MAX_IMAGES - 2);
  assert.equal(result.failed, 4);
});
