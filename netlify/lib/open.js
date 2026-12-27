// Open run rules: prices, sign-up cut-off, bread nicknames, and turning
// booked teams + solo sign-ups into balanced line-ups.

export const PRICE_PER_HEAD = { open: 20, blackcode: 20 };
// Open run teams can book short; solos fill the gaps.
export const MIN_PLAYERS = { blackcode: 5, open: 3 };
export const POSITIONS = ["Guard", "Wing", "Big"];
export const TEAM_SIZE = 5;
export const OPEN_CUT_PER_PLAYER = 3;
export const OPEN_COURT_HIRE_ESTIMATE = 150;

export const BREAD_NAMES = [
  "Breadwinners", "Bread Gang", "Bread One", "Bread Two", "Bread Three", "Bread Four", "Bread Five",
  "Leftovers", "Sourdough", "Crumbs", "Fresh Batch", "Rise Up", "Day Old", "Upper Crust", "The Bakery",
  "Dough Boys", "Toasted", "Rye", "Brioche", "Focaccia", "Ciabatta", "Baguette", "Pumpernickel", "Flatbread",
  "Cornbread", "Garlic Bread", "Wholegrain", "Multigrain", "Half Loaf", "Full Loaf", "Last Slice", "First Slice",
  "End Piece", "Thick Cut", "Slow Rise", "Proof", "Starter", "Yeast Side", "Flour Power", "Knead It",
  "Bread Line", "Breadbasket", "Bakers Dozen", "Hot Loaf", "Golden Crust", "Stone Baked", "Wood Fired",
  "Early Bake", "Butter Side Up", "Daily Dough",
];

// Sign-ups close at 6 PM Melbourne time the day before the run.
export const CLOSE_TIME = "18:00";
export function dayBefore(date) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
export function melbourneNow(now = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Australia/Melbourne", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(now).map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
export function signupsOpen(session, now = new Date()) {
  if (session.tier === "blackcode") return true;
  if (session.signups_closed || isReleased(session)) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(session.date || "")) return true;
  return melbourneNow(now) < `${dayBefore(session.date)}T${CLOSE_TIME}`;
}
export function isReleased(session) {
  return !!(session.lineup && session.lineup.released);
}

// Public pages show first name + last initial only.
export function shortName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] || "";
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

const paidSolos = (session) => (session.free_agents || []).filter((a) => a.payment_status === "paid");
const ratingOf = (a) => Number(a.rating) || 3;
const maxPer = (session) => session.max_players_per_team || 7;

// The line-up as it stands now: drops anyone deleted since, adds teams that
// booked since, and lists solos who don't have a team yet.
export function resolveLineup(session) {
  const solos = new Map(paidSolos(session).map((a) => [a.id, a]));
  const stored = (session.lineup && session.lineup.teams) || [];
  const booked = new Map(session.teams.map((t) => [`t${t.id}`, t]));
  const teams = [];
  const used = new Set();
  const take = (ids) => (ids || []).filter((id) => solos.has(id) && !used.has(id)).map((id) => { used.add(id); return solos.get(id); });
  for (const e of stored) {
    if (e.key[0] === "t") {
      const t = booked.get(e.key);
      if (!t) continue;
      booked.delete(e.key);
      teams.push({ key: e.key, name: t.name, pool: false, booked: (t.players || []).map((p) => p.name), solos: take(e.solos) });
    } else {
      teams.push({ key: e.key, name: e.name, pool: true, booked: [], solos: take(e.solos) });
    }
  }
  for (const [key, t] of booked) teams.push({ key, name: t.name, pool: false, booked: (t.players || []).map((p) => p.name), solos: [] });
  return { teams, unplaced: [...solos.values()].filter((a) => !used.has(a.id)) };
}
export const lineupPlayers = (t) => [...t.booked, ...t.solos.map((a) => a.name)];
const sizeOf = (t) => t.booked.length + t.solos.length;

export function storeLineup(session, teams, released) {
  session.lineup = {
    teams: teams.map((t) => ({ key: t.key, name: t.name, solos: t.solos.map((a) => a.id) })),
    released: released != null ? !!released : isReleased(session),
  };
}

