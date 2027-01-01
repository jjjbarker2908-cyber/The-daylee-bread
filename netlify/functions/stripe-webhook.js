import Stripe from "stripe";
import { getStore } from "@netlify/blobs";
import { isReleased } from "../lib/open.js";
import { soloRoom, findSolo } from "../lib/solo.js";
import { refundCheckout } from "../lib/refund.js";

const STORE = "dailybread";
const KEY = "runs";

function findSession(data, id) {
  return data.sessions.find((s) => String(s.id) === String(id)) || null;
}
function newId(data) {
  const id = data.nextId || 1;
  data.nextId = id + 1;
  return id;
}

class Conflict extends Error {}

function capacity(session) {
  return (session.max_teams || 5) * (session.max_players_per_team || 7);
}
function playerCount(session) {
  const inTeams = session.teams.reduce((sum, t) => sum + (t.players?.length || 0), 0);
  if (session.tier === "blackcode") return inTeams; // solos don't hold a seat until their team locks in
  const agents = (session.free_agents || []).filter((a) => a.payment_status === "paid").length;
  return inTeams + agents;
}

// Writes one paid booking into the run. Returns true when the run was
// already full, in which case nothing is added and the payment is refunded.
async function recordBooking(checkoutSession, meta) {
  const store = getStore(STORE);
  const res = await store.getWithMetadata(KEY, { type: "json", consistency: "strong" });
  const data = res && res.data;
  if (!data) return false;
  const session = findSession(data, meta.sessionId);
  if (!session) return false;
  const amountPaid = (checkoutSession.amount_total || 0) / 100;
  const now = new Date().toISOString();
  const agreement = { agreed: true, agreedAt: now, mediaConsent: meta.mediaConsent === "1" };
  if (!data.refunded) data.refunded = [];
  if (data.refunded.includes(checkoutSession.id)) return true; // already handled, make sure the refund went out

  if (meta.bookingType === "team") {
    // Stripe can re-send the same event, so skip one we've already written.
    if (session.teams.some((t) => t.stripe_session_id === checkoutSession.id)) return false;
    let players = [];
    try { players = JSON.parse(meta.players || "[]"); } catch {}
    const full = isReleased(session) || session.teams.length >= (session.max_teams || 5) || capacity(session) - playerCount(session) < players.length;
    if (full) {
      data.refunded.push(checkoutSession.id);
    } else {
      session.teams.push({
        id: newId(data),
        name: meta.teamName || "Unnamed Team",
        captain_name: meta.captainName || "",
        captain_mobile: meta.captainMobile || "",
        players: players.map((n) => ({ name: n })),
        payment_status: "paid",
        amount_paid: amountPaid,
        is_auto_grouped: false,
        agreement,
        stripe_session_id: checkoutSession.id,
        created_at: now,
      });
    }
    const w = await store.setJSON(KEY, data, { onlyIfMatch: res.etag });
    if (!w.modified) throw new Conflict();
    return full;
  }

  if (meta.bookingType === "addplayers") {
    const team = session.teams.find((t) => String(t.id) === String(meta.teamId));
    if (team && (team.additions || []).some((a) => a.stripe_session_id === checkoutSession.id)) return false;
    let added = [];
    try { added = JSON.parse(meta.players || "[]"); } catch {}
    const max = session.max_players_per_team || 7;
    // Refund if the team is gone, it would go over the team limit, or the run has no room left.
    const full = isReleased(session) || !team || !added.length ||
      (team.players?.length || 0) + added.length > max ||
      capacity(session) - playerCount(session) < added.length;
    if (full) {
      data.refunded.push(checkoutSession.id);
    } else {
      team.players = [...(team.players || []), ...added.map((n) => ({ name: n }))];
      team.amount_paid = Math.round(((Number(team.amount_paid) || 0) + amountPaid) * 100) / 100;
      if (!team.additions) team.additions = [];
      team.additions.push({ stripe_session_id: checkoutSession.id, players: added, amount_paid: amountPaid, at: now, ...(meta.spot === "1" ? { spot: true, id: newId(data), mobile: meta.spotMobile || "" } : {}) });
    }
    const w = await store.setJSON(KEY, data, { onlyIfMatch: res.etag });
    if (!w.modified) throw new Conflict();
    return full;
  }

  if (meta.bookingType === "agent") {
    const solo = session.tier === "blackcode";
    if (findSolo(data, checkoutSession.id)) return false;
    // A walk-up Joe is taking payment from in person always goes on the list.
    const full = solo ? meta.spot !== "1" && soloRoom(session) < 1
      : isReleased(session) || capacity(session) - playerCount(session) < 1;
    if (full) {
      data.refunded.push(checkoutSession.id);
    } else {
      if (!session.free_agents) session.free_agents = [];
      session.free_agents.push({
        id: newId(data),
        name: meta.agentName || "",
        mobile: meta.agentMobile || "",
        position: meta.agentPosition || "",
        ...(solo ? { level: meta.agentLevel || "", approved: meta.spot === "1" } : {}),
        payment_status: "paid",
        amount_paid: amountPaid,
        agreement,
        stripe_session_id: checkoutSession.id,
        created_at: now,
      });
    }
    const w = await store.setJSON(KEY, data, { onlyIfMatch: res.etag });
    if (!w.modified) throw new Conflict();
    return full;
  }
  return false;
}

export default async (req) => {
  const secret = process.env.STRIPE_SECRET_KEY;
  const whSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !whSecret) {
    return new Response("not configured", { status: 500 });
  }

  const stripe = new Stripe(secret);
  const sig = req.headers.get("stripe-signature");
  const raw = await req.text();

  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(raw, sig, whSecret);
  } catch (e) {
    return new Response("Webhook signature failed", { status: 400 });
  }

  if (event.type === "checkout.session.completed") {
    const checkoutSession = event.data.object;
    const meta = checkoutSession.metadata || {};
    // Only Daily Bread checkouts. Payments from other sites on the same Stripe
    // account (e.g. Building Blocks) are acknowledged and ignored. Older Daily
    // Bread checkouts made before the tag existed still have a bookingType.
    const ours = meta.app === "daily-bread" || (!meta.app && (meta.bookingType === "team" || meta.bookingType === "agent" || meta.bookingType === "addplayers"));
    if (!ours) {
      return new Response(JSON.stringify({ received: true, ignored: true }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }

    // Safe save: if another booking lands at the same moment, re-read and
    // try again rather than overwriting it. If it still fails, answer 500 so
    // Stripe re-sends the event later instead of the booking being lost.
    let refundNeeded = false;
    let saved = false;
    for (let attempt = 0; attempt < 8 && !saved; attempt++) {
      try {
        refundNeeded = await recordBooking(checkoutSession, meta);
        saved = true;
      } catch (e) {
        if (!(e instanceof Conflict)) {
          console.error("daily bread webhook error", e);
          return new Response("retry later", { status: 500 });
        }
        await new Promise((r) => setTimeout(r, 50 + Math.random() * 150 * (attempt + 1)));
      }
    }
    if (!saved) return new Response("busy, retry", { status: 503 });

    // The run filled up while this person was paying: refund them in full.
    if (refundNeeded && checkoutSession.payment_intent) {
      try {
        await refundCheckout(stripe, checkoutSession.id, checkoutSession.payment_intent);
      } catch (e) {
        console.error("daily bread refund failed", checkoutSession.id, e);
        return new Response("refund failed, retry", { status: 500 });
      }
    }
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

export const config = { path: "/api/stripe-webhook" };
