import { publicAssetUrl } from "./assets"
import { api } from "./api"
import { loadDataDragonVersion } from "./ddragon"
import { itemAsset } from "./items"

const DDRAGON = "https://ddragon.leagueoflegends.com"
const COMMUNITY = "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global"
const OBJECTIVE_ASSETS = "game-data/ui/objectives"

export interface GameAsset {
  name: string
  description?: string
  icon: string
  rarity?: string
}

export interface GameAssetCatalog {
  version: string
  augmentSource?: "league_client" | "communitydragon"
  items: Record<number, GameAsset>
  augments: Record<number, GameAsset>
  abilities: Record<number, GameAsset[]>
}

export type AugmentRarity = "Silver" | "Gold" | "Prismatic"

interface DDragonChampion {
  key?: string
  spells?: Array<{
    name?: string
    description?: string
    image?: { full?: string }
  }>
}

interface CommunityItem {
  id?: number | string
  name?: string
  description?: string
  iconPath?: string
}

interface CommunityAugment {
  id?: number | string
  nameTRA?: string
  name?: string
  descriptionTRA?: string
  summaryDescription?: string
  description?: string
  iconPath?: string
  augmentSmallIconPath?: string
  rarity?: string
}

let catalogPromise: Promise<GameAssetCatalog> | undefined

function normalizeCatalogId(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return undefined
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export { normalizeCatalogId as normalizeAugmentId }

/** Riot prefixes Cherry/Mayhem rarity enum values with `k` in game data. */
export function normalizeAugmentRarity(value: unknown): AugmentRarity | undefined {
  if (typeof value === "number") {
    return ({ 1: "Silver", 2: "Gold", 3: "Prismatic" } as const)[value]
  }
  if (typeof value !== "string") return undefined
  const normalized = value.trim().replace(/^k/i, "").toLowerCase()
  if (normalized === "silver" || normalized === "1") return "Silver"
  if (normalized === "gold" || normalized === "2") return "Gold"
  if (normalized === "prismatic" || normalized === "3") return "Prismatic"
  return undefined
}

function nonEmptyString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function communityIcon(path?: string) {
  if (typeof path !== "string" || !path.trim()) return ""
  const normalized = path.replace(/^\/+/, "").toLowerCase()
  const assetIndex = normalized.indexOf("assets/")
  return `${COMMUNITY}/default/${assetIndex >= 0 ? normalized.slice(assetIndex + 7) : normalized}`
}

export function itemIconUrl(itemId?: number, version = "latest") {
  if (!itemId) return publicAssetUrl("recall-icon.png")
  const bundled = itemAsset(itemId)
  if (!bundled.fallback) return bundled.iconUrl
  return version === "latest"
    ? publicAssetUrl("recall-icon.png")
    : `${DDRAGON}/cdn/${version}/img/item/${itemId}.png`
}

/** League-client match-history art for objectives Data Dragon does not expose. */
export function timelineObjectiveIconUrl(
  type: string,
  objective?: string,
  teamId?: number,
) {
  const team = teamId === 200 ? 200 : 100
  const token = (objective ?? "").toUpperCase().replaceAll("_", "")
  if (type === "TURRET_PLATE_DESTROYED") return publicAssetUrl(`${OBJECTIVE_ASSETS}/tower-${team}.png`)
  if (type === "BUILDING_KILL") {
    if (token.includes("INHIBITOR")) return publicAssetUrl(`${OBJECTIVE_ASSETS}/inhibitor-${team}.png`)
    if (token.includes("NEXUS")) {
      return publicAssetUrl(`${OBJECTIVE_ASSETS}/nexus_building_${team === 100 ? "blue" : "red"}.png`)
    }
    return publicAssetUrl(`${OBJECTIVE_ASSETS}/tower-${team}.png`)
  }
  if (type !== "ELITE_MONSTER_KILL") return undefined
  if (token.includes("BARON")) return publicAssetUrl(`${OBJECTIVE_ASSETS}/baron-${team}.png`)
  if (token.includes("HERALD")) return publicAssetUrl(`${OBJECTIVE_ASSETS}/herald-${team}.png`)
  if (token.includes("ELDER")) return publicAssetUrl(`${OBJECTIVE_ASSETS}/elder-${team}.png`)
  if (token.includes("HORDE") || token.includes("GRUB")) return publicAssetUrl(`${OBJECTIVE_ASSETS}/void-grub.png`)
  if (token.includes("VILEMAW")) return publicAssetUrl(`${OBJECTIVE_ASSETS}/vilemaw-${team}.png`)
  if (token.includes("DRAGON")) return publicAssetUrl(`${OBJECTIVE_ASSETS}/dragon-${team}.png`)
  return undefined
}

/** Single-frame objective art for persistent map occupants. */
export function playbackWorldObjectiveIconUrl(
  kind: "dragon" | "elder" | "baron" | "herald" | "void-grub",
) {
  const file = kind === "void-grub" ? "void-grub.png" : `${kind}-100.png`
  return publicAssetUrl(`${OBJECTIVE_ASSETS}/${file}`)
}

/** League-client icons used to keep review feeds visually native to League. */
export const timelineKillIconUrl = () => publicAssetUrl("game-data/ui/timeline-kill.png")
export const aramPoroIconUrl = () => publicAssetUrl("game-data/ui/aram-poro.png")

async function fetchCatalog<T>(url: string): Promise<T | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(6_000) })
    if (response.ok) return await response.json() as T
  } catch {
    // Game reviews must remain usable when a CDN or network is unavailable.
  }
  return undefined
}

