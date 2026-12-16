import { getStore } from "@netlify/blobs";
import { createHash, timingSafeEqual } from "node:crypto";

// Security helpers shared by every function.
//
// 1. Admin password: only ever read from the ADMIN_KEY setting in Netlify.
//    There is no built-in fallback, so if the setting goes missing the admin
//    simply stays locked rather than opening up with a default password.
// 2. Lockouts: too many wrong guesses from one connection (admin password,
//    Code Black code, parent lookups) blocks that connection for a while.

const LIMITS = {
  admin: { max: 8, minutes: 15 },   // wrong admin passwords
  code: { max: 10, minutes: 15 },   // wrong Code Black / access codes
  lookup: { max: 30, minutes: 15 }, // public lookups by name + mobile
};

const sha = (s) => createHash("sha256").update(String(s)).digest();

export function adminConfigured() {
  return !!(process.env.ADMIN_KEY || "").trim();
}

// Constant-time comparison so the response time gives nothing away.
export function sameSecret(given, real) {
  if (!given || !real) return false;
  return timingSafeEqual(sha(given.trim()), sha(real.trim()));
}

export function clientIp(req) {
  return (
    req.headers.get("x-nf-client-connection-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown"
  );
}

function limitKey(req, bucket) {
  return `${bucket}:${sha(clientIp(req)).toString("hex").slice(0, 32)}`;
}

async function readCount(req, bucket) {
  const lim = LIMITS[bucket];
  const store = getStore("security-limits");
  const key = limitKey(req, bucket);
  const rec = (await store.get(key, { type: "json" }).catch(() => null)) || null;
  const now = Date.now();
  if (!rec || now - rec.start > lim.minutes * 60000) return { store, key, rec: { count: 0, start: now } };
  return { store, key, rec };
}

export async function isLocked(req, bucket) {
  const { rec } = await readCount(req, bucket);
  return rec.count >= LIMITS[bucket].max;
}

export async function addStrike(req, bucket) {
  const { store, key, rec } = await readCount(req, bucket);
  rec.count += 1;
  await store.setJSON(key, rec).catch(() => {});
  return rec.count;
}

// Checks the x-admin-key header. Returns "ok", "denied" or "locked".
// Requests with no key at all (ordinary visitors) aren't counted as guesses.
export async function checkAdmin(req) {
  const given = req.headers.get("x-admin-key") || "";
  if (!given) return "denied";
  if (await isLocked(req, "admin")) return "locked";
  if (adminConfigured() && sameSecret(given, process.env.ADMIN_KEY)) return "ok";
  await addStrike(req, "admin");
  return "denied";
}

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export function adminRefusal(result) {
  if (result === "locked")
    return json({ ok: false, error: "Too many wrong passwords. Try again in 15 minutes." }, 429);
  if (!adminConfigured())
    return json({ ok: false, error: "Admin password isn't set up in Netlify (ADMIN_KEY)." }, 401);
  return json({ ok: false, error: "unauthorized" }, 401);
}

export const LOCKED_MSG = "Too many tries. Please wait 15 minutes and try again.";
