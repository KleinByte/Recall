import champions from "../data/champions.json"
import type { AramStats, ChampionStats } from "../types/lol"

// League of Legends Wiki contributors, CC BY-SA 3.0. Read only numeric
// balance facts. Do not evaluate the downloaded Lua or render its text.
export const ARAM_SOURCE = "https://wiki.leagueoflegends.com/en-us/Module:ChampionData/data"
export const ARAM_REFRESH_MS = 24 * 60 * 60 * 1_000
const knownIds = Object.keys(champions).map(Number)
const keys = {
  dmg_dealt: "aramDamageDealt",
  dmg_taken: "aramDamageTaken",
  healing: "aramHealing",
  shielding: "aramShielding",
  ability_haste: "aramAbilityHaste",
  tenacity: "aramTenacity",
  total_as: "aramAttackSpeed",
  energyregen_mod: "aramEnergyRegen",
} as const satisfies Record<string, keyof ChampionStats>

export type AramBalance = {
  source: "league-wiki"
  checkedAt: number
  modifiedAt?: number
  stats: AramStats
}

export function parseAramModifiers(text: string): AramStats {
  const result: AramStats = {}
  for (const entry of text.split(/^  \["[^"\r\n]+"\]\s*=\s*\{/m).slice(1)) {
    const id = Number(entry.match(/\["id"\]\s*=\s*(\d+)\s*,/)?.[1])
    if (!Number.isSafeInteger(id) || id <= 0 || result[id]) continue
    // Champion forms share an ID. The base entry comes first.
    const modifiers = entry.match(/\["aram"\]\s*=\s*\{([^{}]*)\}/)?.[1]
    if (entry.includes('["aram"]') && !modifiers) throw new Error("Incomplete ARAM modifiers")
    const stats: ChampionStats = {
      aramDamageDealt: 0, aramDamageTaken: 0, aramHealing: 0, aramShielding: 0,
      aramAbilityHaste: 0, aramTenacity: 0, aramAttackSpeed: 0, aramEnergyRegen: 0,
    }
    if (modifiers) {
      for (const [field, key] of Object.entries(keys)) {
        const value = modifiers.match(new RegExp('\\["' + field + '"\\]\\s*=\\s*([^,\\s]+)'))?.[1]
        if (!value) continue
        const number = Number(value)
        const haste = key === "aramAbilityHaste"
        if (!Number.isFinite(number) || (haste ? Math.abs(number) > 100 : number <= 0 || number > 2)) {
          throw new Error("Invalid ARAM modifier")
        }
        stats[key] = haste ? number : Math.round((number - 1) * 1000) / 10
      }
    }
    result[id] = stats
  }
  return result
}

export function isAramBalance(value: unknown): value is AramBalance {
  const data = value as Partial<AramBalance> | undefined
  if (data?.source !== "league-wiki" || !Number.isFinite(data.checkedAt) ||
      (data.modifiedAt !== undefined && !Number.isFinite(data.modifiedAt)) || !data.stats) return false
  // Reject truncated downloads, stale legacy aliases, and format changes
  // that would silently turn the whole roster into unmodified champions.
  const stats = data.stats
  return knownIds.every((id) => Object.values(keys).every((key) => Number.isFinite(stats[id]?.[key]))) &&
    knownIds.some((id) => stats[id].aramDamageDealt !== 0 && stats[id].aramDamageTaken !== 0)
}

export async function fetchAramBalance(): Promise<AramBalance> {
  const response = await fetch(ARAM_SOURCE + "?action=raw", {
    cache: "no-cache", credentials: "omit", referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) throw new Error("ARAM balance data is unavailable")
  const modified = Date.parse(response.headers.get("last-modified") ?? "")
  const data: AramBalance = {
    source: "league-wiki", checkedAt: Date.now(),
    modifiedAt: Number.isFinite(modified) ? modified : undefined,
    stats: parseAramModifiers(await response.text()),
  }
  if (!isAramBalance(data)) throw new Error("Incomplete ARAM balance catalog")
  return data
}
