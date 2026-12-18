import { getStore } from "@netlify/blobs";
import { checkAdmin, adminRefusal, isLocked, addStrike, sameSecret, LOCKED_MSG } from "../lib/guard.js";
import { findCaptainTeam } from "../lib/team.js";

// All Daily Bread data lives under a single blob key as JSON.
// Shape: { nextId, sessions:[{
//   id, tier: "open"|"blackcode", date, start_time, end_time, location,
//   court_hire, admin_fee, code (blackcode only), max_teams, max_players_per_team,
//   pot_visible,
//   teams:[{id,name,captain_name,captain_mobile,players:[{name}],payment_status,
//           amount_paid,is_auto_grouped,agreement,created_at}],
//   free_agents:[{id,name,mobile,payment_status,amount_paid,agreement,created_at}],
//   created_at
// }] }

const STORE = "dailybread";
const KEY = "runs";
const DEFAULT_ADMIN_FEE = 60;
const PRICE_PER_HEAD = { open: 12, blackcode: 20 };
// Until real court hire is entered, the live pot allows for this hourly rate
// so the public number never drops when the real figure goes in.
const COURT_HIRE_PER_HOUR = 67;

// "7:00 PM", "19:00", "7pm" -> minutes after midnight (or null).
function toMinutes(t) {
  const m = String(t || "").trim().toLowerCase().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]) % 24;
  const min = Number(m[2] || 0);
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  return h * 60 + min;
}
function hoursOf(session) {
  const a = toMinutes(session.start_time), b = toMinutes(session.end_time);
  if (a == null || b == null) return 2;
  const mins = b > a ? b - a : b + 1440 - a;
  return Math.max(1, mins / 60);
}
function courtHireFor(session) {
  const entered = Number(session.court_hire) || 0;
  return entered > 0 ? entered : Math.round(hoursOf(session) * COURT_HIRE_PER_HOUR);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function defaultData() {
  return { nextId: 1, sessions: [], settings: { ...DEFAULT_SETTINGS } };
}
// Site switches. Code Black is always on; open runs and free agents are off until switched on in admin.
const DEFAULT_SETTINGS = { open_enabled: false, free_agents_enabled: false };
function getSettings(data) {
  return { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
}

// Safe saves: each read remembers the version it got, and a save only goes
// through if nobody else saved in between. If someone did (two bookings at
// the same moment), the whole request re-runs on fresh data, so one booking
// can never wipe out another.
class Conflict extends Error {}
const ETAGS = new WeakMap();
async function loadData(store) {
  const res = await store.getWithMetadata(KEY, { type: "json", consistency: "strong" });
  if (res && res.data && res.data.sessions) {
    ETAGS.set(res.data, res.etag);
    return res.data;
  }
  const seed = defaultData();
  const w = await store.setJSON(KEY, seed, { onlyIfNew: true });
  if (!w.modified) throw new Conflict();
  ETAGS.set(seed, w.etag);
  return seed;
}
async function saveData(store, data) {
  const etag = ETAGS.get(data);
  const w = await store.setJSON(KEY, data, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });
  if (!w.modified) throw new Conflict();
  ETAGS.set(data, w.etag);
}
function newId(data) {
  const id = data.nextId || 1;
  data.nextId = id + 1;
  return id;
}
function findSession(data, id) {
  return data.sessions.find((s) => s.id === id) || null;
}

// Total players currently confirmed (paid) in a session, across teams + free agents.
function playerCount(session) {
  const inTeams = session.teams.reduce((sum, t) => sum + (t.players?.length || 0), 0);
  const agents = (session.free_agents || []).filter((a) => a.payment_status === "paid").length;
  return inTeams + agents;
}
function capacity(session) {
  return (session.max_teams || 5) * (session.max_players_per_team || 7);
}

// Total entry money actually paid in for a Code Black run.
function collectedFor(session) {
  const per = PRICE_PER_HEAD.blackcode;
  const paid = (x, heads) => (x.amount_paid != null ? Number(x.amount_paid) || 0 : heads * per);
  return (
    session.teams.reduce((sum, t) => sum + paid(t, t.players?.length || 0), 0) +
    (session.free_agents || []).filter((a) => a.payment_status === "paid").reduce((sum, a) => sum + paid(a, 1), 0)
  );
}
// What the winners actually take home: total actually paid in
// minus court hire minus the flat admin fee. Never negative.
function calcPot(session) {
  if (session.tier !== "blackcode") return null;
  const collected = collectedFor(session);
  const fee = session.admin_fee != null ? Number(session.admin_fee) : DEFAULT_ADMIN_FEE;
  const pot = collected - courtHireFor(session) - fee;
  return Math.max(0, Math.round(pot * 100) / 100);
}

// Public-safe session view. Code Black sessions never leak their access code,
// and the venue location is only included once a team/agent has actually paid
// for that specific booking (checked separately at booking-confirmation time) —
// here we simply never include location for blackcode in the general listing,
// since address reveal happens via the confirmation response, not the list.
function publicSession(session) {
  const paidPlayers = playerCount(session);
  const cap = capacity(session);
  const base = {
    id: session.id, tier: session.tier, date: session.date,
    start_time: session.start_time, end_time: session.end_time,
    max_teams: session.max_teams || 5, max_players_per_team: session.max_players_per_team || 7,
    teams_count: session.teams.length,
    players_count: paidPlayers,
    capacity: cap,
    remaining: Math.max(0, cap - paidPlayers),
    full: paidPlayers >= cap || session.teams.length >= (session.max_teams || 5),
    price_per_head: PRICE_PER_HEAD[session.tier] || PRICE_PER_HEAD.open,
  };
  if (session.tier === "blackcode") {
    // Live pot on the landing page: the total collected so far (labelled
    // "Excludes fees" on the page), unless switched off in admin.
    base.pot_visible = session.pot_visible !== false;
    base.pot = base.pot_visible ? Math.round(collectedFor(session) * 100) / 100 : null;
    // Location is intentionally withheld for Code Black in the public list —
    // it's only ever returned directly to someone who has just paid, via the
    // booking-confirmation response, never through the general session list.
  } else {
    base.location = session.location || "";
  }
  return base;
}

// Winners wall. Kept separately from runs, so deleting an old run never
// wipes its champions. Newest run first.
function championsList(data) {
  return (data.champions || [])
    .slice()
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.id || 0) - (a.id || 0))
    .map((c) => ({ id: c.id, team_name: c.team_name, date: c.date, session_id: c.session_id ?? null }));
}

