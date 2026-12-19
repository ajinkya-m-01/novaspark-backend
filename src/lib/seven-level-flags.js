/**
 * Reads the REAL compensation flags from seven_level_definitions so API responses never claim
 * compensation is on when the database says it is off. Fails closed: if the table cannot be read,
 * everything reports as disabled.
 */
export async function loadCompensationState(supabase) {
  const { data, error } = await supabase
    .from("seven_level_definitions")
    .select("level, compensation_enabled, review_status")
    .order("level", { ascending: true });
  const rows = error || !Array.isArray(data) ? [] : data;
  return summarizeCompensation(rows);
}

/** Pure helper (also used for rows a route has already loaded). */
export function summarizeCompensation(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const enabledLevels = list.filter((r) => r.compensation_enabled === true).map((r) => Number(r.level));
  const statuses = [...new Set(list.map((r) => r.review_status).filter(Boolean))];
  return {
    available: list.length > 0,
    anyEnabled: enabledLevels.length > 0,
    allEnabled: list.length > 0 && enabledLevels.length === list.length,
    enabledLevels,
    reviewStatus: statuses.length === 0 ? "unavailable" : statuses.length === 1 ? statuses[0] : "mixed",
  };
}
