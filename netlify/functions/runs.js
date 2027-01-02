import Stripe from "stripe";
import { getStore } from "@netlify/blobs";
import { checkAdmin, adminRefusal, isLocked, addStrike, sameSecret, LOCKED_MSG } from "../lib/guard.js";
import { findCaptainTeam } from "../lib/team.js";
import { waitingSolos, soloRoom, placeSolo, drawTeams, releaseSolos } from "../lib/solo.js";
import { refundCheckout } from "../lib/refund.js";
import {
  PRICE_PER_HEAD, BREAD_NAMES, OPEN_CUT_PER_PLAYER, OPEN_COURT_HIRE_ESTIMATE, dayBefore, signupsOpen, isReleased,
  shortName, resolveLineup, lineupPlayers, storeLineup, buildLineup, pickName,
} from "../lib/open.js";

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
  if (session.tier !== "blackcode") return session.door_entry ? 0 : entered || OPEN_COURT_HIRE_ESTIMATE;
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
// Site switches. Code Black is always on. open_enabled: the open run page shows runs and takes bookings.
// open_tab: the Open Runs tab shows on the site. free_agents_enabled: solo entries for Code Black.
const DEFAULT_SETTINGS = { open_enabled: false, open_tab: false, free_agents_enabled: false };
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
  if (session.tier === "blackcode") return inTeams; // solos don't hold a seat until their team locks in
  const agents = (session.free_agents || []).filter((a) => a.payment_status === "paid").length;
  return inTeams + agents;
}
function capacity(session) {
  return (session.max_teams || 5) * (session.max_players_per_team || 7);
}

// Total entry money actually paid in for a run.
function collectedFor(session) {
  const per = PRICE_PER_HEAD[session.tier] || PRICE_PER_HEAD.open;
  const paid = (x, heads) => (x.amount_paid != null ? Number(x.amount_paid) || 0 : heads * per);
  const teams = session.teams.reduce((sum, t) => sum + paid(t, t.players?.length || 0), 0);
  // Code Black solos can still be refunded, so they only count once their team is in.
  if (session.tier === "blackcode") return teams;
  return (
    teams +
    (session.free_agents || []).filter((a) => a.payment_status === "paid").reduce((sum, a) => sum + paid(a, 1), 0)
  );
}
const cutFor = (session) => (session.per_player_cut != null ? Number(session.per_player_cut) : OPEN_CUT_PER_PLAYER);
// What the winners actually take home: total actually paid in
// minus court hire minus the flat admin fee. Never negative.
function calcPot(session) {
  const collected = collectedFor(session);
  if (session.tier !== "blackcode") {
    const costs = courtHireFor(session) + playerCount(session) * cutFor(session) + (Number(session.ref_cost) || 0);
    return Math.max(0, Math.round((collected - costs) * 100) / 100);
  }
  const fee = session.admin_fee != null ? Number(session.admin_fee) : DEFAULT_ADMIN_FEE;
  const pot = collected - courtHireFor(session) - fee;
  return Math.max(0, Math.round(pot * 100) / 100);
}

// Public-safe session view. Code Black sessions never leak their access code,
// and the venue location is only included once a team/agent has actually paid
// for that specific booking (checked separately at booking-confirmation time) —
// here we simply never include location for blackcode in the general listing,
// since address reveal happens via the confirmation response, not the list.
function publicSession(session, settings = {}) {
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
  // Live pot on the landing page: the total collected so far (labelled
  // "Excludes fees" on the page), unless switched off in admin.
  base.pot_visible = session.pot_visible !== false;
  base.pot = base.pot_visible ? Math.round(collectedFor(session) * 100) / 100 : null;
  // Location is intentionally withheld from the public list for every run —
  // it's only ever returned directly to someone who has just paid, via the
  // booking-confirmation response, never through the general session list.
  if (session.tier === "blackcode") base.solo_open = !!settings.free_agents_enabled && soloRoom(session) > 0;
  if (session.tier !== "blackcode") {
    // Solos can still join once every team spot is taken, while there's room.
    base.full = paidPlayers >= cap;
    base.teams_full = session.teams.length >= base.max_teams;
    base.solo_count = (session.free_agents || []).filter((a) => a.payment_status === "paid").length;
    base.signups_open = signupsOpen(session);
    base.closes_on = session.date ? dayBefore(session.date) : "";
    base.door_entry = !!session.door_entry;
    base.released = isReleased(session);
    if (base.released) base.lineups = resolveLineup(session).teams.map((t) => ({ name: t.name, players: lineupPlayers(t).map(shortName) }));
  }
  return base;
}

