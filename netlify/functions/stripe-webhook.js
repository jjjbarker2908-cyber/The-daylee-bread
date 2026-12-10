import Stripe from "stripe";
import { getStore } from "@netlify/blobs";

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

// Sweep confirmed free agents into auto-generated teams of up to
// max_players_per_team, whenever there are enough to fill one. Runs after
// every free-agent payment confirmation. Leftover agents (fewer than a full
// team) simply wait in the pool for the next payment to top them up.
function autoGroupFreeAgents(data, session) {
  const teamSize = session.max_players_per_team || 7;
  let paidAgents = (session.free_agents || []).filter((a) => a.payment_status === "paid");
  while (paidAgents.length >= teamSize) {
    const group = paidAgents.splice(0, teamSize);
    const groupIds = new Set(group.map((a) => a.id));
    session.free_agents = session.free_agents.filter((a) => !groupIds.has(a.id));
    const team = {
      id: newId(data),
      name: `Free Agents ${session.teams.filter((t) => t.is_auto_grouped).length + 1}`,
      captain_name: group[0].name,
      captain_mobile: group[0].mobile,
      players: group.map((a) => ({ name: a.name })),
      payment_status: "paid",
      amount_paid: group.reduce((sum, a) => sum + (a.amount_paid || 0), 0),
      is_auto_grouped: true,
      agreement: { agreed: true, agreedAt: new Date().toISOString() },
      created_at: new Date().toISOString(),
    };
    session.teams.push(team);
  }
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
    return new Response(`Webhook signature failed: ${e.message}`, { status: 400 });
  }

  if (event.type === "checkout.session.completed") {
    const checkoutSession = event.data.object;
    const meta = checkoutSession.metadata || {};
    // Only Daily Bread checkouts. Payments from other sites on the same Stripe
    // account (e.g. Building Blocks) are acknowledged and ignored. Older Daily
    // Bread checkouts made before the tag existed still have a bookingType.
    const ours = meta.app === "daily-bread" || (!meta.app && (meta.bookingType === "team" || meta.bookingType === "agent"));
    if (!ours) {
      return new Response(JSON.stringify({ received: true, ignored: true }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }

    try {
      const store = getStore(STORE);
      const data = await store.get(KEY, { type: "json" });
      if (data) {
        const session = findSession(data, meta.sessionId);
        if (session) {
          const amountPaid = (checkoutSession.amount_total || 0) / 100;
          const now = new Date().toISOString();
          const agreement = { agreed: true, agreedAt: now, mediaConsent: meta.mediaConsent === "1" };

          if (meta.bookingType === "team") {
            // Idempotency: Stripe can retry delivery — skip if this exact
            // checkout session's team was already written.
            const already = session.teams.some((t) => t.stripe_session_id === checkoutSession.id);
            if (!already) {
              let players = [];
              try { players = JSON.parse(meta.players || "[]"); } catch {}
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
          } else if (meta.bookingType === "agent") {
            const already = (session.free_agents || []).some((a) => a.stripe_session_id === checkoutSession.id);
            if (!already) {
              if (!session.free_agents) session.free_agents = [];
              session.free_agents.push({
                id: newId(data),
                name: meta.agentName || "",
                mobile: meta.agentMobile || "",
                payment_status: "paid",
                amount_paid: amountPaid,
                agreement,
                stripe_session_id: checkoutSession.id,
                created_at: now,
              });
              autoGroupFreeAgents(data, session);
            }
          }

          await store.setJSON(KEY, data);
        }
      }
    } catch (e) {
      console.error("daily bread webhook error", e);
    }
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

export const config = { path: "/api/stripe-webhook" };
