import Stripe from "stripe";
import { getStore } from "@netlify/blobs";
import { isLocked, addStrike, sameSecret, LOCKED_MSG } from "../lib/guard.js";
import { findCaptainTeam } from "../lib/team.js";
import { PRICE_PER_HEAD, MIN_PLAYERS, POSITIONS, signupsOpen, shortName } from "../lib/open.js";
import { soloRoom, findSolo } from "../lib/solo.js";

const STORE = "dailybread";
const KEY = "runs";
// Every Daily Bread checkout carries this tag. The webhook ignores anything
// without it, so other sites on the same Stripe account (Building Blocks)
// can never add bookings here.
const APP_TAG = "daily-bread";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function findSession(data, id) {
  return data.sessions.find((s) => s.id === id) || null;
}
function playerCount(session) {
  const inTeams = session.teams.reduce((sum, t) => sum + (t.players?.length || 0), 0);
  if (session.tier === "blackcode") return inTeams; // solos don't hold a seat until their team locks in
  const agents = (session.free_agents || []).filter((a) => a.payment_status === "paid").length;
  return inTeams + agents;
}
function capacity(session) {
  return (session.max_teams || 5) * (session.max_players_per_team || 7);
}

export default async (req) => {
  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) return json({ ok: false, error: "Payments not configured." }, 500);

  // After Stripe sends them back: confirm the payment and release the address.
  if (req.method === "GET") {
    const cs = new URL(req.url).searchParams.get("cs") || "";
    if (!/^cs_[A-Za-z0-9_]+$/.test(cs)) return json({ ok: false, error: "Missing booking reference." }, 400);
    try {
      const checkout = await new Stripe(secret).checkout.sessions.retrieve(cs);
      if (checkout.payment_status !== "paid") return json({ ok: false, error: "Payment not completed." }, 402);
      const meta = checkout.metadata || {};
      if (meta.app && meta.app !== APP_TAG) return json({ ok: false, error: "Couldn't find that booking." }, 404);
      const data = await getStore(STORE).get(KEY, { type: "json", consistency: "strong" });
      const session = data && data.sessions.find((s) => String(s.id) === String(meta.sessionId));
      if (!session) return json({ ok: false, error: "Run not found." }, 404);
      // A late booking that was refunded because the run filled up.
      if ((data.refunded || []).includes(checkout.id))
        return json({ ok: false, error: meta.bookingType === "agent" && session.tier === "blackcode"
          ? "Your solo entry didn't go ahead this time, so you've been refunded in full. It can take a few days to land."
          : meta.bookingType === "addplayers"
          ? "Your team or the run filled up or closed just before your payment went through, so you've been refunded in full."
          : "This run filled up or closed just before your payment went through, so you've been refunded in full." }, 409);
      // Code Black solos: where they're up to. No team, no address, until it's locked in.
      if (meta.bookingType === "agent" && session.tier === "blackcode") {
        const { session: run, agent, team } = findSolo(data, checkout.id) || { session };
        return json({
          ok: true, tier: "blackcode", bookingType: "solo", name: meta.agentName || "",
          date: run.date, start_time: run.start_time, end_time: run.end_time,
          status: team ? "locked" : agent?.approved ? "approved" : "pending",
          ...(team ? {
            team: team.name, players: (team.players || []).map((p) => shortName(p.name)),
            location: run.location || "", location_lat: run.location_lat ?? null, location_lon: run.location_lon ?? null,
          } : {}),
        });
      }
      return json({
        ok: true, tier: session.tier, date: session.date,
        start_time: session.start_time, end_time: session.end_time,
        location: session.location || "",
        location_lat: session.location_lat ?? null, location_lon: session.location_lon ?? null,
        name: meta.teamName || meta.agentName || "",
        bookingType: meta.bookingType || "",
        added: meta.bookingType === "addplayers" ? (() => { try { return JSON.parse(meta.players || "[]").length; } catch { return 0; } })() : 0,
      });
    } catch (e) {
      return json({ ok: false, error: "Couldn't find that booking." }, 404);
    }
  }
  if (req.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);

  try {
    const body = await req.json().catch(() => ({}));
    const {
      sessionId, bookingType, // "team" | "agent"
      teamName, captainName, captainMobile, players, // team booking
      agentName, agentMobile, agentPosition, agentLevel, // solo booking
      code, // Code Black access code, required for blackcode sessions
      agreed, mediaConsent,
    } = body;

    if (!sessionId || !bookingType)
      return json({ ok: false, error: "Missing booking details." }, 400);
    if (!agreed)
      return json({ ok: false, error: "You must agree to the Terms & Conditions to book." }, 400);

    const store = getStore(STORE);
    const data = await store.get(KEY, { type: "json" });
    if (!data) return json({ ok: false, error: "No sessions." }, 404);
    const session = findSession(data, sessionId);
    if (!session || session.hidden) return json({ ok: false, error: "Session not found." }, 404);

    const settings = { open_enabled: false, free_agents_enabled: false, ...(data.settings || {}) };
    if (session.tier !== "blackcode" && !settings.open_enabled)
      return json({ ok: false, error: "This run isn't taking bookings right now." }, 403);
    if (!signupsOpen(session))
      return json({ ok: false, error: "Sign-ups are closed for this run." }, 403);
    // Solo entries are always part of an open run. For Code Black they're a switch.
    if (bookingType === "agent" && session.tier === "blackcode" && !settings.free_agents_enabled)
      return json({ ok: false, error: "Solo entries aren't open right now." }, 403);

    // Solos don't need the code: every one is approved by hand instead.
    if (session.tier === "blackcode" && bookingType !== "agent") {
      if (await isLocked(req, "code")) return json({ ok: false, error: LOCKED_MSG }, 429);
      if (!sameSecret(String(code || ""), session.code || "")) {
        await addStrike(req, "code");
        return json({ ok: false, error: "Invalid or missing access code." }, 403);
      }
    }

    const pricePerHead = PRICE_PER_HEAD[session.tier] || PRICE_PER_HEAD.open;
    let headCount, description, metaExtra;

    if (bookingType === "team") {
      const list = (Array.isArray(players) ? players : []).map((p) => String(p || "").trim().slice(0, 40)).filter(Boolean);
      if (String(teamName || "").length > 40 || String(captainName || "").length > 60 || String(captainMobile || "").length > 20)
        return json({ ok: false, error: "One of the fields is too long." }, 400);
      if (!teamName?.trim() || !captainName?.trim() || !captainMobile?.trim() || !list.length)
        return json({ ok: false, error: "Team name, captain details, and at least one player are required." }, 400);
      const minPlayers = MIN_PLAYERS[session.tier] || 1;
      if (list.length < minPlayers)
        return json({ ok: false, error: `Teams need at least ${minPlayers} players.` }, 400);
      if (list.length > (session.max_players_per_team || 7))
        return json({ ok: false, error: `Teams can have at most ${session.max_players_per_team || 7} players.` }, 400);
      if (session.teams.length >= (session.max_teams || 5))
        return json({ ok: false, error: session.tier === "blackcode" ? "All teams are locked for this run." : "All the team spots are taken. You can still join as a free agent." }, 400);
      headCount = list.length;
      description = `${teamName.trim()} — ${headCount} player${headCount === 1 ? "" : "s"}`;
      metaExtra = {
        bookingType: "team",
        teamName: teamName.trim(), captainName: captainName.trim(), captainMobile: captainMobile.trim(),
        players: JSON.stringify(list),
      };
    } else if (bookingType === "addplayers") {
      // A captain adding players to a team that's already locked in.
      if (await isLocked(req, "lookup")) return json({ ok: false, error: LOCKED_MSG }, 429);
      const team = findCaptainTeam(session, teamName, captainMobile);
      if (!team) {
        await addStrike(req, "lookup");
        return json({ ok: false, error: "Couldn't find that team. Use the exact team name and the mobile the captain booked with." }, 404);
      }
      const list = (Array.isArray(players) ? players : []).map((p) => String(p || "").trim().slice(0, 40)).filter(Boolean);
      if (!list.length) return json({ ok: false, error: "Add at least one new player." }, 400);
      const max = session.max_players_per_team || 7;
      const have = team.players?.length || 0;
      if (have + list.length > max)
        return json({ ok: false, error: `Teams can have at most ${max} players. You can add ${Math.max(0, max - have)} more.` }, 400);
      headCount = list.length;
      description = `${team.name} — ${headCount} added player${headCount === 1 ? "" : "s"}`;
      metaExtra = {
        bookingType: "addplayers",
        teamId: String(team.id), teamName: team.name,
        players: JSON.stringify(list),
      };
    } else if (bookingType === "agent") {
      if (!agentName?.trim() || !agentMobile?.trim())
        return json({ ok: false, error: "Name and mobile are required." }, 400);
      if (agentName.length > 60 || agentMobile.length > 20)
        return json({ ok: false, error: "One of the fields is too long." }, 400);
      if (session.tier === "blackcode" && !String(agentLevel || "").trim())
        return json({ ok: false, error: "Tell us the highest level you've played." }, 400);
      if (session.tier === "blackcode" && soloRoom(session) < 1)
        return json({ ok: false, error: "Solo spots are full for this run." }, 400);
      if (!POSITIONS.includes(agentPosition))
        return json({ ok: false, error: "Pick your position." }, 400);
      headCount = 1;
      description = `${session.tier === "blackcode" ? "Solo player" : "Free agent"} — ${agentName.trim()}`;
      metaExtra = {
        bookingType: "agent",
        agentName: agentName.trim(), agentMobile: agentMobile.trim(),
        ...(POSITIONS.includes(agentPosition) ? { agentPosition } : {}),
        ...(session.tier === "blackcode" ? { agentLevel: String(agentLevel).trim().slice(0, 80) } : {}),
      };
    } else {
      return json({ ok: false, error: "Unknown booking type." }, 400);
    }

    // Re-check capacity right before charging — the page may be stale.
    const remaining = capacity(session) - playerCount(session);
    if (remaining < headCount && !(bookingType === "agent" && session.tier === "blackcode"))
      return json({ ok: false, error: "Not enough spots left for this booking. Please refresh and try again." }, 400);

    const stripe = new Stripe(secret);
    // Always send people back to this site, never wherever the request claimed to come from.
    const origin = process.env.URL || `https://${req.headers.get("host")}`;
    const amount = headCount * pricePerHead;
    const isOpen = session.tier !== "blackcode";
    const page = isOpen ? "/open-runs" : "/";

    const checkoutSession = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      allow_promotion_codes: true,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "aud",
            unit_amount: Math.round(amount * 100),
            product_data: {
              name: `THE DAILY BREAD — ${isOpen ? "Open Run" : "Code Black"} · ${session.date}`,
              description,
            },
          },
        },
      ],
      // Nothing is written to the schedule until the webhook confirms this
      // payment — so there's no risk of a paid-but-unconfirmed gap.
      metadata: {
        app: APP_TAG,
        run: isOpen ? "Open Run" : "Code Black",
        sessionId: String(sessionId),
        agreed: "1",
        mediaConsent: mediaConsent ? "1" : "0",
        ...metaExtra,
      },
      client_reference_id: `${APP_TAG}-${sessionId}`,
      success_url: `${origin}${page}?paid=1&cs={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}${page}?paid=0`,
      // Open runs lock teams the day before, so an unfinished checkout can't linger.
      ...(isOpen ? { expires_at: Math.floor(Date.now() / 1000) + 31 * 60 } : {}),
    });

    return json({ ok: true, url: checkoutSession.url });
  } catch (e) {
    console.error("checkout error", e);
    return json({ ok: false, error: "Couldn't start the payment. Please try again." }, 500);
  }
};

export const config = { path: "/api/create-checkout" };
