/** The only read-only League routes the renderer needs to request directly. */
export const LEAGUE_READS = {
  summoner: "/lol-summoner/v1/current-summoner",
  version: "/lol-patch/v1/game-version",
  items: "/lol-game-data/assets/v1/items.json",
  augments: "/lol-game-data/assets/v1/cherry-augments.json",
} as const

export type LeagueReadPath = (typeof LEAGUE_READS)[keyof typeof LEAGUE_READS]

export function leagueReadPath(value: unknown): LeagueReadPath {
  const path = Object.values(LEAGUE_READS).find((entry) => entry === value)
  if (!path) throw new Error("Unsupported League client request")
  return path
}

/** The local build includes a revision and a branch suffix, e.g. 16.24.8469498+branch… */
export function leagueClientVersion(value: unknown): string | undefined {
  return typeof value === "string" ? /^(\d{1,3}\.\d{1,3})(?:\.|\+|$)/.exec(value.trim())?.[1] : undefined
}
