import Stripe from "stripe";
import qrcode from "qrcode-generator";
import { getStore } from "@netlify/blobs";
import { checkAdmin, adminRefusal, json } from "../lib/guard.js";
import { PRICE_PER_HEAD } from "../lib/open.js";

// Pay on the spot, for Code Black run days. Joe picks a team (or the solo
// list) and types the player's name; this makes a payment page for them, with
// a short link and a QR code to scan off his phone. The webhook adds them to
// the team once they've paid, exactly like an online booking.
const STORE = "dailybread";
const HOURS = 2;

const page = (msg) => new Response(
  `<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>The Daily Bread</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0A0507;color:#FDEBDD;font:17px/1.5 system-ui;text-align:center;padding:24px"><p>${msg}</p>`,
  { status: 410, headers: { "content-type": "text/html; charset=utf-8" } });

export default async (req) => {
  const store = getStore(STORE);

  if (req.method === "GET") {
    const t = new URL(req.url).searchParams.get("t") || "";
    const rec = /^[a-f0-9]{12}$/.test(t) ? await store.get(`pay/${t}`, { type: "json", consistency: "strong" }) : null;
    if (!rec || Date.now() > rec.until) return page("This payment link has run out. Ask for a new one.");
    return new Response(null, { status: 302, headers: { location: rec.url, "cache-control": "no-store" } });
  }
  if (req.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);

  const auth = await checkAdmin(req);
  if (auth !== "ok") return adminRefusal(auth);
  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) return json({ ok: false, error: "Payments not configured." }, 500);

  try {
    const body = await req.json().catch(() => ({}));
    const data = await store.get("runs", { type: "json", consistency: "strong" });
    const session = data?.sessions.find((s) => s.id === Number(body.id));
    if (!session || session.tier !== "blackcode") return json({ ok: false, error: "Run not found." }, 404);
    const name = String(body.name || "").trim().slice(0, 40);
    const mobile = String(body.mobile || "").trim().slice(0, 20);
    if (!name) return json({ ok: false, error: "Type the player's name." }, 400);

    const solo = body.teamId === "solo";
    const team = solo ? null : session.teams.find((t) => t.id === Number(body.teamId));
    if (!solo && !team) return json({ ok: false, error: "Pick a team." }, 400);
    const max = session.max_players_per_team || 7;
    if (team && (team.players?.length || 0) >= max)
      return json({ ok: false, error: `${team.name} already has ${max} players.` }, 400);

    const origin = process.env.URL || `https://${req.headers.get("host")}`;
    const until = Date.now() + HOURS * 3600e3;
    const checkout = await new Stripe(secret).checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [{
        quantity: 1,
        price_data: {
          currency: "aud",
          unit_amount: Math.round(PRICE_PER_HEAD.blackcode * 100),
          product_data: { name: `THE DAILY BREAD — Code Black · ${session.date}`, description: team ? `${name} · ${team.name}` : `${name} · solo player` },
        },
      }],
      custom_text: { submit: { message: `By paying you agree to the [terms and waiver](${origin}/terms.html).` } },
      metadata: {
        app: "daily-bread", run: "Code Black", sessionId: String(session.id), agreed: "1", mediaConsent: "0", spot: "1",
        ...(team
          ? { bookingType: "addplayers", teamId: String(team.id), teamName: team.name, players: JSON.stringify([name]), spotMobile: mobile }
          : { bookingType: "agent", agentName: name, agentMobile: mobile }),
      },
      client_reference_id: `daily-bread-${session.id}`,
      success_url: `${origin}/?paid=1&cs={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/?paid=0`,
      expires_at: Math.floor(until / 1000),
    });

    const token = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await store.setJSON(`pay/${token}`, { url: checkout.url, until });
    const link = `${origin}/api/spot?t=${token}`;
    const qr = qrcode(0, "M");
    qr.addData(link);
    qr.make();
    return json({ ok: true, link, cs: checkout.id, qr: qr.createSvgTag({ scalable: true, margin: 3 }), amount: PRICE_PER_HEAD.blackcode });
  } catch (e) {
    console.error("spot payment error", e);
    return json({ ok: false, error: "Couldn't make the payment link. Try again." }, 500);
  }
};

export const config = { path: "/api/spot" };