function publicAdminSession(session) {
  return {
    ...publicSession(session),
    location: session.location || "",
    court_hire: session.court_hire, court_hire_used: courtHireFor(session), admin_fee: session.admin_fee ?? DEFAULT_ADMIN_FEE,
    code: session.tier === "blackcode" ? (session.code || "") : undefined,
    pot: calcPot(session),
    collected: Math.round(collectedFor(session) * 100) / 100,
    hidden: !!session.hidden,
    location_lat: session.location_lat ?? null, location_lon: session.location_lon ?? null,
    teams: session.teams.map((t) => ({
      id: t.id, name: t.name, captain_name: t.captain_name, captain_mobile: t.captain_mobile,
      player_count: t.players?.length || 0, payment_status: t.payment_status,
      amount_paid: t.amount_paid || 0, is_auto_grouped: !!t.is_auto_grouped,
      players: t.players || [],
    })),
    free_agents: (session.free_agents || []).map((a) => ({
      id: a.id, name: a.name, mobile: a.mobile, payment_status: a.payment_status,
      amount_paid: a.amount_paid || 0,
    })),
  };
}

async function handle(req, rawBody) {
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "";
  const store = getStore(STORE);

  try {
    const data = await loadData(store);

    if (req.method === "GET") {
      if (action === "admin-list") {
        const auth = await checkAdmin(req);
        if (auth !== "ok") return adminRefusal(auth);
        return json({ ok: true, settings: getSettings(data), sessions: data.sessions.map(publicAdminSession), champions: championsList(data) });
      }
      const settings = getSettings(data);
      const visible = data.sessions.filter((s) => !s.hidden && (s.tier === "blackcode" || settings.open_enabled));
      return json({ ok: true, settings, sessions: visible.map(publicSession), champions: championsList(data) });
    }

    if (req.method === "POST") {
      let body = {};
      try { body = JSON.parse(rawBody || "{}"); } catch {}

      // ---- Public: check a Code Black code before showing the booking form ----
      if (action === "check-code") {
        const { sessionId, code } = body;
        const session = findSession(data, sessionId);
        if (!session || session.tier !== "blackcode" || session.hidden)
          return json({ ok: false, error: "Session not found." }, 404);
        if (await isLocked(req, "code")) return json({ ok: false, error: LOCKED_MSG }, 429);
        if (!sameSecret(String(code || ""), session.code || "")) {
          await addStrike(req, "code");
          return json({ ok: false, error: "Invalid access code." }, 403);
        }
        return json({ ok: true });
      }

      // ---- Public: captain looks up their own team to add players ----
      // Needs the run's code (Code Black), the team name and the captain's
      // mobile. Wrong guesses count towards the lookup lockout.
      if (action === "check-team") {
        const { sessionId, code, teamName, captainMobile } = body;
        const session = findSession(data, sessionId);
        if (!session || session.hidden) return json({ ok: false, error: "Session not found." }, 404);
        if (session.tier === "blackcode") {
          if (await isLocked(req, "code")) return json({ ok: false, error: LOCKED_MSG }, 429);
          if (!sameSecret(String(code || ""), session.code || "")) {
            await addStrike(req, "code");
            return json({ ok: false, error: "Invalid access code." }, 403);
          }
        }
        if (await isLocked(req, "lookup")) return json({ ok: false, error: LOCKED_MSG }, 429);
        const team = findCaptainTeam(session, teamName, captainMobile);
        if (!team) {
          await addStrike(req, "lookup");
          return json({ ok: false, error: "Couldn't find that team. Use the exact team name and the mobile the captain booked with." }, 404);
        }
        const max = session.max_players_per_team || 7;
        const have = team.players?.length || 0;
        const runRoom = capacity(session) - playerCount(session);
        return json({
          ok: true,
          team_name: team.name,
          players: (team.players || []).map((p) => p.name),
          max_players: max,
          can_add: Math.max(0, Math.min(max - have, runRoom)),
          price_per_head: PRICE_PER_HEAD[session.tier] || PRICE_PER_HEAD.open,
        });
      }

      // ---- Public: verify capacity before sending someone to Stripe ----
      if (action === "check-availability") {
        const { sessionId, playerCount: wantCount } = body;
        const session = findSession(data, sessionId);
        if (!session || session.hidden) return json({ ok: false, error: "Session not found." }, 404);
        const remaining = capacity(session) - playerCount(session);
        const teamsFull = session.teams.length >= (session.max_teams || 5);
        return json({ ok: true, available: !teamsFull && remaining >= (Number(wantCount) || 1), remaining });
      }

      // ---- ADMIN actions ----
      const auth = action.startsWith("admin-") ? await checkAdmin(req) : "denied";
      const isAdmin = auth === "ok";
      const denied = () => adminRefusal(auth);

      if (action === "admin-settings") {
        if (!isAdmin) return denied();
        const settings = getSettings(data);
        if (body.open_enabled != null) settings.open_enabled = !!body.open_enabled;
        if (body.free_agents_enabled != null) settings.free_agents_enabled = !!body.free_agents_enabled;
        data.settings = settings;
        await saveData(store, data);
        return json({ ok: true, settings });
      }

      if (action === "admin-create-session") {
        if (!isAdmin) return denied();
        const { tier, date, start_time, end_time, location, location_lat, location_lon, court_hire, admin_fee, code, max_teams, max_players_per_team, hidden } = body;
        if (!tier || !date || !start_time || !end_time)
          return json({ ok: false, error: "Missing session details." }, 400);
        if (tier === "blackcode" && !code?.trim())
          return json({ ok: false, error: "Code Black sessions require an access code." }, 400);
        const session = {
          id: newId(data), tier, date, start_time, end_time,
          location: location || "", court_hire: Number(court_hire) || 0,
          location_lat: Number.isFinite(+location_lat) && location_lat !== null && location_lat !== "" ? +location_lat : null,
          location_lon: Number.isFinite(+location_lon) && location_lon !== null && location_lon !== "" ? +location_lon : null,
          hidden: !!hidden,
          admin_fee: admin_fee != null ? Number(admin_fee) : DEFAULT_ADMIN_FEE,
          code: tier === "blackcode" ? code.trim() : "",
          max_teams: Number(max_teams) || 5,
          max_players_per_team: Number(max_players_per_team) || 7,
          pot_visible: true,
          teams: [], free_agents: [],
          created_at: new Date().toISOString(),
        };
        data.sessions.push(session);
        await saveData(store, data);
        return json({ ok: true, session: publicAdminSession(session) });
      }

      if (action === "admin-update-session") {
        if (!isAdmin) return denied();
        const { id, court_hire, admin_fee, location, location_lat, location_lon, code, max_teams, max_players_per_team, pot_visible, hidden } = body;
        const session = findSession(data, id);
        if (!session) return json({ ok: false, error: "Session not found." }, 404);
        if (court_hire != null) session.court_hire = Number(court_hire) || 0;
        if (admin_fee != null) session.admin_fee = Number(admin_fee) || 0;
        if (location != null) {
          session.location = location;
          // A typed address drops old map pins unless new ones come with it.
          session.location_lat = Number.isFinite(+location_lat) && location_lat !== null && location_lat !== "" ? +location_lat : null;
          session.location_lon = Number.isFinite(+location_lon) && location_lon !== null && location_lon !== "" ? +location_lon : null;
        }
        if (hidden != null) session.hidden = !!hidden;
        if (code != null && session.tier === "blackcode") session.code = code.trim();
        if (max_teams != null) session.max_teams = Number(max_teams) || 5;
        if (max_players_per_team != null) session.max_players_per_team = Number(max_players_per_team) || 7;
        if (pot_visible != null) session.pot_visible = !!pot_visible;
        await saveData(store, data);
        return json({ ok: true, session: publicAdminSession(session) });
      }

      // ---- Winners wall: "<team> took the bread" ----
      if (action === "admin-crown") {
        if (!isAdmin) return denied();
        const { sessionId, teamId, team_name, date } = body;
        const session = sessionId != null ? findSession(data, Number(sessionId)) : null;
        const team = session && teamId != null ? session.teams.find((t) => t.id === Number(teamId)) : null;
        const name = String(team ? team.name : team_name || "").trim().slice(0, 60);
        const when = String((session && session.date) || date || "").slice(0, 10);
        if (!name) return json({ ok: false, error: "Pick the winning team or type a team name." }, 400);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(when)) return json({ ok: false, error: "Pick the date of the run." }, 400);
        if (!data.champions) data.champions = [];
        // One winner per run: crowning again replaces the earlier pick.
        if (session) data.champions = data.champions.filter((c) => c.session_id !== session.id);
        data.champions.push({ id: newId(data), session_id: session ? session.id : null, team_name: name, date: when, created_at: new Date().toISOString() });
        await saveData(store, data);
        return json({ ok: true, champions: championsList(data) });
      }
      if (action === "admin-uncrown") {
        if (!isAdmin) return denied();
        data.champions = (data.champions || []).filter((c) => c.id !== Number(body.id));
        await saveData(store, data);
        return json({ ok: true, champions: championsList(data) });
      }

      if (action === "admin-delete-session") {
        if (!isAdmin) return denied();
        data.sessions = data.sessions.filter((s) => s.id !== body.id);
        await saveData(store, data);
        return json({ ok: true });
      }

      if (action === "admin-set-payment") {
        if (!isAdmin) return denied();
        const { sessionId, teamId, freeAgentId, status } = body;
        const session = findSession(data, sessionId);
        if (!session) return json({ ok: false, error: "Session not found." }, 404);
        if (teamId) {
          const t = session.teams.find((tt) => tt.id === teamId);
          if (t) t.payment_status = status;
        } else if (freeAgentId) {
          const a = (session.free_agents || []).find((aa) => aa.id === freeAgentId);
          if (a) a.payment_status = status;
        }
        await saveData(store, data);
        return json({ ok: true });
      }

      if (action === "admin-move-team") {
        if (!isAdmin) return denied();
        const { fromSessionId, teamId, toSessionId } = body;
        const fromSession = findSession(data, fromSessionId);
        const toSession = findSession(data, toSessionId);
        if (!fromSession || !toSession) return json({ ok: false, error: "Session not found." }, 404);
        const idx = fromSession.teams.findIndex((t) => t.id === teamId);
        if (idx === -1) return json({ ok: false, error: "Team not found." }, 404);
        const team = fromSession.teams[idx];
        const destRemaining = capacity(toSession) - playerCount(toSession);
        if (destRemaining < (team.players?.length || 0))
          return json({ ok: false, error: "Not enough room in the destination session." }, 400);
        fromSession.teams.splice(idx, 1);
        toSession.teams.push(team);
        await saveData(store, data);
        return json({ ok: true });
      }

      if (action === "admin-delete-team") {
        if (!isAdmin) return denied();
        const { sessionId, teamId } = body;
        const session = findSession(data, sessionId);
        if (!session) return json({ ok: false, error: "Session not found." }, 404);
        session.teams = session.teams.filter((t) => t.id !== teamId);
        await saveData(store, data);
        return json({ ok: true });
      }

      if (action === "admin-export-csv") {
        if (!isAdmin) return denied();
        const session = findSession(data, body.id);
        if (!session) return json({ ok: false, error: "Session not found." }, 404);
        const rows = [];
        for (const t of session.teams) {
          for (const p of t.players || []) {
            rows.push({
              team: t.name, player: p.name, captain: t.captain_name, mobile: t.captain_mobile,
              payment_status: t.payment_status, amount_paid: t.amount_paid || 0,
            });
          }
        }
        for (const a of session.free_agents || []) {
          rows.push({
            team: "(free agent)", player: a.name, captain: a.name, mobile: a.mobile,
            payment_status: a.payment_status, amount_paid: a.amount_paid || 0,
          });
        }
        return json({ ok: true, rows });
      }

      return json({ ok: false, error: "Unknown action." }, 400);
    }

    return json({ ok: false, error: "Method not allowed." }, 405);
  } catch (e) {
    if (e instanceof Conflict) throw e;
    console.error("runs error", e);
    return json({ ok: false, error: "Something went wrong. Please try again." }, 500);
  }
}

export default async (req) => {
  const rawBody = req.method === "POST" ? await req.text() : "";
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await handle(req, rawBody);
    } catch (e) {
      if (!(e instanceof Conflict)) {
        console.error("runs error", e);
        return json({ ok: false, error: "Something went wrong. Please try again." }, 500);
      }
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 150 * (attempt + 1)));
    }
  }
  return json({ ok: false, error: "Lots of bookings coming in right now. Please try again." }, 503);
};

export const config = { path: "/api/runs" };
