// Finding a captain's team for "Add players" without logins.
// The captain proves it's their team with the team name plus the mobile
// they booked with. Mobiles are compared on digits only, and +61 4xx is
// treated the same as 04xx.

export function normMobile(m) {
  let d = String(m || "").replace(/\D/g, "");
  if (d.startsWith("61") && d.length === 11) d = "0" + d.slice(2);
  return d;
}

function normName(n) {
  return String(n || "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function findCaptainTeam(session, teamName, captainMobile) {
  const name = normName(teamName);
  const mob = normMobile(captainMobile);
  if (!name || mob.length < 8) return null;
  return (
    (session.teams || []).find(
      (t) => !t.is_auto_grouped && normName(t.name) === name && normMobile(t.captain_mobile) === mob
    ) || null
  );
}