export function pickName(taken, rand = Math.random) {
  const no = new Set([...taken].map((n) => String(n).trim().toLowerCase()));
  const free = BREAD_NAMES.filter((n) => !no.has(n.toLowerCase()));
  return free.length ? free[Math.floor(rand() * free.length)] : `Bread ${no.size + 1}`;
}

function shuffle(a, rand) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Lower is fairer: even average ratings first, then an even spread of
// guards, wings and bigs. Booked players count as an average 3.
function unfairness(teams) {
  const full = teams.filter((t) => sizeOf(t) > 0);
  if (full.length < 2) return 0;
  const variance = (xs) => { const m = xs.reduce((s, x) => s + x, 0) / xs.length; return xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length; };
  let cost = variance(full.map((t) => (t.booked.length * 3 + t.solos.reduce((s, a) => s + ratingOf(a), 0)) / sizeOf(t))) * 40;
  const pool = full.filter((t) => t.pool);
  if (pool.length > 1) for (const p of POSITIONS) cost += variance(pool.map((t) => t.solos.filter((a) => a.position === p).length)) * 2;
  return cost;
}

// 1. Solos fill teams that booked short. 2. Everyone left makes teams of five.
// 3. Leftovers are spread one per team, starting with the last team to sign up.
// Then solos are swapped around until the teams are as even as they'll go.
export function buildLineup(session, rand = Math.random) {
  const previous = resolveLineup(session).teams.filter((t) => t.pool).map((t) => t.name);
  const teams = session.teams
    .slice().sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")))
    .map((t) => ({ key: `t${t.id}`, name: t.name, pool: false, booked: (t.players || []).map((p) => p.name), solos: [] }));
  const bookedCount = teams.length;
  let left = paidSolos(session).length;
  const seats = teams.map(() => 0);
  const size = (i) => teams[i].booked.length + seats[i];

  while (left > 0) { // emptiest short team first
    const short = teams.map((_, i) => i).filter((i) => size(i) < TEAM_SIZE).sort((a, b) => size(a) - size(b));
    if (!short.length) break;
    seats[short[0]]++; left--;
  }
  const taken = teams.map((t) => t.name);
  while (left >= TEAM_SIZE && teams.length < (session.max_teams || 5)) {
    let name = previous.shift();
    if (!name || taken.includes(name)) name = pickName(taken, rand);
    taken.push(name);
    teams.push({ key: `p${teams.length - bookedCount + 1}`, name, pool: true, booked: [], solos: [] });
    seats.push(TEAM_SIZE); left -= TEAM_SIZE;
  }
  // Last booked team first, back through the booked teams, then the pool teams.
  const order = [];
  for (let i = bookedCount - 1; i >= 0; i--) order.push(i);
  for (let i = teams.length - 1; i >= bookedCount; i--) order.push(i);
  while (left > 0) {
    const room = order.filter((i) => size(i) < maxPer(session)).sort((a, b) => size(a) - size(b));
    if (!room.length) break;
    seats[room[0]]++; left--;
  }

  const total = seats.reduce((s, n) => s + n, 0);
  let best = null, bestCost = Infinity;
  for (let round = 0; round < 6 && total; round++) {
    const deck = shuffle(paidSolos(session), rand);
    let at = 0;
    const trial = teams.map((t, i) => ({ ...t, solos: deck.slice(at, (at += seats[i])) }));
    let cost = unfairness(trial);
    for (let improved = true; improved; ) {
      improved = false;
      for (let a = 0; a < trial.length; a++) for (let b = a + 1; b < trial.length; b++)
        for (let i = 0; i < trial[a].solos.length; i++) for (let j = 0; j < trial[b].solos.length; j++) {
          const A = trial[a].solos, B = trial[b].solos;
          [A[i], B[j]] = [B[j], A[i]];
          const c = unfairness(trial);
          if (c < cost - 1e-9) { cost = c; improved = true; } else [A[i], B[j]] = [B[j], A[i]];
        }
    }
    if (cost < bestCost) { best = trial; bestCost = cost; }
  }
  return best || teams;
}