async function clientCatalog<T>(
  read: () => Promise<unknown>,
  filename: string,
): Promise<{ rows: T[]; source: "league_client" | "communitydragon" }> {
  // A connected League client has the current mode-specific assets even when
  // a public mirror is behind. Older clients may omit either catalog.
  const validRows = (rows: unknown): T[] => Array.isArray(rows)
    ? rows.filter((row) => row && typeof row === "object" && normalizeCatalogId(row.id) !== undefined)
    : []
  const local = validRows(await Promise.resolve().then(read).catch(() => undefined))
  if (local.length) return { rows: local, source: "league_client" }
  const rows = validRows(await fetchCatalog<unknown>(`${COMMUNITY}/en_gb/v1/${filename}.json`))
  return { rows, source: "communitydragon" }
}

async function loadCatalog(): Promise<GameAssetCatalog> {
  const patch = loadDataDragonVersion()
  const [clientItems, augmentData, version, championData] = await Promise.all([
    clientCatalog<CommunityItem>(api.getClientItems, "items"),
    clientCatalog<CommunityAugment>(api.getClientAugments, "cherry-augments"),
    patch,
    patch.then((version) => fetchCatalog<{ data?: Record<string, DDragonChampion> }>(
      `${DDRAGON}/cdn/${version}/data/en_US/championFull.json`,
    )),
  ])
  const items: Record<number, GameAsset> = {}
  const augments: Record<number, GameAsset> = {}
  const abilities: Record<number, GameAsset[]> = {}
  for (const item of clientItems.rows) {
    const itemId = normalizeCatalogId(item.id)
    if (itemId === undefined) continue
    const bundled = itemAsset(itemId)
    items[itemId] = {
      name: nonEmptyString(item.name) ?? bundled.name,
      description: nonEmptyString(item.description),
      icon: bundled.fallback ? communityIcon(item.iconPath) || itemIconUrl(itemId, version) : bundled.iconUrl,
    }
  }
  for (const augment of augmentData.rows) {
    const augmentId = normalizeCatalogId(augment.id)
    if (augmentId === undefined) continue
    augments[augmentId] = {
      name: nonEmptyString(augment.nameTRA) ?? nonEmptyString(augment.name) ?? `Augment ${augmentId}`,
      description: nonEmptyString(augment.descriptionTRA) ?? nonEmptyString(augment.summaryDescription) ??
        nonEmptyString(augment.description),
      icon: communityIcon(augment.augmentSmallIconPath) || communityIcon(augment.iconPath),
      rarity: normalizeAugmentRarity(augment.rarity),
    }
  }
  for (const champion of Object.values(championData?.data ?? {})) {
    const championId = Number(champion?.key)
    if (!Number.isSafeInteger(championId) || championId <= 0 || !Array.isArray(champion.spells)) continue
    abilities[championId] = champion.spells.map((spell, index) => {
      const icon = nonEmptyString(spell?.image?.full)
      return {
        name: nonEmptyString(spell?.name) ?? `Ability ${index + 1}`,
        description: nonEmptyString(spell?.description),
        icon: icon
          ? `${DDRAGON}/cdn/${version}/img/spell/${encodeURIComponent(icon)}`
          : publicAssetUrl("recall-icon.png"),
      }
    })
  }
  return { version, items, augments, abilities, augmentSource: augmentData.source }
}

export function loadGameAssets(): Promise<GameAssetCatalog> {
  if (!catalogPromise) {
    const pending = loadCatalog()
    catalogPromise = pending
    void pending.then((catalog) => {
      if (!Object.keys(catalog.augments).length || !Object.keys(catalog.items).length ||
          !Object.keys(catalog.abilities).length) {
        if (catalogPromise === pending) catalogPromise = undefined
      }
    }, () => { if (catalogPromise === pending) catalogPromise = undefined })
  }
  return catalogPromise
}
