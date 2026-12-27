/** Only ranks with a fixed, positive LP threshold can be used as goals. */
export const RANK_GOAL_TIERS = [
  "BRONZE",
  "SILVER",
  "GOLD",
  "PLATINUM",
  "EMERALD",
  "DIAMOND",
  "MASTER",
]

export const DIVISIONS = ["IV", "III", "II", "I"]
export const POINTS_PER_DIVISION = 100
export const APEX_TIERS = new Set(["MASTER", "GRANDMASTER", "CHALLENGER"])

/** Master and higher share a continuous LP scale without divisions. */
export function tierFloor(tier: string): number {
  const name = tier?.toUpperCase()
  const index = RANK_GOAL_TIERS.indexOf(APEX_TIERS.has(name) ? "MASTER" : name)
  return (index + 1) * DIVISIONS.length * POINTS_PER_DIVISION
}
