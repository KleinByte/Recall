/** Identity fields shared by the Live Client's active player and roster. */
export interface LiveClientIdentity {
  riotId?: string
  riotIdGameName?: string
  riotIdTagLine?: string
  summonerName?: string
}

function clean(value?: string) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function normalized(value: string) {
  return value.toLowerCase().replace(/\s+/g, " ")
}

function baseIdentity(value: string) {
  return value.split("#", 1)[0]
}

function identifiers(value?: LiveClientIdentity) {
  const gameName = clean(value?.riotIdGameName)
  const tagLine = clean(value?.riotIdTagLine)
  return [
    clean(value?.riotId),
    gameName && tagLine ? `${gameName}#${tagLine}` : undefined,
    gameName,
    clean(value?.summonerName),
  ].filter((entry): entry is string => Boolean(entry))
}

function activeIdentities(active?: LiveClientIdentity, previous?: string) {
  const ids = identifiers(active)
  const fallback = clean(previous)
  // An earlier snapshot can supply a missing tag, but never override a
  // different name or a tag provided by the current active player.
  if (fallback && (!ids.length || (!ids.some((id) => id.includes("#")) &&
      ids.some((id) => normalized(id) === baseIdentity(normalized(fallback)))))) {
    ids.push(fallback)
  }
  return ids
}

export function preferredRiotId(value?: LiveClientIdentity, previous?: string) {
  const ids = activeIdentities(value, previous)
  return ids.find((id) => id.includes("#")) ?? ids[0]
}

/** Both live snapshots and jungle evidence must identify the same player. */
export function localPlayerIndex(
  active: LiveClientIdentity | undefined,
  players: LiveClientIdentity[],
  previous?: string,
) {
  const ids = activeIdentities(active, previous).map(normalized)
  const roster = players.map((entry) => identifiers(entry).map(normalized))
  const tagged = new Set(ids.filter((id) => id.includes("#")))
  if (tagged.size) {
    const matches = roster.flatMap((entries, index) =>
      entries.some((id) => tagged.has(id)) ? [index] : [])
    if (matches.length) return matches.length === 1 ? matches[0] : undefined
  }
  const names = new Set(ids.map(baseIdentity))
  const matches = roster.flatMap((entries, index) =>
    entries.some((id) => names.has(baseIdentity(id))) ? [index] : [])
  if (matches.length !== 1) return undefined
  const index = matches[0]
  if (tagged.size && roster[index].some((id) => id.includes("#"))) return undefined
  return index
}
