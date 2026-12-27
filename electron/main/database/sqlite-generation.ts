import { existsSync, renameSync, rmSync, statSync } from "node:fs"

const SQLITE_COMPANION_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const

// Columns present from the first Recall schema onward. Check before any
// migration could create a new match table inside an unrelated database.
export const RECALL_HISTORY_QUERY = `
  SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'matches'
    AND (SELECT COUNT(*) FROM pragma_table_info('matches')
      WHERE name IN ('game_id', 'puuid', 'played_at', 'champion_id')) = 4
`

export function assertStandaloneBackup(filePath: string) {
  const details = statSync(filePath)
  if (!details.isFile() || details.size === 0) throw new Error("Backup is empty or missing")
  for (const suffix of ["-wal", "-journal"]) {
    const sidecar = filePath + suffix
    if (existsSync(sidecar) && statSync(sidecar).size > 0) {
      throw new Error("Backup has a pending SQLite journal. Choose a self-contained backup.")
    }
  }
}

export function removeGeneration(filePath: string) {
  for (const suffix of SQLITE_COMPANION_SUFFIXES) {
    rmSync(`${filePath}${suffix}`, { force: true })
  }
}

function uniqueQuarantinePath(databasePath: string, now: number) {
  const first = `${databasePath}.recovery-original-${now}`
  if (!SQLITE_COMPANION_SUFFIXES.some((suffix) => existsSync(`${first}${suffix}`))) {
    return first
  }
  let sequence = 1
  while (SQLITE_COMPANION_SUFFIXES.some(
    (suffix) => existsSync(`${first}-${sequence}${suffix}`),
  )) sequence += 1
  return `${first}-${sequence}`
}

function restoreMovedGeneration(
  moved: Array<{ source: string; destination: string }>,
  renameFile: (source: string, destination: string) => void,
) {
  const failures: unknown[] = []
  for (const entry of [...moved].reverse()) {
    try {
      if (existsSync(entry.destination) && !existsSync(entry.source)) {
        renameFile(entry.destination, entry.source)
      }
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Could not restore the original database generation")
  }
}

/** Publish only a staged, self-contained database. Move any prior sidecars
 * with their original file so SQLite cannot replay them against the new one. */
export function replaceFailedGeneration(
  databasePath: string,
  stagingPath: string,
  now: number,
  renameFile: (source: string, destination: string) => void = renameSync,
): { quarantinedPath: string; rollback(): void } {
  const quarantinedPath = uniqueQuarantinePath(databasePath, now)
  const moved: Array<{ source: string; destination: string }> = []
  try {
    for (const suffix of SQLITE_COMPANION_SUFFIXES) {
      const source = `${databasePath}${suffix}`
      if (!existsSync(source)) continue
      const destination = `${quarantinedPath}${suffix}`
      renameFile(source, destination)
      moved.push({ source, destination })
    }
    renameFile(stagingPath, databasePath)
  } catch (error) {
    try {
      restoreMovedGeneration(moved, renameFile)
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Database recovery promotion and rollback both failed",
      )
    }
    throw error
  }

  let rolledBack = false
  return {
    quarantinedPath,
    rollback() {
      if (rolledBack) return
      rolledBack = true
      removeGeneration(databasePath)
      restoreMovedGeneration(moved, renameFile)
    },
  }
}
