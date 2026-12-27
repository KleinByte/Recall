interface NamedParticipant {
  summonerName?: string
}

function normalize(value?: string) {
  return value?.trim().toLowerCase() || undefined
}

/**
 * Some feeds omit the tag. A bare name is usable only when it identifies
 * one participant across the entire lobby. Never discard two conflicting tags.
 */
export function liveParticipantLookup<T extends NamedParticipant>(participants: readonly T[]) {
  const exact = new Map<string, T | undefined>()
  const names = new Map<string, T | undefined>()
  for (const participant of participants) {
    const id = normalize(participant.summonerName)
    if (!id) continue
    const name = id.split("#", 1)[0]
    exact.set(id, exact.has(id) ? undefined : participant)
    if (name) names.set(name, names.has(name) ? undefined : participant)
  }

  return (value?: string): T | undefined => {
    const id = normalize(value)
    if (!id) return
    if (!id.includes("#")) return names.get(id)
    if (exact.has(id)) return exact.get(id)
    const participant = names.get(id.split("#", 1)[0])
    return participant?.summonerName?.includes("#") ? undefined : participant
  }
}
