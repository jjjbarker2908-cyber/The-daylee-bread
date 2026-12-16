import { getStore } from "@netlify/blobs";
import { checkAdmin, adminRefusal } from "../lib/guard.js";

// Hero background clips for the landing page.
// GET  /api/hero            -> public list of clips
// GET  /api/hero?id=ID      -> the clip itself (supports Range, needed by iPhone Safari)
// POST /api/hero            -> admin upload (raw file body, x-file-name header)
// POST /api/hero?action=delete {id} -> admin delete
// POST /api/hero?action=toggle {id, active} -> admin show/hide without deleting

const STORE = "dailybread-hero";
const INDEX = "index";
const MAX_BYTES = 4 * 1024 * 1024; // Netlify functions cap requests/responses near 6MB, less after encoding
const TYPES = ["video/mp4", "video/webm", "video/quicktime"];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function readIndex(store) {
  return (await store.get(INDEX, { type: "json" })) || { clips: [] };
}

export default async (req) => {
  const url = new URL(req.url);
  const store = getStore(STORE);
  const id = url.searchParams.get("id");
  const action = url.searchParams.get("action") || "";

  try {
    if (req.method === "GET" && id) {
      const idx = await readIndex(store);
      const clip = idx.clips.find((c) => c.id === id);
      if (!clip) return new Response("Not found", { status: 404 });
      const buf = new Uint8Array(await store.get("clip-" + id, { type: "arrayBuffer" }));
      const total = buf.byteLength;
      const headers = {
        "content-type": clip.type, "accept-ranges": "bytes",
        "cache-control": "public, max-age=31536000, immutable",
      };
      const range = (req.headers.get("range") || "").match(/bytes=(\d*)-(\d*)/);
      if (range) {
        const start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
        if (start >= total) return new Response(null, { status: 416, headers: { "content-range": `bytes */${total}` } });
        return new Response(buf.slice(start, end + 1), {
          status: 206,
          headers: { ...headers, "content-range": `bytes ${start}-${end}/${total}`, "content-length": String(end - start + 1) },
        });
      }
      return new Response(buf, { headers: { ...headers, "content-length": String(total) } });
    }

    if (req.method === "GET") {
      const idx = await readIndex(store);
      const all = url.searchParams.get("all") === "1" && (await checkAdmin(req)) === "ok";
      return json({ ok: true, clips: idx.clips.filter((c) => all || c.active !== false) });
    }

    if (req.method === "POST") {
      const auth = await checkAdmin(req);
      if (auth !== "ok") return adminRefusal(auth);
      const idx = await readIndex(store);

      if (action === "delete" || action === "toggle") {
        const body = await req.json().catch(() => ({}));
        if (action === "delete") {
          idx.clips = idx.clips.filter((c) => c.id !== body.id);
          await store.delete("clip-" + body.id);
        } else {
          const c = idx.clips.find((x) => x.id === body.id);
          if (c) c.active = !!body.active;
        }
        await store.setJSON(INDEX, idx);
        return json({ ok: true, clips: idx.clips });
      }

      const type = (req.headers.get("content-type") || "").split(";")[0];
      if (!TYPES.includes(type)) return json({ ok: false, error: "Use an MP4, WebM or MOV video." }, 400);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength) return json({ ok: false, error: "Empty file." }, 400);
      if (buf.byteLength > MAX_BYTES) return json({ ok: false, error: "Clip is too big. Keep it under 4 MB (short, no sound)." }, 413);
      const clipId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      await store.set("clip-" + clipId, buf);
      idx.clips.unshift({
        id: clipId, type, size: buf.byteLength, active: true,
        name: decodeURIComponent(req.headers.get("x-file-name") || "clip"),
        created_at: new Date().toISOString(),
      });
      await store.setJSON(INDEX, idx);
      return json({ ok: true, clips: idx.clips });
    }

    return json({ ok: false, error: "Method not allowed." }, 405);
  } catch (e) {
    console.error("hero error", e);
    return json({ ok: false, error: "Something went wrong. Please try again." }, 500);
  }
};

export const config = { path: "/api/hero" };
