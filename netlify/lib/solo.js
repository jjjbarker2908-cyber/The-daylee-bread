// Code Black solo players. They pay to go on the list, Joe approves each one,
// and approved players are drawn into random teams. Until a team is locked in
// their money is only held: it isn't in the pot and it can be refunded.
import { MIN_PLAYERS, pickName } from "./open.js";

const maxPer = (s) => s.max_players_per_team || 7;
const freeSlots = (s) => Math.max(0, (s.max_teams || 5) - s.teams.length);

export const waitingSolos = (s) => (s.free_agents || []).filter((a) => a.payment_status === "paid");
export const soloRoom = (s) => Math.max(0, freeSlots(s) * maxPer(s) - waitingSolos(s).length);

// A solo player by their Stripe checkout, whether waiting or already in a team.
export function findSolo(data, checkoutId) {
  for (const session of data.sessions) {
    const waiting = (session.free_agents || []).find((a) => a.stripe_session_id === checkoutId);
    if (waiting) return { session, agent: waiting, team: null };
    for (const team of session.teams) {
      const agent = (team.solos || []).find((a) => a.stripe_session_id === checkoutId);
      if (agent) return { session, agent, team };
    }
  }
  return null;
}

// Moves a waiting player into a team for good: their money joins the pot.
export function placeSolo(session, agent, team) {
  session.free_agents = session.free_agents.filter((a) => a !== agent);
  team.players = [...(team.players || []), { name: agent.name }];
  team.solos = [...(team.solos || []), agent];
  team.amount_paid = Math.round(((Number(team.amount_paid) || 0) + (Number(agent.amount_paid) || 0)) * 100) / 100;
}

// Draws approved players into as many teams of 5 to 7 as there are spots for.
// Anyone over stays approved and waiting. Returns the new teams.
export function drawTeams(session, newId, rand = Math.random) {
  const min = MIN_PLAYERS.blackcode;
  const pool = waitingSolos(session).filter((a) => a.approved);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const count = Math.min(Math.floor(pool.length / min), freeSlots(session));
  const made = [];
  for (let i = 0; i < count; i++) {
    const team = {
      id: newId(), name: pickName(session.teams.map((t) => t.name), rand),
      captain_name: "Solo team", captain_mobile: "", players: [], solos: [],
      payment_status: "paid", amount_paid: 0, is_auto_grouped: true,
      created_at: new Date().toISOString(),
    };
    session.teams.push(team);
    made.push(team);
  }
  pool.slice(0, count * maxPer(session)).forEach((a, i) => placeSolo(session, a, made[i % count]));
  return made;
}

// Puts everyone who paid on their own back on the approved list.
export function releaseSolos(session, team) {
  const spot = (team.additions || []).filter((x) => x.spot && team.is_auto_grouped).map((x) => ({
    id: x.id, name: x.players[0], mobile: x.mobile || "", payment_status: "paid",
    amount_paid: x.amount_paid, stripe_session_id: x.stripe_session_id, created_at: x.at, tap: !!x.tap,
  }));
  session.free_agents = [...(session.free_agents || []), ...[...(team.solos || []), ...spot].map((a) => ({ ...a, approved: true }))];
}
