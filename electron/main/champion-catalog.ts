import type { PrimaryArchetype } from "../../src/shared/champion-archetypes.js"
import { resolvePrimaryArchetype } from "./matches/match-grade-taxonomy.js"
import { CHAMPION_CLASSES } from "./matches/champion-classes.js"
import portraitManifest from "../../resources/champion-portraits/manifest.json" with { type: "json" }
import type { LcuClient } from "./lcu-client.js"

export interface ChampionCatalogEntry {
  id: number
  alias: string
  name: string
  roles: string[]
  primaryArchetype: PrimaryArchetype
  isVisibleInClient: boolean
}

function champion(value: unknown): ChampionCatalogEntry | undefined {
  if (!value || typeof value !== "object") return undefined

  const entry = value as Partial<ChampionCatalogEntry>
  if (!Number.isInteger(entry.id) || (entry.id ?? 0) <= 0) return undefined
  if (typeof entry.name !== "string" || entry.name.trim() === "") return undefined

  return {
    id: entry.id!,
    alias: typeof entry.alias === "string" ? entry.alias : "",
    name: entry.name.trim(),
    roles: Array.isArray(entry.roles)
      ? entry.roles.filter((role): role is string => typeof role === "string")
      : [],
    // Always resolve from the canonical Grade taxonomy. Persisted
    // catalogs from older releases cannot leave the renderer with stale data.
    primaryArchetype: resolvePrimaryArchetype(entry.id),
    isVisibleInClient: entry.isVisibleInClient !== false,
  }
}

/**
 * Produces a durable union of every valid champion catalog Recall has seen.
 * New metadata wins, but a partial or temporarily smaller client response can
 * never erase names that were already known.
 */
export function mergeChampionCatalog(
  stored: unknown,
  fetched: unknown = [],
): ChampionCatalogEntry[] {
  const merged = new Map<number, ChampionCatalogEntry>()

  for (const source of [stored, fetched]) {
    if (!Array.isArray(source)) continue
    for (const value of source) {
      const entry = champion(value)
      if (entry) merged.set(entry.id, entry)
    }
  }

  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** A first offline launch has no inventory yet. Prefer any remembered
 * localized names, visibility flags or newer champions over this fallback. */
const bundled = portraitManifest.champions.map(({ id, name, assetKey }) => ({
  id, name, alias: assetKey, roles: CHAMPION_CLASSES.get(id) ?? [],
}))

export function offlineChampionCatalog(stored: unknown) {
  return mergeChampionCatalog(bundled, stored)
}

export async function readChampionCatalog(client: Pick<LcuClient, "request">, summonerId: number) {
  const paths = ["/lol-game-data/assets/v1/champion-summary.json"]
  if (Number.isSafeInteger(summonerId) && summonerId > 0) {
    paths.unshift(`/lol-champions/v1/inventories/${summonerId}/champions-minimal`)
  }
  for (const path of paths) {
    try {
      const entries = mergeChampionCatalog(await client.request(path))
      if (entries.length) return entries
    } catch {
      // During sign-in the static game-data endpoint may be ready first.
    }
  }
  return []
}
