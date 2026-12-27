import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchAramBalance, isAramBalance, parseAramModifiers } from "../src/helpers/aram-balance"
import champions from "../src/data/champions.json"

function entry(id: number, fields = "") {
  return '  ["Sample ' + id + '"] = {\n    ["id"] = ' + id + ',\n' +
    (fields ? '    ["aram"] = {\n' + fields + '\n    },\n' : "") +
    '    ["urf"] = { ["dmg_taken"] = 1.5 },\n  },\n'
}

const modifiers = '["dmg_dealt"] = 1.05, ["dmg_taken"] = 0.9, ["ability_haste"] = -10,\n' +
  '["total_as"] = 1.025, ["energyregen_mod"] = 1.2, ["healing"] = 1,'

afterEach(() => vi.unstubAllGlobals())

describe("classic ARAM balance reference", () => {
  it("converts multipliers to percentages while keeping flat haste and the base champion form", () => {
    const result = parseAramModifiers(entry(150, modifiers) + entry(150) + entry(1))
    expect(result[150]).toEqual({
      aramAbilityHaste: -10, aramAttackSpeed: 2.5, aramDamageDealt: 5, aramDamageTaken: -10,
      aramEnergyRegen: 20, aramHealing: 0, aramShielding: 0, aramTenacity: 0,
    })
    expect(Object.values(result[1]).every((amount) => amount === 0)).toBe(true)
    expect(result[99]).toBeUndefined()
  })

  it("rejects legacy, corrupt, empty and truncated responses before replacing the cache", async () => {
    expect(isAramBalance({ Ahri: { aramDamageTaken: 0 } })).toBe(false)
    expect(() => parseAramModifiers(entry(1, '["dmg_dealt"] = 0,'))).toThrow("Invalid")
    expect(() => parseAramModifiers(entry(1, '["healing"] = unknown,'))).toThrow("Invalid")
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(entry(1, modifiers)))
      .mockResolvedValueOnce(new Response("<html>Try again</html>"))
    vi.stubGlobal("fetch", fetch)
    await expect(fetchAramBalance()).rejects.toThrow("Incomplete")
    await expect(fetchAramBalance()).rejects.toThrow("Incomplete")
  })

  it("keeps the actual source timestamp separate from the last refresh", async () => {
    const modified = "Tue, 08 Dec 2026 20:23:08 GMT"
    const text = Object.keys(champions).map((id) => entry(Number(id), modifiers)).join("")
    const fetch = vi.fn().mockResolvedValue(new Response(text, { headers: { "Last-Modified": modified } }))
    vi.stubGlobal("fetch", fetch)
    const data = await fetchAramBalance()
    expect(data.modifiedAt).toBe(Date.parse(modified))
    expect(isAramBalance(data)).toBe(true)
    expect(isAramBalance({ ...data, stats: { ...data.stats, 1: {} } })).toBe(false)
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      credentials: "omit", referrerPolicy: "no-referrer",
    }))
  })
})