// Winners wall. Kept separately from runs, so deleting an old run never
// wipes its champions. Newest run first.
function championsList(data) {
  return (data.champions || [])
    .slice()
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.id || 0) - (a.id || 0))
    .map((c) => ({ id: c.id, team_name: c.team_name, date: c.date, session_id: c.session_id ?? null, tier: c.tier || "blackcode", players: c.players || [] }));
}

function adminLineup(session) {
  const { teams, unplaced } = resolveLineup(session);
  return {
    built: !!session.lineup, released: isReleased(session),
    teams: teams.map((t) => ({ key: t.key, name: t.name, pool: t.pool, booked: t.booked, solo_ids: t.solos.map((a) => a.id) })),
    unplaced_ids: unplaced.map((a) => a.id),
  };
}
function publicAdminSession(session) {
  const open = session.tier !== "blackcode";
  return {
    ...publicSession(session),
    ...(open ? { lineup: adminLineup(session), signups_closed: !!session.signups_closed, per_player_cut: cutFor(session), ref_cost: Number(session.ref_cost) || 0 } : {}),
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
      solos: (t.solos || []).map((a) => ({ id: a.id, name: a.name, mobile: a.mobile })),
    })),
    solo_held: open ? 0 : waitingSolos(session).reduce((sum, a) => sum + (Number(a.amount_paid) || 0), 0),
    free_agents: (session.free_agents || []).map((a) => ({
      id: a.id, name: a.name, mobile: a.mobile, payment_status: a.payment_status,
      position: a.position || "", rating: a.rating || null, level: a.level || "", approved: !!a.approved, tap: !!a.tap,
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
        return json({ ok: true, settings: getSettings(data), names: BREAD_NAMES, sessions: data.sessions.map(publicAdminSession), champions: championsList(data) });
      }
      const settings = getSettings(data);
      const visible = data.sessions.filter((s) => !s.hidden && (s.tier === "blackcode" || settings.open_enabled));
      return json({ ok: true, settings, sessions: visible.map((s) => publicSession(s, settings)), champions: championsList(data) });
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
        const { sessionId, playerCount: wantCount, bookingType } = body;
        const session = findSession(data, sessionId);
        if (!session || session.hidden) return json({ ok: false, error: "Session not found." }, 404);
        const remaining = capacity(session) - playerCount(session);
        if (bookingType === "agent" && session.tier === "blackcode")
          return json({ ok: true, closed: false, available: soloRoom(session) > 0, remaining: soloRoom(session) });
        const soloOpen = bookingType === "agent";
        const teamsFull = !soloOpen && session.teams.length >= (session.max_teams || 5);
        return json({ ok: true, teams_full: teamsFull, closed: !signupsOpen(session), available: signupsOpen(session) && !teamsFull && remaining >= (Number(wantCount) || 1), remaining });
      }

      // ---- ADMIN actions ----
      const auth = action.startsWith("admin-") ? await checkAdmin(req) : "denied";
      const isAdmin = auth === "ok";
      const denied = () => adminRefusal(auth);

      if (action === "admin-settings") {
        if (!isAdmin) return denied();
        const settings = getSettings(data);
        if (body.open_enabled != null) settings.open_enabled = !!body.open_enabled;
        if (body.open_tab != null) settings.open_tab = !!body.open_tab;
        if (body.free_agents_enabled != null) settings.free_agents_enabled = !!body.free_agents_enabled;
        data.settings = settings;
        await saveData(store, data);
        return json({ ok: true, settings });
      }

      if (action === "admin-create-session") {
        if (!isAdmin) return denied();
        const { tier, date, start_time, end_time, location, location_lat, location_lon, court_hire, admin_fee, code, max_teams, max_players_per_team, hidden, door_entry } = body;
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
          ...(tier === "blackcode" ? {} : { door_entry: !!door_entry, per_player_cut: OPEN_CUT_PER_PLAYER, ref_cost: 0 }),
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
        if (/^\d{4}-\d{2}-\d{2}$/.test(body.date || "")) session.date = body.date;
        if (toMinutes(body.start_time) != null) session.start_time = String(body.start_time);
        if (toMinutes(body.end_time) != null) session.end_time = String(body.end_time);
        if (code?.trim() && session.tier === "blackcode") session.code = code.trim();
        if (max_teams != null) session.max_teams = Number(max_teams) || 5;
        if (max_players_per_team != null) session.max_players_per_team = Number(max_players_per_team) || 7;
        if (pot_visible != null) session.pot_visible = !!pot_visible;
        if (session.tier !== "blackcode") {
          if (body.door_entry != null) session.door_entry = !!body.door_entry;
          if (body.signups_closed != null) session.signups_closed = !!body.signups_closed;
          if (body.per_player_cut != null) session.per_player_cut = Math.max(0, Number(body.per_player_cut) || 0);
          if (body.ref_cost != null) session.ref_cost = Math.max(0, Number(body.ref_cost) || 0);
        }
        await saveData(store, data);
        return json({ ok: true, session: publicAdminSession(session) });
      }

      // ---- Winners wall: "<team> took the bread" ----
      if (action === "admin-crown") {
        if (!isAdmin) return denied();
        const { sessionId, teamId, lineupKey, team_name, date } = body;
        const session = sessionId != null ? findSession(data, Number(sessionId)) : null;
        const team = session && teamId != null ? session.teams.find((t) => t.id === Number(teamId)) : null;
        // Open runs crown from the final line-up, so the players go up with the team.
        const side = session && lineupKey ? resolveLineup(session).teams.find((t) => t.key === lineupKey) : null;
        if (lineupKey && !side) return json({ ok: false, error: "Team not found." }, 404);
        const tier = session ? session.tier : body.tier === "open" ? "open" : "blackcode";
        const name = String(side ? side.name : team ? team.name : team_name || "").trim().slice(0, 60);
        const when = String((session && session.date) || date || "").slice(0, 10);
        if (!name) return json({ ok: false, error: "Pick the winning team or type a team name." }, 400);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(when)) return json({ ok: false, error: "Pick the date of the run." }, 400);
        if (!data.champions) data.champions = [];
        // One winner per run: crowning again replaces the earlier pick.
        if (session) data.champions = data.champions.filter((c) => c.session_id !== session.id);
        data.champions.push({ id: newId(data), session_id: session ? session.id : null, team_name: name, date: when, tier, players: side ? lineupPlayers(side).map(shortName) : [], created_at: new Date().toISOString() });
        await saveData(store, data);
        return json({ ok: true, champions: championsList(data) });
      }
      if (action === "admin-uncrown") {
        if (!isAdmin) return denied();
        data.champions = (data.champions || []).filter((c) => c.id !== Number(body.id));
        await saveData(store, data);
        return json({ ok: true, champions: championsList(data) });
      }

      // ---- Open runs: rate solos, build balanced teams, tweak, announce ----
      if (action.startsWith("admin-open-")) {
        if (!isAdmin) return denied();
        const session = findSession(data, Number(body.id));
        if (!session || session.tier === "blackcode") return json({ ok: false, error: "Open run not found." }, 404);
        const agent = (session.free_agents || []).find((a) => a.id === Number(body.agentId));
        const { teams, unplaced } = resolveLineup(session);

        if (action === "admin-open-rate") {
          if (!agent) return json({ ok: false, error: "Player not found." }, 404);
          const n = Math.round(Number(body.rating));
          agent.rating = n >= 1 && n <= 5 ? n : null;
        } else if (action === "admin-open-remove-solo") {
          if (!agent) return json({ ok: false, error: "Player not found." }, 404);
          session.free_agents = session.free_agents.filter((a) => a !== agent);
        } else if (action === "admin-open-build") {
          if (isReleased(session)) return json({ ok: false, error: "Teams are already up on the site. Take them down first to reshuffle." }, 400);
          const built = buildLineup(session);
          if (built.length < 2) return json({ ok: false, error: "Not enough players for two teams yet." }, 400);
          storeLineup(session, built, false);
        } else if (action === "admin-open-move") {
          if (!agent || agent.payment_status !== "paid") return json({ ok: false, error: "Player not found." }, 404);
          const to = body.to ? teams.find((t) => t.key === body.to) : null;
          if (body.to && !to) return json({ ok: false, error: "Team not found." }, 404);
          for (const t of teams) t.solos = t.solos.filter((a) => a !== agent);
          if (to) {
            if (lineupPlayers(to).length >= (session.max_players_per_team || 7)) return json({ ok: false, error: `${to.name} is full.` }, 400);
            to.solos.push(agent);
          } else if (isReleased(session)) return json({ ok: false, error: "Teams are up on the site, so everyone needs a team." }, 400);
          storeLineup(session, teams);
        } else if (action === "admin-open-name") {
          const t = teams.find((x) => x.key === body.key && x.pool);
          if (!t) return json({ ok: false, error: "Team not found." }, 404);
          const taken = teams.filter((x) => x !== t).map((x) => x.name);
          const want = String(body.name || "").trim().slice(0, 40) || pickName([...taken, t.name]);
          if (taken.some((n) => n.toLowerCase() === want.toLowerCase())) return json({ ok: false, error: "Another team in this run has that name." }, 400);
          t.name = want;
          storeLineup(session, teams);
        } else if (action === "admin-open-release") {
          if (body.released) {
            if (teams.length < 2) return json({ ok: false, error: "Build the teams first." }, 400);
            if (teams.length > (session.max_teams || 5)) return json({ ok: false, error: "There are more teams than spots. Tap Build teams again." }, 400);
            if (unplaced.length) return json({ ok: false, error: `${unplaced.length} solo player${unplaced.length === 1 ? " doesn't" : "s don't"} have a team yet.` }, 400);
            session.signups_closed = true;
          }
          storeLineup(session, teams, !!body.released);
        } else return json({ ok: false, error: "Unknown action." }, 400);

        await saveData(store, data);
        return json({ ok: true, session: publicAdminSession(session) });
      }

      // ---- Code Black solos: approve, draw random teams, place, refund ----
      if (action.startsWith("admin-solo-")) {
        if (!isAdmin) return denied();
        const session = findSession(data, Number(body.id));
        if (!session || session.tier !== "blackcode") return json({ ok: false, error: "Run not found." }, 404);
        const agent = waitingSolos(session).find((a) => a.id === Number(body.agentId));
        const team = session.teams.find((t) => t.id === Number(body.teamId));
        let note = "Saved";

        if (action === "admin-solo-approve") {
          if (!agent) return json({ ok: false, error: "Player not found." }, 404);
          agent.approved = true;
          note = `${agent.name} approved`;
        } else if (action === "admin-solo-draw") {
          const made = drawTeams(session, () => newId(data));
          if (!made.length) return json({ ok: false, error: session.teams.length >= (session.max_teams || 5) ? "All the team spots are taken." : "You need at least 5 approved players." }, 400);
          note = `${made.map((t) => t.name).join(" and ")} locked in`;
        } else if (action === "admin-solo-place") {
          if (!agent || !team) return json({ ok: false, error: "Pick a player and a team." }, 404);
          if ((team.players?.length || 0) >= (session.max_players_per_team || 7)) return json({ ok: false, error: `${team.name} is full.` }, 400);
          agent.approved = true;
          placeSolo(session, agent, team);
          note = `${agent.name} is in ${team.name}`;
        } else if (action === "admin-solo-tapped") {
          // Paid in person with Tap to Pay in the Stripe app. Stripe doesn't tell
          // the site who that was, so Joe adds them once his phone says it's paid.
          const name = String(body.name || "").trim().slice(0, 40), mobile = String(body.mobile || "").trim().slice(0, 20);
          if (!name) return json({ ok: false, error: "Type the player's name." }, 400);
          const paid = PRICE_PER_HEAD.blackcode, at = new Date().toISOString();
          if (body.teamId === "solo") {
            session.free_agents = [...(session.free_agents || []), { id: newId(data), name, mobile, position: "", level: "", approved: true, tap: true, payment_status: "paid", amount_paid: paid, created_at: at }];
          } else {
            if (!team) return json({ ok: false, error: "Pick a team." }, 400);
            if ((team.players?.length || 0) >= (session.max_players_per_team || 7)) return json({ ok: false, error: `${team.name} is full.` }, 400);
            team.players = [...(team.players || []), { name }];
            team.amount_paid = (Number(team.amount_paid) || 0) + paid;
            team.additions = [...(team.additions || []), { id: newId(data), players: [name], mobile, amount_paid: paid, at, spot: true, tap: true }];
          }
          note = `${name} is in`;
        } else if (action === "admin-solo-rename") {
          if (!team?.is_auto_grouped) return json({ ok: false, error: "Team not found." }, 404);
          team.name = pickName(session.teams.map((t) => t.name));
        } else if (action === "admin-solo-break") {
          if (!team?.is_auto_grouped) return json({ ok: false, error: "Team not found." }, 404);
          releaseSolos(session, team);
          session.teams = session.teams.filter((t) => t !== team);
          note = "Players are back on the list";
        } else if (action === "admin-solo-refund") {
          // One player, or everyone without a team. Money goes back first, and
          // only then do they come off the list, so nobody is lost in between.
          // Taps were taken in the Stripe app, so Joe refunds those there. They
          // only come off the list one at a time, when he says it's done.
          const taps = body.all ? waitingSolos(session).filter((a) => a.tap).length : 0;
          const going = body.all ? waitingSolos(session).filter((a) => !a.tap) : agent ? [agent] : [];
          if (!going.length) return json({ ok: false, error: taps ? "Everyone left paid by tap. Refund them in the Stripe app." : "Nobody to refund." }, 404);
          if (!process.env.STRIPE_SECRET_KEY) return json({ ok: false, error: "Payments not configured." }, 500);
          const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
          const done = [];
          for (const a of going) {
            try {
              if (a.stripe_session_id) await refundCheckout(stripe, a.stripe_session_id);
              done.push(a);
            } catch (e) { console.error("solo refund failed", a.id, e); }
          }
          if (!done.length) return json({ ok: false, error: "The refund didn't go through. Try again, or refund them in Stripe." }, 502);
          data.refunded = [...(data.refunded || []), ...done.map((a) => a.stripe_session_id).filter(Boolean)];
          session.free_agents = session.free_agents.filter((a) => !done.includes(a));
          note = `${done.length} refunded${done.length < going.length ? `, ${going.length - done.length} didn't go through. Try again` : ""}${taps ? `. ${taps} paid by tap, refund in the Stripe app` : ""}`;
          if (agent?.tap && !body.all) note = `${agent.name} taken off the list`;
        } else return json({ ok: false, error: "Unknown action." }, 400);

        await saveData(store, data);
        return json({ ok: true, note, session: publicAdminSession(session) });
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
        // Solo players in the team paid on their own, so they go back on the list.
        const gone = session.teams.find((t) => t.id === teamId);
        if (gone && session.tier === "blackcode") releaseSolos(session, gone);
        session.teams = session.teams.filter((t) => t.id !== teamId);
        await saveData(store, data);
        return json({ ok: true });
      }

      if (action === "admin-export-csv") {
        if (!isAdmin) return denied();
        const session = findSession(data, body.id);
        if (!session) return json({ ok: false, error: "Session not found." }, 404);
        const rows = [];
        const sides = session.tier === "blackcode" ? [] : resolveLineup(session).teams;
        const sideOf = (a) => sides.find((t) => t.solos.includes(a))?.name;
        for (const t of session.teams) {
          for (const p of t.players || []) {
            rows.push({
              team: t.name, player: p.name, captain: t.captain_name, mobile: (t.solos || []).find((a) => a.name === p.name)?.mobile || t.captain_mobile,
              payment_status: t.payment_status, amount_paid: t.amount_paid || 0,
            });
          }
        }
        for (const a of session.free_agents || []) {
          rows.push({
            team: sideOf(a) || "(free agent)", player: a.name, position: a.position || "", captain: a.name, mobile: a.mobile,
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
