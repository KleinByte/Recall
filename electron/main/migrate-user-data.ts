import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import path from "node:path"

/**
 * Files carried over when the application was renamed.
 *
 * The write-ahead log files matter: SQLite keeps recent commits there, so
 * copying the database alone can silently drop the newest games.
 */
const LEGACY_FILES = [
  "stats.db",
  "stats.db-wal",
  "stats.db-shm",
  "config.json",
]

export interface MigrationResult {
  migrated: string[]
}

interface FileStamp {
  size: number
  modifiedAt: number
}

function stamp(filePath: string): FileStamp | undefined {
  if (!existsSync(filePath)) return undefined
  const details = statSync(filePath)
  return { size: details.size, modifiedAt: details.mtimeMs }
}

function sameStamp(left: FileStamp | undefined, right: FileStamp | undefined) {
  return left?.size === right?.size && left?.modifiedAt === right?.modifiedAt
}

/**
 * Carries recorded history across the rename from `lol-challenge-tracker` to
 * `recall`.
 *
 * Electron derives the user data directory from the application name, so
 * renaming the app would otherwise point it at an empty folder. The League
 * client can only replay the most recent 20 games, so anything older would be
 * unrecoverable.
 *
 * Files are copied rather than moved, and existing files are never
 * overwritten, so a failure part-way through cannot destroy data.
 */
export function migrateLegacyUserData(
  legacyDir: string,
  currentDir: string,
): MigrationResult {
  const migrated: string[] = []

  if (!existsSync(legacyDir)) return { migrated }

  mkdirSync(currentDir, { recursive: true })

  const currentDatabasePath = path.join(currentDir, "stats.db")
  const currentDatabaseStamp = stamp(currentDatabasePath)
  if (!currentDatabaseStamp?.size &&
      ["-wal", "-shm", "-journal"].some((suffix) => existsSync(currentDatabasePath + suffix))) {
    throw new Error("A previous database journal needs recovery before importing history")
  }
  if (currentDatabaseStamp?.size === 0) {
    // Failed first-run setup can leave an empty placeholder. It contains no
    // SQLite pages and must not block adoption of a valid previous database.
    rmSync(currentDatabasePath, { force: true })
  }

  const currentDatabaseExists = existsSync(currentDatabasePath)
  const sourceDatabaseExists =
    (stamp(path.join(legacyDir, "stats.db"))?.size ?? 0) > 0
  const databaseFiles = currentDatabaseExists
    ? []
    : sourceDatabaseExists
      ? LEGACY_FILES.filter(
          (file) =>
            file.startsWith("stats.db") && existsSync(path.join(legacyDir, file)),
        )
      : []
  const configFiles =
    existsSync(path.join(legacyDir, "config.json")) &&
    !existsSync(path.join(currentDir, "config.json"))
      ? ["config.json"]
      : []
  const files = [...databaseFiles, ...configFiles]
  if (files.length === 0) return { migrated }

  // The old and renamed apps can briefly overlap during an update. Copying a
  // database and its WAL one file at a time while the old process is writing
  // can produce a mismatched pair. Stage the whole import, then confirm the
  // source did not change during the copy before making anything visible.
  // Watch initially absent sidecars too. A writer can create the WAL for
  // the first time while the main database is being copied.
  const watched = databaseFiles.length ? LEGACY_FILES : files
  const sourceStamps = new Map(
    watched.map((file) => [file, stamp(path.join(legacyDir, file))]),
  )
  const staging = path.join(currentDir, `.legacy-import-${process.pid}-${Date.now()}`)
  const placed: string[] = []

  try {
    mkdirSync(staging, { recursive: true })
    for (const file of files) {
      copyFileSync(path.join(legacyDir, file), path.join(staging, file))
    }

    const changed = watched.some(
      (file) => !sameStamp(sourceStamps.get(file), stamp(path.join(legacyDir, file))),
    )
    if (changed) {
      throw new Error("Previous Recall data changed while it was being imported")
    }

    for (const file of files) {
      const target = path.join(currentDir, file)
      if (existsSync(target)) throw new Error("Import destination changed during migration")
      renameSync(path.join(staging, file), target)
      placed.push(target)
      migrated.push(file)
    }
  } catch (error) {
    // Sources were copied, never moved. Roll back any partially placed target
    // set so the next startup retries the entire SQLite generation together.
    for (const target of placed) rmSync(target, { force: true })
    migrated.length = 0
    // Opening a blank stats.db after this failure would make every subsequent
    // launch skip the real history. Let startup enter its recovery path.
    if (databaseFiles.length) throw error
    console.warn(
      `Could not carry over data from the previous install: ${(error as Error).message}`,
    )
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }

  return { migrated }
}
